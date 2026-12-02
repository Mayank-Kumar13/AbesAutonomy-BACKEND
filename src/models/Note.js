import mongoose from 'mongoose';

const RESOURCE_TYPES = ['theory', 'assignment', 'question_bank', 'pyq', 'handwritten', 'syllabus'];
const BRANCHES = ['cse', 'it', 'me', 'aids', 'ds', 'aiml', 'ece', 'elce', 'electrical', 'electronics', 'common'];

const noteSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, 'Title is required'],
      trim: true,
      maxlength: [200, 'Title cannot exceed 200 characters'],
    },
    description: {
      type: String,
      trim: true,
      maxlength: [1000, 'Description cannot exceed 1000 characters'],
      default: '',
    },
    subject: {
      type: String,
      required: [true, 'Subject is required'],
      trim: true,
      uppercase: true,
    },
    subjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subject',
      default: null,
    },
    subjectCode: {
      type: String,
      trim: true,
      uppercase: true,
      default: '',
    },
    branch: {
      type: [{
        type: String,
        enum: {
          values: BRANCHES,
          message: 'Branch must be one of: ' + BRANCHES.join(', '),
        },
        lowercase: true,
      }],
      required: [true, 'Branch is required'],
    },
    year: {
      type: Number,
      required: [true, 'Year is required'],
      min: [1, 'Year must be between 1 and 4'],
      max: [4, 'Year must be between 1 and 4'],
    },
    semester: {
      type: Number,
      min: [1, 'Semester must be between 1 and 8'],
      max: [8, 'Semester must be between 1 and 8'],
    },
    resourceType: {
      type: String,
      required: [true, 'Resource type is required'],
      enum: {
        values: RESOURCE_TYPES,
        message: 'Resource type must be one of: ' + RESOURCE_TYPES.join(', '),
      },
      lowercase: true,
    },
    sessionYear: {
      type: String,
      trim: true,
      maxlength: [32, 'Session year cannot exceed 32 characters'],
      default: '',
    },
    unit: {
      type: Number,
      min: [1, 'Unit must be between 1 and 10'],
      max: [10, 'Unit must be between 1 and 10'],
    },
    university: {
      type: String,
      trim: true,
      default: 'ABES Engineering College',
    },
    tags: {
      type: [String],
      default: [],
    },

    // ─── ImageKit fields ────────────────────────────
    pdfUrl: {
      type: String,
      required: [true, 'PDF URL is required'],
    },
    imagekitFileId: {
      type: String,
      default: '',
    },
    imagekitFilePath: {
      type: String,
      default: '',
    },
    thumbnailUrl: {
      type: String,
      default: '',
    },

    // ─── Supabase Storage fields (Fallback & Sync) ──
    supabasePath: {
      type: String,
      default: '',
    },
    supabaseUrl: {
      type: String,
      default: '',
    },

    // ─── Metadata ───────────────────────────────────
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    viewCount: {
      type: Number,
      default: 0,
    },
    downloadCount: {
      type: Number,
      default: 0,
    },
    isPublished: {
      type: Boolean,
      default: true,
    },
    displayOrder: {
      type: Number,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// ─── Indexes ──────────────────────────────────────────
// Primary compound index for the main filter query
noteSchema.index({ branch: 1, year: 1, resourceType: 1, subject: 1 });

// Subject + unit + custom display order lookup
noteSchema.index({ subject: 1, unit: 1, displayOrder: 1 });
noteSchema.index({ subjectId: 1, year: 1, resourceType: 1, isPublished: 1 });

// Published filter
noteSchema.index({ isPublished: 1 });

// Text search index
noteSchema.index(
  { title: 'text', description: 'text', subject: 'text', tags: 'text' },
  { weights: { title: 10, subject: 5, tags: 3, description: 1 } }
);

// ─── Statics ──────────────────────────────────────────
noteSchema.statics.RESOURCE_TYPES = RESOURCE_TYPES;
noteSchema.statics.BRANCHES = BRANCHES;

const Note = mongoose.model('Note', noteSchema);

export default Note;
export { RESOURCE_TYPES, BRANCHES };
