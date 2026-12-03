/**
 * Universal format detection and text/OCR extraction for all non-PDF documents:
 *   - Images: JPEG, PNG, WebP, GIF, BMP, TIFF, AVIF/HEIC, SVG (via OCR)
 *   - Modern Office (OpenXML / ODF): DOCX, PPTX, XLSX, ODT, ODP, ODS (with embedded-image OCR fallback)
 *   - Legacy Office (OLE2 Compound): DOC, PPT, XLS (with embedded Pictures OCR fallback)
 *   - Structured & Text: RTF, HTML, XML, Markdown, TXT, CSV, JSON, ZIP bundles
 */

import path from 'path';
import JSZip from 'jszip';
import CFB from 'cfb';
import WordExtractor from 'word-extractor';

const PAGE_SPLIT_CHARS = 2800;
const SPARSE_PAGE_CHARS = 35;
const SPARSE_DOC_CHARS = 100;

const RASTER_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i;
const TEXT_EXT_RE = /\.(txt|md|markdown|csv|tsv|json|log|ya?ml|ini|cfg|py|js|ts|jsx|tsx|java|c|cpp|h|cs|sql|sh)$/i;

// ─── Shared text & XML helpers ───────────────────────

const decodeXmlEntities = (str) =>
  String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });

const cleanText = (str) =>
  String(str || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const paginateText = (rawText, targetChars = PAGE_SPLIT_CHARS) => {
  const cleaned = cleanText(rawText);
  if (!cleaned) return [];
  if (cleaned.length <= targetChars) return [cleaned];

  const blocks = cleaned.split(/\n{1,2}/);
  const pages = [];
  let buf = '';

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed) pages.push(trimmed);
    buf = '';
  };

  for (let block of blocks) {
    block = block.trim();
    if (!block) continue;
    while (block.length > targetChars) {
      if (buf) flush();
      pages.push(block.slice(0, targetChars).trim());
      block = block.slice(targetChars).trim();
    }
    if (buf && buf.length + block.length + 1 > targetChars) {
      flush();
    }
    buf += (buf ? '\n' : '') + block;
  }
  flush();
  return pages;
};

const paginateSections = (sections, targetChars = PAGE_SPLIT_CHARS) => {
  const pages = [];
  for (const sec of sections) {
    const subPages = paginateText(sec, targetChars);
    for (const p of subPages) pages.push(p);
  }
  return pages;
};

const stripXmlToReadableText = (xml, { paragraphTags = [], cellTag = '' } = {}) => {
  let s = String(xml || '')
    // Drop non-content Word/Drawing properties & revision deletions cleanly
    .replace(/<(?:w:instrText|w:delText|a:fldSimple)[^>]*>[\s\S]*?<\/(?:w:instrText|w:delText|a:fldSimple)>/gi, '')
    .replace(/<(?:w:rPr|w:pPr|w:tblPr|w:tcPr|a:rPr|a:pPr|a:endParaRPr)[^>]*>[\s\S]*?<\/(?:w:rPr|w:pPr|w:tblPr|w:tcPr|a:rPr|a:pPr|a:endParaRPr)>/gi, '')
    .replace(/<(?:w:tab|a:tab|text:tab)\b[^>]*\/>/gi, ' ')
    .replace(/<(?:w:br|a:br|text:line-break)\b[^>]*\/>/gi, '\n');

  for (const tag of paragraphTags) {
    s = s.replace(new RegExp(`</${tag}>`, 'gi'), '\n');
  }
  if (cellTag) {
    s = s.replace(new RegExp(`</${cellTag}>`, 'gi'), ' | ');
  }
  // Inline run/text tags (<w:t>, <a:t>, <w:r>, <span>) collapse to empty string so split runs join cleanly.
  s = s
    .replace(/<[^>]+>/g, '')
    .replace(/ *\| *\n/g, '\n');
  return cleanText(decodeXmlEntities(s));
};

const sortByTrailingNumber = (paths) =>
  paths.slice().sort((a, b) => {
    const na = parseInt(a.match(/(\d+)\.[^.]+$/)?.[1] || '0', 10);
    const nb = parseInt(b.match(/(\d+)\.[^.]+$/)?.[1] || '0', 10);
    return na !== nb ? na - nb : a.localeCompare(b);
  });

const collectZipImages = async (zip, prefix, maxImages) => {
  const names = Object.keys(zip.files)
    .filter((name) => !zip.files[name].dir && name.startsWith(prefix) && RASTER_EXT_RE.test(name))
    .sort();

  const items = [];
  for (let i = 0; i < names.length && items.length < maxImages; i++) {
    const buf = await zip.file(names[i]).async('nodebuffer');
    if (buf.length > 0) items.push({ page: items.length + 1, name: names[i], buffer: buf });
  }
  return items;
};

