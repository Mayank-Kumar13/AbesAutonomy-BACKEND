import test from 'node:test';
import assert from 'node:assert';
import mongoose from 'mongoose';

import Subject from '../models/Subject.js';
import Note from '../models/Note.js';
import AdminActivity from '../models/AdminActivity.js';
import {
  buildSubjectOptionsList,
  resolveSubjectMappingForNote,
  syncNotesWithSubjectMapping,
  SubjectMappingError,
} from '../services/subjectMappingService.js';
import { getFilteredNotes, getDistinctSubjects } from '../services/noteService.js';
import { registerExistingPdf } from '../controllers/uploadController.js';
import { createNoteValidation } from '../validators/noteValidator.js';
import { validationResult } from 'express-validator';

const makeSubjectChain = (rows) => ({
  sort: () => ({ lean: async () => rows }),
  select: () => ({ lean: async () => rows }),
  lean: async () => rows,
});

test('Subject-to-Branch Mapping & Deduplication', async (suite) => {
  await suite.test('buildSubjectOptionsList filters by year, deduplicates verified shared subjects, and separates same-name different-code subjects', () => {
    const idOs1 = new mongoose.Types.ObjectId();
    const idOs2 = new mongoose.Types.ObjectId();
    const idDeEce = new mongoose.Types.ObjectId();
    const idDeMe = new mongoose.Types.ObjectId();
    const idYear1 = new mongoose.Types.ObjectId();
    const idInactive = new mongoose.Types.ObjectId();

    const sampleDocs = [
      // Year 2 shared subject spread across two rows with the same verified code BCS401
      { _id: idOs1, name: 'Operating Systems', code: 'BCS401', year: 2, group: ['cse', 'it'], isActive: true, displayOrder: 1 },
      { _id: idOs2, name: 'Operating Systems', code: ' bcs401 ', year: 2, group: ['aiml', 'ds'], isActive: true, displayOrder: 1 },
      // Year 2 subjects with the SAME name but DIFFERENT subject codes -> must stay distinct!
      { _id: idDeEce, name: 'Digital Electronics', code: 'BEC302', year: 2, group: ['ece', 'elce'], isActive: true, displayOrder: 2 },
      { _id: idDeMe, name: 'Digital Electronics', code: 'BME305', year: 2, group: ['me'], isActive: true, displayOrder: 3 },
      // Year 1 subject (should be excluded when filtering Year 2)
      { _id: idYear1, name: 'Engineering Maths', code: 'BAS103', year: 1, group: ['common'], isActive: true, displayOrder: 1 },
      // Inactive Year 2 subject (should be excluded)
      { _id: idInactive, name: 'Deprecated Subject', code: 'BXX400', year: 2, group: ['cse'], isActive: false, displayOrder: 9 },
    ];

    const y2Options = buildSubjectOptionsList(sampleDocs, 2);
    assert.strictEqual(y2Options.length, 3);

    const osOption = y2Options.find((o) => o.code === 'BCS401');
    assert.ok(osOption, 'Expected merged OS option');
    assert.deepStrictEqual(osOption.branches, ['cse', 'it', 'aiml', 'ds']);
    assert.strictEqual(osOption.hasNameCollision, false);

    const deOptions = y2Options.filter((o) => o.name === 'Digital Electronics');
    assert.strictEqual(deOptions.length, 2, 'Distinct coded subjects with identical name must stay separate');
    assert.strictEqual(deOptions[0].hasNameCollision, true);
    assert.strictEqual(deOptions[1].hasNameCollision, true);
    assert.deepStrictEqual(deOptions[0].branches, ['ece', 'elce']);
    assert.deepStrictEqual(deOptions[1].branches, ['me']);

    const y1Options = buildSubjectOptionsList(sampleDocs, 1);
    assert.strictEqual(y1Options.length, 1);
    assert.strictEqual(y1Options[0].name, 'Engineering Maths');
    assert.strictEqual(y1Options[0].isCommon, true);
  });

  await suite.test('identical names with NO verified subject codes stay separate to avoid unintended cross-branch sharing', () => {
    const idA = new mongoose.Types.ObjectId();
    const idB = new mongoose.Types.ObjectId();
    const docs = [
      { _id: idA, name: 'Signals & Systems', code: '', year: 2, group: ['ece'], isActive: true },
      { _id: idB, name: 'Signals & Systems', code: '', year: 2, group: ['me'], isActive: true },
    ];
    const options = buildSubjectOptionsList(docs, 2);
    assert.strictEqual(options.length, 2);
    assert.strictEqual(options[0].hasNameCollision, true);
    assert.deepStrictEqual(options[0].branches, ['ece']);
    assert.deepStrictEqual(options[1].branches, ['me']);
  });

  await suite.test('resolveSubjectMappingForNote resolves branches automatically and rejects year mismatch', async () => {
    const osId = new mongoose.Types.ObjectId();
    const y1Id = new mongoose.Types.ObjectId();
    const origFindById = Subject.findById;
    const origFind = Subject.find;

    Subject.findById = (id) => ({
      lean: async () => {
        if (String(id) === String(osId)) {
          return { _id: osId, name: 'Operating Systems', code: 'BCS401', year: 2, group: ['cse', 'aiml', 'ds', 'it'], isActive: true };
        }
        if (String(id) === String(y1Id)) {
          return { _id: y1Id, name: 'Physics', code: 'BAS101', year: 1, group: ['common'], isActive: true };
        }
        return null;
      },
    });
    Subject.find = () => makeSubjectChain([
      { _id: osId, name: 'Operating Systems', code: 'BCS401', year: 2, group: ['cse', 'aiml', 'ds', 'it'], isActive: true },
    ]);

    try {
      const resolved = await resolveSubjectMappingForNote({
        subjectId: String(osId),
        year: 2,
        branch: ['me'], // Spoofed manual override must be ignored!
      });

      assert.strictEqual(String(resolved.subjectId), String(osId));
      assert.strictEqual(resolved.subjectCode, 'BCS401');
      assert.strictEqual(resolved.subject, 'OPERATING SYSTEMS');
      assert.strictEqual(resolved.year, 2);
      assert.deepStrictEqual(resolved.branch, ['cse', 'aiml', 'ds', 'it']);

      await assert.rejects(
        () => resolveSubjectMappingForNote({ subjectId: String(y1Id), year: 2 }),
        (err) => err instanceof SubjectMappingError && err.status === 400
      );
    } finally {
      Subject.findById = origFindById;
      Subject.find = origFind;
    }
  });

  await suite.test('registerExistingPdf stores trimmed sessionYear for pyq and clears it for non-pyq', async () => {
    const osId = new mongoose.Types.ObjectId();
    const origFindById = Subject.findById;
    const origFind = Subject.find;
    const origNoteFindOne = Note.findOne;
    const origNoteCreate = Note.create;
    const origActivitySave = AdminActivity.prototype.save;
    const createdDocs = [];

    Subject.findById = () => ({
      lean: async () => ({
        _id: osId,
        name: 'DSA',
        code: 'BCS201',
        year: 1,
        group: ['common'],
        isActive: true,
      }),
    });
    Subject.find = () => makeSubjectChain([
      { _id: osId, name: 'DSA', code: 'BCS201', year: 1, group: ['common'], isActive: true },
    ]);
    Note.findOne = () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) });
    Note.create = async (data) => {
      const saved = { _id: new mongoose.Types.ObjectId(), ...data };
      createdDocs.push(saved);
      return saved;
    };
    AdminActivity.prototype.save = async function stub() { return this; };

    const makeRes = () => ({
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    });

    try {
      await registerExistingPdf(
        {
          user: { _id: new mongoose.Types.ObjectId(), role: 'admin', name: 'Admin', email: 'a@abes.in' },
          body: {
            title: 'Mid-Terms PYQ',
            year: 1,
            subjectId: String(osId),
            resourceType: 'pyq',
            sessionYear: ' 2025-26 ',
            pdfUrl: 'https://ik.imagekit.io/demo/dsa_pyq.pdf',
          },
        },
        makeRes(),
        (err) => assert.fail(`Unexpected error: ${err}`)
      );

      await registerExistingPdf(
        {
          user: { _id: new mongoose.Types.ObjectId(), role: 'admin', name: 'Admin', email: 'a@abes.in' },
          body: {
            title: 'DSA Theory',
            year: 1,
            subjectId: String(osId),
            resourceType: 'theory',
            sessionYear: '2025-26',
            pdfUrl: 'https://ik.imagekit.io/demo/dsa_theory.pdf',
          },
        },
        makeRes(),
        (err) => assert.fail(`Unexpected error: ${err}`)
      );

      assert.strictEqual(createdDocs[0].sessionYear, '2025-26');
      assert.strictEqual(createdDocs[1].sessionYear, '');
    } finally {
      Subject.findById = origFindById;
      Subject.find = origFind;
      Note.findOne = origNoteFindOne;
      Note.create = origNoteCreate;
      AdminActivity.prototype.save = origActivitySave;
    }
  });

  await suite.test('registerExistingPdf creates ONE canonical Note record without mandatory branch input', async () => {
    const osId = new mongoose.Types.ObjectId();
    const noteId = new mongoose.Types.ObjectId();

    const origFindById = Subject.findById;
    const origFind = Subject.find;
    const origNoteFindOne = Note.findOne;
    const origNoteCreate = Note.create;
    const origActivitySave = AdminActivity.prototype.save;

    const createdDocs = [];

    Subject.findById = () => ({
      lean: async () => ({
        _id: osId,
        name: 'Operating Systems',
        code: 'BCS401',
        year: 2,
        group: ['cse', 'aiml', 'ds', 'it'],
        isActive: true,
      }),
    });
    Subject.find = () => makeSubjectChain([
      { _id: osId, name: 'Operating Systems', code: 'BCS401', year: 2, group: ['cse', 'aiml', 'ds', 'it'], isActive: true },
    ]);
    Note.findOne = () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) });
    Note.create = async (data) => {
      const saved = { _id: noteId, ...data };
      createdDocs.push(saved);
      return saved;
    };
    AdminActivity.prototype.save = async function stub() { return this; };

    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };

    try {
      await registerExistingPdf(
        {
          user: { _id: new mongoose.Types.ObjectId(), role: 'admin', name: 'Admin', email: 'a@abes.in' },
          body: {
            title: 'OS Module 1',
            year: 2,
            subjectId: String(osId),
            resourceType: 'theory',
            description: 'Shared syllabus resource',
            pdfUrl: 'https://ik.imagekit.io/demo/os_mod1.pdf',
          },
        },
        res,
        (err) => assert.fail(`Unexpected error: ${err}`)
      );

      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(createdDocs.length, 1, 'Must create only ONE primary database record');
      assert.strictEqual(String(createdDocs[0].subjectId), String(osId));
      assert.deepStrictEqual(createdDocs[0].branch, ['cse', 'aiml', 'ds', 'it']);
      assert.strictEqual(createdDocs[0].subjectCode, 'BCS401');
    } finally {
      Subject.findById = origFindById;
      Subject.find = origFind;
      Note.findOne = origNoteFindOne;
      Note.create = origNoteCreate;
      AdminActivity.prototype.save = origActivitySave;
    }
  });

  await suite.test('noteValidator accepts canonical create payload without branch', async () => {
    const req = {
      body: {
        title: 'OS Exam QA',
        year: 2,
        subjectId: new mongoose.Types.ObjectId().toString(),
        resourceType: 'theory',
        pdfUrl: 'https://ik.imagekit.io/demo/os.pdf',
      },
    };
    for (const validator of createNoteValidation) {
      await validator.run(req);
    }
    const result = validationResult(req);
    assert.strictEqual(result.isEmpty(), true, `Expected validation pass, got: ${JSON.stringify(result.array())}`);
  });

  await suite.test('getFilteredNotes and getDistinctSubjects enforce branch curriculum isolation via subjectId + legacy fallback', async () => {
    const sharedOsId = new mongoose.Types.ObjectId();
    const noteId = new mongoose.Types.ObjectId();

    const origSubjectFind = Subject.find;
    const origNoteAggregate = Note.aggregate;
    const origNoteCount = Note.countDocuments;
    const origNotePopulate = Note.populate;

    const capturedFilters = [];

    Subject.find = (q) => {
      const requested = q?.group?.$in || [];
      // Only cse/aiml/ds/it study sharedOsId; me does not
      const matched = ['cse', 'aiml', 'ds', 'it'].some((b) => requested.includes(b))
        ? [{ _id: sharedOsId, year: 2, code: 'BCS401', name: 'Operating Systems', description: 'OS' }]
        : [];
      return makeSubjectChain(matched);
    };

    Note.aggregate = async (pipeline) => {
      const matchStage = pipeline.find((s) => s.$match)?.$match;
      capturedFilters.push(matchStage);
      if (pipeline.some((s) => s.$group)) {
        const subjectIdsInMatch = matchStage?.$or?.[0]?.subjectId?.$in || [];
        return subjectIdsInMatch.length > 0
          ? [{ _id: { subjectId: sharedOsId, subject: 'OPERATING SYSTEMS', subjectCode: 'BCS401' }, count: 1 }]
          : [];
      }
      return [{ _id: noteId, subjectId: sharedOsId, title: 'OS Notes', resourceType: 'theory', pdfUrl: 'https://ik.imagekit.io/raw.pdf' }];
    };
    Note.countDocuments = async () => 1;
    Note.populate = async (docs) => docs;

    try {
      const itSubjects = await getDistinctSubjects({ year: '2', branch: 'it', resourceType: 'theory' });
      assert.strictEqual(itSubjects.length, 1);
      assert.strictEqual(itSubjects[0].subject, 'OPERATING SYSTEMS');

      const meSubjects = await getDistinctSubjects({ year: '2', branch: 'me', resourceType: 'theory' });
      assert.strictEqual(meSubjects.length, 0, 'Mechanical must NOT see CSE/IT shared OS subject');

      const itNotes = await getFilteredNotes({ year: '2', branch: 'it', subject: 'OPERATING SYSTEMS', sort: 'unit' });
      assert.strictEqual(itNotes.notes[0].pdfUrl, `/api/notes/${noteId}/pdf`);

      const meFilter = capturedFilters.find((f) => f?.$or?.[1]?.branch?.$in?.includes('me'));
      assert.deepStrictEqual(meFilter.$or[0].subjectId.$in, []);
      assert.deepStrictEqual(meFilter.$or[1], { subjectId: null, branch: { $in: ['me', 'common'] } });
    } finally {
      Subject.find = origSubjectFind;
      Note.aggregate = origNoteAggregate;
      Note.countDocuments = origNoteCount;
      Note.populate = origNotePopulate;
    }
  });

  await suite.test('syncNotesWithSubjectMapping propagates updated branches to linked canonical notes', async () => {
    const osId = new mongoose.Types.ObjectId();
    const origSubjectFind = Subject.find;
    const origNoteUpdateMany = Note.updateMany;
    let capturedUpdate = null;

    Subject.find = () => makeSubjectChain([
      { _id: osId, name: 'Operating Systems', code: 'BCS401', year: 2, group: ['cse', 'it', 'aiml'] },
    ]);
    Note.updateMany = async (filter, update) => {
      capturedUpdate = { filter, update };
      return { modifiedCount: 2 };
    };

    try {
      await syncNotesWithSubjectMapping({
        _id: osId,
        name: 'Operating Systems',
        code: 'BCS401',
        year: 2,
        group: ['cse', 'it', 'aiml'],
      });
      assert.deepStrictEqual(capturedUpdate.update.$set.branch, ['cse', 'it', 'aiml']);
      assert.strictEqual(capturedUpdate.update.$set.subject, 'OPERATING SYSTEMS');
    } finally {
      Subject.find = origSubjectFind;
      Note.updateMany = origNoteUpdateMany;
    }
  });
});
