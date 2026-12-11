# DocChat – Chat With Your Documents

RAG-based document Q&A. Upload PDFs, ask questions in plain language, get cited answers.

---

## Running it (one command)

**Prerequisites**: Docker with Compose, an OpenAI API key, an Anthropic API key.

```bash
cp .env.example .env
# Open .env and set OPENAI_API_KEY, ANTHROPIC_API_KEY and JWT_SECRET (openssl rand -hex 32)
docker-compose up --build
```

That's it. Docker Compose starts PostgreSQL (with pgvector), builds and starts the Express backend and the Next.js frontend, and runs DB migrations automatically on first boot.

Open **http://localhost:3000**, sign up, upload a PDF, and start chatting.

> **Ports used**: 3000 (frontend), 3001 (backend), 5432 (postgres — only needed if you connect directly).

---

## Local dev (without Docker for the app)

If you want hot-reload while developing:

```bash
cp .env.example .env           # fill in keys
docker-compose up -d postgres  # only postgres in Docker
npm run setup                  # installs deps + waits for DB + runs migrations
npm run dev                    # starts frontend :3000 and backend :3001 with hot-reload
```

---

## How it works

### Upload flow

1. User uploads a PDF via the sidebar
2. Backend saves file to `./uploads/{userId}/{uuid}.pdf`
3. `pdf-parse` extracts text page-by-page, sorting text items by y-position to restore reading order (important for tables — columns are split by horizontal position, then rows by vertical position)
4. Each page is split into ~900-char chunks with 150-char overlap at paragraph/sentence boundaries
5. Chunks are embedded in batches via OpenAI `text-embedding-3-small` (1536 dims)
6. Chunks + embeddings stored in PostgreSQL with a pgvector column
7. Document status set to `ready`; frontend polls every 3 seconds

### Chat flow

1. User types a question
2. Backend embeds the query with the same model
3. pgvector cosine similarity search retrieves the top-6 most relevant chunks, **always filtered by `user_id`**
4. Claude claude-sonnet-4-6 is called with a strict system prompt containing only those chunks, instructed to cite sources inline
5. Response streams via SSE (`text/event-stream`) — tokens appear as they're generated
6. Sources (document name, page, excerpt, similarity %) are attached to the assistant message after streaming ends

### Privacy

Every single DB query that touches documents or chunks includes `AND user_id = $N`. This is enforced at the data layer, not the application layer — there is no codepath that can return another user's documents. Files live at `uploads/{userId}/`, keeping storage isolated per user.

---

## Decisions & trade-offs

### pgvector over Pinecone / Qdrant
Fewer moving parts, and privacy filtering (`AND user_id = $N`) is part of the same SQL query as the similarity search. With a separate vector DB you have to trust that the client filter is never bypassed — here there is no way to query without it. Trade-off: HNSW indexes use more memory and build slower than ivfflat, and a dedicated vector DB would scale further.

### Synchronous PDF processing
The upload route fires `setImmediate` and returns 202 immediately; the actual work (extract → embed → insert) happens on the event loop in the background. This is fine for documents up to a few hundred pages (~10–30 seconds). The alternative — a job queue (BullMQ + Redis) — adds two services and meaningful complexity for no gain at this scale. I'd add it before scaling past a few hundred concurrent uploads.

### Replace-on-reupload versioning
Uploading `policy.pdf` again deletes the old document (file on disk + all chunks in DB) and re-processes the new file. The original filename is the document identity. This is exactly what the user asked for ("I can't have answers coming from the old one") and is simpler than multi-version history. Atomic: the old document is deleted before the new one is inserted, so there's no window where both exist.

### SSE over WebSockets
SSE is plain HTTP — it works through proxies, CDNs and load balancers with no extra configuration, is visible in browser DevTools Network tab, and doesn't need a connection registry on the server. The only thing WebSockets would add is bidirectional messaging, which turn-based chat doesn't need.

### JWT in localStorage
The right production choice is httpOnly cookies (immune to XSS token theft), which also requires CSRF protection and same-origin cookie scoping. For this scope, localStorage with a 7-day JWT is a deliberate simplification I document rather than paper over.