// ─── Format Sniffing ─────────────────────────────────

const hasMagicPdf = (head) => head.includes(Buffer.from('%PDF-'));

const hasImageMagic = (head) => {
  if (head.length < 4) return false;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true; // JPEG
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true; // PNG
  const ascii = head.subarray(0, 16).toString('latin1');
  if (/^GIF8[79]a/.test(ascii)) return true; // GIF
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return true; // WebP
  if (ascii.startsWith('BM')) return true; // BMP
  if (ascii.startsWith('II*\x00') || ascii.startsWith('MM\x00*')) return true; // TIFF
  if (ascii.slice(4, 8) === 'ftyp' && /(avif|avis|heic|heix|mif1|msf1)/i.test(ascii.slice(8, 16))) return true; // AVIF/HEIC
  return false;
};

const isLikelyTextBuffer = (buffer) => {
  if (!buffer || buffer.length === 0) return false;
  if (
    (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) ||
    (buffer[0] === 0xff && buffer[1] === 0xfe) ||
    (buffer[0] === 0xfe && buffer[1] === 0xff)
  ) {
    return true;
  }
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  let printable = 0;
  let nulls = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b === 0) nulls += 1;
    else if (b === 9 || b === 10 || b === 13 || (b >= 32 && b !== 127)) printable += 1;
  }
  if (nulls > 0) return false;
  return printable / sample.length >= 0.85;
};

const detectZipKind = async (buffer) => {
  const zip = await JSZip.loadAsync(buffer);
  const files = zip.files;
  if (files['word/document.xml']) return { kind: 'docx', zip };
  if (files['ppt/presentation.xml']) return { kind: 'pptx', zip };
  if (files['xl/workbook.xml']) return { kind: 'xlsx', zip };
  if (files['mimetype'] || files['content.xml']) {
    const mime = files['mimetype'] ? (await files['mimetype'].async('string')).trim() : '';
    if (mime.includes('opendocument') || files['content.xml']) return { kind: 'opendocument', zip };
  }
  return { kind: 'zip', zip };
};

const detectOle2Kind = (buffer) => {
  const cfb = CFB.read(buffer, { type: 'buffer' });
  if (CFB.find(cfb, 'WordDocument')) return { kind: 'doc', cfb };
  if (CFB.find(cfb, 'PowerPoint Document')) return { kind: 'ppt', cfb };
  if (CFB.find(cfb, 'Workbook') || CFB.find(cfb, 'Book')) return { kind: 'xls', cfb };
  return { kind: 'ole2', cfb };
};

/**
 * Inspects file magic bytes (and container headers) with optional URL/content-type hints.
 */
