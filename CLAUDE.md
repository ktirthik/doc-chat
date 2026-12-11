# CLAUDE.md – DocChat

## Stack

- **Frontend**: Next.js 14 (App Router), TypeScript, Tailwind CSS, Lucide icons — `/frontend`
- **Backend**: Express, TypeScript, Zod — `/backend`
- **Database**: PostgreSQL with `pgvector` (`vector(768)`)
- **Local AI**: Docker Compose + Ollama — `nomic-embed-text` for embeddings, `qwen2.5:3b` for grounded JSON chat & summaries. Zero external API keys.

## Security

Every query to `documents`, `document_chunks`, or `chat_messages` MUST filter by `user_id` extracted from the verified auth middleware. No exceptions — this is the primary privacy control.

## RAG Grounding

- Temperature must be `0`.
- Return structured JSON: `{ answer, citations: [{ documentId, filename, pageNumber, quote }], grounded }`.
- If similarity < 0.28 or the context lacks the answer, refuse cleanly without guessing. Never fabricate facts from outside the retrieved chunks.

## Versioning & Deletes

- Re-uploading a file with the same filename supersedes older versions (`is_active = false`) inside a transaction. The old version stays active until the new one finishes processing.
- Deleting a document must delete the disk file first, then the DB row. The cascade constraint handles vector chunks automatically.

## Git Discipline

Commit cleanly after each major feature milestone.
