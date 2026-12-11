import { query } from '../db';
import { generateEmbedding } from './embeddings';

export interface RetrievedChunk {
  id: string;
  document_id: string;
  document_name: string;
  content: string;
  page_number: number;
  chunk_index: number;
  similarity: number;
}

export async function retrieveChunks(
  userId: string,
  queryText: string,
  documentIds?: string[],
  topK = 6
): Promise<RetrievedChunk[]> {
  const embedding = await generateEmbedding(queryText);
  const embeddingStr = `[${embedding.join(',')}]`;

  const params: any[] = [embeddingStr, userId];
  let docFilter = '';

  if (documentIds && documentIds.length > 0) {
    docFilter = `AND dc.document_id = ANY($3::uuid[])`;
    params.push(documentIds);
  }

  const sql = `
    SELECT
      dc.id,
      dc.document_id,
      d.original_filename AS document_name,
      dc.content,
      dc.page_number,
      dc.chunk_index,
      1 - (dc.embedding <=> $1::vector) AS similarity
    FROM document_chunks dc
    JOIN documents d ON d.id = dc.document_id
    WHERE dc.user_id = $2
      AND dc.embedding IS NOT NULL
      AND d.status = 'ready'
      ${docFilter}
    ORDER BY dc.embedding <=> $1::vector
    LIMIT ${topK}
  `;

  const result = await query<RetrievedChunk>(sql, params);
  return result.rows;
}

export function buildSystemPrompt(chunks: RetrievedChunk[]): string {
  if (chunks.length === 0) {
    return `You are a document assistant. No relevant content was found in the user's documents for this query. Tell the user you couldn't find relevant information in their documents.`;
  }

  const contextBlocks = chunks
    .map(
      (c) =>
        `[Source: ${c.document_name}, Page ${c.page_number}]\n${c.content}`
    )
    .join('\n\n---\n\n');

  return `You are a document assistant. Answer the user's question using ONLY the provided context from their documents.

Rules:
- Only use information from the provided context. Never use outside knowledge.
- If the answer isn't in the context, say "I couldn't find that in your documents."
- Always cite your sources inline using the format: [${'{'}document name{'}'},  p.{'{'}page{'}'}]
- When quoting or closely paraphrasing, use direct quotes with citations.
- For tables and structured data, format them clearly using markdown tables.
- Be concise and accurate. A wrong answer is worse than no answer.

Context from documents:
---
${contextBlocks}
---`;
}
