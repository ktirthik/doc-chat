import fs from 'fs';
import pdf from 'pdf-parse';

export interface PageText {
  text: string;
  pageNum: number;
}

export interface PDFResult {
  pages: PageText[];
  pageCount: number;
  fullText: string;
}

export async function extractPDFPages(filepath: string): Promise<PDFResult> {
  const buffer = fs.readFileSync(filepath);
  const pageTexts: string[] = [];

  // Use pagerender callback to capture per-page text with layout
  const data = await pdf(buffer, {
    pagerender: (pageData: any) => {
      return pageData
        .getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
        .then((content: any) => {
          const items = content.items as Array<{
            str: string;
            transform: number[];
            hasEOL?: boolean;
          }>;

          if (items.length === 0) {
            pageTexts.push('');
            return '';
          }

          // Sort items by y-position descending (PDF y-axis is bottom-up)
          // then by x-position ascending to reconstruct reading order
          const sortedItems = [...items].sort((a, b) => {
            const yDiff = b.transform[5] - a.transform[5];
            if (Math.abs(yDiff) > 3) return yDiff;
            return a.transform[4] - b.transform[4];
          });

          let lines: string[] = [];
          let currentLine = '';
          let lastY: number | null = null;

          for (const item of sortedItems) {
            const y = Math.round(item.transform[5]);
            if (lastY !== null && Math.abs(lastY - y) > 3) {
              if (currentLine.trim()) lines.push(currentLine.trim());
              currentLine = item.str;
            } else {
              currentLine += (currentLine ? ' ' : '') + item.str;
            }
            if (item.hasEOL) {
              if (currentLine.trim()) lines.push(currentLine.trim());
              currentLine = '';
            }
            lastY = y;
          }
          if (currentLine.trim()) lines.push(currentLine.trim());

          const text = lines.join('\n');
          pageTexts.push(text);
          return text;
        });
    },
  });

  const pages: PageText[] = pageTexts
    .map((text, i) => ({ text: text.trim(), pageNum: i + 1 }))
    .filter((p) => p.text.length > 0);

  return {
    pages,
    pageCount: data.numpages,
    fullText: data.text,
  };
}

export function chunkPageText(
  page: PageText,
  chunkSize = 900,
  overlap = 150
): Array<{ content: string; pageNum: number; chunkIndex: number }> {
  const text = page.text;
  if (!text || text.length < 20) return [];

  const chunks: Array<{ content: string; pageNum: number; chunkIndex: number }> = [];

  if (text.length <= chunkSize) {
    chunks.push({ content: text, pageNum: page.pageNum, chunkIndex: 0 });
    return chunks;
  }

  let start = 0;
  let idx = 0;

  while (start < text.length) {
    let end = start + chunkSize;

    if (end < text.length) {
      // Prefer paragraph breaks, then sentence breaks
      const paraBreak = text.lastIndexOf('\n\n', end);
      const lineBreak = text.lastIndexOf('\n', end);
      const sentBreak = text.lastIndexOf('. ', end);

      if (paraBreak > start + chunkSize * 0.6) {
        end = paraBreak;
      } else if (lineBreak > start + chunkSize * 0.6) {
        end = lineBreak;
      } else if (sentBreak > start + chunkSize * 0.5) {
        end = sentBreak + 1;
      }
    }

    const content = text.slice(start, end).trim();
    if (content.length > 30) {
      chunks.push({ content, pageNum: page.pageNum, chunkIndex: idx++ });
    }

    start = end - overlap;
    if (start >= text.length) break;
  }

  return chunks;
}
