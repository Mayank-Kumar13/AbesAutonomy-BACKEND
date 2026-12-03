/**
 * Comprehensive verification of universal document extraction & real OCR:
 *   - Real local Tesseract OCR (`eng.traineddata`) when Gemini Vision is unavailable/429
 *   - Standalone raster images (PNG, JPEG) & SVG
 *   - Scanned image-only PDFs (end-to-end rendering + OCR)
 *   - Hybrid PDFs (typed Page 1 > 200 chars + image-only scanned Page 2)
 *   - Word .docx (split XML runs, tables, math) + scan-only .docx (embedded media OCR)
 *   - PowerPoint .pptx (slides + speaker notes + screenshot-only slide OCR)
 *   - Excel .xlsx, OpenDocument .odt, Legacy .ppt (OLE2), Legacy .xls (OLE2 BIFF8)
 *   - RTF, HTML, UTF-16LE plain text
 */

import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert';
import jwt from 'jsonwebtoken';
import JSZip from 'jszip';
import CFB from 'cfb';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/test';
process.env.JWT_SECRET = 'test-secret';
process.env.IMAGEKIT_PUBLIC_KEY = 'x';
process.env.IMAGEKIT_PRIVATE_KEY = 'x';
process.env.IMAGEKIT_URL_ENDPOINT = 'https://ik.test';
process.env.GEMINI_API_KEYS = 'gk1';
process.env.GROQ_API_KEYS = 'qk1';
process.env.AI_CONTEXT_CHARS = '4000';
process.env.AI_PER_MINUTE_LIMIT = '100';
process.env.AI_DAILY_LIMIT_PER_USER = '50';

const request = (await import('supertest')).default;
const { default: app } = await import('../app.js');
const { default: User } = await import('../models/User.js');
const { default: Note } = await import('../models/Note.js');
const { default: NoteText } = await import('../models/NoteText.js');
const { default: AIUsageLog } = await import('../models/AIUsageLog.js');
const { llm } = await import('../services/ai/aiClient.js');
const { __internals: pdfTextInternals } = await import('../services/ai/pdfTextService.js');

// ─── Binary fixture builders ─────────────────────────

const renderTextPng = (lines) => {
  const canvas = createCanvas(900, 320);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 34px sans-serif';
  lines.forEach((line, idx) => {
    ctx.fillText(line, 40, 80 + idx * 60);
  });
  return canvas.toBuffer('image/png');
};

const makeScannedImagePdf = async (lines) => {
  const pngBuf = renderTextPng(lines);
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(pngBuf);
  const page = doc.addPage([900, 320]);
  page.drawImage(img, { x: 0, y: 0, width: 900, height: 320 });
  return Buffer.from(await doc.save());
};

const makeHybridPdf = async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page1 = doc.addPage([595, 842]);
  page1.drawText(
    'ABES Engineering College Academic Notes Unit 1 Overview. ' +
      'This typed cover and introductory syllabus section contains more than two hundred characters of plain text metadata and lecture instructions for undergraduate computer science students.',
    { x: 40, y: 760, size: 12, font, maxWidth: 500, color: rgb(0, 0, 0) }
  );
  const pngBuf = renderTextPng(['QUANTUM TUNNELING EQUATION', 'TRANSMISSION COEFFICIENT RESULT']);
  const img = await doc.embedPng(pngBuf);
  const page2 = doc.addPage([900, 320]);
  page2.drawImage(img, { x: 0, y: 0, width: 900, height: 320 });
  return Buffer.from(await doc.save());
};

const makeDocx = async () => {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
      <w:body>
        <w:p><w:r><w:t>Unit 1: </w:t></w:r><w:r><w:t>Vir</w:t></w:r><w:r><w:t>tualization Architecture</w:t></w:r></w:p>
        <w:p><w:r><w:t>A hypervisor isolates virtual machines across shared cloud hardware.</w:t></w:r></w:p>
        <w:p><m:oMath><m:r><m:t>Efficiency = UsefulWork / TotalEnergy</m:t></m:r></m:oMath></w:p>
      </w:body>
    </w:document>`
  );
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
};

const makeScannedDocx = async () => {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body><w:p><w:drawing/></w:p></w:body>
    </w:document>`
  );
  zip.file('word/media/scan1.png', renderTextPng(['KERNEL SPACE PROTECTION', 'MICROKERNEL MESSAGE PASSING']));
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
};