export const detectDocumentKind = async (buffer, hints = {}) => {
  const head = buffer.subarray(0, 1024);
  if (hasMagicPdf(head)) return { kind: 'pdf' };
  if (hasImageMagic(head)) return { kind: 'image' };

  const headText = head.toString('utf8').trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!DOCTYPE\s+svg[^>]*>\s*)?<svg\b/i.test(headText)) return { kind: 'svg' };
  if (/^\{\\rtf/i.test(headText)) return { kind: 'rtf' };
  if (/^(?:<!DOCTYPE\s+html|<html\b|<head\b|<body\b)/i.test(headText)) return { kind: 'html' };
  if (/^<\?xml\b/i.test(headText)) return { kind: 'xml' };

  // ZIP / OpenXML / ODF
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)) {
    try {
      return await detectZipKind(buffer);
    } catch {
      return { kind: 'unknown' };
    }
  }

  // Legacy OLE2 Compound Document (.doc / .ppt / .xls)
  if (head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    try {
      return detectOle2Kind(buffer);
    } catch {
      return { kind: 'unknown' };
    }
  }

  const hintPath = `${hints.url || ''} ${hints.title || ''} ${hints.contentType || ''}`.toLowerCase();
  if (/\.(svg)\b|image\/svg/.test(hintPath)) return { kind: 'svg' };
  if (RASTER_EXT_RE.test(hintPath.split(/[?#]/)[0]) || /image\//.test(hints.contentType || '')) return { kind: 'image' };
  if (/\.(html?)\b|text\/html/.test(hintPath)) return { kind: 'html' };
  if (isLikelyTextBuffer(buffer) || TEXT_EXT_RE.test(hintPath)) return { kind: 'text' };

  return { kind: 'unknown' };
};

// ─── Format Extractors ───────────────────────────────

const extractDocx = async (zip, buffer, { ocrImages, maxOcrPages }) => {
  const xmlFiles = [
    ...Object.keys(zip.files).filter((f) => /^word\/header\d*\.xml$/.test(f)).sort(),
    'word/document.xml',
    ...Object.keys(zip.files).filter((f) => /^word\/(footnotes|endnotes)\.xml$/.test(f)).sort(),
    ...Object.keys(zip.files).filter((f) => /^word\/footer\d*\.xml$/.test(f)).sort(),
  ].filter((f) => zip.files[f] && !zip.files[f].dir);

  const sections = [];
  for (const name of xmlFiles) {
    const rawXml = await zip.file(name).async('string');
    // Respect explicit page breaks inside Word documents
    const splitByBreak = rawXml.split(/<w:br[^>]*w:type=["']page["'][^>]*\/>|<w:lastRenderedPageBreak\s*\/>/i);
    for (const part of splitByBreak) {
      const prepared = part
        .replace(/<w:tab\s*\/>/gi, '\t')
        .replace(/<w:br[^>]*\/>/gi, '\n')
        .replace(/<(?:w:t|m:t)(?:\s+[^>]*)?>/gi, '');
      const text = stripXmlToReadableText(prepared, { paragraphTags: ['w:p', 'w:tr'], cellTag: 'w:tc' });
      if (text) sections.push(text);
    }
  }

  let pages = paginateSections(sections);
  let totalChars = pages.reduce((n, p) => n + p.length, 0);

  if (totalChars < SPARSE_DOC_CHARS) {
    try {
      const doc = await new WordExtractor().extract(buffer);
      const fallback = cleanText([doc.getHeaders(), doc.getBody(), doc.getTextboxes(), doc.getFootnotes()].filter(Boolean).join('\n\n'));
      if (fallback.length > totalChars) {
        pages = paginateText(fallback);
        totalChars = pages.reduce((n, p) => n + p.length, 0);
      }
    } catch {
      // Ignore WordExtractor fallback failure
    }
  }

  let truncated = false;
  if (totalChars < SPARSE_DOC_CHARS) {
    const media = await collectZipImages(zip, 'word/media/', maxOcrPages);
    if (media.length > 0) {
      const { pagesByNumber } = await ocrImages(media);
      const ocrPages = media.map((m) => pagesByNumber.get(m.page) || '').filter(Boolean);
      if (ocrPages.length > 0) {
        pages = pages.length ? [...pages, ...ocrPages] : ocrPages;
      }
      truncated = media.length >= maxOcrPages;
    }
  }

  return { pages, pageCount: pages.length || 1, truncated };
};

const parseRelsTargets = (relsXml, baseDir) => {
  const map = new Map();
  const relRegex = /<Relationship\b[^>]*>/gi;
  let match;
  while ((match = relRegex.exec(String(relsXml || '')))) {
    const tag = match[0];
    const id = tag.match(/Id=["']([^"']+)["']/i)?.[1];
    const target = tag.match(/Target=["']([^"']+)["']/i)?.[1];
    const type = tag.match(/Type=["']([^"']+)["']/i)?.[1] || '';
    if (!id || !target) continue;
    const resolved = path.posix.normalize(path.posix.join(baseDir, target)).replace(/^\/+/, '');
    map.set(id, { target: resolved, type });
  }
  return map;
};

const extractPptx = async (zip, { ocrImages, maxOcrPages }) => {
  const slideFiles = sortByTrailingNumber(
    Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/i.test(f) && !zip.files[f].dir)
  );

  const slideTexts = [];
  const sparseSlideImages = [];

  for (let i = 0; i < slideFiles.length; i++) {
    const slidePath = slideFiles[i];
    const slideNumber = i + 1;
    const slideXml = await zip.file(slidePath).async('string');
    const slidePrepared = slideXml.replace(/<a:br[^>]*\/>/gi, '\n');
    let text = stripXmlToReadableText(slidePrepared, { paragraphTags: ['a:p', 'a:tr'], cellTag: 'a:tc' });

    const relsPath = slidePath.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels';
    if (zip.files[relsPath]) {
      const relsXml = await zip.file(relsPath).async('string');
      const rels = parseRelsTargets(relsXml, 'ppt/slides');
      for (const { target, type } of rels.values()) {
        if (type.includes('/notesSlide') && zip.files[target]) {
          const notesXml = await zip.file(target).async('string');
          const notesText = stripXmlToReadableText(notesXml.replace(/<a:br[^>]*\/>/gi, '\n'), { paragraphTags: ['a:p'] });
          if (notesText) text = [text, `Speaker Notes: ${notesText}`].filter(Boolean).join('\n');
        } else if (type.includes('/image') && zip.files[target] && RASTER_EXT_RE.test(target)) {
          const cleanLen = text.replace(/\s+/g, '').length;
          if (cleanLen < SPARSE_PAGE_CHARS && sparseSlideImages.length < maxOcrPages) {
            const buf = await zip.file(target).async('nodebuffer');
            if (buf.length > 0) sparseSlideImages.push({ page: slideNumber, buffer: buf });
          }
        }
      }
    }

    slideTexts.push(text);
  }

  // Fallback: scan unmapped ppt/media/* images if entire presentation is image-only
  if (sparseSlideImages.length === 0 && slideTexts.reduce((n, t) => n + t.length, 0) < SPARSE_DOC_CHARS) {
    const media = await collectZipImages(zip, 'ppt/media/', maxOcrPages);
    for (const m of media) sparseSlideImages.push({ page: m.page, buffer: m.buffer });
  }

  let truncated = false;
  if (sparseSlideImages.length > 0) {
    // Group or deduplicate multiple images on the same slide sequentially
    const indexed = sparseSlideImages.slice(0, maxOcrPages).map((item, idx) => ({
      page: idx + 1,
      slidePage: item.page,
      buffer: item.buffer,
    }));
    truncated = sparseSlideImages.length > maxOcrPages;
    const { pagesByNumber } = await ocrImages(indexed);
    for (const item of indexed) {
      const ocr = (pagesByNumber.get(item.page) || '').trim();
      if (!ocr) continue;
      const targetIdx = item.slidePage - 1;
      while (slideTexts.length <= targetIdx) slideTexts.push('');
      slideTexts[targetIdx] = [slideTexts[targetIdx], ocr].filter(Boolean).join('\n');
    }
  }

  return {
    pages: slideTexts,
    pageCount: Math.max(slideFiles.length, slideTexts.length, 1),
    truncated,
  };
};

const extractXlsx = async (zip, { ocrImages, maxOcrPages }) => {
  const sharedStrings = [];
  if (zip.files['xl/sharedStrings.xml']) {
    const ssXml = await zip.file('xl/sharedStrings.xml').async('string');
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/gi) || [];
    for (const si of siMatches) {
      const tParts = [...si.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1]));
      sharedStrings.push(cleanText(tParts.join('')));
    }
  }

  // Resolve sheet names & paths
  const sheetEntries = [];
  if (zip.files['xl/workbook.xml']) {
    const wbXml = await zip.file('xl/workbook.xml').async('string');
    const rels = zip.files['xl/_rels/workbook.xml.rels']
      ? parseRelsTargets(await zip.file('xl/_rels/workbook.xml.rels').async('string'), 'xl')
      : new Map();

    const sheetTags = wbXml.match(/<sheet\b[^>]*>/gi) || [];
    for (const tag of sheetTags) {
      const name = decodeXmlEntities(tag.match(/name=["']([^"']+)["']/i)?.[1] || 'Sheet');
      const rId = tag.match(/r:id=["']([^"']+)["']/i)?.[1];
      const relPath = rId && rels.get(rId)?.target;
      if (relPath && zip.files[relPath]) sheetEntries.push({ name, path: relPath });
    }
  }

  if (sheetEntries.length === 0) {
    const paths = sortByTrailingNumber(
      Object.keys(zip.files).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(f) && !zip.files[f].dir)
    );
    paths.forEach((p, idx) => sheetEntries.push({ name: `Sheet ${idx + 1}`, path: p }));
  }

  const sections = [];
  for (const sheet of sheetEntries) {
    const xml = await zip.file(sheet.path).async('string');
    const rows = [];
    const rowMatches = xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/gi) || [];
    for (const rowXml of rowMatches) {
      const cells = [];
      const cellMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/gi) || [];
      for (const cXml of cellMatches) {
        const type = cXml.match(/\bt=["']([^"']+)["']/i)?.[1] || '';
        let val = '';
        if (type === 's') {
          const idx = parseInt(cXml.match(/<v>([^<]*)<\/v>/i)?.[1] || '-1', 10);
          val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (type === 'inlineStr') {
          const tParts = [...cXml.matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1]));
          val = cleanText(tParts.join(''));
        } else {
          val = cleanText(decodeXmlEntities(cXml.match(/<v>([^<]*)<\/v>/i)?.[1] || ''));
        }
        if (val) cells.push(val);
      }
      if (cells.length) rows.push(cells.join(' | '));
    }
    if (rows.length) sections.push(`[Sheet: ${sheet.name}]\n${rows.join('\n')}`);
  }

  let pages = paginateSections(sections);
  let truncated = false;

  if (pages.reduce((n, p) => n + p.length, 0) < SPARSE_DOC_CHARS) {
    const media = await collectZipImages(zip, 'xl/media/', maxOcrPages);
    if (media.length > 0) {
      const { pagesByNumber } = await ocrImages(media);
      const ocrPages = media.map((m) => pagesByNumber.get(m.page) || '').filter(Boolean);
      if (ocrPages.length > 0) pages = pages.length ? [...pages, ...ocrPages] : ocrPages;
      truncated = media.length >= maxOcrPages;
    }
  }

  return { pages, pageCount: pages.length || 1, truncated };
};

