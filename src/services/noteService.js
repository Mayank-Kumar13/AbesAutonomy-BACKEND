import mongoose from 'mongoose';
import Note from '../models/Note.js';
import Subject from '../models/Subject.js';
import {
  getMatchingSubjectIdsForCurriculum,
  normalizeBranchList,
  normalizeSubjectCode,
} from './subjectMappingService.js';

// Mapping between frontend requested subjects and possible database values
const SUBJECT_ALIASES = {
  'AI': ['AI', 'ARTIFICIAL INTELLIGENCE', 'ARTIFICIAL-INTELLIGENCE'],
  'MATHS': ['MATHS', 'MATHEMATICS', 'MATH'],
  'PHYSICS': ['PHYSICS', 'PHY', 'ENGINEERING PHYSICS'],
  'ELECTRICAL': ['ELECTRICAL', 'BEE', 'BASIC ELECTRICAL'],
  'ELECTRONICS': ['ELECTRONICS', 'BCE', 'BASIC ELECTRONICS'],
  'DSA': ['DSA', 'DATA STRUCTURES', 'DATA STRUCTURES AND ALGORITHMS'],
  'EVS': ['EVS', 'ENVIRONMENTAL STUDIES'],
  'SOFT SKILL': ['SOFT SKILL', 'SOFT SKILLS'],
  'DT': ['DT', 'DIGITAL TECHNIQUES'],
  'MECHANICS': ['MECHANICS', 'ENGINEERING MECHANICS']
};

const toObjectId = (id) => {
  if (id instanceof mongoose.Types.ObjectId) return id;
  if (typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)) {
    return new mongoose.Types.ObjectId(id);
  }
  return id;
};

const shouldResolveCurriculum = () =>
  mongoose.connection.readyState === 1 || Subject.find !== mongoose.Model.find;

/**
 * Build a MongoDB filter object from query parameters.
 */
export const buildNoteFilter = (query, matchingSubjectIds = null) => {
  const filter = {};
  if (query.admin !== 'true') {
    filter.isPublished = true;
  }

  // Enforce curriculum subject-to-branch mapping for canonical notes while keeping
  // legacy (subjectId == null) notes backward compatible.
  if (typeof query.branch === 'string') {
    const branchVal = normalizeBranchList(query.branch)[0] || query.branch.toLowerCase();
    if (Array.isArray(matchingSubjectIds)) {
      const castIds = matchingSubjectIds.map(toObjectId);
      filter.$or = [
        { subjectId: { $in: castIds } },
        { subjectId: null, branch: { $in: [branchVal, 'common'] } },
      ];
    } else {
      filter.branch = { $in: [branchVal, 'common'] };
    }
  }

  if (typeof query.year === 'string') filter.year = parseInt(query.year, 10);
  if (typeof query.semester === 'string') filter.semester = parseInt(query.semester, 10);
  if (typeof query.resourceType === 'string') filter.resourceType = query.resourceType.toLowerCase();

  if (typeof query.subjectId === 'string' && mongoose.Types.ObjectId.isValid(query.subjectId)) {
    filter.subjectId = toObjectId(query.subjectId);
  } else if (typeof query.subject === 'string') {
    // Map frontend subject request to all possible variations in the DB
    const requestedSubject = query.subject.toUpperCase();
    const aliases = SUBJECT_ALIASES[requestedSubject] || [requestedSubject];
    filter.subject = { $in: aliases };
  }

  if (typeof query.unit === 'string') filter.unit = parseInt(query.unit, 10);
  if (typeof query.sessionYear === 'string' && query.sessionYear.trim()) {
    filter.sessionYear = query.sessionYear.trim();
  }

  return filter;
};

const maskNoteUrls = (rawNotes) =>
  rawNotes.map((note) => {
    if (note.resourceType === 'pyq') {
      return note;
    }
    return {
      ...note,
      pdfUrl: `/api/notes/${note._id}/pdf`,
    };
  });

/**
 * Determine next displayOrder for a newly added note only when this subject bucket
 * already uses explicit ordering; otherwise leave null so unordered notes keep
 * chronological order without jumping ahead of existing ones.
 */