const makePptx = async () => {
  const zip = new JSZip();
  zip.file('ppt/presentation.xml', '<p:presentation/>');
  zip.file(
    'ppt/slides/slide1.xml',
    '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Cloud Computing Intro &amp; Elastic Scaling</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
  );
  zip.file(
    'ppt/slides/slide2.xml',
    '<p:sld><p:cSld><p:spTree><p:pic/></p:spTree></p:cSld></p:sld>'
  );
  zip.file(
    'ppt/slides/_rels/slide2.xml.rels',
    `<Relationships>
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/slide2_img.png"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/>
    </Relationships>`
  );
  zip.file(
    'ppt/notesSlides/notesSlide2.xml',
    '<p:notes><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Important exam comparison slide.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>'
  );
  zip.file('ppt/media/slide2_img.png', renderTextPng(['MAPREDUCE SHUFFLE PHASE', 'HADOOP DISTRIBUTED STORAGE']));
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
};

const makeXlsx = async () => {
  const zip = new JSZip();
  zip.file(
    'xl/sharedStrings.xml',
    '<sst><si><t>SubjectCode</t></si><si><t>Credits</t></si><si><t>BCS401 Operating Systems</t></si></sst>'
  );
  zip.file(
    'xl/workbook.xml',
    '<workbook><sheets><sheet name="Curriculum" sheetId="1" r:id="rId1"/></sheets></workbook>'
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>4</v></c></row>
    </sheetData></worksheet>`
  );
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
};

const makeOdt = async () => {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.text');
  zip.file(
    'content.xml',
    '<office:document-content><office:body><office:text><text:h>Compiler Design Lexical Phase</text:h><text:p>Finite automata tokenize source streams into lexemes.</text:p></office:text></office:body></office:document-content>'
  );
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
};

const makeLegacyPpt = () => {
  const makeRec = (ver, inst, type, payload) => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt16LE((inst << 4) | (ver & 0x0f), 0);
    hdr.writeUInt16LE(type, 2);
    hdr.writeUInt32LE(payload.length, 4);
    return Buffer.concat([hdr, payload]);
  };
  const slideText1 = makeRec(0, 0, 0x0fa0, Buffer.from('Binary Tree Preorder Traversal\rRoot Left Right', 'utf16le'));
  const slideContainer = makeRec(0x0f, 0, 0x03ee, slideText1);
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, 'PowerPoint Document', slideContainer);
  return Buffer.from(CFB.write(cfb, { type: 'buffer' }));
};

const makeLegacyXls = () => {
  const biff = (opcode, payload) => {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16LE(opcode, 0);
    hdr.writeUInt16LE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  };
  // SST with 1 shared string "Dijkstra Shortest Path"
  const strBytes = Buffer.from('Dijkstra Shortest Path Algorithm', 'latin1');
  const sstHdr = Buffer.alloc(8);
  sstHdr.writeUInt32LE(1, 0);
  sstHdr.writeUInt32LE(1, 4);
  const strHdr = Buffer.alloc(3);
  strHdr.writeUInt16LE(strBytes.length, 0);
  strHdr.writeUInt8(0, 2); // compressed 8-bit
  const sst = biff(0x00fc, Buffer.concat([sstHdr, strHdr, strBytes]));

  const bofSheet = biff(0x0809, Buffer.from([0x00, 0x06, 0x10, 0x00]));
  const lbl = Buffer.alloc(10);
  lbl.writeUInt16LE(0, 0);
  lbl.writeUInt16LE(0, 2);
  lbl.writeUInt32LE(0, 6);
  const labelSst = biff(0x00fd, lbl);

  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, 'Workbook', Buffer.concat([sst, bofSheet, labelSst]));
  return Buffer.from(CFB.write(cfb, { type: 'buffer' }));
};

// ─── Test harness ────────────────────────────────────

const OID = {
  user: '65b000000000000000000001',
};

const token = jwt.sign({ id: OID.user, role: 'student' }, process.env.JWT_SECRET);
const docs = new Map();
const fakeNotes = new Map();
let noteTextStore;
let lastSystemPrompt = '';

const addFixture = (hexSuffix, title, buf, url = `https://cdn.test/${hexSuffix}`) => {
  const id = `65c000000000000000000${hexSuffix}`;
  docs.set(url, buf);
  fakeNotes.set(id, {
    _id: id,
    title,
    subject: 'CSE',
    resourceType: 'theory',
    isPublished: true,
    pdfUrl: url,
    supabasePath: '',
  });
  return id;
};

let ids;

before(async () => {
  ids = {
    png: addFixture('001', 'Syllabus Screenshot', renderTextPng(['DEADLOCK PREVENTION', 'BANKERS ALGORITHM SAFE STATE']), 'https://cdn.test/syllabus.png'),
    scannedPdf: addFixture('002', 'Scanned Handwritten Notes', await makeScannedImagePdf(['LAPLACE TRANSFORM LINEARITY', 'INTEGRAL CONVERGENCE']), 'https://cdn.test/scanned.pdf'),
    hybridPdf: addFixture('003', 'Hybrid Notes', await makeHybridPdf(), 'https://cdn.test/hybrid.pdf'),
    docx: addFixture('004', 'Word Notes', await makeDocx(), 'https://cdn.test/unit1.docx'),
    scannedDocx: addFixture('005', 'Scanned Word Doc', await makeScannedDocx(), 'https://cdn.test/scanned.docx'),
    pptx: addFixture('006', 'Lecture Slides', await makePptx(), 'https://cdn.test/slides.pptx'),
    xlsx: addFixture('007', 'Course Sheet', await makeXlsx(), 'https://cdn.test/sheet.xlsx'),
    odt: addFixture('008', 'OpenDoc Notes', await makeOdt(), 'https://cdn.test/notes.odt'),
    legacyPpt: addFixture('009', 'Legacy Slides', makeLegacyPpt(), 'https://cdn.test/old.ppt'),
    legacyXls: addFixture('010', 'Legacy Sheet', makeLegacyXls(), 'https://cdn.test/old.xls'),
    rtf: addFixture('011', 'Rich Text Notes', Buffer.from('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\par Bellman Ford Shortest Path\\par Dynamic Programming Relaxation\\par}', 'latin1'), 'https://cdn.test/notes.rtf'),
    html: addFixture('012', 'Web Notes', Buffer.from('<!doctype html><html><body><h1>DBMS Normalization</h1><p>Third Normal Form removes transitive dependency.</p></body></html>', 'utf8'), 'https://cdn.test/notes.html'),
    svg: addFixture('013', 'Vector Diagram', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200"><rect width="100%" height="100%" fill="white"/><text x="40" y="100" font-size="36" fill="black">TCP THREE WAY HANDSHAKE SYN ACK</text></svg>', 'utf8'), 'https://cdn.test/diagram.svg'),
    txtUtf16: addFixture('014', 'Plain Notes', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Semaphores coordinate concurrent critical sections.', 'utf16le')]), 'https://cdn.test/readme.txt'),
  };

  User.findById = async (id) =>
    String(id) === OID.user
      ? { _id: OID.user, email: 'prem@abes.ac.in', name: 'Prem', role: 'student', isPremium: true, premiumExpiryDate: new Date(Date.now() + 86_400_000), save: async () => {} }
      : null;

  Note.findById = async (id) => fakeNotes.get(String(id)) || null;
  NoteText.findOne = (q) => ({ lean: async () => noteTextStore.get(String(q.noteId)) || null });
  NoteText.findOneAndUpdate = async (q, doc) => {
    noteTextStore.set(String(q.noteId), doc);
    return doc;
  };
  AIUsageLog.create = async (doc) => doc;
  AIUsageLog.countDocuments = async () => 0;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (docs.has(u)) {
      return new Response(docs.get(u), { status: 200 });
    }
    if (u.includes('generativelanguage')) {
      const body = opts.body ? JSON.parse(opts.body) : {};
      // Vision OCR requests include inline_data; simulate quota exhaustion so real local Tesseract OCR executes!
      const isVisionCall = Boolean(body?.contents?.[0]?.parts?.some((p) => p?.inline_data));
      if (isVisionCall) {
        return new Response(JSON.stringify({ error: { message: 'Simulated quota exhaustion to verify Tesseract fallback' } }), { status: 429 });
      }
      lastSystemPrompt = body?.systemInstruction?.parts?.[0]?.text || '';
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Grounded answer from document (p. 1).' }] } }], usageMetadata: { totalTokenCount: 150 } }),
        { status: 200 }
      );
    }
    const groqBody = opts.body ? JSON.parse(opts.body) : {};
    lastSystemPrompt = groqBody?.messages?.find((m) => m.role === 'system')?.content || '';
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'Grounded answer from Groq.' } }], usage: { total_tokens: 99 } }),
      { status: 200 }
    );
  };
});

