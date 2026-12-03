/**
 * OCR engine for scanned PDFs, handwritten notes, standalone images,
 * and image-heavy slides/documents.
 *
 * Pipeline:
 *   1. For PDF pages: render using unpdf's unified PDF.js runtime + @napi-rs/canvas
 *      (eliminates pdfjs-dist vs unpdf worker version mismatches).
 *   2. Normalize & flatten onto a white background via sharp so transparent inks
 *      never turn black-on-black when JPEG-encoded.
 *   3. Read each page/image via Gemini Vision (with per-batch slot cooldowns so a
 *      429/401/404 slot is never hammered across 30 pages).
 *   4. Fall back seamlessly to local Tesseract.js (`eng.traineddata` bundled in repo)
 *      preprocessed with grayscale/normalize/sharpen if Gemini is unconfigured or fails.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';
import { createWorker } from 'tesseract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LANG_PATH = path.resolve(__dirname, '../../..'); // backend root holding eng.traineddata

export const MAX_OCR_PAGES = Math.max(1, Number(process.env.AI_OCR_MAX_PAGES) || 40);
const OCR_SCALE = Math.min(2.5, Math.max(1, Number(process.env.AI_OCR_SCALE) || 1.5));
const VISION_TIMEOUT_MS = Number(process.env.AI_OCR_VISION_TIMEOUT_MS) || 25_000;
const OCR_CONCURRENCY = Math.min(4, Math.max(1, Number(process.env.AI_OCR_CONCURRENCY) || 3));

const splitList = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

const GEMINI_KEYS = () => splitList(process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY);
const GEMINI_VISION_MODELS = () => {
  const configured = splitList(process.env.GEMINI_OCR_MODEL || process.env.GEMINI_MODELS);
  const fallbacks = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  return [...new Set([...configured, ...fallbacks])];
};

const VISION_PROMPT =
  'Transcribe ALL readable text on this study page or document image accurately, including handwriting, ' +
  'headings, bullet points, table text, diagram/chart labels, numbers, code, formulas, and units. ' +
  'Keep line breaks and natural reading order. Write formulas in plain text (e.g. 4 x 8 x 60 / 1000 = 1.92 kWh). ' +
  'Do not invent text or add commentary. If a single word is unreadable write [illegible]. ' +
  'If the image has no readable text at all, reply with nothing.';

const canvasImport = () => import('@napi-rs/canvas');

/**
 * Normalizes any raster/SVG image buffer for Vision OCR.
 * Flattens alpha onto white so transparent inks/pages remain legible.
 */
const prepareVisionJpeg = async (rawBuffer) =>
  sharp(rawBuffer, { failOn: 'none', density: 200 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();

/**
 * Normalizes and enhances contrast/edges for local Tesseract fallback OCR.
 */
const prepareTesseractPng = async (rawBuffer) =>
  sharp(rawBuffer, { failOn: 'none', density: 200 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true })
    .grayscale()
    .normalize()
    .sharpen()
    .png()
    .toBuffer();

/**
 * Creates a per-batch Gemini Vision caller that remembers invalid/throttled keys/models
 * across pages within the same document OCR pass.
 */
const createVisionBatchReader = () => {
  const keys = GEMINI_KEYS();
  const models = GEMINI_VISION_MODELS();
  const disabledKeys = new Set();
  const disabledModels = new Set();
  const cooledSlots = new Set();
  let keyCursor = 0;

  return async (jpegBuffer) => {
    if (!keys.length) throw new Error('Gemini not configured');

    const startKey = keyCursor++ % keys.length;
    const rotatedKeys = keys.slice(startKey).concat(keys.slice(0, startKey));
    let lastErr;

    for (const model of models) {
      if (disabledModels.has(model)) continue;

      for (const key of rotatedKeys) {
        if (disabledKeys.has(key)) continue;
        const slot = `${model}:${key}`;
        if (cooledSlots.has(slot)) continue;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
        try {
          const generationConfig = { temperature: 0, maxOutputTokens: 4096 };
          if (/^gemini-(?:2\.5|3\.[0-9]+)-flash/.test(model)) {
            generationConfig.thinkingConfig = { thinkingBudget: 0 };
          }

          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
              signal: controller.signal,
              body: JSON.stringify({
                contents: [
                  {
                    role: 'user',
                    parts: [
                      { text: VISION_PROMPT },
                      { inline_data: { mime_type: 'image/jpeg', data: jpegBuffer.toString('base64') } },
                    ],
                  },
                ],
                generationConfig,
              }),
            }
          );

          if (!res.ok) {
            const body = await res.text().catch(() => '');
            if (res.status === 401 || res.status === 403 || (res.status === 400 && /api[\s_]?key/i.test(body))) {
              disabledKeys.add(key);
            } else if (res.status === 404) {
              disabledModels.add(model);
            } else if (res.status === 429) {
              cooledSlots.add(slot);
            }
            throw new Error(`Gemini ${model} HTTP ${res.status}: ${body.slice(0, 180)}`);
          }

          const data = await res.json();
          const text = (data?.candidates?.[0]?.content?.parts || [])
            .map((p) => p?.text || '')
            .join('')
            .trim();
          return text;
        } catch (err) {
          lastErr = err;
          console.warn('[OCR] vision attempt failed:', err?.message || err);
        } finally {
          clearTimeout(timer);
        }
      }
    }

    throw lastErr || new Error('Vision OCR failed');
  };
};

