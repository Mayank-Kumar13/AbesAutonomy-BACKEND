/**
 * Gets a searchable index for ANY Note document (PDF, scanned/handwritten PDF,
 * images, DOCX, PPTX, XLSX, DOC, PPT, XLS, ODT/ODP/ODS, RTF, HTML, TXT, etc.).
 *
 * Pipeline:
 * In-memory LRU
 *     ↓
 * MongoDB NoteText cache
 *     ↓
 * Download Document (ImageKit -> Supabase SDK -> Supabase URL fallback)
 *     ↓
 * Sniff format by magic bytes & container signature
 *     ↓
 * Extract text natively + selective / full Vision+Tesseract OCR fallback
 *     ↓
 * Chunking and retrieval index
 */

import crypto from 'crypto';
import { extractText, getDocumentProxy } from 'unpdf';
import NoteText from '../../models/NoteText.js';
import {
  downloadBuffer,
  isSupabaseConfigured,
  mapImageKitUrlToSupabasePath,
} from '../supabaseStorageService.js';
import { chunkPages, buildIndex } from './retrieval.js';
import { ocrPdfPages, ocrImageBuffers, MAX_OCR_PAGES } from './pdfOcrService.js';
import { detectDocumentKind, extractNonPdfDocument } from './documentExtractor.js';

// Bump version to rebuild previously cached indexes with universal extractor + unified OCR.
const EXTRACTOR_VERSION = 'v4-universal-ocr';

const MAX_PAGES = 600;
const MAX_CHARS = 3_000_000;
const MIN_DOC_CHARS = 10;
const MIN_PAGE_TEXT_CHARS = 30;
const MIN_DENSE_TEXT_CHARS = 200;
const FETCH_TIMEOUT_MS = 30_000;
const LRU_SIZE = 25;

// ─── Custom Document Error ───────────────────────────

export class PdfTextError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PdfTextError';
    this.code = code;
  }
}

// ─── Document Signature ──────────────────────────────

const signatureOf = (note) =>
  crypto
    .createHash('sha1')
    .update(`${EXTRACTOR_VERSION}|${note.pdfUrl || ''}|${note.supabasePath || ''}|${note.supabaseUrl || ''}`)
    .digest('hex');

// ─── Download Document ───────────────────────────────

const maxBytes = () => (Number(process.env.AI_MAX_PDF_MB) || 30) * 1024 * 1024;

const readLimited = async (res) => {
  const declared = Number(res.headers.get('content-length')) || 0;
  if (declared > maxBytes()) {
    throw new PdfTextError('PDF_TOO_LARGE', 'This document is too large for AI chat.');
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes()) {
    throw new PdfTextError('PDF_TOO_LARGE', 'This document is too large for AI chat.');
  }
  return {
    buffer: buf,
    contentType: res.headers.get('content-type') || '',
  };
};

const fetchFromHttp = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) return null;
  return await readLimited(res);
};

const fetchDocumentBuffer = async (note) => {
  // 1. Try ImageKit / primary pdfUrl first
  if (note.pdfUrl && /^https?:\/\//i.test(note.pdfUrl)) {
    try {
      const hit = await fetchFromHttp(note.pdfUrl);
      if (hit) return hit;
    } catch (err) {
      if (err instanceof PdfTextError) throw err;
    }
  }

  // 2. Supabase Storage SDK fallback
  if (isSupabaseConfigured()) {
    const sbPath = note.supabasePath || mapImageKitUrlToSupabasePath(note.pdfUrl);
    if (sbPath) {
      try {
        const { buffer, contentType } = await downloadBuffer(sbPath);
        if (buffer.length > maxBytes()) {
          throw new PdfTextError('PDF_TOO_LARGE', 'This document is too large for AI chat.');
        }
        return { buffer, contentType: contentType || '' };
      } catch (err) {
        if (err instanceof PdfTextError) throw err;
      }
    }
  }

  // 3. Direct supabaseUrl HTTP fallback (works even if Supabase SDK credentials aren't active)
  if (note.supabaseUrl && /^https?:\/\//i.test(note.supabaseUrl)) {
    try {
      const hit = await fetchFromHttp(note.supabaseUrl);
      if (hit) return hit;
    } catch (err) {
      if (err instanceof PdfTextError) throw err;
    }
  }

  throw new PdfTextError('PDF_UNAVAILABLE', 'Could not load this document from storage.');
};