beforeEach(() => {
  noteTextStore = new Map();
  lastSystemPrompt = '';
  llm.reset();
  pdfTextInternals.lru.clear();
});

const askDoc = async (noteId, message) => {
  const statusRes = await request(app)
    .get(`/api/ai/pdf-chat/${noteId}/status`)
    .set('Authorization', `Bearer ${token}`);
  assert.strictEqual(statusRes.status, 200, `Expected status 200 for ${noteId}, got ${statusRes.status}: ${JSON.stringify(statusRes.body)}`);
  assert.strictEqual(statusRes.body.data.ready, true);

  const chatRes = await request(app)
    .post('/api/ai/pdf-chat')
    .set('Authorization', `Bearer ${token}`)
    .send({ noteId, message });
  assert.strictEqual(chatRes.status, 200, `Expected chat 200 for ${noteId}, got ${chatRes.status}: ${JSON.stringify(chatRes.body)}`);
  assert.ok(!chatRes.body.data.offTopic, `Expected document match for "${message}", got offTopic! System prompt:\n${lastSystemPrompt}`);
  return chatRes.body.data;
};

test('standalone PNG image is OCRd locally via Tesseract fallback and answered accurately', async () => {
  const data = await askDoc(ids.png, 'What does Bankers algorithm handle for deadlock?');
  assert.ok(/DEADLOCK|BANKER/i.test(lastSystemPrompt), `OCR prompt missing image text: ${lastSystemPrompt}`);
  assert.ok(data.reply.length > 0);
});