### OpenAI for embeddings + Anthropic for chat
Anthropic doesn't have a standalone embeddings API. `text-embedding-3-small` is fast ($0.02/1M tokens), widely used, and 1536-dimensional — well above the threshold where more dimensions stop helping for this retrieval task. Using a single vendor would mean Voyage AI (Anthropic's recommended partner); I picked the more familiar option to reduce integration risk.

---

## What I chose not to build

| Thing | Why not |
|---|---|
| OCR for scanned PDFs | `pdf-parse` extracts the text layer only. Scanned-only PDFs (pure images) need Tesseract. The app shows an error if extraction yields nothing. |
| Job queue (BullMQ + Redis) | Adds two services. `setImmediate` is enough for the expected document sizes. |
| Multi-version document history | Adds UI complexity. Replace-on-reupload is exactly what early users asked for. |
| Document summary on upload | Needs an extra LLM call per upload. Useful, not critical for V1. |
| Rate limiting / usage caps | Out of scope; important before any public launch. |

---

## Biggest risks

1. **PDF quality**: Complex multi-column layouts, scanned documents, or PDFs that are images will produce garbled or empty chunks. Users need text-layer PDFs (most modern PDFs are, but it's worth noting).
2. **Chunk boundary cuts**: A key sentence that spans two chunks may be partially retrieved. Overlap mitigates this — an `answer` near a chunk boundary will appear in both chunks' tails/heads. Semantic chunking would do better but adds an LLM call per document.
3. **Embedding model lock-in**: If OpenAI deprecates `text-embedding-3-small` or changes its output, all stored embeddings become stale and would need re-generation (expensive at scale). Mitigated by storing the raw text, which allows re-embedding.
4. **No rate limiting**: The embeddings and chat endpoints are expensive. A user could exhaust API credits quickly.
5. **JWT in localStorage**: Vulnerable to XSS on the same origin. Acceptable for a demo.

---

## Schema

```
users           (id, email, password_hash, created_at)
documents       (id, user_id, filename, version, is_active, file_path, summary,
                 suggested_questions jsonb, status processing|ready|failed, created_at)
document_chunks (id, document_id -> documents ON DELETE CASCADE, user_id, content,
                 page_number, chunk_index, embedding vector(1536))
chat_messages   (id, user_id, role, content, citations jsonb, created_at)
```

Indexes: HNSW on `document_chunks.embedding` (cosine), B-tree on `(user_id, document_id)`, and a partial unique index so a user can have only one *active* version of a filename.

Re-uploading a filename bumps `version`, sets the old row `is_active = false`, and purges its chunks and file in the same transaction, so retrieval (which requires `is_active AND status = 'ready'`) can never return text from a superseded version.

`summary` and `suggested_questions` exist in the schema but are not populated yet.

---

## AI setup

See `CLAUDE.md` for the prompt used with Claude Code.

**Places the AI was wrong, and how each was caught:**

1. *Invalid Dockerfile line.* The frontend Dockerfile contained `COPY --from=builder /app/public ./public 2>/dev/null || true`. `COPY` is not a shell command, so redirection and `|| true` are not valid there and the build would fail. Neither `tsc` nor `next build` can see this; I caught it re-reading the file against the Dockerfile reference and removed the line (the app has no `public/` dir).
2. *Compose default contradicting the validator.* The compose file defaulted `JWT_SECRET` to `change-me-in-production` (23 chars) while the new Zod validator requires 32+. The stack would have crash-looped on first boot. Caught by checking the compose defaults against `env.ts`; compose now refuses to start without a real secret.
3. *Dropped dependency.* While removing `ts-node-dev` the AI also uninstalled `@types/pdf-parse`. Caught because I diffed `package.json` after the command, not just trusting its exit code.

**Verification limits:** the migration was run against a real Postgres 16 + pgvector (twice, to confirm idempotency) and constraint/cascade behavior was checked in SQL. A full `docker compose up --build` has not been run in this environment (no Docker daemon), and no end-to-end upload/chat has been run against live OpenAI/Anthropic keys.
