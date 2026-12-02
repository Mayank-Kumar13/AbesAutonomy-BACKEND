import { body, query, param } from 'express-validator';
import { RESOURCE_TYPES, BRANCHES } from '../models/Note.js';

const validateOptionalBranchField = (value) => {
  if (value === undefined || value === null || value === '') return true;
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      const maybeArray = JSON.parse(parsed);
      if (Array.isArray(maybeArray)) parsed = maybeArray;
    } catch {
      // plain branch string
    }
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) {
    throw new Error('Branch cannot be empty');
  }
  for (const item of items) {
    if (typeof item !== 'string' || !BRANCHES.includes(item.trim().toLowerCase())) {
      throw new Error('Invalid branch');
    }
  }
  return true;
};

export const createNoteValidation = [
  body('title')
    .trim()
    .notEmpty().withMessage('Title is required')
    .isLength({ max: 200 }).withMessage('Title cannot exceed 200 characters'),
  body('subjectId')
    .optional({ values: 'null' })
    .isMongoId().withMessage('Invalid subject ID'),
  body('subject')
    .custom((val, { req }) => {
      if (req.body.subjectId) return true;
      if (typeof val === 'string' && val.trim().length > 0) return true;
      throw new Error('Subject or subjectId is required');
    }),
  body('branch')
    .optional({ values: 'null' })
    .custom(validateOptionalBranchField),
  body('year')
    .isInt({ min: 1, max: 4 }).withMessage('Year must be between 1 and 4'),
  body('resourceType')
    .trim()
    .notEmpty().withMessage('Resource type is required')
    .isIn(RESOURCE_TYPES).withMessage('Invalid resource type'),
  body('pdfUrl')
    .trim()
    .notEmpty().withMessage('PDF URL is required')
    .isURL().withMessage('Invalid PDF URL'),
  body('description')
    .optional()
    .trim()
    .isLength({ max: 1000 }).withMessage('Description cannot exceed 1000 characters'),
  body('semester')
    .optional()
    .isInt({ min: 1, max: 8 }).withMessage('Semester must be between 1 and 8'),
  body('unit')
    .optional()
    .isInt({ min: 1, max: 10 }).withMessage('Unit must be between 1 and 10'),
  body('tags')
    .optional()
    .isArray().withMessage('Tags must be an array'),
  body('tags.*')
    .optional()
    .isString().withMessage('Each tag must be a string')
    .trim(),
  body('sessionYear')
    .optional({ values: 'null' })
    .isString().withMessage('Session year must be a string')
    .trim()
    .isLength({ max: 32 }).withMessage('Session year cannot exceed 32 characters'),
  body('displayOrder')
    .optional({ values: 'null' })
    .isInt({ min: 0 }).withMessage('Display order must be a non-negative integer'),
];

export const updateNoteValidation = [
  param('id')
    .isMongoId().withMessage('Invalid note ID'),
  body('title')
    .optional()
    .trim()
    .isLength({ max: 200 }).withMessage('Title cannot exceed 200 characters'),
  body('subjectId')
    .optional({ values: 'null' })
    .isMongoId().withMessage('Invalid subject ID'),
  body('subject')
    .optional()
    .trim(),
  body('branch')
    .optional({ values: 'null' })
    .custom(validateOptionalBranchField),
  body('year')
    .optional()
    .isInt({ min: 1, max: 4 }).withMessage('Year must be between 1 and 4'),
  body('resourceType')
    .optional()
    .trim()
    .isIn(RESOURCE_TYPES).withMessage('Invalid resource type'),
  body('pdfUrl')
    .optional()
    .trim()
    .isURL().withMessage('Invalid PDF URL'),
  body('description')
    .optional()
    .trim()
    .isLength({ max: 1000 }).withMessage('Description cannot exceed 1000 characters'),
  body('semester')
    .optional()
    .isInt({ min: 1, max: 8 }).withMessage('Semester must be between 1 and 8'),
  body('unit')
    .optional()
    .isInt({ min: 1, max: 10 }).withMessage('Unit must be between 1 and 10'),
  body('tags')
    .optional()
    .isArray().withMessage('Tags must be an array'),
  body('sessionYear')
    .optional({ values: 'null' })
    .isString().withMessage('Session year must be a string')
    .trim()
    .isLength({ max: 32 }).withMessage('Session year cannot exceed 32 characters'),
  body('displayOrder')
    .optional({ values: 'null' })
    .isInt({ min: 0 }).withMessage('Display order must be a non-negative integer'),
];

export const reorderNotesValidation = [
  body('noteIds')
    .isArray({ min: 1, max: 500 }).withMessage('noteIds must be a non-empty array of note IDs')
    .custom((ids) => {
      if (new Set(ids).size !== ids.length) {
        throw new Error('noteIds must not contain duplicates');
      }
      return true;
    }),
  body('noteIds.*')
    .isMongoId().withMessage('Each note ID must be a valid Mongo ID'),
  body('subject')
    .optional()
    .isString().withMessage('Subject must be a string')
    .trim(),
];

export const listNotesValidation = [
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 1000 }).withMessage('Limit must be between 1 and 1000'),
  query('branch')
    .optional()
    .isIn(BRANCHES).withMessage('Invalid branch'),
  query('year')
    .optional()
    .isInt({ min: 1, max: 4 }).withMessage('Year must be between 1 and 4'),
  query('resourceType')
    .optional()
    .isIn(RESOURCE_TYPES).withMessage('Invalid resource type'),
  query('subject')
    .optional()
    .trim(),
  query('unit')
    .optional()
    .isInt({ min: 1, max: 10 }).withMessage('Unit must be between 1 and 10'),
  query('sessionYear')
    .optional()
    .trim()
    .isLength({ max: 32 }).withMessage('Session year cannot exceed 32 characters'),
];

export const searchNotesValidation = [
  query('q')
    .trim()
    .notEmpty().withMessage('Search query is required')
    .isLength({ min: 2 }).withMessage('Search query must be at least 2 characters'),
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 }).withMessage('Limit must be between 1 and 100'),
];

export const noteIdValidation = [
  param('id')
    .isMongoId().withMessage('Invalid note ID'),
];
