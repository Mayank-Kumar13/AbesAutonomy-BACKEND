import Note from '../models/Note.js';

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

/**
 * Build a MongoDB filter object from query parameters.
 */
export const buildNoteFilter = (query) => {
  const filter = {};
  if (query.admin !== 'true') {
    filter.isPublished = true;
  }

  // Allow "common" branch subjects to be visible regardless of which specific branch the student selects
  if (typeof query.branch === 'string') {
    const branchVal = query.branch.toLowerCase();
    filter.branch = { $in: [branchVal, 'common'] };
  }
  
  if (typeof query.year === 'string') filter.year = parseInt(query.year, 10);
  if (typeof query.semester === 'string') filter.semester = parseInt(query.semester, 10);
  if (typeof query.resourceType === 'string') filter.resourceType = query.resourceType.toLowerCase();
  
  // Map frontend subject request to all possible variations in the DB
  if (typeof query.subject === 'string') {
    const requestedSubject = query.subject.toUpperCase();
    const aliases = SUBJECT_ALIASES[requestedSubject] || [requestedSubject];
    filter.subject = { $in: aliases };
  }
  
  if (typeof query.unit === 'string') filter.unit = parseInt(query.unit, 10);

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
export const getNextNoteDisplayOrder = async ({ subject, year, resourceType }) => {
  if (!subject || !resourceType) return null;
  const upperSubject = String(subject).trim().toUpperCase();
  const aliases = SUBJECT_ALIASES[upperSubject] || [upperSubject];
  const filter = {
    subject: { $in: aliases },
    resourceType: String(resourceType).trim().toLowerCase(),
    displayOrder: { $type: 'number' },
  };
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
  const filter = buildNoteFilter(query);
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
 * Get distinct subjects, optionally filtered.
 */
export const getDistinctSubjects = async (filters = {}) => {
  const match = { isPublished: true };
  if (filters.branch) {
    const branchVal = filters.branch.toLowerCase();
    match.branch = { $in: [branchVal, 'common'] };
  }
  if (filters.year) match.year = parseInt(filters.year, 10);
  if (filters.resourceType) match.resourceType = filters.resourceType.toLowerCase();

  const subjects = await Note.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$subject',
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  return subjects.map((s) => ({ subject: s._id, count: s.count }));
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
