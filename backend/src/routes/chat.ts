import { Router, Response } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { auth, AuthRequest } from '../middleware/auth';
import { query } from '../db';
import { retrieveChunks, buildSystemPrompt } from '../services/rag';

const router = Router();
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// List chat sessions
router.get('/sessions', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    `SELECT id, title, document_ids, created_at, updated_at
     FROM chat_sessions WHERE user_id=$1 ORDER BY updated_at DESC`,
    [req.userId]
  );
  res.json(result.rows);
});

// Create a chat session
router.post('/sessions', auth, async (req: AuthRequest, res: Response) => {
  const { title, documentIds } = req.body;

  // Verify all documentIds belong to this user
  let validDocIds: string[] = [];
  if (documentIds && documentIds.length > 0) {
    const docCheck = await query(
      `SELECT id FROM documents WHERE id = ANY($1::uuid[]) AND user_id=$2 AND status='ready'`,
      [documentIds, req.userId]
    );
    validDocIds = docCheck.rows.map((r: any) => r.id);
  }

  const result = await query(
    `INSERT INTO chat_sessions (user_id, title, document_ids)
     VALUES ($1, $2, $3) RETURNING *`,
    [req.userId, title || 'New Chat', validDocIds]
  );

  res.status(201).json(result.rows[0]);
});

// Update session (rename or change doc scope)
router.patch('/sessions/:id', auth, async (req: AuthRequest, res: Response) => {
  const { title, documentIds } = req.body;
  const session = await query(
    'SELECT id FROM chat_sessions WHERE id=$1 AND user_id=$2',
    [req.params.id, req.userId]
  );
  if (session.rows.length === 0) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const updates: string[] = [];
  const params: any[] = [];
  let idx = 1;

  if (title !== undefined) {
    updates.push(`title=$${idx++}`);
    params.push(title);
  }
  if (documentIds !== undefined) {
    // Verify ownership
    const docCheck = await query(
      `SELECT id FROM documents WHERE id = ANY($1::uuid[]) AND user_id=$2 AND status='ready'`,
      [documentIds, req.userId]
    );
    const validIds = docCheck.rows.map((r: any) => r.id);
    updates.push(`document_ids=$${idx++}`);
    params.push(validIds);
  }

  if (updates.length === 0) {
    res.status(400).json({ error: 'Nothing to update' });
    return;
  }

  updates.push(`updated_at=NOW()`);
  params.push(req.params.id, req.userId);

  const result = await query(
    `UPDATE chat_sessions SET ${updates.join(', ')} WHERE id=$${idx++} AND user_id=$${idx} RETURNING *`,
    params
  );
  res.json(result.rows[0]);
});

// Delete a session
router.delete('/sessions/:id', auth, async (req: AuthRequest, res: Response) => {
  const result = await query(
    'DELETE FROM chat_sessions WHERE id=$1 AND user_id=$2 RETURNING id',
    [req.params.id, req.userId]
  );
  if (result.rows.length === 0) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  res.status(204).send();
});

// Get messages in a session
router.get('/sessions/:id/messages', auth, async (req: AuthRequest, res: Response) => {
  const session = await query(
    'SELECT id FROM chat_sessions WHERE id=$1 AND user_id=$2',
    [req.params.id, req.userId]
  );
  if (session.rows.length === 0) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const messages = await query(
    `SELECT id, role, content, sources, created_at
     FROM chat_messages WHERE session_id=$1 AND user_id=$2 ORDER BY created_at ASC`,
    [req.params.id, req.userId]
  );
  res.json(messages.rows);
});

// Send a message (streaming SSE)
router.post('/sessions/:id/messages', auth, async (req: AuthRequest, res: Response) => {
  const userId = req.userId!;
  const { content } = req.body;

  if (!content?.trim()) {
    res.status(400).json({ error: 'Message content required' });
    return;
  }

  const sessionResult = await query(
    'SELECT id, document_ids FROM chat_sessions WHERE id=$1 AND user_id=$2',
    [req.params.id, userId]
  );
  if (sessionResult.rows.length === 0) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const session = sessionResult.rows[0];
  const documentIds: string[] = session.document_ids?.length > 0 ? session.document_ids : [];

  // SSE setup
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (data: object) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    // Save user message
    await query(
      `INSERT INTO chat_messages (session_id, user_id, role, content) VALUES ($1, $2, 'user', $3)`,
      [session.id, userId, content.trim()]
    );

    // Retrieve relevant chunks (always filtered by userId for privacy)
    const chunks = await retrieveChunks(userId, content, documentIds.length > 0 ? documentIds : undefined);

    const systemPrompt = buildSystemPrompt(chunks);

    // Get conversation history (last 10 messages for context)
    const history = await query(
      `SELECT role, content FROM chat_messages
       WHERE session_id=$1 AND user_id=$2 AND role IN ('user','assistant')
       ORDER BY created_at DESC LIMIT 10`,
      [session.id, userId]
    );
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = history.rows
      .reverse()
      .slice(0, -1) // exclude the message we just saved
      .concat([{ role: 'user', content: content.trim() }])
      .map((m: any) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

    // Stream from Claude
    let fullResponse = '';

    const stream = anthropic.messages.stream({
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      system: systemPrompt,
      messages,
    });

    for await (const event of stream) {
      if (
        event.type === 'content_block_delta' &&
        event.delta.type === 'text_delta'
      ) {
        fullResponse += event.delta.text;
        send({ type: 'delta', text: event.delta.text });
      }
    }

    // Build source metadata for the response
    const sources = chunks.map((c) => ({
      documentId: c.document_id,
      documentName: c.document_name,
      pageNumber: c.page_number,
      excerpt: c.content.slice(0, 200) + (c.content.length > 200 ? '…' : ''),
      similarity: Math.round(c.similarity * 100) / 100,
    }));

    // Save assistant message
    await query(
      `INSERT INTO chat_messages (session_id, user_id, role, content, sources) VALUES ($1, $2, 'assistant', $3, $4)`,
      [session.id, userId, fullResponse, JSON.stringify(sources)]
    );

    // Update session title from first message if still default
    if (session.title === 'New Chat' || !session.title) {
      const autoTitle = content.trim().slice(0, 60);
      await query(
        `UPDATE chat_sessions SET title=$1, updated_at=NOW() WHERE id=$2`,
        [autoTitle, session.id]
      );
    } else {
      await query('UPDATE chat_sessions SET updated_at=NOW() WHERE id=$1', [session.id]);
    }

    send({ type: 'sources', sources });
    send({ type: 'done' });
    res.end();
  } catch (err: any) {
    console.error('Chat error:', err);
    send({ type: 'error', message: err.message || 'Chat failed' });
    res.end();
  }
});

export default router;