const extractOpenDocument = async (zip, { ocrImages, maxOcrPages }) => {
  const sections = [];
  if (zip.files['content.xml']) {
    const xml = await zip.file('content.xml').async('string');
    const parts = xml.split(/<\/draw:page>|<text:soft-page-break\s*\/>/i);
    for (const part of parts) {
      const text = stripXmlToReadableText(part.replace(/<text:line-break\s*\/>/gi, '\n'), {
        paragraphTags: ['text:p', 'text:h', 'table:table-row'],
        cellTag: 'table:table-cell',
      });
      if (text) sections.push(text);
    }
  }

  let pages = paginateSections(sections);
  let truncated = false;

  if (pages.reduce((n, p) => n + p.length, 0) < SPARSE_DOC_CHARS) {
    const media = await collectZipImages(zip, 'Pictures/', maxOcrPages);
    if (media.length > 0) {
      const { pagesByNumber } = await ocrImages(media);
      const ocrPages = media.map((m) => pagesByNumber.get(m.page) || '').filter(Boolean);
      if (ocrPages.length > 0) pages = pages.length ? [...pages, ...ocrPages] : ocrPages;
      truncated = media.length >= maxOcrPages;
    }
  }

  return { pages, pageCount: pages.length || 1, truncated };
};

/**
 * Extracts printable ASCII and UTF-16LE runs from arbitrary binary OLE2 streams as last-resort recovery.
 */
