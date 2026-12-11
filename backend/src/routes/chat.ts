import { Router, Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { auth, AuthRequest } from '../middleware/auth';
import { query } from '../db';
import { env } from '../config/env';
import { retrieveChunks, buildSystemPrompt } from '../services/rag';

const router = Router();
const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

router.get('/messages', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    `SELECT id, role, content, citations, created_at FROM chat_messages
      WHERE user_id=$1 ORDER BY created_at ASC`,
    [req.user!.id]
  );
  res.json(result.rows);
});

router.delete('/messages', auth, async (req: AuthRequest, res: Response) => {
  await query('DELETE FROM chat_messages WHERE user_id=$1', [req.user!.id]);
  res.status(204).send();
});

router.post('/messages', auth, async (req: AuthRequest, res: Response) => {
  const userId = req.user!.id;
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  const documentIds: string[] = Array.isArray(req.body?.documentIds)
    ? req.body.documentIds.filter((x: unknown) => typeof x === 'string')
    : [];

  if (!content) {
    res.status(400).json({ error: 'Message content required' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    const history = await query(
      `SELECT role, content FROM chat_messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10`,
      [userId]
    );
    await query(`INSERT INTO chat_messages (user_id, role, content) VALUES ($1,'user',$2)`, [userId, content]);

    const chunks = await retrieveChunks(userId, content, documentIds.length ? documentIds : undefined);
    const messages = [
      ...history.rows.reverse().map((m: any) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      { role: 'user' as const, content },
    ];

    let full = '';
    const stream = anthropic.messages.stream({
      model: env.CHAT_MODEL,
      max_tokens: 2048,
      system: buildSystemPrompt(chunks),
      messages,
    });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        full += event.delta.text;
        send({ type: 'delta', text: event.delta.text });
      }
    }

    const citations = chunks.map((c) => ({
      documentId: c.document_id,
      filename: c.filename,
      pageNumber: c.page_number,
      excerpt: c.content.slice(0, 200) + (c.content.length > 200 ? '…' : ''),
      similarity: Math.round(c.similarity * 100) / 100,
    }));
    await query(
      `INSERT INTO chat_messages (user_id, role, content, citations) VALUES ($1,'assistant',$2,$3)`,
      [userId, full, JSON.stringify(citations)]
    );
    send({ type: 'sources', sources: citations });
    send({ type: 'done' });
  } catch (err: any) {
    console.error('Chat error:', err);
    send({ type: 'error', message: 'Chat failed' });
  }
  res.end();
});

export default router;
