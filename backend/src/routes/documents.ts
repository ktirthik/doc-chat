import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { auth, AuthRequest } from '../middleware/auth';
import { pool, query } from '../db';
import { env } from '../config/env';
import { extractDocument } from '../services/extract';
import { chunkDocument } from '../services/chunker';
import { generateDocumentSummary } from '../services/summary';
import { generateEmbeddings } from '../services/embeddings';

const router = Router();

// ---------------------------------------------------------------------------
// Multer — multi-format file storage
// ---------------------------------------------------------------------------

const ALLOWED_EXTS = new Set(['.pdf', '.txt', '.md', '.docx']);
const ALLOWED_MIME = new Set([
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const storage = multer.diskStorage({
  destination: (req: any, _file, cb) => {
    const dir = path.join(env.UPLOAD_DIR, req.user!.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  // Preserve extension so the extractor can dispatch by type.
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTS.has(ext) || ALLOWED_MIME.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF, TXT, MD, and DOCX files are accepted'));
    }
  },
});

function removeFile(p: string) {
  try { fs.unlinkSync(p); } catch {}
}

// ---------------------------------------------------------------------------
// Background processing
// ---------------------------------------------------------------------------

async function processDocument(
  documentId: string,
  userId: string,
  filePath: string,
  originalFilename: string,
) {
  try {
    // 1. Extract text (multi-format, table-aware for PDFs)
    const { pages, fullText } = await extractDocument(
      filePath,
      originalFilename,
      env.LLAMA_CLOUD_API_KEY,
    );
    if (pages.length === 0 || !fullText.trim()) {
      throw new Error('No text could be extracted from this document');
    }

    // 2. Chunk + generate summary in parallel (summary doesn't block chunking)
    const [summaryResult, chunks] = await Promise.all([
      generateDocumentSummary(fullText).catch(err => {
        console.warn('Summary generation failed (non-fatal):', err);
        return null;
      }),
      Promise.resolve(chunkDocument(pages)),
    ]);

    if (chunks.length === 0) throw new Error('Document produced no chunks after splitting');

    // 3. Batch-embed all chunks
    const embeddings = await generateEmbeddings(chunks.map(c => c.content));

    // 4. Atomically: insert chunks, deactivate old version, activate new version
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Guard: ensure this document wasn't deleted while we were extracting
      const guard = await client.query(
        `SELECT filename FROM documents WHERE id=$1 AND user_id=$2 FOR UPDATE`,
        [documentId, userId],
      );
      if (guard.rowCount === 0) {
        await client.query('ROLLBACK');
        return; // Document was deleted; discard work silently
      }
      const { filename } = guard.rows[0];

      // Insert all chunks
      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i];
        await client.query(
          `INSERT INTO document_chunks
             (document_id, user_id, content, page_number, chunk_index, embedding)
           VALUES ($1,$2,$3,$4,$5,$6::vector)`,
          [documentId, userId, c.content, c.pageNum, i, `[${embeddings[i].join(',')}]`],
        );
      }

      // Deactivate all previously active versions of this filename
      const oldDocs = await client.query(
        `UPDATE documents SET is_active=FALSE
          WHERE user_id=$1 AND filename=$2 AND id != $3 AND is_active
          RETURNING id, file_path`,
        [userId, filename, documentId],
      );

      // Delete chunks of now-deactivated versions
      if ((oldDocs.rowCount ?? 0) > 0) {
        const oldIds = oldDocs.rows.map((r: any) => r.id);
        await client.query(
          `DELETE FROM document_chunks
            WHERE document_id = ANY($1::uuid[]) AND user_id=$2`,
          [oldIds, userId],
        );
      }

      // Mark the new version ready and active, save summary
      await client.query(
        `UPDATE documents
            SET is_active=TRUE,
                status='ready',
                summary=$3,
                suggested_questions=$4
          WHERE id=$1 AND user_id=$2`,
        [
          documentId,
          userId,
          summaryResult?.summary ?? null,
          summaryResult ? JSON.stringify(summaryResult.suggestedQuestions) : null,
        ],
      );

      await client.query('COMMIT');

      // Post-commit cleanup of old files (non-critical)
      for (const old of oldDocs.rows) removeFile(old.file_path);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err: any) {
    console.error('processDocument error:', err);
    await query(
      `UPDATE documents SET status='failed' WHERE id=$1 AND user_id=$2`,
      [documentId, userId],
    ).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Upload handler (shared by /upload and / for backward compat)
// ---------------------------------------------------------------------------

function handleUpload(req: AuthRequest, res: Response) {
  upload.single('file')(req as any, res as any, async (uploadErr: any) => {
    if (uploadErr) {
      res.status(400).json({ error: uploadErr.message });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }

    const userId = req.user!.id;
    const filename = path.basename(req.file.originalname);
    const filePath = req.file.path;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Lock on the latest existing version to get a stable version number
      const prev = await client.query(
        `SELECT id, version FROM documents
          WHERE user_id=$1 AND filename=$2
          ORDER BY version DESC LIMIT 1 FOR UPDATE`,
        [userId, filename],
      );
      const nextVersion = (prev.rows[0]?.version ?? 0) + 1;

      // Insert new version as *inactive* — it becomes active once processing finishes.
      // The old version (if any) keeps is_active=TRUE so answers keep working.
      const ins = await client.query(
        `INSERT INTO documents (user_id, filename, version, file_path, is_active)
         VALUES ($1,$2,$3,$4,FALSE)
         RETURNING id, filename, version, status, created_at`,
        [userId, filename, nextVersion, filePath],
      );

      await client.query('COMMIT');

      const doc = ins.rows[0];
      setImmediate(() => processDocument(doc.id, userId, filePath, filename));
      res.status(202).json(doc);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      removeFile(filePath);
      console.error('Upload error:', err);
      res.status(500).json({ error: 'Upload failed' });
    } finally {
      client.release();
    }
  });
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Canonical upload endpoint (spec requirement)
router.post('/upload', auth, handleUpload);
// Backward-compat alias (frontend currently calls POST /api/documents)
router.post('/', auth, handleUpload);

router.get('/', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    `SELECT d.id, d.filename, d.version, d.status,
            d.summary, d.suggested_questions, d.created_at,
            (SELECT COUNT(*)::int
               FROM document_chunks c
              WHERE c.document_id=d.id AND c.user_id=d.user_id) AS chunk_count,
            (SELECT COALESCE(MAX(page_number),0)
               FROM document_chunks c
              WHERE c.document_id=d.id AND c.user_id=d.user_id) AS page_count
       FROM documents d
      WHERE d.user_id=$1 AND d.is_active
      ORDER BY d.created_at DESC`,
    [req.user!.id],
  );
  res.json(result.rows);
});

router.delete('/:id', auth, async (req: AuthRequest, res: Response) => {
  const found = await query(
    `SELECT id, file_path FROM documents WHERE id=$1 AND user_id=$2`,
    [req.params.id, req.user!.id],
  ).catch(() => null);

  if (!found || found.rows.length === 0) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }

  const doc = found.rows[0];
  // Cascade in schema removes document_chunks automatically
  await query('DELETE FROM documents WHERE id=$1 AND user_id=$2', [doc.id, req.user!.id]);
  removeFile(doc.file_path);
  res.status(204).send();
});

export default router;
