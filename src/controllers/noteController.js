import { Readable } from 'stream';
import { PDFDocument, rgb, degrees, StandardFonts } from 'pdf-lib';
import Note from '../models/Note.js';
import ApiResponse from '../utils/ApiResponse.js';
import { getFilteredNotes, searchNotes, getNextNoteDisplayOrder } from '../services/noteService.js';
import { resolveSubjectMappingForNote, SubjectMappingError } from '../services/subjectMappingService.js';
import { deleteFile } from '../services/imagekitService.js';
import { downloadBuffer, isSupabaseConfigured, mapImageKitUrlToSupabasePath } from '../services/supabaseStorageService.js';
import { logAdminActivity } from '../utils/logger.js';
import { evaluateNoteAccess, recordPdfAccess, ensureSubscriptionUpToDate } from '../middleware/accessControl.js';
import { isMainSuperAdmin } from '../utils/superAdmin.js';
import { invalidateNoteText } from '../services/ai/pdfTextService.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * GET /api/notes
 * List notes with filters and pagination.
 */
export const listNotes = async (req, res, next) => {
  try {
    const { notes, total, page, limit } = await getFilteredNotes(req.query);
    return ApiResponse.paginated(res, notes, page, limit, total);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/notes/search?q=...
 * Full-text search notes.
 */
export const searchNotesHandler = async (req, res, next) => {
  try {
    const { notes, total, page, limit } = await searchNotes(req.query);
    return ApiResponse.paginated(res, notes, page, limit, total);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/notes/:id
 * Get a single note by ID.
 */
export const getNote = async (req, res, next) => {
  try {
    const note = await Note.findById(req.params.id)
      .select('-imagekitFileId -imagekitFilePath')
      .populate('uploadedBy', 'name email')
      .lean();

    if (!note) {
      return ApiResponse.notFound(res, 'Note not found');
    }

    if (note.resourceType !== 'pyq') {
      note.pdfUrl = `/api/notes/${note._id}/pdf`;
    }

    return ApiResponse.success(res, note);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/notes/:id/access
 * Pre-flight check whether the current user has access to view/download this note.
 */
export const checkNoteAccessStatus = async (req, res, next) => {
  try {
    const note = await Note.findById(req.params.id);
    if (!note) {
      return ApiResponse.notFound(res, 'Note not found');
    }

    const access = await evaluateNoteAccess(req.user, note);
    return ApiResponse.success(res, {
      allowed: access.allowed,
      reason: access.reason,
      code: access.code || null,
      message: access.message,
      remaining: access.remaining !== undefined ? access.remaining : (req.user ? Math.max(0, 3 - (req.user.freePdfAccessCount || 0)) : 3),
      count: access.count !== undefined ? access.count : (req.user?.freePdfAccessCount || 0),
      freePdfResetAt: access.freePdfResetAt || req.user?.freePdfResetAt || null,
      resetInSeconds: access.resetInSeconds !== undefined ? access.resetInSeconds : (req.user?.freePdfResetAt ? Math.max(0, Math.ceil((new Date(req.user.freePdfResetAt) - Date.now()) / 1000)) : null),
      resetInMs: access.resetInMs !== undefined ? access.resetInMs : (req.user?.freePdfResetAt ? Math.max(0, new Date(req.user.freePdfResetAt) - Date.now()) : null),
      isPremium: req.user?.isPremium || false,
      isSuperAdmin: isMainSuperAdmin(req.user),
      resourceType: note.resourceType,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/notes/:id/pdf
 * Stream the clean PDF for online viewing with centralized access evaluation.
 */
export const streamNotePdf = async (req, res, next) => {
  try {
    const note = await Note.findById(req.params.id);
    if (!note || (!note.pdfUrl && !note.supabaseUrl && !note.supabasePath)) {
      return res.status(404).json({ success: false, message: 'PDF not found' });
    }

    // Evaluate access permissions
    const access = await evaluateNoteAccess(req.user, note);
    if (!access.allowed) {
      await recordPdfAccess(req, req.user, note, access);
      return res.status(403).json({
        success: false,
        code: access.code || 'ACCESS_DENIED',
        message: access.message,
        remaining: access.remaining,
        count: access.count,
        freePdfResetAt: access.freePdfResetAt || req.user?.freePdfResetAt || null,
        resetInSeconds: access.resetInSeconds !== undefined ? access.resetInSeconds : (req.user?.freePdfResetAt ? Math.max(0, Math.ceil((new Date(req.user.freePdfResetAt) - Date.now()) / 1000)) : null),
        resetInMs: access.resetInMs !== undefined ? access.resetInMs : (req.user?.freePdfResetAt ? Math.max(0, new Date(req.user.freePdfResetAt) - Date.now()) : null),
        isPremium: req.user?.isPremium || false,
      });
    }

    // Access authorized - record access log & update free counter if new document
    await recordPdfAccess(req, req.user, note, access);

    let streamBody = null;
    let contentType = 'application/pdf';

    // 1. Try Primary provider (ImageKit via note.pdfUrl)
    if (note.pdfUrl) {
      try {
        const fetchHeaders = {};
        if (req.headers.range) {
          fetchHeaders['Range'] = req.headers.range;
        }
        const primaryRes = await fetch(note.pdfUrl, { headers: fetchHeaders });
        if (primaryRes.ok || primaryRes.status === 206) {
          if (primaryRes.status === 206) {
            res.status(206);
            if (primaryRes.headers.get('content-range')) {
              res.setHeader('Content-Range', primaryRes.headers.get('content-range'));
            }
          }
          if (primaryRes.headers.get('content-length')) {
            res.setHeader('Content-Length', primaryRes.headers.get('content-length'));
          }
          res.setHeader('Accept-Ranges', 'bytes');
          contentType = primaryRes.headers.get('content-type') || 'application/pdf';
          streamBody = Readable.fromWeb(primaryRes.body);
        } else {
          console.warn(`[StreamNotePdf] Primary CDN fetch returned ${primaryRes.status}. Attempting Supabase fallback...`);
        }
      } catch (primaryErr) {
        console.warn(`[StreamNotePdf] Primary CDN fetch error: ${primaryErr.message}. Attempting Supabase fallback...`);
      }
    }

    // 2. Try Fallback provider (Supabase Storage) if primary failed
    if (!streamBody && isSupabaseConfigured()) {
      const sbPath = note.supabasePath || mapImageKitUrlToSupabasePath(note.pdfUrl);
      if (sbPath) {
        try {
          const { buffer, contentType: sbType } = await downloadBuffer(sbPath);
          contentType = sbType || 'application/pdf';
          res.setHeader('Content-Length', buffer.length);
          res.setHeader('Accept-Ranges', 'bytes');
          streamBody = Readable.from(buffer);
          console.info(`[StreamNotePdf] Successfully streaming from Supabase Storage fallback: ${sbPath}`);
        } catch (sbErr) {
          console.warn(`[StreamNotePdf] Supabase fallback download failed: ${sbErr.message}`);
        }
      }
    }

    if (!streamBody) {
      return res.status(502).json({ success: false, message: 'Unable to retrieve document from primary or backup storage.' });
    }

    res.setHeader('Content-Type', contentType);
    let ext = 'pdf';
    if (contentType === 'image/jpeg') ext = 'jpg';
    else if (contentType === 'image/png') ext = 'png';
    else if (contentType === 'image/webp') ext = 'webp';

    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(note.title)}.${ext}"`);
    streamBody.pipe(res);
  } catch (error) {
    next(error);
  }
};

let cachedLogoBuffer = null;
const getLogoBuffer = () => {
  if (!cachedLogoBuffer) {
    const candidates = [
      path.resolve(__dirname, '../../logo.png'),
      path.resolve(process.cwd(), 'logo.png'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        try {
          cachedLogoBuffer = fs.readFileSync(p);
          break;
        } catch {}
      }
    }
  }
  return cachedLogoBuffer;
};

/**
 * GET /api/notes/:id/download
 * Download a dynamically watermarked PDF with centralized access evaluation.
 * STRICT POLICY: Downloads are strictly reserved for active Premium members and Super Admin.
 */
export const downloadNotePdf = async (req, res, next) => {
  try {
    const note = await Note.findById(req.params.id);
    if (!note || (!note.pdfUrl && !note.supabaseUrl && !note.supabasePath)) {
      return res.status(404).json({ success: false, message: 'PDF not found' });
    }

    // 1. PDF Downloads are strictly reserved for Premium members (and Main Super Admin)
    const isSuper = isMainSuperAdmin(req.user);
    const isPremium = req.user ? await ensureSubscriptionUpToDate(req.user) : false;

    if (!isSuper && !isPremium) {
      return res.status(403).json({
        success: false,
        code: 'PREMIUM_DOWNLOAD_REQUIRED',
        message: 'PDF downloads are exclusive to Premium subscribers. Upgrade to ABES Autonomy Premium to download and save documents offline.',
        isPremium: false,
      });
    }

    // Evaluate access permissions
    const access = await evaluateNoteAccess(req.user, note);
    if (!access.allowed) {
      await recordPdfAccess(req, req.user, note, access);
      return res.status(403).json({
        success: false,
        code: access.code || 'ACCESS_DENIED',
        message: access.message,
        remaining: access.remaining,
        count: access.count,
        freePdfResetAt: access.freePdfResetAt || req.user?.freePdfResetAt || null,
        resetInSeconds: access.resetInSeconds !== undefined ? access.resetInSeconds : (req.user?.freePdfResetAt ? Math.max(0, Math.ceil((new Date(req.user.freePdfResetAt) - Date.now()) / 1000)) : null),
        resetInMs: access.resetInMs !== undefined ? access.resetInMs : (req.user?.freePdfResetAt ? Math.max(0, new Date(req.user.freePdfResetAt) - Date.now()) : null),
        isPremium: req.user?.isPremium || false,
      });
    }

    // Access authorized - record access log & update free counter if new document
    await recordPdfAccess(req, req.user, note, access);
    // Safely increment download count in background
    Note.findByIdAndUpdate(note._id, { $inc: { downloadCount: 1 } }).exec().catch(() => {});

    let arrayBuffer = null;
    let contentType = 'application/pdf';

    // 1. Fetch from Primary ImageKit
    if (note.pdfUrl) {
      try {
        const response = await fetch(note.pdfUrl);
        if (response.ok) {
          contentType = response.headers.get('content-type') || 'application/pdf';
          arrayBuffer = await response.arrayBuffer();
        } else {
          console.warn(`[DownloadNotePdf] Primary fetch returned ${response.status}. Attempting Supabase fallback...`);
        }
      } catch (err) {
        console.warn(`[DownloadNotePdf] Primary fetch error: ${err.message}. Attempting Supabase fallback...`);
      }
    }

    // 2. Fetch from Supabase Storage fallback if primary failed
    if (!arrayBuffer && isSupabaseConfigured()) {
      const sbPath = note.supabasePath || mapImageKitUrlToSupabasePath(note.pdfUrl);
      if (sbPath) {
        try {
          const { buffer, contentType: sbType } = await downloadBuffer(sbPath);
          contentType = sbType || 'application/pdf';
          arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
          console.info(`[DownloadNotePdf] Successfully retrieved buffer from Supabase fallback: ${sbPath}`);
        } catch (sbErr) {
          console.warn(`[DownloadNotePdf] Supabase fallback download failed: ${sbErr.message}`);
        }
      }
    }

    if (!arrayBuffer) {
      return res.status(502).send('Failed to fetch document for download from both storage providers.');
    }

    // Apply dynamic watermark with official ABES Autonomy logo on every page
    try {
      const pdfDoc = await PDFDocument.load(arrayBuffer);
      const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
      const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const pages = pdfDoc.getPages();

      const logoBuf = getLogoBuffer();
      let logoImage = null;
      if (logoBuf) {
        try {
          logoImage = await pdfDoc.embedPng(logoBuf);
        } catch (embedErr) {
          console.warn('[Watermark] Failed to embed PNG logo:', embedErr.message);
        }
      }

      pages.forEach((page) => {
        const { width, height } = page.getSize();

        // 1. Draw centered official ABES Autonomy Logo
        if (logoImage) {
          const logoAspect = logoImage.width / logoImage.height;
          const targetWidth = Math.min(width * 0.38, 220);
          const targetHeight = targetWidth / logoAspect;
          page.drawImage(logoImage, {
            x: (width - targetWidth) / 2,
            y: (height - targetHeight) / 2 + 35,
            width: targetWidth,
            height: targetHeight,
            opacity: 0.22,
          });
        }

        // 2. Draw watermark brand text below logo
        page.drawText('ABES Autonomy', {
          x: width / 2 - 130,
          y: height / 2 - 60,
          size: 42,
          font: helveticaBold,
          color: rgb(0.55, 0.55, 0.55),
          opacity: 0.25,
        });

        // 3. Optional user email watermark
        if (req.user?.email) {
          page.drawText(`Licensed to ${req.user.email}`, {
            x: width / 2 - 100,
            y: height / 2 - 85,
            size: 14,
            font: helvetica,
            color: rgb(0.65, 0.65, 0.65),
            opacity: 0.35,
          });
        }
      });

      const pdfBytes = await pdfDoc.save();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${(note.title || 'document').replace(/[^a-zA-Z0-9.-]/g, '_')}.pdf"`);
      return res.send(Buffer.from(pdfBytes));
    } catch (watermarkError) {
      console.warn('Watermarking error, returning raw file buffer:', watermarkError.message);
      let ext = 'pdf';
      if (contentType === 'image/jpeg') ext = 'jpg';
      else if (contentType === 'image/png') ext = 'png';
      else if (contentType === 'image/webp') ext = 'webp';

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${(note.title || 'document').replace(/[^a-zA-Z0-9.-]/g, '_')}.${ext}"`);
      return res.send(Buffer.from(arrayBuffer));
    }
  } catch (error) {
    next(error);
  }
};


/**
 * POST /api/notes
 * Create a new note (admin only).
 */
export const createNote = async (req, res, next) => {
  try {
    let parsedBranch = req.body.branch;
    if (typeof parsedBranch === 'string') {
      try {
        const parsed = JSON.parse(parsedBranch);
        if (Array.isArray(parsed)) parsedBranch = parsed;
      } catch (e) {}
    }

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

    const parsedResourceType = req.body.resourceType.toLowerCase();
    const explicitOrder =
      req.body.displayOrder !== undefined && req.body.displayOrder !== null
        ? parseInt(req.body.displayOrder, 10)
        : await getNextNoteDisplayOrder({
            subjectId: resolvedMapping.subjectId,
            subject: resolvedMapping.subject,
            year: resolvedMapping.year,
            resourceType: parsedResourceType,
          });

    const noteData = {
      title: req.body.title,
      description: req.body.description || '',
      subject: resolvedMapping.subject,
      subjectId: resolvedMapping.subjectId,
      subjectCode: resolvedMapping.subjectCode,
      branch: resolvedMapping.branch,
      year: resolvedMapping.year,
      resourceType: parsedResourceType,
      sessionYear: parsedResourceType === 'pyq' && typeof req.body.sessionYear === 'string' ? req.body.sessionYear.trim().slice(0, 32) : '',
      pdfUrl: req.body.pdfUrl,
      semester: req.body.semester ? parseInt(req.body.semester, 10) : undefined,
      unit: req.body.unit ? parseInt(req.body.unit, 10) : undefined,
      university: req.body.university || 'ABES Engineering College',
      tags: req.body.tags || [],
      imagekitFileId: req.body.imagekitFileId || '',
      imagekitFilePath: req.body.imagekitFilePath || '',
      thumbnailUrl: req.body.thumbnailUrl || '',
      uploadedBy: req.user?._id,
      isPublished: req.user?.role === 'admin',
      displayOrder: explicitOrder,
    };

    const note = await Note.create(noteData);
    await logAdminActivity(req, 'UPLOAD_NOTE', `Uploaded note: ${note.title}`, {
      role: req.user.role,
      branch: note.branch,
      subject: note.subject,
      fileName: note.title
    });
    return ApiResponse.created(res, note, 'Note created successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/notes/:id
 * Update note metadata (admin only).
 */
export const updateNote = async (req, res, next) => {
  try {
    const existingNote = await Note.findById(req.params.id);
    if (!existingNote) {
      return ApiResponse.notFound(res, 'Note not found');
    }

    // Only allow specific fields to be updated
    const allowedFields = [
      'title', 'description', 'subject', 'subjectId', 'branch', 'year',
      'resourceType', 'sessionYear', 'semester', 'unit', 'university', 'tags',
      'pdfUrl', 'imagekitFileId', 'imagekitFilePath', 'thumbnailUrl',
      'isPublished', 'displayOrder',
    ];

    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }

    // If re-mapping via subjectId, resolve canonical subject + branches automatically
    if (updates.subjectId) {
      try {
        const mapped = await resolveSubjectMappingForNote({
          subjectId: updates.subjectId,
          year: updates.year !== undefined ? updates.year : existingNote.year,
        });
        updates.subjectId = mapped.subjectId;
        updates.subjectCode = mapped.subjectCode;
        updates.subject = mapped.subject;
        updates.year = mapped.year;
        updates.branch = mapped.branch;
      } catch (mapErr) {
        if (mapErr instanceof SubjectMappingError) {
          return ApiResponse.error(res, mapErr.message, mapErr.status);
        }
        throw mapErr;
      }
    } else {
      // Normalize fields; preserve canonical subject branches unless this note is legacy (unlinked)
      if (updates.subject) updates.subject = updates.subject.toUpperCase();
      if (updates.branch) {
        if (existingNote.subjectId) {
          delete updates.branch;
        } else {
          let parsedBranch = updates.branch;
          if (typeof parsedBranch === 'string') {
            try {
              const parsed = JSON.parse(parsedBranch);
              if (Array.isArray(parsed)) parsedBranch = parsed;
            } catch (e) {}
          }
          updates.branch = Array.isArray(parsedBranch)
            ? parsedBranch.map(b => b.toLowerCase())
            : [parsedBranch.toLowerCase()];
        }
      }
      if (updates.year) updates.year = parseInt(updates.year, 10);
    }

    if (updates.resourceType) updates.resourceType = updates.resourceType.toLowerCase();
    const effectiveType = updates.resourceType || existingNote.resourceType;
    if (updates.sessionYear !== undefined) {
      updates.sessionYear =
        effectiveType === 'pyq' && typeof updates.sessionYear === 'string'
          ? updates.sessionYear.trim().slice(0, 32)
          : '';
    } else if (updates.resourceType && updates.resourceType !== 'pyq') {
      updates.sessionYear = '';
    }
    if (updates.semester) updates.semester = parseInt(updates.semester, 10);
    if (updates.unit) updates.unit = parseInt(updates.unit, 10);
    if (updates.displayOrder !== undefined && updates.displayOrder !== null) {
      updates.displayOrder = parseInt(updates.displayOrder, 10);
    }

    const note = await Note.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!note) {
      return ApiResponse.notFound(res, 'Note not found');
    }

    await invalidateNoteText(note._id);

    await logAdminActivity(req, 'UPDATE_NOTE', `Updated note: ${note.title}`, {
      role: req.user.role,
      branch: note.branch,
      subject: note.subject,
      fileName: note.title
    });
    return ApiResponse.success(res, note, 'Note updated successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/notes/reorder
 * Persist custom display order for a list of note containers (admin only).
 */
export const reorderNotes = async (req, res, next) => {
  try {
    const { noteIds, subject } = req.body;
    const operations = noteIds.map((id, index) => ({
      updateOne: {
        filter: { _id: id },
        update: { $set: { displayOrder: index } },
      },
    }));

    await Note.bulkWrite(operations, { ordered: false });

    await logAdminActivity(req, 'REORDER_NOTES', `Reordered ${noteIds.length} note container(s)`, {
      role: req.user.role,
      subject: subject ? String(subject).trim().toUpperCase() : null,
    });

    return ApiResponse.success(res, { count: noteIds.length }, 'Notes reordered successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/notes/:id
 * Delete a note (admin only). Optionally deletes the ImageKit file.
 */
export const deleteNote = async (req, res, next) => {
  try {
    const note = await Note.findById(req.params.id);

    if (!note) {
      return ApiResponse.notFound(res, 'Note not found');
    }


    // Attempt to delete from ImageKit if file ID exists
    if (note.imagekitFileId && req.query.deleteFile !== 'false') {
      const sharedCount = await Note.countDocuments({ imagekitFileId: note.imagekitFileId });
      if (sharedCount <= 1) {
        try {
          await deleteFile(note.imagekitFileId);
        } catch (ikError) {
          console.warn(`⚠️  Could not delete ImageKit file ${note.imagekitFileId}:`, ikError.message);
          // Continue with MongoDB deletion even if ImageKit fails
        }
      } else {
        console.info(`ℹ️  Skipping ImageKit deletion for ${note.imagekitFileId} as it is shared by ${sharedCount} notes.`);
      }
    }

    await Note.findByIdAndDelete(req.params.id);
    await invalidateNoteText(req.params.id);
    await logAdminActivity(req, 'DELETE_NOTE', `Deleted note: ${note.title}`, {
      role: req.user.role,
      branch: note.branch,
      subject: note.subject,
      fileName: note.title
    });
    return ApiResponse.success(res, null, 'Note deleted successfully');
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/notes/:id/view
 * Increment view count.
 */
export const incrementViewCount = async (req, res, next) => {
  try {
    const note = await Note.findByIdAndUpdate(
      req.params.id,
      { $inc: { viewCount: 1 } },
      { new: true }
    );

    if (!note) {
      return ApiResponse.notFound(res, 'Note not found');
    }

    return ApiResponse.success(res, { viewCount: note.viewCount });
  } catch (error) {
    next(error);
  }
};
