import OpenAI from 'openai';

import { env } from '../config/env';

const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });

const MODEL = env.EMBEDDING_MODEL;
const MAX_CHARS = 32000; // safe limit below 8192 token max

export async function generateEmbedding(text: string): Promise<number[]> {
  const response = await openai.embeddings.create({
    model: MODEL,
    input: text.slice(0, MAX_CHARS),
  });
  return response.data[0].embedding;
}

export async function generateEmbeddings(texts: string[]): Promise<number[][]> {
  const BATCH_SIZE = 100;
  const results: number[][] = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE).map((t) => t.slice(0, MAX_CHARS));
    const response = await openai.embeddings.create({ model: MODEL, input: batch });
    results.push(...response.data.map((d) => d.embedding));
  }

  return results;
}