const extractBinaryReadableRuns = (buf) => {
  const seen = new Set();
  const out = [];
  const add = (str) => {
    const t = cleanText(str);
    if (t.length >= 4 && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };

  // UTF-16LE runs
  const utf16 = buf.toString('utf16le');
  for (const m of utf16.matchAll(/[\x20-\x7e\u00a0-\u024f]{4,}/g)) add(m[0]);
  // ASCII runs
  const latin = buf.toString('latin1');
  for (const m of latin.matchAll(/[\x20-\x7e]{5,}/g)) add(m[0]);
  return out.join('\n');
};

const extractLegacyDoc = async (buffer, cfb) => {
  try {
    const doc = await new WordExtractor().extract(buffer);
    const full = cleanText(
      [doc.getHeaders(), doc.getBody(), doc.getTextboxes(), doc.getFootnotes(), doc.getEndnotes(), doc.getAnnotations()]
        .filter(Boolean)
        .join('\n\n')
    );
    const pages = paginateText(full);
    if (pages.length > 0) return { pages, pageCount: pages.length, truncated: false };
  } catch {
    // Fall through to stream recovery
  }

  const wordEntry = CFB.find(cfb, 'WordDocument');
  const recovered = wordEntry?.content ? extractBinaryReadableRuns(Buffer.from(wordEntry.content)) : '';
  const pages = paginateText(recovered);
  return { pages, pageCount: pages.length || 1, truncated: false };
};

const carveImagesFromBuffer = (buf, maxImages) => {
  const images = [];
  let pos = 0;
  while (pos < buf.length && images.length < maxImages) {
    const jpgIdx = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]), pos);
    const pngIdx = buf.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pos);

    const nextIdx =
      jpgIdx !== -1 && (pngIdx === -1 || jpgIdx < pngIdx) ? jpgIdx : pngIdx;
    if (nextIdx === -1) break;

    if (nextIdx === jpgIdx) {
      const end = buf.indexOf(Buffer.from([0xff, 0xd9]), nextIdx + 3);
      if (end !== -1 && end - nextIdx > 256) {
        images.push({ page: images.length + 1, buffer: Buffer.from(buf.subarray(nextIdx, end + 2)) });
        pos = end + 2;
        continue;
      }
      pos = nextIdx + 3;
    } else {
      const end = buf.indexOf(Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]), nextIdx + 8);
      if (end !== -1 && end - nextIdx > 256) {
        images.push({ page: images.length + 1, buffer: Buffer.from(buf.subarray(nextIdx, end + 8)) });
        pos = end + 8;
        continue;
      }
      pos = nextIdx + 8;
    }
  }
  return images;
};

