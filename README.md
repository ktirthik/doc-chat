# DocChat – Chat With Your Documents

RAG-based document Q&A. Upload PDFs, ask questions in plain language, get cited answers.

## Quick start

**Prerequisites**: Docker, Node.js 18+, OpenAI API key, Anthropic API key.

```bash
git clone <repo-url>
cd doc-chat
cp .env.example .env
# Edit .env: add OPENAI_API_KEY and ANTHROPIC_API_KEY
docker-compose up -d          # starts PostgreSQL with pgvector
npm run setup                 # installs deps + runs DB migrations
npm run dev                   # starts frontend on :3000, backend on :3001
```

Open http://localhost:3000, sign up, upload a PDF, start chatting.

## How it works

### Upload flow

1. User uploads a PDF via the sidebar
2. Backend saves file to `./uploads/{userId}/{uuid}.pdf`
3. `pdf-parse` extracts text page-by-page, preserving layout (y-position sorting)
4. Text is split into ~900-char chunks with 150-char overlap at paragraph/sentence boundaries
5. Each chunk is embedded via OpenAI `text-embedding-3-small` (1536 dims)
6. Chunks + embeddings stored in PostgreSQL (`document_chunks` table with pgvector column)
7. Document status set to `ready`; frontend polls every 3s and shows progress

### Chat flow

1. User types a question
2. Backend embeds the query with the same model
3. pgvector cosine similarity search finds top-6 most relevant chunks, **always filtered by `user_id`**
4. Claude claude-sonnet-4-6 is called with a strict system prompt containing only those chunks
5. Response streams via SSE (`text/event-stream`)
6. Sources (document name, page, excerpt, similarity %) are sent after the stream ends

### Privacy

- Every single DB query on documents or chunks includes `AND user_id = $N` — there is no codepath that returns another user's data.
- Files are stored at `uploads/{userId}/`, keeping each user's files in separate directories.
- Deleting a document removes the file from disk first, then the DB row (which cascades to all chunks).

## Decisions & trade-offs

### Why pgvector instead of Pinecone / Qdrant?
Fewer moving parts. pgvector runs in the same PostgreSQL container, queries can join with `documents` for user filtering in one SQL statement, and there's no extra service to authenticate or pay for. The trade-off is that pgvector's `ivfflat` index is approximate and rebuilding the index on large datasets is expensive — a dedicated vector DB would scale better.

### Why synchronous PDF processing?
Simple and debuggable. The alternative (a job queue like BullMQ) adds two more services. For the expected document sizes (< 50MB, < 500 pages), processing completes in 10–30 seconds. The API returns 202 immediately; the frontend polls every 3 seconds and shows a spinner. I'd add a queue before scaling past a few hundred concurrent uploads.

### Why replace-on-reupload instead of version history?
The user quote was clear: "I can't have answers coming from the old one." Version history is nice but adds UI complexity. Replacing ensures stale data is gone immediately. The original filename is the identity — uploading `policy.pdf` again always replaces the previous `policy.pdf`.

### Why SSE instead of WebSockets?
SSE is HTTP — it works through proxies and load balancers with no extra configuration, is easier to debug in browser devtools, and stateless (no connection registry needed). The only thing WebSockets add here is bidirectional messaging, which we don't need for a turn-based chat.

### Why JWT in localStorage?
Simpler for this scope. The right production choice is httpOnly cookies (immune to XSS token theft), but that requires CSRF protection and same-site cookie configuration. I document this trade-off rather than paper over it with false security.

### Why OpenAI for embeddings + Anthropic for chat?
Anthropic doesn't have a standalone embeddings API. `text-embedding-3-small` is fast ($0.02/1M tokens) and 1536-dimensional, which is enough for semantic similarity at this scale. Using a single vendor would require Voyage AI (Anthropic's recommended partner); I chose the more familiar OpenAI option to reduce integration risk.

## What I chose not to build

- **OCR for scanned PDFs**: `pdf-parse` extracts text layer only. Scanned PDFs (pure images) need Tesseract. I document this clearly in the UI error message if extraction yields no text.
- **Job queue**: Background processing is `setImmediate` — fine for small documents, insufficient for large ones under concurrent load.
- **Multi-document chat history**: Each session stores its document scope at creation time. Users can't change which documents a session searches after the fact (they open a new session).
- **Document summaries on upload**: Would require an extra LLM call per upload. Useful but not critical for the core Q&A flow.
- **Admin panel / usage analytics**: Out of scope for V1.

## Biggest risks

1. **PDF quality**: Complex multi-column layouts, scanned documents, or images-as-PDFs will produce garbled or empty chunks. The app shows an error state; users need text-layer PDFs.
2. **Chunk boundary cuts answers in half**: A key sentence that spans two chunks may be partially retrieved. Overlap mitigates this but doesn't eliminate it. Semantic chunking would help but adds complexity.
3. **Embedding model lock-in**: If OpenAI changes `text-embedding-3-small`'s behavior or discontinues it, all stored embeddings become stale and would need re-generation (expensive at scale).
4. **JWT in localStorage**: Vulnerable to XSS. Acceptable for a demo, not for production.
5. **No rate limiting**: The embeddings endpoint and chat endpoint are expensive; a user could burn through API credits quickly.

## AI setup

See `CLAUDE.md` for the prompt used.

**One place the AI was wrong**: Claude initially generated the pgvector index creation as:
```sql
CREATE INDEX ON document_chunks USING hnsw (embedding vector_cosine_ops);
```
HNSW requires pgvector ≥ 0.5.0, but the Docker image I specified (`pgvector/pgvector:pg16`) ships with 0.5.1+ so it would have worked — however, the initial schema also didn't include `CREATE EXTENSION IF NOT EXISTS vector` before defining the vector column, which would cause the migration to fail on a fresh database. I caught this by running the schema against a fresh container and saw `ERROR: type "vector" does not exist`. Fixed by adding the extension creation at the top of `schema.sql`.

## Schema

```
users (id, email, password_hash, created_at)
documents (id, user_id, original_filename, file_path, file_size, status, page_count, chunk_count, ...)
document_chunks (id, document_id, user_id, content, page_number, chunk_index, embedding vector(1536))
chat_sessions (id, user_id, title, document_ids[], ...)
chat_messages (id, session_id, user_id, role, content, sources jsonb)
```
