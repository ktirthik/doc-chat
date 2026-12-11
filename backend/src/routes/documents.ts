import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { auth, AuthRequest } from '../middleware/auth';
import { query } from '../db';
import { extractPDFPages, chunkPageText } from '../services/pdf';
import { generateEmbeddings } from '../services/embeddings';

const router = Router();

const uploadDir = process.env.UPLOAD_DIR || './uploads';

function getUserUploadDir(userId: string): string {
  const dir = path.join(uploadDir, userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const storage = multer.diskStorage({
  destination: (req: any, _file, cb) => {
    const dir = getUserUploadDir(req.userId!);
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Only PDF files are accepted'));
    }
  },
});

async function processDocument(documentId: string, userId: string, filePath: string) {
  try {
    const { pages, pageCount } = await extractPDFPages(filePath);

    // Build all chunks across all pages
    const allChunks: Array<{ content: string; pageNum: number; chunkIndex: number }> = [];
    for (const page of pages) {
      const chunks = chunkPageText(page);
      allChunks.push(...chunks);
    }

    if (allChunks.length === 0) {
      await query(
        `UPDATE documents SET status='error', error_message='No text could be extracted from PDF' WHERE id=$1`,
        [documentId]
      );
      return;
    }

    // Generate embeddings in batch
    const texts = allChunks.map((c) => c.content);
    const embeddings = await generateEmbeddings(texts);

    // Insert all chunks
    for (let i = 0; i < allChunks.length; i++) {
      const chunk = allChunks[i];
      const embedding = embeddings[i];
      const embStr = `[${embedding.join(',')}]`;

      await query(
        `INSERT INTO document_chunks (document_id, user_id, content, page_number, chunk_index, embedding)
         VALUES ($1, $2, $3, $4, $5, $6::vector)`,
        [documentId, userId, chunk.content, chunk.pageNum, chunk.chunkIndex, embStr]
      );
    }

    await query(
      `UPDATE documents SET status='ready', page_count=$1, chunk_count=$2, updated_at=NOW() WHERE id=$3`,
      [pageCount, allChunks.length, documentId]
    );
  } catch (err: any) {
    console.error('Processing error:', err);
    await query(
      `UPDATE documents SET status='error', error_message=$1 WHERE id=$2`,
      [err.message || 'Processing failed', documentId]
    );
  }
}

// Upload a document
router.post('/', auth, upload.single('file'), async (req: AuthRequest, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'No file uploaded' });
    return;
  }

  const userId = req.userId!;
  const originalFilename = req.file.originalname;
  const filePath = req.file.path;
  const fileSize = req.file.size;

  try {
    // If a document with the same filename exists for this user, replace it
    const existing = await query(
      'SELECT id, file_path FROM documents WHERE user_id=$1 AND original_filename=$2',
      [userId, originalFilename]
    );

    if (existing.rows.length > 0) {
      const old = existing.rows[0];
      // Delete old file from disk
      if (fs.existsSync(old.file_path)) fs.unlinkSync(old.file_path);
      // Delete old document (cascades to chunks)
      await query('DELETE FROM documents WHERE id=$1 AND user_id=$2', [old.id, userId]);
    }

    const result = await query(
      `INSERT INTO documents (user_id, original_filename, file_path, file_size, mime_type, status)
       VALUES ($1, $2, $3, $4, $5, 'processing')
       RETURNING id, original_filename, status, created_at`,
      [userId, originalFilename, filePath, fileSize, req.file.mimetype]
    );

    const doc = result.rows[0];

    // Process asynchronously so we can return immediately
    setImmediate(() => processDocument(doc.id, userId, filePath));

    res.status(202).json({
      id: doc.id,
      name: doc.original_filename,
      status: 'processing',
      createdAt: doc.created_at,
    });
  } catch (err) {
    // Clean up uploaded file on error
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// List documents for the authenticated user
router.get('/', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    `SELECT id, original_filename AS name, status, file_size, page_count, chunk_count, error_message, created_at, updated_at
     FROM documents WHERE user_id=$1 ORDER BY created_at DESC`,
    [req.userId]
  );
  res.json(result.rows);
});

// Get a single document (ownership enforced)
router.get('/:id', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    `SELECT id, original_filename AS name, status, file_size, page_count, chunk_count, error_message, created_at
     FROM documents WHERE id=$1 AND user_id=$2`,
    [req.params.id, req.userId]
  );

  if (result.rows.length === 0) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  res.json(result.rows[0]);
});

// Delete a document and all its data
router.delete('/:id', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    'SELECT id, file_path FROM documents WHERE id=$1 AND user_id=$2',
    [req.params.id, req.userId]
  );

  if (result.rows.length === 0) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  const doc = result.rows[0];

  // Delete file from disk first
  if (fs.existsSync(doc.file_path)) {
    fs.unlinkSync(doc.file_path);
  }

  // Delete from DB (cascades to chunks)
  await query('DELETE FROM documents WHERE id=$1 AND user_id=$2', [doc.id, req.userId]);

  res.status(204).send();
});

export default router;
