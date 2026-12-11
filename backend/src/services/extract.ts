/**
 * Multi-format document extraction.
 * PDFs: coordinate-based Y/X clustering to reconstruct tables as Markdown.
 * Optionally delegates to LlamaParse when LLAMA_CLOUD_API_KEY is set.
 * DOCX: mammoth → HTML → Markdown tables.
 * TXT / MD: plain read.
 */
import fs from 'fs';
import path from 'path';
import pdf from 'pdf-parse';

export interface PageText {
  text: string;
  pageNum: number;
}

export interface ExtractionResult {
  pages: PageText[];
  pageCount: number;
  fullText: string;
}

// ---------------------------------------------------------------------------
// PDF: coordinate-based table detection
// ---------------------------------------------------------------------------

interface TextItem {
  str: string;
  x: number;
  y: number;
}

/** Group items whose Y values are within `tolerance` pts of each other. */
function groupByY(items: TextItem[], tolerance = 4): TextItem[][] {
  const rows: TextItem[][] = [];
  for (const item of items) {
    if (!item.str.trim()) continue;
    const existing = rows.find(r => Math.abs(r[0].y - item.y) <= tolerance);
    if (existing) existing.push(item);
    else rows.push([item]);
  }
  for (const row of rows) row.sort((a, b) => a.x - b.x);
  // PDF y-axis is bottom-up; sort rows top-to-bottom means descending y.
  return rows.sort((a, b) => b[0].y - a[0].y);
}

/** Cluster distinct column X-positions across a set of rows. */
function findColumns(tableRows: TextItem[][], tolerance = 15): number[] {
  const cols: number[] = [];
  for (const row of tableRows) {
    for (const item of row) {
      if (!cols.some(c => Math.abs(c - item.x) <= tolerance)) cols.push(item.x);
    }
  }
  return cols.sort((a, b) => a - b);
}

function renderTableMarkdown(tableRows: TextItem[][]): string {
  const cols = findColumns(tableRows);
  if (cols.length < 2) {
    return tableRows.map(r => r.map(i => i.str).join(' ')).join('\n');
  }
  const assign = (x: number): number =>
    cols.reduce((best, c, i) => (Math.abs(c - x) < Math.abs(cols[best] - x) ? i : best), 0);

  const mdRows = tableRows.map(row => {
    const cells = new Array<string>(cols.length).fill('');
    for (const item of row) {
      const col = assign(item.x);
      cells[col] = cells[col] ? cells[col] + ' ' + item.str : item.str;
    }
    return '| ' + cells.map(c => c.trim()).join(' | ') + ' |';
  });

  const sep = '| ' + new Array(cols.length).fill('---').join(' | ') + ' |';
  if (mdRows.length > 0) mdRows.splice(1, 0, sep);
  return mdRows.join('\n');
}

/**
 * Convert raw text items for one PDF page into a string, turning
 * multi-column clusters of rows (≥3 rows × ≥2 items) into Markdown tables.
 */
function buildPageText(items: TextItem[]): string {
  const rows = groupByY(items);
  if (rows.length === 0) return '';

  // Detect table zones: ≥3 consecutive rows each with ≥2 items.
  const multi = rows.map(r => r.length >= 2);
  const zones: Array<{ start: number; end: number }> = [];
  let start = -1;
  let count = 0;
  for (let i = 0; i <= rows.length; i++) {
    if (i < rows.length && multi[i]) {
      if (start === -1) start = i;
      count++;
    } else {
      if (count >= 3) zones.push({ start, end: start + count - 1 });
      start = -1;
      count = 0;
    }
  }

  const lines: string[] = [];
  let i = 0;
  for (const zone of zones) {
    while (i < zone.start) {
      const t = rows[i].map(r => r.str).join(' ').trim();
      if (t) lines.push(t);
      i++;
    }
    const md = renderTableMarkdown(rows.slice(zone.start, zone.end + 1));
    if (md) lines.push(md);
    i = zone.end + 1;
  }
  while (i < rows.length) {
    const t = rows[i].map(r => r.str).join(' ').trim();
    if (t) lines.push(t);
    i++;
  }

  return lines.filter(Boolean).join('\n');
}

async function extractPDFLocal(filepath: string): Promise<ExtractionResult> {
  const buffer = fs.readFileSync(filepath);
  const pageTexts: string[] = [];

  await pdf(buffer, {
    pagerender: (pageData: any) =>
      pageData
        .getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
        .then((content: any) => {
          const items: TextItem[] = content.items
            .filter((it: any) => typeof it.str === 'string')
            .map((it: any) => ({ str: it.str, x: it.transform[4], y: it.transform[5] }));
          const text = buildPageText(items);
          pageTexts.push(text);
          return text;
        }),
  });

  const pages = pageTexts
    .map((text, i) => ({ text: text.trim(), pageNum: i + 1 }))
    .filter(p => p.text.length > 0);

  return { pages, pageCount: pageTexts.length, fullText: pages.map(p => p.text).join('\n\n') };
}