export const getNextNoteDisplayOrder = async ({ subjectId, subject, year, resourceType }) => {
  if (!resourceType || (!subjectId && !subject)) return null;
  const filter = {
    resourceType: String(resourceType).trim().toLowerCase(),
    displayOrder: { $type: 'number' },
  };
  if (subjectId && mongoose.Types.ObjectId.isValid(String(subjectId))) {
    filter.subjectId = toObjectId(String(subjectId));
  } else {
    const upperSubject = String(subject).trim().toUpperCase();
    const aliases = SUBJECT_ALIASES[upperSubject] || [upperSubject];
    filter.subject = { $in: aliases };
  }
  if (year !== undefined && year !== null && !Number.isNaN(Number(year))) {
    filter.year = Number(year);
  }

  const lastOrdered = await Note.findOne(filter)
    .sort({ displayOrder: -1 })
    .select('displayOrder')
    .lean();

  return typeof lastOrdered?.displayOrder === 'number' ? lastOrdered.displayOrder + 1 : null;
};

/**
 * Get paginated notes with filters.
 */
export const getFilteredNotes = async (query) => {
  const matchingSubjectIds =
    typeof query.branch === 'string' && shouldResolveCurriculum()
      ? await getMatchingSubjectIdsForCurriculum({ branch: query.branch, year: query.year })
      : null;

  const filter = buildNoteFilter(query, matchingSubjectIds);
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  // Sort: default by createdAt descending; 'unit' & 'displayOrder' honor custom admin arrangement
  const sortField = (typeof query.sort === 'string' && query.sort) ? query.sort : '-createdAt';
  const isOrderSort = sortField === 'unit' || sortField === 'displayOrder';

  let rawNotes;
  let total;

  if (isOrderSort) {
    const primarySort = sortField === 'displayOrder'
      ? { _hasDisplayOrder: 1, _effectiveOrder: 1, unit: 1, createdAt: 1, _id: 1 }
      : { unit: 1, _hasDisplayOrder: 1, _effectiveOrder: 1, createdAt: 1, _id: 1 };

    const [aggregatedNotes, totalCount] = await Promise.all([
      Note.aggregate([
        { $match: filter },
        {
          $addFields: {
            // Sort explicitly ordered notes (numeric displayOrder) ahead of unordered legacy notes
            _hasDisplayOrder: { $cond: [{ $isNumber: '$displayOrder' }, 0, 1] },
            _effectiveOrder: { $ifNull: ['$displayOrder', 2147483647] },
          },
        },
        { $sort: primarySort },
        { $skip: skip },
        { $limit: limit },
        {
          $project: {
            imagekitFileId: 0,
            imagekitFilePath: 0,
            _hasDisplayOrder: 0,
            _effectiveOrder: 0,
          },
        },
      ]),
      Note.countDocuments(filter),
    ]);

    await Note.populate(aggregatedNotes, { path: 'uploadedBy', select: 'name email' });
    rawNotes = aggregatedNotes;
    total = totalCount;
  } else {
    const sortObj = {};
    if (sortField.startsWith('-')) {
      sortObj[sortField.slice(1)] = -1;
    } else {
      sortObj[sortField] = 1;
    }

    const [docs, totalCount] = await Promise.all([
      Note.find(filter)
        .select('-imagekitFileId -imagekitFilePath')
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .populate('uploadedBy', 'name email')
        .lean(),
      Note.countDocuments(filter),
    ]);
    rawNotes = docs;
    total = totalCount;
  }

  return { notes: maskNoteUrls(rawNotes), total, page, limit };
};

/**
 * Full-text search notes.
 */
export const searchNotes = async (query) => {
  const searchQuery = (typeof query.q === 'string') ? query.q : '';
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const filter = {
    $text: { $search: searchQuery },
    isPublished: true,
  };

  const [rawNotes, total] = await Promise.all([
    Note.find(filter, { score: { $meta: 'textScore' } })
      .select('-imagekitFileId -imagekitFilePath')
      .sort({ score: { $meta: 'textScore' } })
      .skip(skip)
      .limit(limit)
      .lean(),
    Note.countDocuments(filter),
  ]);

  const notes = rawNotes.map((note) => {
    if (note.resourceType === 'pyq') {
      return note;
    }
    return {
      ...note,
      pdfUrl: `/api/notes/${note._id}/pdf`,
    };
  });

  return { notes, total, page, limit };
};

/**
 * Get distinct subjects, optionally filtered by branch/year/resourceType.
 * Uses canonical Subject curriculum mappings for notes with `subjectId`,
 * while preserving backward compatibility for legacy notes without `subjectId`.
 */