// ─── PDF Extraction + Hybrid Per-Page OCR ────────────

const meaningfulLength = (text) => String(text || '').replace(/\s+/g, '').length;

const extractPdfPagesNative = async (buffer) => {
  if (!buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    throw new PdfTextError('NOT_A_PDF', 'This resource is not a PDF.');
  }

  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const rawPages = Array.isArray(text) ? text : [String(text || '')];
    return {
      pageCount: totalPages || rawPages.length || 1,
      pages: rawPages.slice(0, MAX_PAGES),
      truncated: totalPages > MAX_PAGES,
    };
  } catch (err) {
    if (err instanceof PdfTextError) throw err;
    throw new PdfTextError('PARSE_FAILED', `Could not read the PDF text: ${err?.message || 'unknown error'}`);
  } finally {
    try {
      await pdf?.loadingTask?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
  }
};

const extractPdfWithOcrFallback = async (buffer, noteId) => {
  let { pageCount, pages, truncated } = await extractPdfPagesNative(buffer);

  // Ensure pages array covers at least up to pageCount (capped at MAX_PAGES)
  const targetLen = Math.min(pageCount || pages.length, MAX_PAGES);
  while (pages.length < targetLen) pages.push('');

  const totalNonWs = pages.reduce((n, p) => n + meaningfulLength(p), 0);
  const sparsePages = [];
  for (let i = 0; i < pages.length; i++) {
    if (meaningfulLength(pages[i]) < MIN_PAGE_TEXT_CHARS) {
      sparsePages.push(i + 1);
    }
  }

  // Trigger OCR if total document text is low OR if individual pages are scanned/image-only
  const needsOcr = totalNonWs < MIN_DENSE_TEXT_CHARS || sparsePages.length > 0;
  if (needsOcr) {
    const pagesToOcr = totalNonWs < MIN_DENSE_TEXT_CHARS
      ? Array.from({ length: Math.min(pageCount || pages.length, MAX_OCR_PAGES) }, (_, i) => i + 1)
      : sparsePages.slice(0, MAX_OCR_PAGES);

    if (pagesToOcr.length > 0) {
      try {
        console.log(`[PDF OCR] Running OCR on ${pagesToOcr.length} page(s) for note ${noteId}`);
        const ocr = await ocrPdfPages(buffer, pageCount, { pageNumbers: pagesToOcr });
        for (const [pageNum, ocrText] of ocr.pageMap.entries()) {
          if (ocrText && meaningfulLength(ocrText) > meaningfulLength(pages[pageNum - 1])) {
            pages[pageNum - 1] = ocrText;
          }
        }
        pageCount = ocr.pageCount || pageCount;
        truncated = truncated || ocr.truncated || sparsePages.length > MAX_OCR_PAGES;
      } catch (err) {
        console.error('[PDF OCR] Failed:', err?.message || err);
        if (totalNonWs < MIN_DOC_CHARS) {
          throw new PdfTextError(
            'PARSE_FAILED',
            `Could not OCR this scanned PDF: ${err?.message || 'unknown error'}`
          );
        }
      }
    }
  }

  return { pageCount, pages, truncated };
};

// ─── Legacy internal helper kept compatible with tests ───

const extractPages = async (buffer) => extractPdfPagesNative(buffer);

// ─── Universal Extraction + Storage ──────────────────

