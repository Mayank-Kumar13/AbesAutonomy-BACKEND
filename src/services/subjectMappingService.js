import mongoose from 'mongoose';
import Subject from '../models/Subject.js';
import Note, { BRANCHES } from '../models/Note.js';

const BRANCH_SYNONYMS = {
  cse: 'cse',
  cs: 'cse',
  'computer science': 'cse',
  'computer science engineering': 'cse',
  'computer science and engineering': 'cse',
  it: 'it',
  'information technology': 'it',
  me: 'me',
  mechanical: 'me',
  'mechanical engineering': 'me',
  aids: 'aids',
  'ai&ds': 'aids',
  'ai & ds': 'aids',
  'cse (ai & ds)': 'aids',
  'cse (aids)': 'aids',
  ds: 'ds',
  'data science': 'ds',
  'cse (ds)': 'ds',
  'cse (data science)': 'ds',
  aiml: 'aiml',
  'ai&ml': 'aiml',
  'ai & ml': 'aiml',
  'cse (aiml)': 'aiml',
  'cse (ai & ml)': 'aiml',
  ece: 'ece',
  elce: 'elce',
  electrical: 'electrical',
  ee: 'electrical',
  'electrical engineering': 'electrical',
  electronics: 'electronics',
  common: 'common',
  all: 'common',
};

const VALID_BRANCH_SET = new Set(BRANCHES);

export class SubjectMappingError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'SubjectMappingError';
    this.status = status;
  }
}

export const normalizeSubjectCode = (code) => {
  if (!code || typeof code !== 'string') return '';
  return code.trim().toUpperCase().replace(/\s+/g, '');
};

export const normalizeBranchList = (rawBranches) => {
  const arr = Array.isArray(rawBranches) ? rawBranches : [rawBranches];
  const normalized = [];
  const seen = new Set();

  for (const item of arr) {
    if (!item || typeof item !== 'string') continue;
    const rawKey = item.trim().toLowerCase();
    if (!rawKey) continue;
    const canonical = BRANCH_SYNONYMS[rawKey] || rawKey;
    if (VALID_BRANCH_SET.has(canonical) && !seen.has(canonical)) {
      seen.add(canonical);
      normalized.push(canonical);
    }
  }

  return normalized;
};

/**
 * Deduplicate Subject records into upload dropdown options.
 * Genuinely shared subjects (single Subject with multiple branches in `group`, or
 * multiple rows sharing the same academic year + non-empty verified subject `code`)
 * are merged into one option. Subjects with identical names but different or missing
 * codes remain distinct to prevent cross-branch leakage.
 */
export const buildSubjectOptionsList = (subjectDocs = [], yearFilter = null) => {
  const numericYear =
    yearFilter !== undefined && yearFilter !== null && yearFilter !== ''
      ? parseInt(yearFilter, 10)
      : null;

  const activeDocs = subjectDocs.filter((doc) => {
    if (doc.isActive === false) return false;
    if (numericYear !== null && Number(doc.year) !== numericYear) return false;
    return true;
  });

  const groups = new Map();

  for (const doc of activeDocs) {
    const code = normalizeSubjectCode(doc.code);
    const key = code
      ? `${doc.year}::code::${code}`
      : `${doc.year}::id::${String(doc._id)}`;

    const branches = normalizeBranchList(doc.group || []);

    if (!groups.has(key)) {
      groups.set(key, {
        subjectId: String(doc._id),
        subjectIds: [String(doc._id)],
        name: String(doc.name || '').trim(),
        code,
        description: doc.description || '',
        year: Number(doc.year),
        displayOrder: Number.isFinite(doc.displayOrder) ? doc.displayOrder : 0,
        branchSet: new Set(branches),
      });
    } else {
      const existing = groups.get(key);
      existing.subjectIds.push(String(doc._id));
      for (const b of branches) {
        existing.branchSet.add(b);
      }
      if (!existing.description && doc.description) {
        existing.description = doc.description;
      }
      if (Number.isFinite(doc.displayOrder) && doc.displayOrder < existing.displayOrder) {
        existing.displayOrder = doc.displayOrder;
      }
    }
  }

  const rawOptions = Array.from(groups.values()).map((g) => {
    const branches = Array.from(g.branchSet);
    return {
      subjectId: g.subjectId,
      subjectIds: g.subjectIds,
      name: g.name,
      code: g.code,
      description: g.description,
      year: g.year,
      displayOrder: g.displayOrder,
      branches,
      isCommon: branches.includes('common'),
    };
  });

  // Track same-year identical names so UI can disambiguate non-identical subjects cleanly
  const nameCounts = new Map();
  for (const opt of rawOptions) {
    const key = `${opt.year}::${opt.name.trim().toUpperCase()}`;
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }

  return rawOptions
    .map((opt) => ({
      ...opt,
      hasNameCollision: (nameCounts.get(`${opt.year}::${opt.name.trim().toUpperCase()}`) || 0) > 1,
    }))
    .sort((a, b) => {
      if (a.year !== b.year) return a.year - b.year;
      if (a.displayOrder !== b.displayOrder) return a.displayOrder - b.displayOrder;
      return a.name.localeCompare(b.name);
    });
};

