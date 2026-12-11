# CLAUDE.md – DocChat

## Project

RAG-based document Q&A app. Users upload PDFs, ask questions, get cited answers.

## Stack

- **Frontend**: Next.js 14 (App Router), TypeScript, Tailwind CSS — `/frontend`
- **Backend**: Express, TypeScript — `/backend`
- **DB**: PostgreSQL 16 + pgvector (Docker)
- **Embeddings**: OpenAI `text-embedding-3-small`
- **LLM**: Anthropic Claude claude-sonnet-4-6
- **Auth**: JWT (jsonwebtoken) + bcrypt

## Rules

- Every DB query that touches documents or chunks MUST include `user_id = $N` — this is the primary privacy control.
- Never return document content from one user's documents to another user.
- When a document is deleted: delete file from disk first, then DB (cascade handles chunks).
- When re-uploading a file with the same name: delete the old document and all its chunks before inserting the new one.
- Config comes only from `backend/src/config/env.ts` (Zod, strict). Never read `process.env` elsewhere.
- Retrieval must filter `user_id`, `is_active` and `status='ready'`.
- Use `setImmediate` for background PDF processing — the upload route returns 202 immediately.
- The RAG retrieval always passes `userId` and optionally `documentIds` (never queries all users).
- SSE streaming: always send `data: {...}\n\n` format with type field (`delta`, `sources`, `done`, `error`).
- JWT secret must come from env — never hardcode.

## Key files

- `backend/src/services/pdf.ts` — PDF extraction + chunking
- `backend/src/services/embeddings.ts` — OpenAI embedding calls
- `backend/src/services/rag.ts` — vector search + system prompt builder
- `backend/src/routes/documents.ts` — upload, list, delete (with hard delete)
- `backend/src/routes/chat.ts` — SSE streaming chat
- `frontend/src/app/chat/page.tsx` — main UI

## Running locally

```bash
cp .env.example .env  # fill in OPENAI_API_KEY and ANTHROPIC_API_KEY
docker-compose up -d
npm run setup         # installs deps + runs migrations
npm run dev           # starts frontend:3000 and backend:3001
```

## Decisions made

- pgvector over a dedicated vector DB (fewer moving parts, SQL joins work)
- Synchronous PDF processing (simpler than a queue for this scale)
- SSE over WebSockets (HTTP, stateless, easier to debug)
- JWT in localStorage (trade-off: simpler but not httpOnly — noted in README)
- Single conversation per user (`chat_messages` has no session id); replace-on-reupload via `version`/`is_active`