const extractLegacyPpt = async (cfb, { ocrImages, maxOcrPages }) => {
  const pptEntry = CFB.find(cfb, 'PowerPoint Document');
  const slides = [];
  let current = [];

  if (pptEntry?.content) {
    const buf = Buffer.from(pptEntry.content);
    const walk = (start, end) => {
      let off = start;
      while (off + 8 <= end) {
        const verInst = buf.readUInt16LE(off);
        const recVer = verInst & 0x0f;
        const recType = buf.readUInt16LE(off + 2);
        const recLen = buf.readUInt32LE(off + 4);
        const bodyStart = off + 8;
        const bodyEnd = Math.min(end, bodyStart + recLen);

        if (recType === 0x03ee || recType === 0x03e8) {
          if (current.length) {
            slides.push(cleanText(current.join('\n')));
            current = [];
          }
        }

        if (recVer === 0x0f) {
          walk(bodyStart, bodyEnd);
        } else if (recType === 0x0fa0 && bodyEnd > bodyStart) {
          const text = cleanText(buf.subarray(bodyStart, bodyEnd).toString('utf16le').replace(/\r/g, '\n'));
          if (text) current.push(text);
        } else if (recType === 0x0fa8 && bodyEnd > bodyStart) {
          const text = cleanText(buf.subarray(bodyStart, bodyEnd).toString('latin1').replace(/\r/g, '\n'));
          if (text) current.push(text);
        }

        if (bodyEnd <= off) break;
        off = bodyEnd;
      }
    };
    walk(0, buf.length);
    if (current.length) slides.push(cleanText(current.join('\n')));
  }

  let pages = paginateSections(slides.filter(Boolean));
  let truncated = false;

  if (pages.reduce((n, p) => n + p.length, 0) < SPARSE_DOC_CHARS) {
    const picsEntry = CFB.find(cfb, 'Pictures');
    if (picsEntry?.content) {
      const carved = carveImagesFromBuffer(Buffer.from(picsEntry.content), maxOcrPages);
      if (carved.length > 0) {
        const { pagesByNumber } = await ocrImages(carved);
        const ocrPages = carved.map((item) => pagesByNumber.get(item.page) || '').filter(Boolean);
        if (ocrPages.length > 0) pages = pages.length ? [...pages, ...ocrPages] : ocrPages;
        truncated = carved.length >= maxOcrPages;
      }
    }
  }

  return { pages, pageCount: pages.length || 1, truncated };
};

const readBiffString = (buf, offset, has16BitCount = true) => {
  if (offset + (has16BitCount ? 3 : 2) > buf.length) return null;
  const charCount = has16BitCount ? buf.readUInt16LE(offset) : buf.readUInt8(offset);
  const flagsOffset = offset + (has16BitCount ? 2 : 1);
  const flags = buf.readUInt8(flagsOffset);
  const isUtf16 = Boolean(flags & 0x01);
  const hasExt = Boolean(flags & 0x04);
  const hasRich = Boolean(flags & 0x08);
  let pos = flagsOffset + 1;
  let richRuns = 0;
  let extBytes = 0;
  if (hasRich && pos + 2 <= buf.length) {
    richRuns = buf.readUInt16LE(pos);
    pos += 2;
  }
  if (hasExt && pos + 4 <= buf.length) {
    extBytes = buf.readUInt32LE(pos);
    pos += 4;
  }
  const byteLen = charCount * (isUtf16 ? 2 : 1);
  if (pos + byteLen > buf.length) return null;
  const text = buf.subarray(pos, pos + byteLen).toString(isUtf16 ? 'utf16le' : 'latin1');
  const nextPos = pos + byteLen + richRuns * 4 + extBytes;
  return { text: cleanText(text), nextPos };
};

const decodeRkNumber = (rk) => {
  const isInt = Boolean(rk & 0x02);
  const div100 = Boolean(rk & 0x01);
  let num;
  if (isInt) {
    num = rk >> 2;
  } else {
    const b = Buffer.alloc(8);
    b.writeInt32LE(rk & ~0x03, 4);
    num = b.readDoubleLE(0);
  }
  return div100 ? num / 100 : num;
};