/**
 * Fetch deduplicated subject options for a given year (or all years when omitted).
 */
export const getDeduplicatedSubjectOptions = async (year = null) => {
  const filter = { isActive: { $ne: false } };
  if (year !== undefined && year !== null && year !== '') {
    const parsedYear = parseInt(year, 10);
    if (Number.isNaN(parsedYear) || parsedYear < 1 || parsedYear > 4) {
      throw new SubjectMappingError(400, 'Academic year must be between 1 and 4.');
    }
    filter.year = parsedYear;
  }

  const docs = await Subject.find(filter)
    .sort({ year: 1, displayOrder: 1, name: 1 })
    .lean();

  return buildSubjectOptionsList(docs, year);
};

const collectSiblingsAndBranches = async (canonicalDoc) => {
  const code = normalizeSubjectCode(canonicalDoc.code);
  let relatedDocs = [canonicalDoc];

  if (code) {
    const escapedCode = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const siblings = await Subject.find({
      year: canonicalDoc.year,
      code: new RegExp(`^\\s*${escapedCode}\\s*$`, 'i'),
      isActive: { $ne: false },
    }).lean();
    if (siblings.length > 0) {
      relatedDocs = siblings;
    }
  }

  const branchSet = new Set();
  const relatedIds = [];
  for (const doc of relatedDocs) {
    relatedIds.push(doc._id);
    for (const b of normalizeBranchList(doc.group || [])) {
      branchSet.add(b);
    }
  }

  return {
    code,
    relatedIds,
    branches: Array.from(branchSet),
  };
};

/**
 * Resolve canonical subject metadata and automatic branch list for uploads & note creation.
 * Supports:
 * 1) `subjectId` (recommended canonical flow; ignores any manual branch override)
 * 2) Unambiguous `{ year, subject }` lookup when `subjectId` and `branch` are omitted
 * 3) Explicit legacy `branch` payload when `subjectId` is omitted for backward compatibility
 */
export const resolveSubjectMappingForNote = async ({ subjectId, subject, year, branch } = {}) => {
  const hasExplicitYear = year !== undefined && year !== null && year !== '';
  const parsedYear = hasExplicitYear ? parseInt(year, 10) : NaN;

  if (hasExplicitYear && (Number.isNaN(parsedYear) || parsedYear < 1 || parsedYear > 4)) {
    throw new SubjectMappingError(400, 'Year must be between 1 and 4.');
  }

  // 1. Canonical Subject ID path
  if (subjectId !== undefined && subjectId !== null && String(subjectId).trim() !== '') {
    const cleanId = String(subjectId).trim();
    if (!mongoose.Types.ObjectId.isValid(cleanId)) {
      throw new SubjectMappingError(400, 'Invalid subject ID.');
    }

    const canonical = await Subject.findById(cleanId).lean();
    if (!canonical) {
      throw new SubjectMappingError(404, 'Selected subject was not found.');
    }
    if (canonical.isActive === false) {
      throw new SubjectMappingError(400, `Subject "${canonical.name}" is inactive and cannot accept uploads.`);
    }
    if (hasExplicitYear && Number(canonical.year) !== parsedYear) {
      throw new SubjectMappingError(
        400,
        `Subject "${canonical.name}" belongs to Year ${canonical.year}, not Year ${parsedYear}.`
      );
    }

    const { code, branches } = await collectSiblingsAndBranches(canonical);
    if (branches.length === 0) {
      throw new SubjectMappingError(
        400,
        `Subject "${canonical.name}" has no applicable branches mapped.`
      );
    }

    return {
      subjectId: canonical._id,
      subjectCode: code,
      subject: String(canonical.name).trim().toUpperCase(),
      year: Number(canonical.year),
      branch: branches,
      isCanonical: true,
    };
  }

  // 2. Fallback when subjectId is not provided
  const normalizedSubjectName = typeof subject === 'string' ? subject.trim().toUpperCase() : '';
  if (!normalizedSubjectName) {
    throw new SubjectMappingError(400, 'Subject is required.');
  }
  if (!hasExplicitYear) {
    throw new SubjectMappingError(400, 'Academic year is required.');
  }

  const parsedFallbackBranches = branch !== undefined && branch !== null && branch !== ''
    ? normalizeBranchList(branch)
    : [];

  // Attempt canonical resolution by exact name + year only if unambiguous
  const escapedName = normalizedSubjectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchingDocs = await Subject.find({
    year: parsedYear,
    name: new RegExp(`^\\s*${escapedName}\\s*$`, 'i'),
    isActive: { $ne: false },
  }).lean();

  if (parsedFallbackBranches.length === 0) {
    if (matchingDocs.length === 0) {
      throw new SubjectMappingError(
        400,
        `No active subject "${normalizedSubjectName}" found for Year ${parsedYear}. Please select a valid subject.`
      );
    }

    const dedupedOptions = buildSubjectOptionsList(matchingDocs, parsedYear);
    if (dedupedOptions.length > 1) {
      throw new SubjectMappingError(
        400,
        `Multiple distinct subjects named "${normalizedSubjectName}" exist in Year ${parsedYear}. Please select a specific subject.`
      );
    }

    const chosen = matchingDocs[0];
    const { code, branches } = await collectSiblingsAndBranches(chosen);
    if (branches.length === 0) {
      throw new SubjectMappingError(400, `Subject "${chosen.name}" has no mapped branches.`);
    }

    return {
      subjectId: chosen._id,
      subjectCode: code,
      subject: String(chosen.name).trim().toUpperCase(),
      year: Number(chosen.year),
      branch: branches,
      isCanonical: true,
    };
  }

  // 3. Explicit legacy branch array supplied (backward compatibility)
  return {
    subjectId: null,
    subjectCode: '',
    subject: normalizedSubjectName,
    year: parsedYear,
    branch: parsedFallbackBranches,
    isCanonical: false,
  };
};

