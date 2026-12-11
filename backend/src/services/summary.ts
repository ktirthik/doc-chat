/**
 * Auto-discovery summary: 2-sentence plain-English description + 3 starter questions.
 * Runs against the first 3 000 chars of the extracted document text.
 */
import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env';

const anthropic = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });

export interface DocumentSummary {
  summary: string;
  suggestedQuestions: string[];
}

export async function generateDocumentSummary(fullText: string): Promise<DocumentSummary> {
  const excerpt = fullText.slice(0, 3000);

  const response = await anthropic.messages.create({
    model: env.CHAT_MODEL,
    max_tokens: 300,
    messages: [
      {
        role: 'user',
        content: `You are a document analyst. Read the excerpt below and reply with ONLY valid JSON — no markdown fence, no explanation.

Excerpt:
${excerpt}

Required JSON shape (fill in the values):
{"summary":"<exactly 2 sentences describing what this document is and what it covers>","questions":["<question 1>","<question 2>","<question 3>"]}`,
      },
    ],
  });

  const raw = response.content[0]?.type === 'text' ? response.content[0].text.trim() : '';

  try {
    // Strip any accidental code-fence wrappers the model might add
    const jsonText = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(jsonText);
    return {
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      suggestedQuestions: Array.isArray(parsed.questions)
        ? (parsed.questions as unknown[]).filter(q => typeof q === 'string').slice(0, 3) as string[]
        : [],
    };
  } catch {
    // Model didn't return valid JSON — use the raw text as a fallback summary
    return { summary: raw.slice(0, 300), suggestedQuestions: [] };
  }
}
