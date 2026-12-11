/**
 * Smart chunker: ~800-token chunks with 150-token overlap.
 * Markdown tables are treated as atomic units and never split across chunks.
 */
import type { PageText } from './extract';

export interface Chunk {
  content: string;
  pageNum: number;
  chunkIndex: number;
}

// English prose averages ~4 chars per token for cl100k_base.
const CHARS_PER_TOKEN = 4;
const TARGET_CHARS = 800 * CHARS_PER_TOKEN;   // 3200
const OVERLAP_CHARS = 150 * CHARS_PER_TOKEN;  // 600

type Atomic = { text: string; pageNum: number; isTable: boolean };

/**
 * Split each page into alternating text-blocks and table-blocks.
 * A table block is a run of lines that all start with `|`.
 */
function toAtomics(pages: PageText[]): Atomic[] {
  const out: Atomic[] = [];

  for (const page of pages) {
    const lines = page.text.split('\n');
    let acc: string[] = [];
    let inTable = false;

    const flush = () => {
      const t = acc.join('\n').trim();
      if (t.length > 20) out.push({ text: t, pageNum: page.pageNum, isTable: inTable });
      acc = [];
    };

    for (const line of lines) {
      const isTableLine = line.trimStart().startsWith('|');
      if (isTableLine !== inTable) {
        flush();
        inTable = isTableLine;
      }
      acc.push(line);
    }
    flush();
  }

  return out;
}

/**
 * Find a good break point in `text` near `target` (prefers paragraph > line > hard cut).
 */
function breakAt(text: string, target: number): number {
  if (target >= text.length) return text.length;
  const pp = text.lastIndexOf('\n\n', target);
  const nl = text.lastIndexOf('\n', target);
  if (pp >= target * 0.6) return pp;
  if (nl >= target * 0.6) return nl;
  return target;
}

export function chunkDocument(pages: PageText[]): Chunk[] {
  const atomics = toAtomics(pages);
  const result: Chunk[] = [];
  let buffer = '';
  let bufferPage = pages[0]?.pageNum ?? 1;
  let idx = 0;

  const emit = (text: string) => {
    const c = text.trim();
    if (c.length > 30) result.push({ content: c, pageNum: bufferPage, chunkIndex: idx++ });
  };

  for (const atom of atomics) {
    const sep = buffer ? '\n\n' : '';
    const combined = buffer + sep + atom.text;

    if (atom.isTable) {
      // Tables must stay intact. If the table doesn't fit, flush first.
      if (buffer && buffer.length + sep.length + atom.text.length > TARGET_CHARS) {
        emit(buffer);
        buffer = atom.text;
        bufferPage = atom.pageNum;
      } else {
        buffer = combined;
        if (!buffer.trim() || buffer === atom.text) bufferPage = atom.pageNum;
      }
      // A table that by itself exceeds the target still goes in one chunk.
      if (buffer.length > TARGET_CHARS) {
        emit(buffer);
        buffer = '';
      }
    } else {
      if (combined.length <= TARGET_CHARS) {
        buffer = combined;
        if (!buffer || buffer === atom.text) bufferPage = atom.pageNum;
      } else {
        // Atom doesn't fit — flush current buffer (if any), then absorb atom
        // using a sliding-window to stay within TARGET_CHARS.
        if (buffer) {
          emit(buffer);
          const tail = buffer.length > OVERLAP_CHARS ? buffer.slice(-OVERLAP_CHARS) : buffer;
          buffer = tail + (tail ? '\n\n' : '') + atom.text;
          bufferPage = atom.pageNum;
        } else {
          buffer = atom.text;
          bufferPage = atom.pageNum;
        }

        // Slide through a long atom
        while (buffer.length > TARGET_CHARS) {
          const cut = breakAt(buffer, TARGET_CHARS);
          emit(buffer.slice(0, cut));
          buffer = buffer.slice(Math.max(0, cut - OVERLAP_CHARS)).trim();
        }
      }
    }
  }

  emit(buffer);
  return result;
}