/**
 * Find canonical Subject ObjectIds accessible to a given student branch & optional year.
 * Used at read/query time to enforce strict curriculum isolation while sharing canonical resources.
 */
export const getMatchingSubjectIdsForCurriculum = async ({ branch, year } = {}) => {
  if (!branch || typeof branch !== 'string') return [];

  const cleanBranch = normalizeBranchList(branch)[0] || branch.trim().toLowerCase();
  const query = {
    isActive: { $ne: false },
    group: { $in: [cleanBranch, 'common'] },
  };
  if (year !== undefined && year !== null && year !== '') {
    const parsedYear = parseInt(year, 10);
    if (!Number.isNaN(parsedYear)) {
      query.year = parsedYear;
    }
  }

  const directMatches = await Subject.find(query).select('_id year code').lean();
  if (directMatches.length === 0) return [];

  const idSet = new Set(directMatches.map((d) => String(d._id)));
  const idList = directMatches.map((d) => d._id);

  // Include same-year sibling subject documents sharing the exact verified code
  const codePairs = [];
  for (const doc of directMatches) {
    const code = normalizeSubjectCode(doc.code);
    if (code) {
      codePairs.push({ year: doc.year, code });
    }
  }

  if (codePairs.length > 0) {
    const siblings = await Subject.find({
      isActive: { $ne: false },
      $or: codePairs.map(({ year: y, code }) => ({
        year: y,
        code: new RegExp(`^\\s*${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i'),
      })),
    })
      .select('_id')
      .lean();

    for (const sib of siblings) {
      if (!idSet.has(String(sib._id))) {
        idSet.add(String(sib._id));
        idList.push(sib._id);
      }
    }
  }

  return idList;
};

/**
 * Propagate Subject branch/name/code/year updates onto all linked Note records
 * so denormalized Note fields stay synchronized with the canonical Subject mapping.
 */
export const syncNotesWithSubjectMapping = async (subjectDoc) => {
  if (!subjectDoc || !subjectDoc._id) return;

  const { code, relatedIds, branches } = await collectSiblingsAndBranches(subjectDoc);
  if (branches.length === 0) return;

  await Note.updateMany(
    { subjectId: { $in: relatedIds } },
    {
      $set: {
        branch: branches,
        subject: String(subjectDoc.name || '').trim().toUpperCase(),
        subjectCode: code,
        year: Number(subjectDoc.year),
      },
    }
  );
};

export default {
  SubjectMappingError,
  normalizeSubjectCode,
  normalizeBranchList,
  buildSubjectOptionsList,
  getDeduplicatedSubjectOptions,
  resolveSubjectMappingForNote,
  getMatchingSubjectIdsForCurriculum,
  syncNotesWithSubjectMapping,
};
