import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { auth, AuthRequest } from '../middleware/auth';
import { pool, query } from '../db';
import { env } from '../config/env';
import { extractPDFPages, chunkPageText } from '../services/pdf';
import { generateEmbeddings } from '../services/embeddings';

const router = Router();

const storage = multer.diskStorage({
  destination: (req: any, _file, cb) => {
    const dir = path.join(env.UPLOAD_DIR, req.user!.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, _file, cb) => cb(null, `${uuidv4()}.pdf`),
});

const upload = multer({
  storage,
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) =>
    file.mimetype === 'application/pdf' ? cb(null, true) : cb(new Error('Only PDF files are accepted')),
});

function removeFile(p: string) {
  try {
    fs.unlinkSync(p);
  } catch {}
}

async function processDocument(documentId: string, userId: string, filePath: string) {
  try {
    const { pages } = await extractPDFPages(filePath);
    const allChunks = pages.flatMap((p) => chunkPageText(p));
    if (allChunks.length === 0) {
      throw new Error('No text could be extracted (scanned PDFs are not supported)');
    }

    const embeddings = await generateEmbeddings(allChunks.map((c) => c.content));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Abort if the document was deleted or superseded while we were embedding.
      const still = await client.query(
        `SELECT 1 FROM documents WHERE id=$1 AND user_id=$2 AND is_active FOR UPDATE`,
        [documentId, userId]
      );
      if (still.rowCount === 0) {
        await client.query('ROLLBACK');
        return;
      }
      for (let i = 0; i < allChunks.length; i++) {
        const c = allChunks[i];
        await client.query(
          `INSERT INTO document_chunks (document_id, user_id, content, page_number, chunk_index, embedding)
           VALUES ($1,$2,$3,$4,$5,$6::vector)`,
          [documentId, userId, c.content, c.pageNum, i, `[${embeddings[i].join(',')}]`]
        );
      }
      await client.query(`UPDATE documents SET status='ready' WHERE id=$1 AND user_id=$2`, [documentId, userId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err: any) {
    console.error('Processing error:', err);
    await query(`UPDATE documents SET status='failed' WHERE id=$1 AND user_id=$2`, [documentId, userId]).catch(() => {});
  }
}

router.post('/', auth, (req: AuthRequest, res: Response) => {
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
      const prev = await client.query(
        `SELECT id, version, file_path FROM documents
          WHERE user_id=$1 AND filename=$2 AND is_active FOR UPDATE`,
        [userId, filename]
      );
      const prevRow = prev.rows[0];
      if (prevRow) {
        // Old version stops serving answers immediately; its chunks are purged.
        await client.query(`UPDATE documents SET is_active=FALSE WHERE id=$1`, [prevRow.id]);
        await client.query(`DELETE FROM document_chunks WHERE document_id=$1 AND user_id=$2`, [prevRow.id, userId]);
      }
      const ins = await client.query(
        `INSERT INTO documents (user_id, filename, version, file_path)
         VALUES ($1,$2,$3,$4) RETURNING id, filename, version, status, created_at`,
        [userId, filename, (prevRow?.version ?? 0) + 1, filePath]
      );
      await client.query('COMMIT');

      if (prevRow) removeFile(prevRow.file_path);
      const doc = ins.rows[0];
      setImmediate(() => processDocument(doc.id, userId, filePath));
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
});

router.get('/', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    `SELECT d.id, d.filename, d.version, d.status, d.summary, d.suggested_questions, d.created_at,
            (SELECT COUNT(*)::int FROM document_chunks c WHERE c.document_id=d.id AND c.user_id=d.user_id) AS chunk_count,
            (SELECT COALESCE(MAX(page_number),0) FROM document_chunks c WHERE c.document_id=d.id AND c.user_id=d.user_id) AS page_count
       FROM documents d WHERE d.user_id=$1 AND d.is_active ORDER BY d.created_at DESC`,
    [req.user!.id]
  );
  res.json(result.rows);
});

router.delete('/:id', auth, async (req: AuthRequest, res: Response) => {
  const found = await query(
    `SELECT id, file_path FROM documents WHERE id=$1 AND user_id=$2`,
    [req.params.id, req.user!.id]
  ).catch(() => null);
  if (!found || found.rows.length === 0) {
    res.status(404).json({ error: 'Document not found' });
    return;
  }
  const doc = found.rows[0];
  await query('DELETE FROM documents WHERE id=$1 AND user_id=$2', [doc.id, req.user!.id]);
  removeFile(doc.file_path);
  res.status(204).send();
});

export default router;