const extractLegacyXls = async (cfb) => {
  const entry = CFB.find(cfb, 'Workbook') || CFB.find(cfb, 'Book');
  if (!entry?.content) return { pages: [], pageCount: 0, truncated: false };
  const buf = Buffer.from(entry.content);

  // Merge CONTINUE records cleanly per top-level BIFF record for SST parsing
  const records = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const opcode = buf.readUInt16LE(off);
    const len = buf.readUInt16LE(off + 2);
    const bodyStart = off + 4;
    const bodyEnd = Math.min(buf.length, bodyStart + len);
    const data = buf.subarray(bodyStart, bodyEnd);
    if (opcode === 0x003c && records.length > 0 && records[records.length - 1].opcode === 0x00fc) {
      records[records.length - 1].chunks.push(data);
    } else {
      records.push({ opcode, chunks: [data] });
    }
    if (bodyEnd <= off) break;
    off = bodyEnd;
  }

  const sst = [];
  const sheetNames = [];
  const rowsBySheet = [];
  let activeRowMap = null;

  const ensureCell = (row, val) => {
    if (!activeRowMap || val === '' || val === null || val === undefined) return;
    if (!activeRowMap.has(row)) activeRowMap.set(row, []);
    activeRowMap.get(row).push(String(val));
  };

  for (const rec of records) {
    const data = rec.chunks.length === 1 ? rec.chunks[0] : Buffer.concat(rec.chunks);
    if (rec.opcode === 0x00fc && data.length >= 8) {
      // SST
      const totalUnique = data.readUInt32LE(4);
      let pos = 8;
      for (let i = 0; i < totalUnique && pos < data.length; i++) {
        const parsed = readBiffString(data, pos, true);
        if (!parsed) break;
        sst.push(parsed.text);
        pos = parsed.nextPos;
      }
    } else if (rec.opcode === 0x0085 && data.length >= 8) {
      const parsed = readBiffString(data, 6, false);
      if (parsed?.text) sheetNames.push(parsed.text);
    } else if (rec.opcode === 0x0809 && data.length >= 4) {
      const substreamType = data.readUInt16LE(2);
      if (substreamType === 0x0010) {
        activeRowMap = new Map();
        rowsBySheet.push(activeRowMap);
      }
    } else if (rec.opcode === 0x00fd && data.length >= 10) {
      const row = data.readUInt16LE(0);
      const sstIdx = data.readUInt32LE(6);
      if (sstIdx < sst.length) ensureCell(row, sst[sstIdx]);
    } else if ((rec.opcode === 0x0204 || rec.opcode === 0x00d6) && data.length >= 8) {
      const row = data.readUInt16LE(0);
      const parsed = readBiffString(data, 6, true);
      if (parsed?.text) ensureCell(row, parsed.text);
    } else if (rec.opcode === 0x0203 && data.length >= 14) {
      ensureCell(data.readUInt16LE(0), data.readDoubleLE(6));
    } else if (rec.opcode === 0x027e && data.length >= 10) {
      ensureCell(data.readUInt16LE(0), decodeRkNumber(data.readInt32LE(6)));
    } else if (rec.opcode === 0x00bd && data.length >= 10) {
      const row = data.readUInt16LE(0);
      for (let p = 4; p + 6 <= data.length - 2; p += 6) {
        ensureCell(row, decodeRkNumber(data.readInt32LE(p + 2)));
      }
    }
  }

  const sections = rowsBySheet
    .map((rowMap, idx) => {
      const rows = [...rowMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, cells]) => cells.join(' | '))
        .filter(Boolean);
      if (!rows.length) return '';
      return `[Sheet: ${sheetNames[idx] || `Sheet ${idx + 1}`}]\n${rows.join('\n')}`;
    })
    .filter(Boolean);

  if (sections.length === 0 && sst.length > 0) sections.push(sst.join('\n'));
  const pages = paginateSections(sections);
  if (pages.length > 0) return { pages, pageCount: pages.length, truncated: false };

  const fallback = extractBinaryReadableRuns(buf);
  const fallbackPages = paginateText(fallback);
  return { pages: fallbackPages, pageCount: fallbackPages.length || 1, truncated: false };
};

const extractRtf = (buffer) => {
  const raw = buffer.toString('latin1');
  const skipDestinations = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', '*']);
  let out = '';
  let stack = [{ skip: false }];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '{') {
      stack.push({ skip: stack[stack.length - 1].skip });
      i++;
    } else if (ch === '}') {
      if (stack.length > 1) stack.pop();
      i++;
    } else if (ch === '\\') {
      i++;
      if (i >= raw.length) break;
      const next = raw[i];
      if (next === '\\' || next === '{' || next === '}') {
        if (!stack[stack.length - 1].skip) out += next;
        i++;
      } else if (next === "'") {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex) && !stack[stack.length - 1].skip) {
          out += String.fromCharCode(parseInt(hex, 16));
        }
        i += 3;
      } else if (next === '*') {
        stack[stack.length - 1].skip = true;
        i++;
      } else {
        const m = raw.slice(i).match(/^([a-zA-Z]+)(-?\d+)? ?/);
        if (m) {
          const word = m[1];
          const arg = m[2];
          i += m[0].length;
          if (skipDestinations.has(word)) stack[stack.length - 1].skip = true;
          else if (!stack[stack.length - 1].skip) {
            if (word === 'par' || word === 'line' || word === 'row') out += '\n';
            else if (word === 'tab' || word === 'cell') out += ' ';
            else if (word === 'u' && arg) out += String.fromCodePoint(Number(arg) < 0 ? Number(arg) + 65536 : Number(arg));
          }
        } else {
          i++;
        }
      }
    } else if (ch !== '\r' && ch !== '\n') {
      if (!stack[stack.length - 1].skip) out += ch;
      i++;
    } else {
      i++;
    }
  }
  const pages = paginateText(out);
  return { pages, pageCount: pages.length || 1, truncated: false };
};