const extractAndStore = async (note, signature) => {
  const { buffer, contentType } = await fetchDocumentBuffer(note);

  const detected = await detectDocumentKind(buffer, {
    url: note.pdfUrl || note.supabaseUrl || note.supabasePath || '',
    title: note.title || '',
    contentType,
  });

  let pageCount = 1;
  let pages = [];
  let truncated = false;

  if (detected.kind === 'pdf') {
    ({ pageCount, pages, truncated } = await extractPdfWithOcrFallback(buffer, note._id));
  } else if (detected.kind === 'unknown') {
    throw new PdfTextError(
      'UNSUPPORTED_FORMAT',
      'Could not extract readable text from this file format.'
    );
  } else {
    console.log(`[Doc Extract] Processing "${note.title || note._id}" as ${detected.kind}`);
    const extracted = await extractNonPdfDocument(buffer, detected, {
      ocrImages: ocrImageBuffers,
      maxOcrPages: MAX_OCR_PAGES,
    });
    pages = extracted.pages || [];
    pageCount = extracted.pageCount || pages.length || 1;
    truncated = Boolean(extracted.truncated);
  }

  const totalText = pages.reduce((n, p) => n + meaningfulLength(p), 0);

  let chunks = [];
  let status = 'no_text';
  let wasTruncated = truncated;

  if (totalText >= MIN_DOC_CHARS) {
    chunks = chunkPages(pages);
    if (chunks.length > 0) {
      status = 'ready';
    }

    let running = 0;
    const kept = [];
    for (const c of chunks) {
      running += c.text.length;
      if (running > MAX_CHARS) {
        wasTruncated = true;
        break;
      }
      kept.push(c);
    }
    chunks = kept;
  }

  const totalChars = chunks.reduce((n, c) => n + c.text.length, 0);

  await NoteText.findOneAndUpdate(
    { noteId: note._id },
    {
      noteId: note._id,
      signature,
      status,
      pageCount,
      totalChars,
      truncated: wasTruncated,
      chunks: chunks.map((c) => ({ p: c.page, t: c.text })),
    },
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
    }
  );

  return {
    status,
    pageCount,
    truncated: wasTruncated,
    chunks,
  };
};

// ─── Cache Layers ────────────────────────────────────

const lru = new Map();
const inflight = new Map();

const lruGet = (key, signature) => {
  const hit = lru.get(key);
  if (!hit || hit.signature !== signature) return null;
  lru.delete(key);
  lru.set(key, hit);
  return hit.value;
};

const lruSet = (key, signature, value) => {
  lru.set(key, { signature, value });
  while (lru.size > LRU_SIZE) {
    lru.delete(lru.keys().next().value);
  }
};

// ─── Build Retrieval Result ──────────────────────────

const toResult = ({ status, pageCount, truncated, chunks }) => ({
  status,
  pageCount,
  truncated,
  index: status === 'ready' ? buildIndex(chunks) : null,
});

// ─── Main Entrypoint ─────────────────────────────────

/**
 * Returns a searchable index for any supported document note (PDF, Image, Office, Text).
 *
 * @returns {Promise<{
 *   status: 'ready' | 'no_text',
 *   pageCount: number,
 *   truncated: boolean,
 *   index: object | null
 * }>}
 *
 * @throws {PdfTextError}
 */
export const getNoteIndex = async (note) => {
  const key = String(note._id);
  const signature = signatureOf(note);

  const cached = lruGet(key, signature);
  if (cached) return cached;

  if (inflight.has(`${key}:${signature}`)) {
    return inflight.get(`${key}:${signature}`);
  }

  const job = (async () => {
    const row = await NoteText.findOne({ noteId: note._id }).lean();
    let raw;

    if (row && row.signature === signature) {
      raw = {
        status: row.status,
        pageCount: row.pageCount,
        truncated: row.truncated,
        chunks: (row.chunks || []).map((c) => ({ page: c.p, text: c.t })),
      };
    } else {
      raw = await extractAndStore(note, signature);
    }

    const result = toResult(raw);
    lruSet(key, signature, result);
    return result;
  })();

  inflight.set(`${key}:${signature}`, job);
  try {
    return await job;
  } finally {
    inflight.delete(`${key}:${signature}`);
  }
};

// ─── Cache Invalidation ──────────────────────────────

/**
 * Drop cached text when a document is replaced, updated, or deleted.
 */
export const invalidateNoteText = async (noteId) => {
  lru.delete(String(noteId));
  await NoteText.deleteOne({ noteId }).catch(() => {});
};

// Exposed for tests
export const __internals = {
  extractPages,
  signatureOf,
  lru,
};