test('scanned image-only PDF renders with unified PDF.js and passes real Tesseract OCR', async () => {
  const data = await askDoc(ids.scannedPdf, 'What property of Laplace transform is shown?');
  assert.ok(/LAPLACE|LINEARITY|CONVERGENCE/i.test(lastSystemPrompt), `OCR prompt missing PDF scan text: ${lastSystemPrompt}`);
  assert.ok(data.reply.length > 0);
});

test('hybrid PDF (typed Page 1 + image-only Page 2) selectively OCRs Page 2 so both pages are searchable', async () => {
  await askDoc(ids.hybridPdf, 'What is the quantum tunneling transmission coefficient?');
  assert.ok(/QUANTUM|TUNNELING/i.test(lastSystemPrompt), `Missing Page 2 OCR text in prompt: ${lastSystemPrompt}`);
  assert.ok(/ABES Engineering College/i.test(lastSystemPrompt), 'Page 1 native text must also be preserved');
});

test('Word .docx joins split XML runs cleanly and reads equations', async () => {
  await askDoc(ids.docx, 'What is Virtualization Architecture and Efficiency?');
  assert.ok(lastSystemPrompt.includes('Virtualization Architecture'), `Split runs failed: ${lastSystemPrompt}`);
  assert.ok(lastSystemPrompt.includes('UsefulWork'), `Math text missing: ${lastSystemPrompt}`);
});

test('scan-only Word .docx falls back to OCR on embedded word/media images', async () => {
  await askDoc(ids.scannedDocx, 'How does microkernel message passing protect kernel space?');
  assert.ok(/MICROKERNEL|KERNEL/i.test(lastSystemPrompt), `Embedded docx OCR failed: ${lastSystemPrompt}`);
});

test('PowerPoint .pptx reads text slides, speaker notes, and runs OCR on image-only slides', async () => {
  await askDoc(ids.pptx, 'What happens during the MapReduce shuffle phase on slide 2?');
  assert.ok(/MAPREDUCE|SHUFFLE/i.test(lastSystemPrompt), `Slide 2 image OCR missing: ${lastSystemPrompt}`);
  assert.ok(lastSystemPrompt.includes('Speaker Notes: Important exam comparison'), 'Speaker notes missing');
});

test('Excel .xlsx, OpenDocument .odt, legacy .ppt & .xls, RTF, HTML, SVG OCR, and UTF-16LE TXT all work', async () => {
  await askDoc(ids.xlsx, 'Which Operating Systems subject code is listed?');
  assert.ok(lastSystemPrompt.includes('BCS401 Operating Systems'));

  await askDoc(ids.odt, 'What do finite automata tokenize in compiler lexical phase?');
  assert.ok(lastSystemPrompt.includes('Compiler Design Lexical Phase'));

  await askDoc(ids.legacyPpt, 'What is Binary Tree Preorder Traversal order?');
  assert.ok(lastSystemPrompt.includes('Binary Tree Preorder Traversal'));

  await askDoc(ids.legacyXls, 'Which shortest path algorithm is in the workbook?');
  assert.ok(lastSystemPrompt.includes('Dijkstra Shortest Path'));

  await askDoc(ids.rtf, 'How does Bellman Ford use dynamic programming?');
  assert.ok(lastSystemPrompt.includes('Bellman Ford Shortest Path'));

  await askDoc(ids.html, 'What does Third Normal Form remove in DBMS?');
  assert.ok(lastSystemPrompt.includes('transitive dependency'));

  await askDoc(ids.svg, 'Explain TCP three way handshake SYN ACK');
  assert.ok(/TCP|HANDSHAKE/i.test(lastSystemPrompt), `SVG OCR missing: ${lastSystemPrompt}`);

  await askDoc(ids.txtUtf16, 'What do semaphores coordinate?');
  assert.ok(lastSystemPrompt.includes('Semaphores coordinate concurrent critical sections'));
});