const extractHtmlOrXml = (buffer, isHtml) => {
  let s = buffer.toString('utf8');
  if (isHtml) {
    s = s
      .replace(/<(script|style|noscript|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])[^>]*>/gi, '\n')
      .replace(/<\/(td|th)>/gi, ' | ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/ *\| *\n/g, '\n');
    const pages = paginateText(cleanText(decodeXmlEntities(s)));
    return { pages, pageCount: pages.length || 1, truncated: false };
  }
  // Generic XML: preserve spaces between elements so attributes/tags don't merge words
  const xmlText = cleanText(decodeXmlEntities(s.replace(/<[^>]+>/g, ' ')));
  const pages = paginateText(xmlText);
  return { pages, pageCount: pages.length || 1, truncated: false };
};

const extractPlainText = (buffer) => {
  let str;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) str = buffer.subarray(2).toString('utf16le');
  else if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    str = swapped.toString('utf16le');
  } else {
    str = buffer.toString('utf8').replace(/^\uFEFF/, '');
  }
  const pages = paginateText(str);
  return { pages, pageCount: pages.length || 1, truncated: false };
};

const extractGenericZip = async (zip, { ocrImages, maxOcrPages }) => {
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
  const sections = [];
  const imageItems = [];

  for (const name of names) {
    if (RASTER_EXT_RE.test(name) && imageItems.length < maxOcrPages) {
      const buf = await zip.file(name).async('nodebuffer');
      if (buf.length > 0) imageItems.push({ page: imageItems.length + 1, name, buffer: buf });
    } else if (/\.(txt|md|csv|json|html?|xml)$/i.test(name)) {
      const buf = await zip.file(name).async('nodebuffer');
      const text = name.endsWith('html') || name.endsWith('htm') || name.endsWith('xml')
        ? stripXmlToReadableText(buf.toString('utf8'))
        : cleanText(buf.toString('utf8'));
      if (text) sections.push(`[${name}]\n${text}`);
    }
  }

  let pages = paginateSections(sections);
  let truncated = false;
  if (imageItems.length > 0) {
    const { pagesByNumber } = await ocrImages(imageItems);
    const ocrPages = imageItems.map((it) => pagesByNumber.get(it.page) || '').filter(Boolean);
    pages = [...pages, ...ocrPages];
    truncated = imageItems.length >= maxOcrPages;
  }

  return { pages, pageCount: pages.length || 1, truncated };
};

/**
 * Extracts paginated text (running Vision/Tesseract OCR when needed) for all non-PDF files.
 */
export const extractNonPdfDocument = async (buffer, detected, { ocrImages, maxOcrPages = 40 }) => {
  const { kind, zip, cfb } = detected;

  switch (kind) {
    case 'image':
    case 'svg': {
      const { pagesByNumber } = await ocrImages([{ page: 1, buffer }]);
      const text = cleanText(pagesByNumber.get(1) || '');
      return { pages: text ? [text] : [], pageCount: 1, truncated: false, docType: kind };
    }
    case 'docx':
      return { ...(await extractDocx(zip, buffer, { ocrImages, maxOcrPages })), docType: 'docx' };
    case 'pptx':
      return { ...(await extractPptx(zip, { ocrImages, maxOcrPages })), docType: 'pptx' };
    case 'xlsx':
      return { ...(await extractXlsx(zip, { ocrImages, maxOcrPages })), docType: 'xlsx' };
    case 'opendocument':
      return { ...(await extractOpenDocument(zip, { ocrImages, maxOcrPages })), docType: 'opendocument' };
    case 'zip':
      return { ...(await extractGenericZip(zip, { ocrImages, maxOcrPages })), docType: 'zip' };
    case 'doc':
      return { ...(await extractLegacyDoc(buffer, cfb)), docType: 'doc' };
    case 'ppt':
      return { ...(await extractLegacyPpt(cfb, { ocrImages, maxOcrPages })), docType: 'ppt' };
    case 'xls':
      return { ...(await extractLegacyXls(cfb)), docType: 'xls' };
    case 'ole2': {
      const text = extractBinaryReadableRuns(buffer);
      const pages = paginateText(text);
      return { pages, pageCount: pages.length || 1, truncated: false, docType: 'ole2' };
    }
    case 'rtf':
      return { ...extractRtf(buffer), docType: 'rtf' };
    case 'html':
      return { ...extractHtmlOrXml(buffer, true), docType: 'html' };
    case 'xml':
      return { ...extractHtmlOrXml(buffer, false), docType: 'xml' };
    case 'text':
      return { ...extractPlainText(buffer), docType: 'text' };
    default:
      return { pages: [], pageCount: 0, truncated: false, docType: 'unknown' };
  }
};