/**
 * Shared batch OCR engine for a list of page tasks (either raw image buffers or lazy page getters).
 */
const runOcrTasks = async (tasks) => {
  const pagesByNumber = new Map();
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { pagesByNumber, visionCount: 0, tesseractCount: 0, failedCount: 0 };
  }

  let worker = null;
  let tesseractQueue = Promise.resolve();
  let visionCount = 0;
  let tesseractCount = 0;
  let failedCount = 0;

  const visionRead = createVisionBatchReader();

  const runTesseract = (imageBuffer) => {
    const task = tesseractQueue.then(async () => {
      if (!worker) {
        worker = await createWorker(process.env.AI_OCR_LANG || 'eng', 1, {
          langPath: LANG_PATH,
          gzip: false,
          cacheMethod: 'none',
          errorHandler: (err) => console.error('[Tesseract worker error]', err?.message || err),
        });
      }
      const preprocessedPng = await prepareTesseractPng(imageBuffer);
      const result = await worker.recognize(preprocessedPng);
      return String(result?.data?.text || '').trim();
    });
    tesseractQueue = task.catch(() => {});
    return task;
  };

  try {
    let cursor = 0;
    const workerCount = Math.min(OCR_CONCURRENCY, tasks.length);

    const runWorker = async () => {
      while (cursor < tasks.length) {
        const idx = cursor++;
        const item = tasks[idx];
        let rawBuffer = null;
        try {
          rawBuffer = await item.getBuffer();
          const jpegBuffer = await prepareVisionJpeg(rawBuffer);
          let text = '';
          try {
            text = await visionRead(jpegBuffer);
            visionCount += 1;
          } catch (visionErr) {
            console.warn(`[OCR] item/page ${item.page}: falling back to Tesseract (${visionErr?.message || visionErr})`);
            text = await runTesseract(rawBuffer);
            tesseractCount += 1;
          }
          pagesByNumber.set(item.page, text);
        } catch (itemErr) {
          failedCount += 1;
          console.warn(`[OCR] item/page ${item.page} failed completely:`, itemErr?.message || itemErr);
          pagesByNumber.set(item.page, '');
        } finally {
          rawBuffer = null;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    console.log(
      `[OCR] finished ${tasks.length} item(s): vision=${visionCount}, tesseract=${tesseractCount}, failed=${failedCount}`
    );

    return { pagesByNumber, visionCount, tesseractCount, failedCount };
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
};

/**
 * Runs OCR over an array of `{ page: number, buffer: Buffer }` items.
 *
 * @param {Array<{page: number, buffer: Buffer}>} items
 */
export const ocrImageBuffers = async (items) => {
  const tasks = (items || []).map((item) => ({
    page: item.page,
    getBuffer: async () => item.buffer,
  }));
  return runOcrTasks(tasks);
};

/**
 * Renders PDF pages on demand using unpdf's unified PDF.js runtime and runs OCR on them.
 * PDF page rendering is serialized through a small promise lock to keep memory low.
 *
 * @param {Buffer} buffer
 * @param {number} requestedPageCount
 * @param {{ pageNumbers?: number[] }} [options]
 */
export const ocrPdfPages = async (buffer, requestedPageCount, options = {}) => {
  let pdf = null;
  let renderLock = Promise.resolve();

  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer), {
      useSystemFonts: true,
      isEvalSupported: false,
    });

    const totalPages = pdf.numPages || requestedPageCount || 1;
    const requested = Array.isArray(options.pageNumbers) && options.pageNumbers.length > 0
      ? options.pageNumbers.filter((n) => Number.isInteger(n) && n >= 1 && n <= totalPages)
      : Array.from({ length: totalPages }, (_, i) => i + 1);

    const targetPages = requested.slice(0, MAX_OCR_PAGES);

    const tasks = targetPages.map((pageNumber) => ({
      page: pageNumber,
      getBuffer: () => {
        const next = renderLock.then(async () => {
          const pngArrayBuf = await renderPageAsImage(pdf, pageNumber, {
            canvasImport,
            scale: OCR_SCALE,
            toDataURL: false,
          });
          return Buffer.from(pngArrayBuf);
        });
        renderLock = next.catch(() => {});
        return next;
      },
    }));

    const { pagesByNumber } = await runOcrTasks(tasks);
    const maxPage = targetPages.length ? Math.max(...targetPages) : totalPages;
    const pages = Array.from({ length: Math.min(totalPages, maxPage) }, (_, i) => pagesByNumber.get(i + 1) || '');

    return {
      pages,
      pageMap: pagesByNumber,
      pageNumbers: targetPages,
      pageCount: requestedPageCount || totalPages,
      truncated: requested.length > MAX_OCR_PAGES || totalPages > MAX_OCR_PAGES,
      ocrPages: targetPages.length,
    };
  } finally {
    try {
      await pdf?.loadingTask?.destroy?.();
    } catch {
      // Ignore PDF cleanup failures
    }
  }
};