// ---------------------------------------------------------------------------
// LlamaParse (optional — only called when LLAMA_CLOUD_API_KEY is provided)
// ---------------------------------------------------------------------------

async function extractWithLlamaParse(filepath: string, apiKey: string): Promise<ExtractionResult> {
  const buffer = fs.readFileSync(filepath);
  // Node 18+ has global Blob and FormData
  const blob = new Blob([buffer], { type: 'application/pdf' });
  const form = new FormData();
  form.append('file', blob as any, path.basename(filepath));

  const uploadRes = await fetch('https://api.cloud.llamaindex.ai/api/parsing/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form as any,
  });
  if (!uploadRes.ok) throw new Error(`LlamaParse upload failed: ${uploadRes.status}`);
  const { id } = (await uploadRes.json()) as { id: string };

  // Poll up to 2 minutes (60 × 2s)
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise(r => setTimeout(r, 2000));
    const st = (await (
      await fetch(`https://api.cloud.llamaindex.ai/api/parsing/job/${id}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
    ).json()) as { status: string; error?: string };
    if (st.status === 'SUCCESS') break;
    if (st.status === 'ERROR') throw new Error(`LlamaParse error: ${st.error}`);
    if (attempt === 59) throw new Error('LlamaParse timed out');
  }

  const mdRes = await fetch(`https://api.cloud.llamaindex.ai/api/parsing/job/${id}/result/markdown`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!mdRes.ok) throw new Error(`LlamaParse result failed: ${mdRes.status}`);
  const { markdown } = (await mdRes.json()) as { markdown: string };

  // LlamaParse separates pages with "---"
  const pageTexts = markdown.split(/\n---+\n/).map((t: string) => t.trim()).filter(Boolean);
  const pages = pageTexts.map((text: string, i: number) => ({ text, pageNum: i + 1 }));
  return { pages, pageCount: pages.length, fullText: markdown };
}

async function extractPDF(filepath: string, llamaApiKey?: string): Promise<ExtractionResult> {
  if (llamaApiKey) {
    try {
      return await extractWithLlamaParse(filepath, llamaApiKey);
    } catch (err) {
      console.warn('LlamaParse failed, falling back to local PDF extraction:', err);
    }
  }
  return extractPDFLocal(filepath);
}

// ---------------------------------------------------------------------------
// DOCX via mammoth (HTML → Markdown tables)
// ---------------------------------------------------------------------------

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

function htmlTablesToMarkdown(html: string): string {
  let result = html.replace(/<table[\s\S]*?<\/table>/gi, tableHtml => {
    const rowMatches = tableHtml.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) ?? [];
    const rows = rowMatches.map(row => {
      const cells = row.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi) ?? [];
      return cells.map(c => stripTags(c).trim().replace(/\s+/g, ' '));
    });
    if (rows.length === 0) return '';
    const cols = Math.max(...rows.map(r => r.length));
    const md = rows.map(r => '| ' + [...r, ...Array(cols - r.length).fill('')].join(' | ') + ' |');
    if (md.length > 0) md.splice(1, 0, '| ' + Array(cols).fill('---').join(' | ') + ' |');
    return '\n' + md.join('\n') + '\n';
  });

  result = stripTags(result).replace(/\n{3,}/g, '\n\n').trim();
  return result;
}

async function extractDocx(filepath: string): Promise<ExtractionResult> {
  const mammoth = await import('mammoth');
  const { value: html } = await mammoth.convertToHtml({ path: filepath });
  const text = htmlTablesToMarkdown(html);
  return { pages: [{ text, pageNum: 1 }], pageCount: 1, fullText: text };
}

// ---------------------------------------------------------------------------
// Plain text / Markdown
// ---------------------------------------------------------------------------

function extractPlainText(filepath: string): ExtractionResult {
  const text = fs.readFileSync(filepath, 'utf-8');
  return { pages: [{ text, pageNum: 1 }], pageCount: 1, fullText: text };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function extractDocument(
  filepath: string,
  originalFilename: string,
  llamaApiKey?: string
): Promise<ExtractionResult> {
  const ext = path.extname(originalFilename).toLowerCase();
  switch (ext) {
    case '.pdf':  return extractPDF(filepath, llamaApiKey);
    case '.docx': return extractDocx(filepath);
    case '.txt':
    case '.md':   return extractPlainText(filepath);
    default:      throw new Error(`Unsupported file type: ${ext}`);
  }
}
