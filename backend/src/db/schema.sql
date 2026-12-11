CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS documents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename            TEXT NOT NULL,
  version             INT NOT NULL DEFAULT 1 CHECK (version >= 1),
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  file_path           TEXT NOT NULL,
  summary             TEXT,
  suggested_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  status              TEXT NOT NULL DEFAULT 'processing'
                      CHECK (status IN ('processing', 'ready', 'failed')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, filename, version)
);

-- At most one active version per (user, filename).
CREATE UNIQUE INDEX IF NOT EXISTS uq_documents_one_active
  ON documents (user_id, filename) WHERE is_active;
CREATE INDEX IF NOT EXISTS idx_documents_user ON documents (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS document_chunks (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content     TEXT NOT NULL,
  page_number INT NOT NULL CHECK (page_number >= 1),
  chunk_index INT NOT NULL CHECK (chunk_index >= 0),
  embedding   vector(1536) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_user_document ON document_chunks (user_id, document_id);
-- GIN index used by the ts_rank full-text component of hybrid retrieval.
CREATE INDEX IF NOT EXISTS idx_chunks_content_fts
  ON document_chunks USING gin(to_tsvector('english', content));
CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
  ON document_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE TABLE IF NOT EXISTS chat_messages (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content    TEXT NOT NULL,
  citations  JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_user_created ON chat_messages (user_id, created_at);
