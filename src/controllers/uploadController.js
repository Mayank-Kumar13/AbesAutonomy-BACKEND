import multer from 'multer';
import Note from '../models/Note.js';
import ApiResponse from '../utils/ApiResponse.js';
import { uploadPdf, deleteFile } from '../services/imagekitService.js';
import { uploadBuffer, syncImageKitFileToSupabase, isSupabaseConfigured } from '../services/supabaseStorageService.js';
import { logAdminActivity } from '../utils/logger.js';
import { getNextNoteDisplayOrder } from '../services/noteService.js';
import { resolveSubjectMappingForNote, SubjectMappingError } from '../services/subjectMappingService.js';
import { RESOURCE_TYPES } from '../models/Note.js';
import { PDFDocument, rgb, degrees } from 'pdf-lib';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Multer configuration ────────────────────────────
const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  // Allow all file types (docs, pdfs, images, etc.)
  cb(null, true);
};

export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 25 * 1024 * 1024, // 25MB max to prevent OOM crashes on high load
  },
});

/**
 * POST /api/upload/pdf
 * Upload a PDF to ImageKit and create a note.
 */
export const uploadPdfAndCreateNote = async (req, res, next) => {
  try {
    if (!req.file) {
      return ApiResponse.badRequest(res, 'No file provided.');
    }

    if (!req.body.title || req.body.title.trim() === '') {
      return ApiResponse.badRequest(res, 'Title is required.');
    }

    if (!req.body.subjectId && (!req.body.subject || req.body.subject.trim() === '')) {
      return ApiResponse.badRequest(res, 'Subject is required.');
    }

    if (req.body.year === undefined || req.body.year === null || String(req.body.year).trim() === '') {
      return ApiResponse.badRequest(res, 'Academic year is required.');
    }

    let parsedBranch = req.body.branch;
    if (typeof parsedBranch === 'string') {
      try {
        const parsed = JSON.parse(parsedBranch);
        if (Array.isArray(parsed)) parsedBranch = parsed;
      } catch (e) {
        // Not a JSON string, leave as string
      }
    }

    const normalizedResourceType = req.body.resourceType ? req.body.resourceType.trim().toLowerCase() : '';
    if (!normalizedResourceType || !RESOURCE_TYPES.includes(normalizedResourceType)) {
      return ApiResponse.badRequest(res, `Resource type must be one of: ${RESOURCE_TYPES.join(', ')}`);
    }

    // Validate File Size
    if (req.file.size > 25 * 1024 * 1024) {
      return ApiResponse.badRequest(res, 'File size exceeds the 25MB limit.');
    }

    // Sanitize filename
    const sanitizedFilename = req.file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '');
    if (!sanitizedFilename) {
      return ApiResponse.badRequest(res, 'Invalid filename.');
    }

    // Resolve canonical subject-to-branch mapping BEFORE uploading files to storage
    let resolvedMapping;
    try {
      resolvedMapping = await resolveSubjectMappingForNote({
        subjectId: req.body.subjectId,
        subject: req.body.subject,
        year: req.body.year,
        branch: parsedBranch,
      });
    } catch (mapErr) {
      if (mapErr instanceof SubjectMappingError) {
        return ApiResponse.error(res, mapErr.message, mapErr.status);
      }
      throw mapErr;
    }

const withOperationTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)),
  ]);

    // Upload ONCE to ImageKit under a canonical subject folder
    let ikResult;
    let finalBuffer = req.file.buffer;
    try {
      const folderScope =
        resolvedMapping.branch.length > 1 || resolvedMapping.branch.includes('common')
          ? 'shared'
          : (resolvedMapping.branch[0] || 'general');
      const subjectLabel = resolvedMapping.subjectCode
        ? `${resolvedMapping.subjectCode}_${resolvedMapping.subject}`
        : resolvedMapping.subject;
      const folder = `/notes/year-${resolvedMapping.year}/${folderScope}/${subjectLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      ikResult = await withOperationTimeout(uploadPdf(finalBuffer, sanitizedFilename, folder), 90000, 'ImageKit upload');
    } catch (ikError) {
      console.error('ImageKit upload error:', ikError);
      return ApiResponse.error(res, `ImageKit upload failed: ${ikError.message || 'Please verify configuration.'}`, 502);
    }

    const displayOrder = await getNextNoteDisplayOrder({
      subjectId: resolvedMapping.subjectId,
      subject: resolvedMapping.subject,
      year: resolvedMapping.year,
      resourceType: normalizedResourceType,
    });

    let parsedTags = [];
    if (req.body.tags) {
      try {
        parsedTags = typeof req.body.tags === 'string' ? JSON.parse(req.body.tags) : req.body.tags;
      } catch {
        parsedTags = [];
      }
    }

    const normalizeSessionYear = (type, val) =>
      type === 'pyq' && typeof val === 'string' ? val.trim().slice(0, 32) : '';

    // Create ONE canonical note record in MongoDB
    const noteData = {
      title: req.body.title.trim(),
      description: req.body.description || '',
      subject: resolvedMapping.subject,
      subjectId: resolvedMapping.subjectId,
      subjectCode: resolvedMapping.subjectCode,
      branch: resolvedMapping.branch,
      year: resolvedMapping.year,
      resourceType: normalizedResourceType,
      sessionYear: normalizeSessionYear(normalizedResourceType, req.body.sessionYear),
      semester: req.body.semester ? parseInt(req.body.semester, 10) : undefined,
      unit: req.body.unit ? parseInt(req.body.unit, 10) : undefined,
      tags: Array.isArray(parsedTags) ? parsedTags : [],
      pdfUrl: ikResult.url,
      imagekitFileId: ikResult.fileId,
      imagekitFilePath: ikResult.filePath,
      thumbnailUrl: ikResult.thumbnailUrl,
      uploadedBy: req.user?._id,
      isPublished: req.user?.role === 'admin',
      displayOrder,
    };

    // Synchronize to Supabase Storage (active by default or via checkbox)
    const shouldUploadToSupabase =
      req.body.syncToSupabase !== false &&
      req.body.syncToSupabase !== 'false' &&
      req.body.uploadToSupabase !== false &&
      req.body.uploadToSupabase !== 'false';

    if (shouldUploadToSupabase && isSupabaseConfigured()) {
      try {
        const destinationPath = ikResult.filePath
          ? ikResult.filePath.replace(/^\/+/, '')
          : `notes/${sanitizedFilename}`;
        const sbResult = await withOperationTimeout(
          uploadBuffer(
            finalBuffer,
            destinationPath,
            req.file.mimetype || 'application/pdf',
            true
          ),
          45000,
          'Supabase backup upload'
        );
        noteData.supabasePath = sbResult.path;
        noteData.supabaseUrl = sbResult.url;
        console.log(`✅ Note synchronized to Supabase Storage: ${sbResult.path}`);
      } catch (sbError) {
        console.error(`❌ Supabase Storage sync failed: ${sbError.message}`);
      }
    } else {
      console.log(`ℹ️ Supabase sync skipped: shouldUpload=${shouldUploadToSupabase}, configured=${isSupabaseConfigured()}`);
    }


    const note = await Note.create(noteData);

    await logAdminActivity(req, 'UPLOAD_NOTE', `Uploaded note: ${note.title}`, {
      role: req.user.role,
      branch: note.branch,
      subject: note.subject,
      fileName: note.title
    });

    return ApiResponse.created(res, note, 'File uploaded and note created successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/upload/register
 * Register an existing ImageKit PDF in MongoDB (no upload needed).
 */
export const registerExistingPdf = async (req, res, next) => {
  try {
    const {
      title, description, subject, subjectId, branch, year,
      resourceType, sessionYear, semester, unit, tags,
      pdfUrl, imagekitFileId, imagekitFilePath, thumbnailUrl,
    } = req.body;

    if (!pdfUrl) {
      return ApiResponse.badRequest(res, 'PDF URL is required.');
    }

    if (!title || title.trim() === '') {
      return ApiResponse.badRequest(res, 'Title is required.');
    }

    if (!subjectId && (!subject || subject.trim() === '')) {
      return ApiResponse.badRequest(res, 'Subject is required.');
    }

    let parsedBranch = branch;
    if (typeof parsedBranch === 'string') {
      try {
        const parsed = JSON.parse(parsedBranch);
        if (Array.isArray(parsed)) parsedBranch = parsed;
      } catch (e) {
        // Not a JSON string
      }
    }

    const normalizedResourceType = resourceType ? resourceType.trim().toLowerCase() : '';
    if (!normalizedResourceType || !RESOURCE_TYPES.includes(normalizedResourceType)) {
      return ApiResponse.badRequest(res, `Resource type must be one of: ${RESOURCE_TYPES.join(', ')}`);
    }

    let resolvedMapping;
    try {
      resolvedMapping = await resolveSubjectMappingForNote({
        subjectId,
        subject,
        year,
        branch: parsedBranch,
      });
    } catch (mapErr) {
      if (mapErr instanceof SubjectMappingError) {
        return ApiResponse.error(res, mapErr.message, mapErr.status);
      }
      throw mapErr;
    }

    const displayOrder = await getNextNoteDisplayOrder({
      subjectId: resolvedMapping.subjectId,
      subject: resolvedMapping.subject,
      year: resolvedMapping.year,
      resourceType: normalizedResourceType,
    });

    const noteData = {
      title: title.trim(),
      description: description || '',
      subject: resolvedMapping.subject,
      subjectId: resolvedMapping.subjectId,
      subjectCode: resolvedMapping.subjectCode,
      branch: resolvedMapping.branch,
      year: resolvedMapping.year,
      resourceType: normalizedResourceType,
      sessionYear: normalizedResourceType === 'pyq' && typeof sessionYear === 'string' ? sessionYear.trim().slice(0, 32) : '',
      semester: semester ? parseInt(semester, 10) : undefined,
      unit: unit ? parseInt(unit, 10) : undefined,
      tags: tags || [],
      pdfUrl,
      imagekitFileId: imagekitFileId || '',
      imagekitFilePath: imagekitFilePath || '',
      thumbnailUrl: thumbnailUrl || '',
      uploadedBy: req.user?._id,
      isPublished: req.user?.role === 'admin',
      displayOrder,
    };

    const note = await Note.create(noteData);

    await logAdminActivity(req, 'UPLOAD_NOTE', `Registered existing note: ${note.title}`, {
      role: req.user.role,
      branch: note.branch,
      subject: note.subject,
      fileName: note.title
    });

    return ApiResponse.created(res, note, 'Existing PDF registered successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/upload/:fileId
 * Delete a file from ImageKit (does NOT delete the MongoDB note).
 */
export const deleteImageKitFile = async (req, res, next) => {
  try {
    const { fileId } = req.params;

    try {
      await deleteFile(fileId);
    } catch (ikError) {
      return ApiResponse.error(res, `ImageKit delete failed: ${ikError.message}`, 502);
    }

    // Optionally clear the ImageKit reference from any note that has this fileId
    await Note.updateMany(
      { imagekitFileId: fileId },
      { $set: { imagekitFileId: '', imagekitFilePath: '' } }
    );

    return ApiResponse.success(res, null, 'File deleted from ImageKit');
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/upload/sync-to-supabase
 * Safely copy all existing ImageKit files into Supabase Storage.
 * Does not overwrite or delete existing files.
 */
export const syncLibraryToSupabase = async (req, res, next) => {
  try {
    if (!isSupabaseConfigured()) {
      return ApiResponse.badRequest(res, 'Supabase Storage is not configured in backend environment (.env).');
    }

    const notes = await Note.find({ pdfUrl: { $exists: true, $ne: '' } });
    let syncedCount = 0;
    let alreadyExistedCount = 0;
    let failedCount = 0;
    const failures = [];

    for (const note of notes) {
      try {
        const targetPath = note.supabasePath || note.imagekitFilePath || '';
        const result = await syncImageKitFileToSupabase(note.pdfUrl, targetPath);
        if (result.success) {
          if (result.alreadyExisted) {
            alreadyExistedCount++;
          } else {
            syncedCount++;
          }

          if (!note.supabasePath || !note.supabaseUrl) {
            note.supabasePath = result.path;
            note.supabaseUrl = result.url;
            await note.save();
          }
        }
      } catch (err) {
        failedCount++;
        failures.push({
          noteId: note._id,
          title: note.title,
          error: err.message,
        });
      }
    }

    await logAdminActivity(req, 'SYNC_SUPABASE', `Synced ImageKit files to Supabase: ${syncedCount} new, ${alreadyExistedCount} existed`, {
      role: req.user.role,
      totalNotes: notes.length,
      syncedCount,
      alreadyExistedCount,
      failedCount,
    });

    return ApiResponse.success(
      res,
      {
        totalNotes: notes.length,
        syncedCount,
        alreadyExistedCount,
        failedCount,
        failures: failures.slice(0, 10),
      },
      `Supabase synchronization finished: ${syncedCount} synced, ${alreadyExistedCount} already existed, ${failedCount} failed.`
    );
  } catch (error) {
    next(error);
  }
};

