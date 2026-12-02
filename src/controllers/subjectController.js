import Subject from '../models/Subject.js';
import ApiResponse from '../utils/ApiResponse.js';
import {
  getDeduplicatedSubjectOptions,
  normalizeBranchList,
  normalizeSubjectCode,
  syncNotesWithSubjectMapping,
  SubjectMappingError,
} from '../services/subjectMappingService.js';

const subjectCache = new Map();
const SUBJECT_CACHE_TTL_MS = 30000; // 30s cache for active subjects

export const clearSubjectCache = () => {
  subjectCache.clear();
};

/**
 * GET /api/subjects
 * Get active subjects, optionally filtered by year and group.
 */
export const getSubjects = async (req, res, next) => {
  try {
    const { year, group, all } = req.query;
    const cacheKey = `${year || 'any'}_${group || 'any'}_${all || 'false'}_${req.user?.role || 'anon'}`;
    const cached = subjectCache.get(cacheKey);
    const now = Date.now();
    if (cached && now < cached.expiry) {
      return ApiResponse.success(res, cached.data);
    }

    const filter = {};

    // Only admins can see inactive subjects by passing all=true
    if (!all || req.user?.role !== 'admin') {
      filter.isActive = true;
    }

    if (year) {
      filter.year = parseInt(year, 10);
    }
    
    // Group filter: e.g., if group=electrical, we might also want to fetch common subjects if the UI expects it,
    // but the frontend can handle multiple requests or we can allow an array.
    // Let's stick to exact match or 'common' if required.
    if (group) {
      filter.group = { $in: [group.toLowerCase(), 'common'] };
    }

    const subjects = await Subject.find(filter).sort({ displayOrder: 1, name: 1 }).lean();
    subjectCache.set(cacheKey, { data: subjects, expiry: now + SUBJECT_CACHE_TTL_MS });
    return ApiResponse.success(res, subjects);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/subjects/all
 * Get all subjects (admin only).
 */
export const getAllSubjects = async (req, res, next) => {
  try {
    const subjects = await Subject.find({}).sort({ year: 1, displayOrder: 1, name: 1 }).lean();
    return ApiResponse.success(res, subjects);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/subjects/options
 * Get deduplicated active subject options for upload form (optionally filtered by year).
 */
export const getSubjectOptions = async (req, res, next) => {
  try {
    const options = await getDeduplicatedSubjectOptions(req.query.year);
    return ApiResponse.success(res, options);
  } catch (error) {
    if (error instanceof SubjectMappingError) {
      return ApiResponse.error(res, error.message, error.status);
    }
    next(error);
  }
};

/**
 * POST /api/subjects
 * Create a new subject (admin only).
 */
export const createSubject = async (req, res, next) => {
  try {
    const { name, code, description, year, group, icon, displayOrder, isActive } = req.body;
    const normalizedGroup = group ? normalizeBranchList(group) : undefined;

    const subject = new Subject({
      name,
      code: normalizeSubjectCode(code),
      description,
      year,
      group: normalizedGroup && normalizedGroup.length > 0 ? normalizedGroup : group,
      icon,
      displayOrder,
      isActive
    });

    await subject.save();
    if (subject.code) {
      await syncNotesWithSubjectMapping(subject);
    }
    clearSubjectCache();
    return ApiResponse.created(res, subject);
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/subjects/:id
 * Update an existing subject (admin only).
 */
export const updateSubject = async (req, res, next) => {
  try {
    const { id } = req.params;
    const updates = { ...req.body };

    if (updates.code !== undefined) {
      updates.code = normalizeSubjectCode(updates.code);
    }
    if (updates.group !== undefined) {
      const normalizedGroup = normalizeBranchList(updates.group);
      if (normalizedGroup.length > 0) {
        updates.group = normalizedGroup;
      }
    }

    const subject = await Subject.findByIdAndUpdate(id, updates, {
      new: true,
      runValidators: true,
    });

    if (!subject) {
      return res.status(404).json({ success: false, message: 'Subject not found' });
    }

    await syncNotesWithSubjectMapping(subject);
    clearSubjectCache();
    return ApiResponse.success(res, subject);
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/subjects/:id
 * Delete a subject completely (admin only).
 */
export const deleteSubject = async (req, res, next) => {
  try {
    const { id } = req.params;
    const subject = await Subject.findByIdAndDelete(id);

    if (!subject) {
      return res.status(404).json({ success: false, message: 'Subject not found' });
    }

    clearSubjectCache();
    return ApiResponse.success(res, { message: 'Subject deleted successfully' });
  } catch (error) {
    next(error);
  }
};