export const getDistinctSubjects = async (filters = {}) => {
  const match = { isPublished: true };
  if (filters.year) match.year = parseInt(filters.year, 10);
  if (filters.resourceType) match.resourceType = filters.resourceType.toLowerCase();

  let matchingSubjectIds = null;
  if (filters.branch) {
    const branchVal = normalizeBranchList(filters.branch)[0] || filters.branch.toLowerCase();
    matchingSubjectIds = shouldResolveCurriculum()
      ? await getMatchingSubjectIdsForCurriculum({ branch: branchVal, year: filters.year })
      : null;

    if (Array.isArray(matchingSubjectIds)) {
      match.$or = [
        { subjectId: { $in: matchingSubjectIds.map(toObjectId) } },
        { subjectId: null, branch: { $in: [branchVal, 'common'] } },
      ];
    } else {
      match.branch = { $in: [branchVal, 'common'] };
    }
  }

  const rawGroups = await Note.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          subjectId: { $ifNull: ['$subjectId', null] },
          subject: { $toUpper: '$subject' },
          subjectCode: { $ifNull: ['$subjectCode', ''] },
        },
        count: { $sum: 1 },
      },
    },
    { $sort: { '_id.subject': 1 } },
  ]);

  const subjectIds = rawGroups
    .map((g) => g._id.subjectId)
    .filter(Boolean);

  const subjectMetaMap = new Map();
  if (subjectIds.length > 0 && shouldResolveCurriculum()) {
    const subjectDocs = await Subject.find({ _id: { $in: subjectIds } })
      .select('name code description displayOrder')
      .lean();
    for (const s of subjectDocs) {
      subjectMetaMap.set(String(s._id), s);
    }
  }

  const codesByName = new Map();
  const normalizedRows = rawGroups.map((row) => {
    const sid = row._id.subjectId ? String(row._id.subjectId) : null;
    const meta = sid ? subjectMetaMap.get(sid) : null;
    const subjectName = String(meta?.name || row._id.subject || '').trim().toUpperCase();
    const subjectCode = normalizeSubjectCode(meta?.code || row._id.subjectCode);
    if (subjectCode) {
      if (!codesByName.has(subjectName)) codesByName.set(subjectName, new Set());
      codesByName.get(subjectName).add(subjectCode);
    }
    return {
      sid,
      meta,
      subjectName,
      subjectCode,
      count: row.count,
    };
  });

  // Within the validated branch/year filter set, combine canonical notes and
  // matching legacy (subjectId == null) notes under one subject tile unless codes conflict.
  const merged = new Map();
  for (const row of normalizedRows) {
    const hasConflictingCodes = (codesByName.get(row.subjectName)?.size || 0) > 1;
    const mergeKey =
      hasConflictingCodes && row.subjectCode
        ? `${row.subjectName}::${row.subjectCode}`
        : row.subjectName;

    if (!merged.has(mergeKey)) {
      merged.set(mergeKey, {
        subject: row.subjectName,
        count: row.count,
        ...(row.sid ? { subjectId: row.sid } : {}),
        ...(row.subjectCode ? { code: row.subjectCode } : {}),
        ...(row.meta?.description ? { description: row.meta.description } : {}),
      });
    } else {
      const existing = merged.get(mergeKey);
      existing.count += row.count;
      if (!existing.subjectId && row.sid) existing.subjectId = row.sid;
      if (!existing.code && row.subjectCode) existing.code = row.subjectCode;
      if (!existing.description && row.meta?.description) existing.description = row.meta.description;
    }
  }

  return Array.from(merged.values()).sort((a, b) => a.subject.localeCompare(b.subject));
};

/**
 * Get distinct branches.
 */
export const getDistinctBranches = async () => {
  const branches = await Note.distinct('branch', { isPublished: true });
  return branches;
};

/**
 * Get note statistics.
 */
export const getNoteStats = async () => {
  const [totalNotes, publishedNotes, totalViews, totalDownloads, byResourceType, byBranch] =
    await Promise.all([
      Note.countDocuments(),
      Note.countDocuments({ isPublished: true }),
      Note.aggregate([
        { $group: { _id: null, total: { $sum: '$viewCount' } } },
      ]),
      Note.aggregate([
        { $group: { _id: null, total: { $sum: '$downloadCount' } } },
      ]),
      Note.aggregate([
        { $group: { _id: '$resourceType', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      Note.aggregate([
        { $group: { _id: '$branch', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
    ]);

  return {
    totalNotes,
    publishedNotes,
    totalViews: totalViews[0]?.total || 0,
    totalDownloads: totalDownloads[0]?.total || 0,
    byResourceType: byResourceType.map((r) => ({ type: r._id, count: r.count })),
    byBranch: byBranch.map((b) => ({ branch: b._id, count: b.count })),
  };
};

export default {
  buildNoteFilter,
  getNextNoteDisplayOrder,
  getFilteredNotes,
  searchNotes,
  getDistinctSubjects,
  getDistinctBranches,
  getNoteStats,
};
