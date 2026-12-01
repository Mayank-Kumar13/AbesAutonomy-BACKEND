import test from 'node:test';
import assert from 'node:assert';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';

import Note from '../models/Note.js';
import AdminActivity from '../models/AdminActivity.js';
import { requireAdmin } from '../middleware/auth.js';
import validate from '../middleware/validate.js';
import { reorderNotesValidation } from '../validators/noteValidator.js';
import { reorderNotes } from '../controllers/noteController.js';
import { getFilteredNotes, getNextNoteDisplayOrder } from '../services/noteService.js';

function createReorderTestApp(mockUser) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (mockUser) req.user = mockUser;
    next();
  });
  app.put('/api/notes/reorder', requireAdmin, reorderNotesValidation, validate, reorderNotes);
  return app;
}

test('Note Reorder API & Sorting Service', async (suite) => {
  await suite.test('requireAdmin blocks students and coordinators but permits admin', async () => {
    const id1 = new mongoose.Types.ObjectId().toString();
    const id2 = new mongoose.Types.ObjectId().toString();

    for (const role of ['user', 'coordinator', null]) {
      const app = createReorderTestApp(role ? { _id: new mongoose.Types.ObjectId(), role, name: 'Test', email: 't@test.com' } : null);
      const res = await request(app)
        .put('/api/notes/reorder')
        .send({ noteIds: [id1, id2] });
      assert.strictEqual(res.status, 403, `Expected 403 for role=${role}`);
    }
  });

  await suite.test('validates noteIds array (empty, malformed, or duplicate IDs return 400)', async () => {
    const validId = new mongoose.Types.ObjectId().toString();
    const app = createReorderTestApp({
      _id: new mongoose.Types.ObjectId(),
      role: 'admin',
      name: 'Admin',
      email: 'admin@test.com',
    });

    const emptyRes = await request(app).put('/api/notes/reorder').send({ noteIds: [] });
    assert.strictEqual(emptyRes.status, 400);

    const invalidIdRes = await request(app).put('/api/notes/reorder').send({ noteIds: ['not-a-mongo-id'] });
    assert.strictEqual(invalidIdRes.status, 400);

    const dupRes = await request(app).put('/api/notes/reorder').send({ noteIds: [validId, validId] });
    assert.strictEqual(dupRes.status, 400);
  });

  await suite.test('reorderNotes persists sequential displayOrder indices via Note.bulkWrite', async () => {
    const idA = new mongoose.Types.ObjectId().toString();
    const idB = new mongoose.Types.ObjectId().toString();
    const idC = new mongoose.Types.ObjectId().toString();

    const origBulkWrite = Note.bulkWrite;
    const origActivitySave = AdminActivity.prototype.save;
    let capturedOps = null;

    Note.bulkWrite = async (ops) => {
      capturedOps = ops;
      return { modifiedCount: ops.length };
    };
    AdminActivity.prototype.save = async function saveStub() {
      return this;
    };

    try {
      const app = createReorderTestApp({
        _id: new mongoose.Types.ObjectId(),
        role: 'admin',
        name: 'Admin User',
        email: 'admin@abes.ac.in',
      });

      const res = await request(app)
        .put('/api/notes/reorder')
        .send({ noteIds: [idC, idA, idB], subject: 'OS' });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.data.count, 3);
      assert.deepStrictEqual(capturedOps, [
        { updateOne: { filter: { _id: idC }, update: { $set: { displayOrder: 0 } } } },
        { updateOne: { filter: { _id: idA }, update: { $set: { displayOrder: 1 } } } },
        { updateOne: { filter: { _id: idB }, update: { $set: { displayOrder: 2 } } } },
      ]);
    } finally {
      Note.bulkWrite = origBulkWrite;
      AdminActivity.prototype.save = origActivitySave;
    }
  });

  await suite.test('getFilteredNotes uses displayOrder-aware aggregation pipeline for unit and displayOrder sorts', async () => {
    const origAggregate = Note.aggregate;
    const origCount = Note.countDocuments;
    const origPopulate = Note.populate;

    const capturedPipelines = [];
    const noteId = new mongoose.Types.ObjectId();

    Note.aggregate = async (pipeline) => {
      capturedPipelines.push(pipeline);
      return [{ _id: noteId, title: 'OS Unit-1', resourceType: 'theory', pdfUrl: 'https://ik.imagekit.io/raw.pdf' }];
    };
    Note.countDocuments = async () => 1;
    Note.populate = async (docs) => docs;

    try {
      const unitResult = await getFilteredNotes({
        subject: 'OS',
        year: '2',
        branch: 'cse',
        resourceType: 'theory',
        sort: 'unit',
      });

      assert.strictEqual(unitResult.notes.length, 1);
      assert.strictEqual(unitResult.notes[0].pdfUrl, `/api/notes/${noteId}/pdf`);

      const unitSortStage = capturedPipelines[0].find((s) => s.$sort);
      assert.deepStrictEqual(unitSortStage.$sort, {
        unit: 1,
        _hasDisplayOrder: 1,
        _effectiveOrder: 1,
        createdAt: 1,
        _id: 1,
      });

      await getFilteredNotes({ subject: 'OS', sort: 'displayOrder' });
      const customSortStage = capturedPipelines[1].find((s) => s.$sort);
      assert.deepStrictEqual(customSortStage.$sort, {
        _hasDisplayOrder: 1,
        _effectiveOrder: 1,
        unit: 1,
        createdAt: 1,
        _id: 1,
      });
    } finally {
      Note.aggregate = origAggregate;
      Note.countDocuments = origCount;
      Note.populate = origPopulate;
    }
  });

  await suite.test('getNextNoteDisplayOrder appends after max existing displayOrder or returns null if unordered', async () => {
    const origFindOne = Note.findOne;
    let mockDoc = { displayOrder: 9 };

    Note.findOne = () => ({
      sort: () => ({
        select: () => ({
          lean: async () => mockDoc,
        }),
      }),
    });

    try {
      const nextIdx = await getNextNoteDisplayOrder({ subject: 'OS', year: 2, resourceType: 'theory' });
      assert.strictEqual(nextIdx, 10);

      mockDoc = null;
      const unorderedIdx = await getNextNoteDisplayOrder({ subject: 'MATHS', year: 1, resourceType: 'theory' });
      assert.strictEqual(unorderedIdx, null);
    } finally {
      Note.findOne = origFindOne;
    }
  });
});
