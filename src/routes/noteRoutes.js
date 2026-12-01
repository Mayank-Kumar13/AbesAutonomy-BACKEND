import { Router } from 'express';
import {
  listNotes,
  searchNotesHandler,
  getNote,
  createNote,
  updateNote,
  reorderNotes,
  deleteNote,
  incrementViewCount,
  streamNotePdf,
  downloadNotePdf,
  checkNoteAccessStatus,
} from '../controllers/noteController.js';
import { requireAuth, requireAdminOrCoordinator, requireAdmin, optionalAuth } from '../middleware/auth.js';
import validate from '../middleware/validate.js';
import {
  createNoteValidation,
  updateNoteValidation,
  reorderNotesValidation,
  listNotesValidation,
  searchNotesValidation,
  noteIdValidation,
} from '../validators/noteValidator.js';
import { searchLimiter, viewCounterLimiter } from '../middleware/rateLimiter.js';

const router = Router();

// ─── Public routes ────────────────────────────────────
// Search must come BEFORE /:id to avoid route conflict
router.get('/search', searchLimiter, searchNotesValidation, validate, searchNotesHandler);
router.get('/', listNotesValidation, validate, listNotes);

// ─── Admin routes ─────────────────────────────────────
router.put('/reorder', requireAuth, requireAdmin, reorderNotesValidation, validate, reorderNotes);

router.get('/:id', noteIdValidation, validate, getNote);
router.get('/:id/access', optionalAuth, noteIdValidation, validate, checkNoteAccessStatus);
router.get('/:id/pdf', optionalAuth, noteIdValidation, validate, streamNotePdf);
router.get('/:id/download', optionalAuth, noteIdValidation, validate, downloadNotePdf);
router.post('/:id/view', viewCounterLimiter, noteIdValidation, validate, incrementViewCount);

router.post('/', requireAuth, requireAdminOrCoordinator, createNoteValidation, validate, createNote);
router.patch('/:id', requireAuth, requireAdminOrCoordinator, updateNoteValidation, validate, updateNote);
router.delete('/:id', requireAuth, requireAdmin, noteIdValidation, validate, deleteNote);

export default router;
