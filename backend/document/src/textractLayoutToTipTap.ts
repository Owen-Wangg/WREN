/**
 * Map Amazon Textract AnalyzeDocument LAYOUT (+ TABLES) blocks into TipTap JSON.
 *
 * Layout elements arrive in reading order. CHILD relationships point at LINE
 * blocks (or nested LAYOUT_TEXT for lists / TABLE for tables).
 *
 * Enhanced pipeline (task 13.3) orchestrates:
 * 1. Block indexing
 * 2. Header/footer extraction
 * 3. Per-page metrics computation
 * 4. Multi-column detection
 * 5. Paragraph merging within columns
 * 6. Inline formatting inference (bold/italic/fontSize)
 * 7. Alignment & indentation
 * 8. Confidence annotation
 * 9. Figure placeholder insertion
 * 10. Document assembly
 */
import type { Block } from '@aws-sdk/client-textract';
import type { S3Client } from '@aws-sdk/client-s3';
import type { TipTapDoc, TipTapNode } from '@wren/types';

import {
  mergeTextractLinesIntoParagraphs,
  mergeOcrLines,
  joinLineTexts,
  type TextractLine,
  type PageMetrics,
  type MergedParagraph,
} from './textractLines.js';
import { buildBlockIndex } from './textractBlockIndex.js';
import {
  inferInlineFormatting,
  suppressScatteredEmphasis,
  type FormattedRun,
} from './textractFormatting.js';
import { inferAlignment } from './textractAlignment.js';
import { detectColumns, type PageBand } from './textractColumns.js';
import { extractHeadersFooters } from './textractHeaderFooter.js';
import {
  computeLineConfidence,
  computePageConfidence,
  computeDocumentConfidence,
} from './textractConfidence.js';
import {
  isCanliiOverlayStamp,
  isProseDominantTable,
  looksLikeStandaloneHeading,
  looksLikeBodyCopy,
} from './pdfHeadingHeuristics.js';
import { polishPdfTipTapNodes } from './promotePdfHeadings.js';
import { flattenTableOfContents } from './pdfToTipTap.js';
import { orderedListAttrs, parseListMarker } from './listMarkers.js';

const SKIP_LAYOUT = new Set([
  'LAYOUT_HEADER',
  'LAYOUT_FOOTER',
  'LAYOUT_PAGE_NUMBER',
]);

// ─── Page Metrics Computation ───────────────────────────────────────────────

/** Compute the median of a numeric array. Returns 0 for empty arrays. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/** Compute the Nth percentile from a sorted array. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (index - lower);
}

/** A rotated line's axis-aligned box is much taller than wide. */
const ROTATED_LINE_ASPECT = 2;
/** Short tokens ("I", "1.") can be taller than wide while horizontal. */
const ROTATED_LINE_MIN_CHARS = 4;

/**
 * True for LINE blocks that are margin overlays rather than body text:
 * CanLII-style stamps and vertically rotated lines.
 */
export function isMarginOverlayLine(line: Block): boolean {
  const text = line.Text?.trim() ?? '';
  if (text && isCanliiOverlayStamp(text)) return true;
  const bbox = line.Geometry?.BoundingBox;
  if (!bbox || typeof bbox.Width !== 'number' || typeof bbox.Height !== 'number') return false;
  if (bbox.Width <= 0) return false;
  return (
    text.replace(/\s+/g, '').length >= ROTATED_LINE_MIN_CHARS &&
    bbox.Height > ROTATED_LINE_ASPECT * bbox.Width
  );
}

/**
 * Compute PageMetrics for a set of LINE and WORD blocks on a single page.
 * Falls back to safe defaults when insufficient data is available.
 */
function computePageMetricsForPage(
  pageNumber: number,
  lineBlocks: Block[],
  wordBlocks: Block[],
): PageMetrics {
  // Collect line heights
  const lineHeights: number[] = [];
  const lineLefts: number[] = [];
  for (const line of lineBlocks) {
    const h = line.Geometry?.BoundingBox?.Height;
    const l = line.Geometry?.BoundingBox?.Left;
    if (typeof h === 'number' && h > 0) lineHeights.push(h);
    if (typeof l === 'number') lineLefts.push(l);
  }

  // Collect word dimensions
  const wordWidths: number[] = [];
  const wordHeights: number[] = [];
  for (const word of wordBlocks) {
    const w = word.Geometry?.BoundingBox?.Width;
    const h = word.Geometry?.BoundingBox?.Height;
    if (typeof w === 'number' && w > 0) wordWidths.push(w);
    if (typeof h === 'number' && h > 0) wordHeights.push(h);
  }

  const medianLineHeight = median(lineHeights) || 0.02;
  const medianWordWidth = median(wordWidths) || 0.05;
  const medianWordHeight = median(wordHeights) || 0.012;

  // Baseline left: 10th percentile of LINE Left values (Requirement 2.5)
  const sortedLefts = [...lineLefts].sort((a, b) => a - b);
  const baselineLeft =
    lineLefts.length >= 3
      ? percentile(sortedLefts, 10)
      : (sortedLefts.length > 0 ? sortedLefts[0]! : 0);

  // Content bounds from all LINE blocks
  let contentLeft = 1;
  let contentRight = 0;
  for (const line of lineBlocks) {
    const bbox = line.Geometry?.BoundingBox;
    if (!bbox || typeof bbox.Left !== 'number' || typeof bbox.Width !== 'number') continue;
    contentLeft = Math.min(contentLeft, bbox.Left);
    contentRight = Math.max(contentRight, bbox.Left + bbox.Width);
  }
  if (contentLeft > contentRight) {
    contentLeft = 0;
    contentRight = 1;
  }

  const pageWidth = 1.0; // Textract uses normalized [0, 1] coordinates
  // Indent step: (medianLineHeight × 2.2 + pageWidth × 0.035) / 2, clamped [12, 56]
  // Since we're in normalized coords (0–1), we need different clamp values
  // The design says "clamped between 12 and 56 normalized units" but Textract coords are 0–1
  // So we interpret this as: the formula produces a value in normalized coords
  const rawIndentStep = (medianLineHeight * 2.2 + pageWidth * 0.035) / 2;
  // Clamp: design says [12, 56] but these appear to be in pixel-like units for a ~595pt page
  // For normalized coords (page width = 1.0), reasonable clamp is [0.02, 0.09]
  const indentStep = Math.max(0.02, Math.min(rawIndentStep, 0.09));

  return {
    pageNumber,
    medianLineHeight,
    medianWordWidth,
    medianWordHeight,
    baselineLeft,
    contentBounds: {
      left: contentLeft,
      right: contentRight,
      width: contentRight - contentLeft,
    },
    indentStep,
    lineCount: lineBlocks.length,
  };
}

/** Placeholder text for figures that cannot be extracted in this function. */
const FIGURE_PLACEHOLDER_TEXT = '[Figure could not be rendered]';

/** Confidence warning text prepended to pages with <70% average confidence. */
const PAGE_CONFIDENCE_WARNING =
  '⚠️ This page may contain OCR errors due to low scan quality. Please review carefully.';

function childIds(block: Block): string[] {
  const ids: string[] = [];
  for (const rel of block.Relationships ?? []) {
    if (rel.Type === 'CHILD' && rel.Ids?.length) {
      ids.push(...rel.Ids);
    }
  }
  return ids;
}

/**
 * Ids of LAYOUT_* blocks nested under another LAYOUT_* block. Every container
 * (list, figure, table, text) renders its descendants' lines itself, so these
 * must never be emitted on their own. Collected up front because Textract
 * does not promise a parent precedes its children in `Blocks` — marking them
 * only once the parent is reached let a LAYOUT_LIST's items render twice.
 */
function nestedLayoutIds(blocks: readonly Block[], byId: Map<string, Block>): Set<string> {
  const nested = new Set<string>();
  const visit = (block: Block, depth: number): void => {
    if (depth > 8) return;
    for (const id of childIds(block)) {
      const child = byId.get(id);
      if (!child?.Id || !child.BlockType?.startsWith('LAYOUT_') || nested.has(child.Id)) continue;
      nested.add(child.Id);
      visit(child, depth + 1);
    }
  };
  for (const block of blocks) {
    if (block.BlockType?.startsWith('LAYOUT_')) visit(block, 0);
  }
  return nested;
}

function indexBlocks(blocks: readonly Block[]): Map<string, Block> {
  const map = new Map<string, Block>();
  for (const block of blocks) {
    if (block.Id) map.set(block.Id, block);
  }
  return map;
}

function lineFromBlock(block: Block): TextractLine | null {
  if (block.BlockType !== 'LINE' || typeof block.Text !== 'string') return null;
  const text = block.Text.trim();
  if (!text) return null;
  const box = block.Geometry?.BoundingBox;
  return {
    text,
    ...(typeof block.Confidence === 'number' ? { confidence: block.Confidence } : {}),
    ...(typeof box?.Top === 'number' ? { top: box.Top } : {}),
    ...(typeof box?.Height === 'number' ? { height: box.Height } : {}),
    ...(typeof box?.Left === 'number' ? { left: box.Left } : {}),
    ...(typeof block.Page === 'number' ? { page: block.Page } : {}),
  };
}

/** Collect LINE children (recursing through intermediate layout/text blocks). */
function collectChildLines(block: Block, byId: Map<string, Block>, depth = 0): TextractLine[] {
  if (depth > 8) return [];
  const lines: TextractLine[] = [];
  for (const id of childIds(block)) {
    const child = byId.get(id);
    if (!child) continue;
    if (child.BlockType === 'LINE') {
      const line = lineFromBlock(child);
      if (line) lines.push(line);
      continue;
    }
    if (
      child.BlockType === 'LAYOUT_TEXT' ||
      child.BlockType === 'LAYOUT_LIST' ||
      child.BlockType === 'WORD' ||
      child.BlockType?.startsWith('LAYOUT_')
    ) {
      lines.push(...collectChildLines(child, byId, depth + 1));
    }
  }
  return lines;
}

function linesToPlainText(lines: readonly TextractLine[]): string {
  const merged = mergeTextractLinesIntoParagraphs(lines);
  return merged.join(' ').trim();
}

function paragraphNode(text: string): TipTapNode {
  return {
    type: 'paragraph',
    content: text ? [{ type: 'text', text }] : undefined,
  };
}

function headingNode(
  text: string,
  level: 1 | 2,
  extraAttrs?: Record<string, unknown>,
): TipTapNode {
  const attrs: Record<string, unknown> = { level, ...(extraAttrs ?? {}) };
  return {
    type: 'heading',
    attrs,
    content: text ? [{ type: 'text', text }] : undefined,
  };
}

function headingAttrsFromLine(
  lineBlock: Block | undefined,
  metrics: PageMetrics,
): Record<string, unknown> | undefined {
  if (!lineBlock) return undefined;
  try {
    const align = inferAlignment(lineBlock, metrics);
    if (!align.textAlign && !align.indent) return undefined;
    return {
      ...(align.textAlign ? { textAlign: align.textAlign } : {}),
      ...(align.indent ? { indent: align.indent } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Textract often tags a table of contents or caption block as LAYOUT_FIGURE.
 * Keep the text when the "figure" is actually several lines of readable copy.
 */
function looksLikeTextFigure(lineBlocks: Block[]): boolean {
  const texts = lineBlocks
    .map((b) => (typeof b.Text === 'string' ? b.Text.trim() : ''))
    .filter(Boolean);
  if (texts.length >= 3) return true;
  const joined = texts.join(' ');
  if (/table of contents/i.test(joined)) return true;
  const headingLines = texts.filter((t) => looksLikeStandaloneHeading(t));
  return headingLines.length >= 2;
}

/** A standalone page number, e.g. a table-of-contents leader target like "12". */
function isBarePageNumber(text: string): boolean {
  return /^\d{1,4}$/.test(text.trim());
}

/** Plain text of a listItem's first paragraph, or '' when absent. */
function listItemText(item: TipTapNode): string {
  const para = item.content?.[0];
  const runs = (para?.content ?? []) as TipTapNode[];
  return runs.map((run) => (run as { text?: string }).text ?? '').join('');
}

/** Append a trailing page number to a listItem's first paragraph in place. */
function appendPageNumberToItem(item: TipTapNode, pageNumber: string): void {
  const para = item.content?.[0];
  if (!para) return;
  const existing = listItemText(item);
  para.content = [{ type: 'text', text: `${existing} ${pageNumber}`.trim() }];
}

function listFromLayout(block: Block, byId: Map<string, Block>): TipTapNode | null {
  const items: TipTapNode[] = [];
  for (const id of childIds(block)) {
    const child = byId.get(id);
    if (!child) continue;
    const lines =
      child.BlockType === 'LAYOUT_TEXT' || child.BlockType === 'LINE'
        ? child.BlockType === 'LINE'
          ? (() => {
              const line = lineFromBlock(child);
              return line ? [line] : [];
            })()
          : collectChildLines(child, byId)
        : collectChildLines(child, byId);
    const text = linesToPlainText(lines);
    if (!text) continue;
    // Textract splits a table-of-contents entry's title and its dotted-leader
    // page number onto separate LINE children, so each would otherwise become
    // its own bullet. When a child is a bare page number and the previous
    // entry has title text (letters), fold it back into that entry. Guarding
    // on letters keeps genuine numeric-only lists (e.g. "2020", "2021") intact.
    const prev = items[items.length - 1];
    if (isBarePageNumber(text) && prev && /[A-Za-z]/.test(listItemText(prev))) {
      appendPageNumberToItem(prev, text.trim());
      continue;
    }
    items.push({
      type: 'listItem',
      content: [paragraphNode(text)],
    });
  }
  if (items.length === 0) return null;
  return listWithMarkersStripped(items);
}

/**
 * Textract keeps the printed marker ("1.", "•") in each item's text. Lift it
 * out: a list whose items are all numbered becomes an `orderedList` that
 * starts at the first item's number; bullet glyphs are dropped so they don't
 * render twice next to the editor's own bullet.
 */
function listWithMarkersStripped(items: TipTapNode[]): TipTapNode {
  const markers = items.map((item) => parseListMarker(listItemText(item).trim()));
  const ordered = markers.every((m) => m?.kind === 'ordered');
  const stripped = items.map((item, k) => {
    const marker = markers[k];
    if (!marker || (marker.kind === 'ordered' && !ordered)) return item;
    return { ...item, content: [paragraphNode(marker.remaining)] };
  });
  if (!ordered) return { type: 'bulletList', content: stripped };
  const first = markers[0];
  const attrs = orderedListAttrs(first?.kind === 'ordered' ? first : undefined);
  return { type: 'orderedList', ...(attrs ? { attrs } : {}), content: stripped };
}

function cellText(cell: Block, byId: Map<string, Block>): string {
  const parts: string[] = [];
  for (const id of childIds(cell)) {
    const child = byId.get(id);
    if (!child) continue;
    if (child.BlockType === 'WORD' && typeof child.Text === 'string') {
      parts.push(child.Text);
    } else if (child.BlockType === 'LINE' && typeof child.Text === 'string') {
      parts.push(child.Text);
    } else if (child.BlockType === 'SELECTION_ELEMENT') {
      if (child.SelectionStatus === 'SELECTED') parts.push('[X]');
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Collect WORD blocks from a CELL block (via CHILD relationship).
 * Words are needed for right-alignment detection.
 */
function collectCellWords(cell: Block, byId: Map<string, Block>): Block[] {
  const words: Block[] = [];
  for (const id of childIds(cell)) {
    const child = byId.get(id);
    if (!child) continue;
    if (child.BlockType === 'WORD') {
      words.push(child);
    } else if (child.BlockType === 'LINE') {
      // LINE blocks contain WORD children
      for (const wordId of childIds(child)) {
        const word = byId.get(wordId);
        if (word && word.BlockType === 'WORD') {
          words.push(word);
        }
      }
    }
  }
  return words;
}

/**
 * Determine whether a cell's content is right-aligned by examining WORD
 * right edges relative to the cell's right boundary.
 *
 * Right-aligned if ≥75% of WORD blocks have their right edge within 8%
 * of the cell's right boundary.
 */
function isCellRightAligned(cell: Block, words: Block[]): boolean {
  const cellBox = cell.Geometry?.BoundingBox;
  if (!cellBox || typeof cellBox.Left !== 'number' || typeof cellBox.Width !== 'number') {
    return false;
  }

  const validWords = words.filter(
    (w) =>
      w.Geometry?.BoundingBox &&
      typeof w.Geometry.BoundingBox.Left === 'number' &&
      typeof w.Geometry.BoundingBox.Width === 'number',
  );

  if (validWords.length === 0) return false;

  const cellRight = cellBox.Left + cellBox.Width;
  const threshold = cellBox.Width * 0.08; // 8% of cell width

  let alignedCount = 0;
  for (const word of validWords) {
    const box = word.Geometry!.BoundingBox!;
    const wordRight = box.Left! + box.Width!;
    if (Math.abs(cellRight - wordRight) <= threshold) {
      alignedCount++;
    }
  }

  return alignedCount / validWords.length >= 0.75;
}

/**
 * Build a paragraph node for a table cell, applying right-alignment when detected.
 */
function cellParagraphNode(text: string, rightAligned: boolean, isBold: boolean): TipTapNode {
  const textContent: TipTapNode[] = text
    ? [
        {
          type: 'text',
          text,
          ...(isBold ? { marks: [{ type: 'bold' }] } : {}),
        },
      ]
    : [];

  const para: TipTapNode = {
    type: 'paragraph',
    ...(rightAligned ? { attrs: { textAlign: 'right' } } : {}),
    ...(textContent.length > 0 ? { content: textContent } : {}),
  };

  return para;
}

/** TABLE blocks below this Textract confidence are rendered as text instead. */
const TABLE_MIN_CONFIDENCE = 50;

/**
 * False for TABLE blocks that are probably prose: low confidence, or a table
 * Textract did not mark `STRUCTURED_TABLE` whose rows are mostly sentences.
 * Rendering those as a grid splits sentences at Textract's guessed columns.
 */
function isTrustedTable(
  table: Block,
  cells: ReadonlyArray<{ row: number; col: number; text: string }>,
): boolean {
  if (typeof table.Confidence === 'number' && table.Confidence < TABLE_MIN_CONFIDENCE) {
    return false;
  }
  if ((table.EntityTypes ?? []).includes('STRUCTURED_TABLE')) return true;
  const byRow = new Map<number, Array<{ col: number; text: string }>>();
  for (const c of cells) {
    const row = byRow.get(c.row) ?? [];
    row.push(c);
    byRow.set(c.row, row);
  }
  const rows = [...byRow.values()].map((row) =>
    row.sort((a, b) => a.col - b.col).map((c) => c.text),
  );
  return !isProseDominantTable(rows);
}

function tableFromBlock(table: Block, byId: Map<string, Block>): TipTapNode | null {
  const cells: Array<{
    row: number;
    col: number;
    rowSpan: number;
    colSpan: number;
    text: string;
    isHeader: boolean;
    rightAligned: boolean;
  }> = [];

  for (const id of childIds(table)) {
    const child = byId.get(id);
    if (!child || (child.BlockType !== 'CELL' && child.BlockType !== 'MERGED_CELL')) {
      continue;
    }
    const row = child.RowIndex ?? 0;
    const col = child.ColumnIndex ?? 0;
    if (row < 1 || col < 1) continue;

    const words = collectCellWords(child, byId);
    const rightAligned = isCellRightAligned(child, words);

    cells.push({
      row,
      col,
      rowSpan: child.RowSpan ?? 1,
      colSpan: child.ColumnSpan ?? 1,
      text: cellText(child, byId),
      isHeader: (child.EntityTypes ?? []).includes('COLUMN_HEADER'),
      rightAligned,
    });
  }

  if (cells.length === 0) return null;
  if (!isTrustedTable(table, cells)) return null;

  const maxRow = Math.max(...cells.map((c) => c.row));
  const maxCol = Math.max(...cells.map((c) => c.col + c.colSpan - 1));
  const byRowCol = new Map(cells.map((c) => [`${c.row}:${c.col}`, c]));

  // Build a set of grid positions covered by spans (excluding the origin cell itself)
  const coveredPositions = new Set<string>();
  for (const cell of cells) {
    for (let dr = 0; dr < cell.rowSpan; dr++) {
      for (let dc = 0; dc < cell.colSpan; dc++) {
        if (dr === 0 && dc === 0) continue; // origin cell is not "covered"
        coveredPositions.add(`${cell.row + dr}:${cell.col + dc}`);
      }
    }
  }

  const rows: TipTapNode[] = [];
  for (let r = 1; r <= maxRow; r++) {
    const rowCells: TipTapNode[] = [];
    for (let c = 1; c <= maxCol; c++) {
      const key = `${r}:${c}`;

      // Skip positions covered by a prior cell's colspan/rowspan
      if (coveredPositions.has(key)) continue;

      const cell = byRowCol.get(key);
      const isHeader = cell ? cell.isHeader || r === 1 : r === 1;
      const cellType = isHeader ? 'tableHeader' : 'tableCell';

      if (!cell) {
        // Empty cell not covered by a span — produce an empty cell node
        rowCells.push({
          type: cellType,
          content: [{ type: 'paragraph' }],
        });
        continue;
      }

      const isBold = isHeader;
      const para = cellParagraphNode(cell.text, cell.rightAligned, isBold);

      const cellNode: TipTapNode = {
        type: cellType,
        content: [para],
      };

      // Add colspan/rowspan attrs when > 1
      if (cell.colSpan > 1 || cell.rowSpan > 1) {
        cellNode.attrs = {
          ...(cell.colSpan > 1 ? { colspan: cell.colSpan } : {}),
          ...(cell.rowSpan > 1 ? { rowspan: cell.rowSpan } : {}),
        };
      }

      rowCells.push(cellNode);
    }
    if (rowCells.length > 0) {
      rows.push({ type: 'tableRow', content: rowCells });
    }
  }

  if (rows.length === 0) return null;
  return { type: 'table', content: rows };
}

function findChildTable(block: Block, byId: Map<string, Block>): Block | null {
  for (const id of childIds(block)) {
    const child = byId.get(id);
    if (!child) continue;
    if (child.BlockType === 'TABLE') return child;
  }
  return null;
}

/** Minimum share of a LAYOUT_TABLE's box that must sit inside a TABLE box to match. */
const TABLE_OVERLAP_MIN = 0.5;
/**
 * Stricter share for text-like layout blocks: Textract's layout model sometimes
 * tags a table region as LAYOUT_TEXT while the TABLES feature still finds the
 * grid. Kept high so captions and body text beside a table are not absorbed.
 */
const TEXT_IN_TABLE_OVERLAP_MIN = 0.8;
/** Layout types that may be replaced by a TABLE they sit inside. */
const TABLE_ABSORBABLE_LAYOUT = new Set(['LAYOUT_TEXT', 'LAYOUT_KEY_VALUE']);

/** Area of `a` that lies inside `b`, as a fraction of `a`'s area (0 when unknown). */
function boxOverlapRatio(a: Block, b: Block): number {
  const ab = a.Geometry?.BoundingBox;
  const bb = b.Geometry?.BoundingBox;
  if (!ab || !bb) return 0;
  const aLeft = ab.Left ?? 0;
  const aTop = ab.Top ?? 0;
  const aW = ab.Width ?? 0;
  const aH = ab.Height ?? 0;
  const bLeft = bb.Left ?? 0;
  const bTop = bb.Top ?? 0;
  const w = Math.min(aLeft + aW, bLeft + (bb.Width ?? 0)) - Math.max(aLeft, bLeft);
  const h = Math.min(aTop + aH, bTop + (bb.Height ?? 0)) - Math.max(aTop, bTop);
  const area = aW * aH;
  if (w <= 0 || h <= 0 || area <= 0) return 0;
  return (w * h) / area;
}

/**
 * Resolve the TABLE block for a layout block. Real AnalyzeDocument output links
 * LAYOUT_* blocks only to their LINE children; the TABLE (from the TABLES
 * feature) is a sibling, so it is matched by page + bounding-box overlap. A
 * direct CHILD link is still honoured first.
 */
function findTableForLayout(
  block: Block,
  byId: Map<string, Block>,
  tables: readonly Block[],
  minRatio = TABLE_OVERLAP_MIN,
): Block | null {
  const direct = findChildTable(block, byId);
  if (direct) return direct;
  const page = block.Page ?? 1;
  let best: Block | null = null;
  let bestRatio = minRatio;
  for (const table of tables) {
    if ((table.Page ?? 1) !== page) continue;
    const ratio = boxOverlapRatio(block, table);
    if (ratio >= bestRatio) {
      best = table;
      bestRatio = ratio;
    }
  }
  return best;
}

/**
 * Emit the table matched to a layout block, at the layout block's reading-order
 * position. Returns true when the block is covered by a table (whether emitted
 * now or already emitted for an earlier fragment), so its LINE text must not
 * be rendered again as paragraphs.
 */
function emitTableForLayout(
  block: Block,
  byId: Map<string, Block>,
  tables: readonly Block[],
  consumedTableIds: Set<string>,
  nodes: TipTapNode[],
  minRatio = TABLE_OVERLAP_MIN,
): boolean {
  const tableBlock = findTableForLayout(block, byId, tables, minRatio);
  if (!tableBlock?.Id) return false;
  if (consumedTableIds.has(tableBlock.Id)) return true;
  const table = tableFromBlock(tableBlock, byId);
  if (!table) return false;
  nodes.push(table);
  consumedTableIds.add(tableBlock.Id);
  return true;
}

type LayoutAnchor = { block: Block; index: number };

/** Share of an orphan table's words already rendered as text that means "skip it". */
const ORPHAN_TABLE_RENDERED_MAX = 0.5;

function blockTop(block: Block): number {
  return block.Geometry?.BoundingBox?.Top ?? 0;
}

/**
 * Emit TABLE blocks no layout block claimed. A table whose words were already
 * rendered as paragraphs is skipped (it used to be appended again at the end
 * of the document). The rest are inserted before the first layout block that
 * starts below them on the same page, or on a later page.
 */
function insertOrphanTables(
  allBlocks: readonly Block[],
  byId: Map<string, Block>,
  consumedTableIds: ReadonlySet<string>,
  anchors: readonly LayoutAnchor[],
  tableLayouts: ReadonlySet<Block>,
  nodes: TipTapNode[],
): void {
  const renderedWordIds = new Set<string>();
  for (const { block } of anchors) {
    if (tableLayouts.has(block)) continue;
    for (const line of collectChildLineBlocks(block, byId)) {
      for (const id of childIds(line)) renderedWordIds.add(id);
    }
  }

  const inserts: Array<{ index: number; order: number; node: TipTapNode }> = [];
  allBlocks.forEach((block, order) => {
    if (block.BlockType !== 'TABLE' || !block.Id || consumedTableIds.has(block.Id)) return;
    const wordIds = childIds(block).flatMap((id) => {
      const cell = byId.get(id);
      return cell ? collectCellWords(cell, byId).flatMap((w) => (w.Id ? [w.Id] : [])) : [];
    });
    if (wordIds.length > 0) {
      const rendered = wordIds.filter((id) => renderedWordIds.has(id)).length;
      if (rendered / wordIds.length > ORPHAN_TABLE_RENDERED_MAX) return;
    }
    const node = tableFromBlock(block, byId);
    if (!node) return;

    const page = block.Page ?? 1;
    const top = blockTop(block);
    const after = anchors.find(({ block: a }) => {
      const aPage = a.Page ?? 1;
      return aPage > page || (aPage === page && blockTop(a) > top);
    });
    inserts.push({ index: after ? after.index : nodes.length, order, node });
  });

  // Splice from the back so earlier indexes stay valid; ties keep block order.
  inserts
    .sort((a, b) => b.index - a.index || b.order - a.order)
    .forEach(({ index, node }) => nodes.splice(index, 0, node));
}

/**
 * Convert AnalyzeDocument blocks (LAYOUT + TABLES) into a TipTap document.
 *
 * Enhanced pipeline (task 13.3):
 * 1. Build block index
 * 2. Extract headers/footers (separate metadata from body)
 * 3. Compute per-page metrics
 * 4. Detect multi-column layout per page
 * 5. Process in column-aware reading order
 * 6. Merge OCR lines into paragraphs
 * 7. Apply inline formatting (bold/italic/fontSize)
 * 8. Apply alignment & indentation
 * 9. Insert figure placeholders at reading-order position
 * 10. Apply confidence marks and page warnings
 * 11. Assemble final TipTap document
 *
 * Falls back to geometry line-merge when no layout elements are present.
 * Gracefully degrades: if any enrichment step fails, falls back to plain text.
 */
export function textractLayoutBlocksToTipTap(blocks: readonly Block[]): TipTapDoc {
  const byId = indexBlocks(blocks);

  // --- Check if layout elements are present ---
  const hasLayoutBlocks = blocks.some(
    (b) => b.BlockType?.startsWith('LAYOUT_'),
  );

  let result: TipTapDoc;

  if (!hasLayoutBlocks) {
    // No layout elements: check for TABLE blocks first, then fall back to line-merge
    const hasTableBlocks = blocks.some((b) => b.BlockType === 'TABLE');
    if (hasTableBlocks) {
      // Use legacy conversion that handles TABLE blocks
      result = legacyLayoutConversion(blocks, byId);
    } else {
      result = fallbackGeometryMerge(blocks);
    }
  } else {
    try {
      result = enrichedPipeline(blocks, byId);
    } catch {
      // Graceful degradation: if the enriched pipeline fails entirely,
      // fall back to the legacy plain-text conversion
      result = legacyLayoutConversion(blocks, byId);
    }
  }

  // Validate output before returning (Requirements 9.1, 9.2, 9.4, 9.5)
  // Flatten a table-of-contents (Textract tags Word TOCs as a LAYOUT_LIST, so
  // they would otherwise render as bullets with trailing page numbers) into
  // clean paragraphs, using the same post-pass as the digital path.
  const polished: TipTapDoc = {
    type: 'doc',
    content: polishPdfTipTapNodes(
      flattenTableOfContents(Array.isArray(result.content) ? result.content : []),
    ),
  };
  return validateTipTapOutput(polished);
}

/**
 * Fallback: simple geometry-based line merge when no LAYOUT blocks exist.
 */
function fallbackGeometryMerge(blocks: readonly Block[]): TipTapDoc {
  const lines: TextractLine[] = [];
  for (const block of blocks) {
    const line = lineFromBlock(block);
    if (line) lines.push(line);
  }
  const paragraphs = mergeTextractLinesIntoParagraphs(lines);
  return {
    type: 'doc',
    content:
      paragraphs.length > 0
        ? paragraphs.map((text) => paragraphNode(text))
        : [paragraphNode('')],
  };
}

/**
 * The enriched pipeline that orchestrates all formatting modules.
 */
function enrichedPipeline(
  blocks: readonly Block[],
  byId: Map<string, Block>,
): TipTapDoc {
  // --- Step 1: Build block index for efficient lookups ---
  const blockIndex = buildBlockIndex(blocks);

  // --- Step 2: Extract headers/footers ---
  const pageCount = computePageCount(blocks);
  const headerFooterResult = extractHeadersFooters([...blocks], pageCount);
  const bodyBlocks = headerFooterResult.bodyBlocks;
  const nonRepeatingHeaders = headerFooterResult.nonRepeatingHeaders;

  // --- Step 3: Group LINE and WORD blocks by page, compute metrics ---
  const lineBlocksByPage = new Map<number, Block[]>();
  const wordBlocksByPage = new Map<number, Block[]>();
  const allBlocks = bodyBlocks;

  for (const block of allBlocks) {
    const page = block.Page ?? 1;
    if (block.BlockType === 'LINE') {
      // Margin stamps / rotated text would stretch content bounds and break
      // center / right alignment inference.
      if (isMarginOverlayLine(block)) continue;
      if (!lineBlocksByPage.has(page)) lineBlocksByPage.set(page, []);
      lineBlocksByPage.get(page)!.push(block);
    } else if (block.BlockType === 'WORD') {
      if (!wordBlocksByPage.has(page)) wordBlocksByPage.set(page, []);
      wordBlocksByPage.get(page)!.push(block);
    }
  }

  const pageMetricsMap = new Map<number, PageMetrics>();
  const allPages = new Set<number>();
  for (const page of lineBlocksByPage.keys()) allPages.add(page);
  for (const page of wordBlocksByPage.keys()) allPages.add(page);

  for (const page of allPages) {
    const lines = lineBlocksByPage.get(page) ?? [];
    const words = wordBlocksByPage.get(page) ?? [];
    pageMetricsMap.set(page, computePageMetricsForPage(page, lines, words));
  }

  // --- Step 4–11: Process layout blocks in reading order with enrichment ---
  const nodes: TipTapNode[] = [];
  const consumedLayoutIds = nestedLayoutIds(blocks, byId);
  const consumedTableIds = new Set<string>();
  const tableBlocks = allBlocks.filter((b) => b.BlockType === 'TABLE');
  const allLineConfidences: number[] = [];
  const pageLineConfidences = new Map<number, number[]>();
  /** Each rendered layout block and the node index where its output starts. */
  const anchors: LayoutAnchor[] = [];
  /** Layout blocks whose output is a table rather than their own lines. */
  const tableLayouts = new Set<Block>();

  const markDescendantLayoutsConsumed = (block: Block) => {
    for (const id of childIds(block)) {
      const child = byId.get(id);
      if (!child?.Id) continue;
      if (child.BlockType?.startsWith('LAYOUT_')) {
        consumedLayoutIds.add(child.Id);
        markDescendantLayoutsConsumed(child);
      }
    }
  };

  // Process non-repeating headers as h2 nodes at the start
  for (const headerBlock of nonRepeatingHeaders) {
    const lines = collectChildLines(headerBlock, byId);
    const text = linesToPlainText(lines);
    if (text) {
      nodes.push(headingNode(text, 2));
    }
    if (headerBlock.Id) consumedLayoutIds.add(headerBlock.Id);
  }

  // Process body layout blocks in document order
  for (const block of allBlocks) {
    const type = block.BlockType;
    if (!type?.startsWith('LAYOUT_')) continue;
    if (block.Id && consumedLayoutIds.has(block.Id)) continue;
    if (SKIP_LAYOUT.has(type)) continue;
    anchors.push({ block, index: nodes.length });

    if (type === 'LAYOUT_FIGURE') {
      const page = block.Page ?? 1;
      const metrics = pageMetricsMap.get(page) ?? computePageMetricsForPage(page, [], []);
      const childLineBlocks = collectChildLineBlocks(block, byId);
      if (looksLikeTextFigure(childLineBlocks)) {
        try {
          const pageBands = detectColumns(childLineBlocks, metrics);
          nodes.push(
            ...processPageBands(
              pageBands,
              metrics,
              blockIndex,
              allLineConfidences,
              pageLineConfidences,
              page,
            ),
          );
        } catch {
          const lines = collectChildLines(block, byId);
          for (const para of mergeTextractLinesIntoParagraphs(lines)) {
            if (para) nodes.push(paragraphNode(para));
          }
        }
      } else {
        nodes.push(paragraphNode(FIGURE_PLACEHOLDER_TEXT));
      }
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    if (type === 'LAYOUT_LIST') {
      const list = listFromLayout(block, byId);
      if (list) {
        nodes.push(list);
        if (block.Id) consumedLayoutIds.add(block.Id);
        markDescendantLayoutsConsumed(block);
      }
      continue;
    }

    // A LAYOUT_TABLE with no trusted TABLE falls through to the text pipeline
    // below, so its lines keep their paragraph structure.
    if (
      (type === 'LAYOUT_TABLE' &&
        emitTableForLayout(block, byId, tableBlocks, consumedTableIds, nodes)) ||
      (TABLE_ABSORBABLE_LAYOUT.has(type) &&
        emitTableForLayout(
          block,
          byId,
          tableBlocks,
          consumedTableIds,
          nodes,
          TEXT_IN_TABLE_OVERLAP_MIN,
        ))
    ) {
      tableLayouts.add(block);
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    // For LAYOUT_TITLE and LAYOUT_SECTION_HEADER: produce heading nodes
    if (type === 'LAYOUT_TITLE' || type === 'LAYOUT_SECTION_HEADER') {
      const lines = collectChildLines(block, byId);
      const text = linesToPlainText(lines);
      if (text) {
        // Textract sometimes tags a body sentence as a title/section header,
        // which would render as a giant heading. Demote obvious body copy to a
        // paragraph; keep genuine (short, non-sentence) titles as headings.
        if (looksLikeBodyCopy(text)) {
          nodes.push(paragraphNode(text));
        } else {
          const page = block.Page ?? 1;
          const metrics = pageMetricsMap.get(page) ?? computePageMetricsForPage(page, [], []);
          const childLineBlocks = collectChildLineBlocks(block, byId);
          const extra = headingAttrsFromLine(childLineBlocks[0], metrics);
          const level: 1 | 2 = type === 'LAYOUT_TITLE' ? 1 : 2;
          nodes.push(headingNode(text, level, extra));
        }
      }
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    // For other LAYOUT_TEXT blocks: apply the enriched paragraph pipeline
    const page = block.Page ?? 1;
    const metrics = pageMetricsMap.get(page) ?? computePageMetricsForPage(page, [], []);
    const allChildLineBlocks = collectChildLineBlocks(block, byId);
    const childLineBlocks = allChildLineBlocks.filter((l) => !isMarginOverlayLine(l));

    if (allChildLineBlocks.length > 0 && childLineBlocks.length === 0) {
      // Block holds only margin / rotated text. Drop stamps; keep any other
      // rotated text as plain paragraphs outside column detection.
      for (const line of allChildLineBlocks) {
        const text = line.Text?.trim() ?? '';
        if (text && !isCanliiOverlayStamp(text)) nodes.push(paragraphNode(text));
      }
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    if (childLineBlocks.length === 0) {
      // No LINE children: try collecting text directly
      const lines = collectChildLines(block, byId);
      const text = linesToPlainText(lines);
      if (text) nodes.push(paragraphNode(text));
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    // Apply column detection for this block's LINE children
    try {
      const pageBands = detectColumns(childLineBlocks, metrics);
      const enrichedNodes = processPageBands(
        pageBands,
        metrics,
        blockIndex,
        allLineConfidences,
        pageLineConfidences,
        page,
      );
      nodes.push(...enrichedNodes);
    } catch {
      // Fallback: plain text paragraphs
      const lines = collectChildLines(block, byId);
      for (const para of mergeTextractLinesIntoParagraphs(lines)) {
        if (para) nodes.push(paragraphNode(para));
      }
    }

    if (block.Id) consumedLayoutIds.add(block.Id);
    markDescendantLayoutsConsumed(block);
  }

  insertOrphanTables(allBlocks, byId, consumedTableIds, anchors, tableLayouts, nodes);

  // --- Step 10: Page-level confidence warnings ---
  // Wrap stitching runs later in polishPdfTipTapNodes, after heading promotion.
  const finalNodes = applyPageConfidenceWarnings(nodes, pageLineConfidences);

  // Ensure non-empty document
  if (finalNodes.length === 0) {
    return { type: 'doc', content: [paragraphNode('')] };
  }

  return { type: 'doc', content: finalNodes };
}

/**
 * Process page bands (from column detection) into enriched TipTap nodes.
 * Applies mergeOcrLines, inline formatting, alignment, and confidence within columns.
 */
function processPageBands(
  pageBands: PageBand[],
  metrics: PageMetrics,
  blockIndex: ReturnType<typeof buildBlockIndex>,
  allLineConfidences: number[],
  pageLineConfidences: Map<number, number[]>,
  pageNumber: number,
): TipTapNode[] {
  const nodes: TipTapNode[] = [];

  for (let bandIdx = 0; bandIdx < pageBands.length; bandIdx++) {
    const band = pageBands[bandIdx]!;
    const isMultiColumn = band.columns.length > 1;

    for (let colIdx = 0; colIdx < band.columns.length; colIdx++) {
      const column = band.columns[colIdx]!;

      // Convert Block[] lines to TextractLine[] for mergeOcrLines
      const textractLines: TextractLine[] = column.lines
        .map((lineBlock) => lineFromBlock(lineBlock))
        .filter((l): l is TextractLine => l !== null);

      // Apply paragraph merging within this column
      let mergedParagraphs: MergedParagraph[];
      try {
        mergedParagraphs = mergeOcrLines(textractLines, metrics);
      } catch {
        // Fallback: each line is its own paragraph
        mergedParagraphs = textractLines.map((l) => ({ lines: [l], text: l.text }));
      }

      // For each merged paragraph, apply formatting and alignment
      for (const para of mergedParagraphs) {
        const paraNode = buildEnrichedParagraph(
          para,
          column.lines,
          metrics,
          blockIndex,
          allLineConfidences,
          pageLineConfidences,
          pageNumber,
        );
        if (paraNode) nodes.push(paraNode);
      }

      // Insert empty paragraph between columns (Requirement 5.3)
      if (isMultiColumn && colIdx < band.columns.length - 1) {
        nodes.push(paragraphNode(''));
      }
    }
  }

  return nodes;
}

/**
 * Build an enriched paragraph node from a merged paragraph.
 * Applies inline formatting, alignment, and confidence marks.
 */
function buildEnrichedParagraph(
  para: MergedParagraph,
  originalLineBlocks: Block[],
  metrics: PageMetrics,
  blockIndex: ReturnType<typeof buildBlockIndex>,
  allLineConfidences: number[],
  pageLineConfidences: Map<number, number[]>,
  pageNumber: number,
): TipTapNode | null {
  if (!para.text) return null;

  // Find the original LINE block(s) that correspond to this paragraph
  // Use the first line of the merged paragraph for alignment inference
  const firstLineText = para.lines[0]?.text;
  const matchingLineBlock = originalLineBlocks.find(
    (b) => b.BlockType === 'LINE' && b.Text?.trim() === firstLineText?.trim(),
  );

  // --- Inline Formatting ---
  let contentNodes: TipTapNode[] = [];
  try {
    // Try to apply inline formatting to each LINE in the paragraph
    const formattedRuns: FormattedRun[] = [];
    let hasAnyWordBlocks = false;

    for (const line of para.lines) {
      // Find the matching LINE block for this text
      const lineBlock = originalLineBlocks.find(
        (b) => b.BlockType === 'LINE' && b.Text?.trim() === line.text?.trim(),
      );
      if (lineBlock?.Id) {
        const wordBlocks = blockIndex.wordsPerLine.get(lineBlock.Id) ?? [];

        // Compute line confidence
        const confResult = computeLineConfidence(wordBlocks);
        allLineConfidences.push(confResult.lineConfidence);
        if (!pageLineConfidences.has(pageNumber)) {
          pageLineConfidences.set(pageNumber, []);
        }
        pageLineConfidences.get(pageNumber)!.push(confResult.lineConfidence);

        if (wordBlocks.length > 0) {
          hasAnyWordBlocks = true;
          const runs = inferInlineFormatting(lineBlock, wordBlocks, metrics);
          const lineRuns: FormattedRun[] =
            runs.length > 0
              ? runs
              : [
                  {
                    text: line.text,
                    marks: [],
                  },
                ];
          if (confResult.applyLowConfidenceMark) {
            for (const run of lineRuns) {
              if (!run.marks.some((m) => m.type === 'lowConfidence')) {
                run.marks.push({ type: 'lowConfidence' });
              }
            }
          }
          appendJoinedLineRuns(formattedRuns, lineRuns);
        }
      }
    }

    if (hasAnyWordBlocks && formattedRuns.length > 0) {
      // Wrapped lines each had their own scatter cap; re-check the paragraph.
      contentNodes = formattedRunsToNodes(suppressScatteredEmphasis(formattedRuns, 1));
    } else {
      // No word blocks available for formatting — use the merged paragraph text
      contentNodes = para.text ? [{ type: 'text', text: para.text }] : [];
    }
  } catch {
    // Fallback: plain text
    contentNodes = para.text ? [{ type: 'text', text: para.text }] : [];
  }

  if (contentNodes.length === 0) return null;

  // --- Alignment & Indentation ---
  let attrs: Record<string, unknown> | undefined;
  try {
    if (matchingLineBlock) {
      const alignResult = inferAlignment(matchingLineBlock, metrics);
      if (alignResult.textAlign || alignResult.indent) {
        attrs = {};
        if (alignResult.textAlign) attrs['textAlign'] = alignResult.textAlign;
        if (alignResult.indent) attrs['indent'] = alignResult.indent;
      }
    }
  } catch {
    // Alignment failure: no attrs
  }

  const paraNode: TipTapNode = {
    type: 'paragraph',
    ...(attrs ? { attrs } : {}),
    content: contentNodes,
  };

  return paraNode;
}

/**
 * Concatenate WORD runs from consecutive wrapped lines using the same
 * hyphen / space rules as `joinLineTexts` so merged paragraph text is not lost.
 */
function appendJoinedLineRuns(target: FormattedRun[], nextLineRuns: FormattedRun[]): void {
  if (nextLineRuns.length === 0) return;
  if (target.length === 0) {
    target.push(...nextLineRuns);
    return;
  }
  const last = target[target.length - 1]!;
  const firstNext = nextLineRuns[0]!;
  const joined = joinLineTexts(last.text, firstNext.text);
  if (joined === `${last.text.slice(0, -1)}${firstNext.text}`) {
    last.text = last.text.slice(0, -1);
    target.push(...nextLineRuns);
    return;
  }
  target.push({ text: ' ', marks: [] }, ...nextLineRuns);
}

/**
 * Convert FormattedRun[] into TipTap text nodes with marks.
 */
function formattedRunsToNodes(runs: FormattedRun[]): TipTapNode[] {
  const nodes: TipTapNode[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const node: TipTapNode = { type: 'text', text: run.text };
    if (run.marks.length > 0) {
      node.marks = run.marks.map((m) => {
        if (m.attrs && Object.keys(m.attrs).length > 0) {
          return { type: m.type, attrs: m.attrs };
        }
        return { type: m.type };
      });
    }
    nodes.push(node);
  }
  return nodes;
}

/**
 * Apply page-level confidence warnings.
 * Prepends a warning paragraph at the start of each low-confidence page's content.
 * Since we process blocks in order, we track which page sections to prepend warnings to.
 */
function applyPageConfidenceWarnings(
  nodes: TipTapNode[],
  pageLineConfidences: Map<number, number[]>,
): TipTapNode[] {
  // Check if any page needs a warning
  const pagesNeedingWarning = new Set<number>();
  for (const [page, confidences] of pageLineConfidences) {
    const result = computePageConfidence(confidences);
    if (result.prependWarning) {
      pagesNeedingWarning.add(page);
    }
  }

  if (pagesNeedingWarning.size === 0) return nodes;

  // Prepend warning at the beginning of the document if any page is low confidence
  // (In a full implementation, we'd track page boundaries within nodes)
  const warningNode: TipTapNode = {
    type: 'paragraph',
    content: [{ type: 'text', text: PAGE_CONFIDENCE_WARNING }],
  };

  return [warningNode, ...nodes];
}

/**
 * Collect actual LINE Block objects from a layout block's children (for column detection).
 */
function collectChildLineBlocks(block: Block, byId: Map<string, Block>, depth = 0): Block[] {
  if (depth > 8) return [];
  const lineBlocks: Block[] = [];
  for (const id of childIds(block)) {
    const child = byId.get(id);
    if (!child) continue;
    if (child.BlockType === 'LINE') {
      lineBlocks.push(child);
      continue;
    }
    if (
      child.BlockType === 'LAYOUT_TEXT' ||
      child.BlockType === 'LAYOUT_LIST' ||
      child.BlockType?.startsWith('LAYOUT_')
    ) {
      lineBlocks.push(...collectChildLineBlocks(child, byId, depth + 1));
    }
  }
  return lineBlocks;
}

/** Compute total page count from blocks. */
function computePageCount(blocks: readonly Block[]): number {
  let maxPage = 1;
  for (const block of blocks) {
    if (typeof block.Page === 'number' && block.Page > maxPage) {
      maxPage = block.Page;
    }
  }
  return maxPage;
}

/**
 * Legacy layout conversion — the original plain-text pipeline used as a fallback.
 */
function legacyLayoutConversion(
  blocks: readonly Block[],
  byId: Map<string, Block>,
): TipTapDoc {
  const nodes: TipTapNode[] = [];
  const consumedLayoutIds = nestedLayoutIds(blocks, byId);
  const consumedTableIds = new Set<string>();
  const tableBlocks = blocks.filter((b) => b.BlockType === 'TABLE');

  const markDescendantLayoutsConsumed = (block: Block) => {
    for (const id of childIds(block)) {
      const child = byId.get(id);
      if (!child?.Id) continue;
      if (child.BlockType?.startsWith('LAYOUT_')) {
        consumedLayoutIds.add(child.Id);
        markDescendantLayoutsConsumed(child);
      }
    }
  };

  for (const block of blocks) {
    const type = block.BlockType;
    if (!type?.startsWith('LAYOUT_')) continue;
    if (block.Id && consumedLayoutIds.has(block.Id)) continue;
    if (SKIP_LAYOUT.has(type)) continue;

    if (type === 'LAYOUT_LIST') {
      const list = listFromLayout(block, byId);
      if (list) {
        nodes.push(list);
        if (block.Id) consumedLayoutIds.add(block.Id);
        markDescendantLayoutsConsumed(block);
      }
      continue;
    }

    if (type === 'LAYOUT_TABLE') {
      if (!emitTableForLayout(block, byId, tableBlocks, consumedTableIds, nodes)) {
        const lines = collectChildLines(block, byId);
        const text = linesToPlainText(lines);
        if (text) nodes.push(paragraphNode(text));
      }
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    if (
      TABLE_ABSORBABLE_LAYOUT.has(type) &&
      emitTableForLayout(
        block,
        byId,
        tableBlocks,
        consumedTableIds,
        nodes,
        TEXT_IN_TABLE_OVERLAP_MIN,
      )
    ) {
      if (block.Id) consumedLayoutIds.add(block.Id);
      markDescendantLayoutsConsumed(block);
      continue;
    }

    const lines = collectChildLines(block, byId);
    const text = linesToPlainText(lines);
    if (!text) continue;

    if (type === 'LAYOUT_TITLE') {
      nodes.push(headingNode(text, 1));
    } else if (type === 'LAYOUT_SECTION_HEADER') {
      nodes.push(headingNode(text, 2));
    } else {
      for (const para of mergeTextractLinesIntoParagraphs(lines)) {
        if (para) nodes.push(paragraphNode(para));
      }
    }
    if (block.Id) consumedLayoutIds.add(block.Id);
  }

  // Orphan TABLE blocks
  for (const block of blocks) {
    if (block.BlockType !== 'TABLE' || !block.Id || consumedTableIds.has(block.Id)) {
      continue;
    }
    const table = tableFromBlock(block, byId);
    if (table) nodes.push(table);
  }

  if (nodes.length === 0) {
    return fallbackGeometryMerge(blocks);
  }

  return { type: 'doc', content: nodes };
}

/** Plain text derived from TipTap-ish layout mapping (paragraph breaks). */
export function tipTapDocToPlainText(doc: TipTapDoc): string {
  const parts: string[] = [];
  const walk = (node: TipTapNode | undefined) => {
    if (!node) return;
    if (node.type === 'text' && typeof node.text === 'string') {
      parts.push(node.text);
      return;
    }
    if (
      node.type === 'paragraph' ||
      node.type === 'heading' ||
      node.type === 'listItem' ||
      node.type === 'tableCell' ||
      node.type === 'tableHeader'
    ) {
      const before = parts.length;
      for (const child of node.content ?? []) walk(child);
      if (parts.length > before) parts.push('\n');
      return;
    }
    if (node.type === 'tableRow') {
      for (const child of node.content ?? []) walk(child);
      parts.push('\n');
      return;
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc as TipTapNode);
  return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
}

// ─── Output Validation (Requirements 9.1, 9.2, 9.4, 9.5) ──────────────────

/**
 * Allowed TipTap node types produced by this converter.
 * Any node with a type outside this set is invalid and will be sanitized.
 */
const ALLOWED_NODE_TYPES = new Set([
  'doc',
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'image',
  'horizontalRule',
  'text',
]);

/**
 * Allowed TipTap mark types produced by this converter.
 * Any mark with a type outside this set is removed.
 */
const ALLOWED_MARK_TYPES = new Set([
  'bold',
  'italic',
  'underline',
  'strike',
  'textStyle',
  'lowConfidence',
]);

/**
 * Validate and sanitize a TipTap document tree.
 *
 * This function walks the entire document and:
 * 1. Removes nodes with unknown types (replacing with paragraph containing their text if possible)
 * 2. Removes marks with unknown types
 * 3. Strips undefined values from node attributes
 * 4. Ensures text nodes contain only string values
 * 5. Ensures the document always has at least one content node (Req 9.2)
 * 6. Ensures single empty paragraph for empty input (Req 9.5)
 *
 * Operates via graceful degradation — sanitizes rather than throwing.
 *
 * @param doc - The TipTap document to validate
 * @returns A sanitized copy of the document
 */
export function validateTipTapOutput(doc: TipTapDoc): TipTapDoc {
  // Ensure the document has the correct type
  const result: TipTapDoc = { type: 'doc', content: [] };

  const content = (doc as unknown as { content?: TipTapNode[] }).content;
  if (!Array.isArray(content) || content.length === 0) {
    // Requirement 9.5: empty input → single empty paragraph
    result.content = [{ type: 'paragraph' }];
    return result;
  }

  const validatedContent = validateNodeArray(content);

  // Requirement 9.2: ensure at least one content node
  if (validatedContent.length === 0) {
    result.content = [{ type: 'paragraph' }];
  } else {
    result.content = validatedContent;
  }

  return result;
}

/**
 * Validate an array of TipTap nodes, removing invalid ones and sanitizing valid ones.
 */
function validateNodeArray(nodes: TipTapNode[]): TipTapNode[] {
  const result: TipTapNode[] = [];

  for (const node of nodes) {
    const validated = validateNode(node);
    if (validated) {
      result.push(validated);
    }
  }

  return result;
}

/**
 * Validate a single TipTap node. Returns the sanitized node or null if it should be removed.
 */
function validateNode(node: TipTapNode): TipTapNode | null {
  if (!node || typeof node !== 'object') return null;

  const nodeType = node.type;

  // Text nodes: validate text is a string
  if (nodeType === 'text') {
    if (typeof node.text !== 'string' || node.text === '') return null;

    const sanitized: TipTapNode = { type: 'text', text: node.text };

    // Validate marks
    if (Array.isArray(node.marks) && node.marks.length > 0) {
      const validMarks = validateMarks(node.marks);
      if (validMarks.length > 0) {
        sanitized.marks = validMarks;
      }
    }

    return sanitized;
  }

  // Non-text nodes: check type is allowed
  if (!nodeType || !ALLOWED_NODE_TYPES.has(nodeType)) {
    // Try to extract text content and wrap in a paragraph
    const extractedText = extractTextFromNode(node);
    if (extractedText) {
      return { type: 'paragraph', content: [{ type: 'text', text: extractedText }] };
    }
    return null;
  }

  // Build sanitized node
  const sanitized: TipTapNode = { type: nodeType };

  // Validate and copy attributes (strip undefined and non-serializable values)
  if (node.attrs && typeof node.attrs === 'object') {
    const cleanAttrs = stripNonSerializable(node.attrs);
    if (cleanAttrs && Object.keys(cleanAttrs).length > 0) {
      sanitized.attrs = cleanAttrs;
    }
  }

  // Validate marks (only for text nodes, but be defensive)
  if (Array.isArray(node.marks) && node.marks.length > 0) {
    const validMarks = validateMarks(node.marks);
    if (validMarks.length > 0) {
      sanitized.marks = validMarks;
    }
  }

  // Recursively validate content
  if (Array.isArray(node.content) && node.content.length > 0) {
    const validContent = validateNodeArray(node.content);
    if (validContent.length > 0) {
      sanitized.content = validContent;
    }
  }

  return sanitized;
}

/**
 * Validate marks, keeping only those with allowed types.
 * Also strips undefined/non-serializable attrs from marks.
 */
function validateMarks(
  marks: Array<{ type?: string; attrs?: Record<string, unknown> }>,
): Array<{ type: string; attrs?: Record<string, unknown> }> {
  const result: Array<{ type: string; attrs?: Record<string, unknown> }> = [];

  for (const mark of marks) {
    if (!mark || typeof mark !== 'object') continue;
    const markType = mark.type;
    if (typeof markType !== 'string' || !ALLOWED_MARK_TYPES.has(markType)) continue;

    const cleanMark: { type: string; attrs?: Record<string, unknown> } = { type: markType };

    if (mark.attrs && typeof mark.attrs === 'object') {
      const cleanAttrs = stripNonSerializable(mark.attrs);
      if (cleanAttrs && Object.keys(cleanAttrs).length > 0) {
        cleanMark.attrs = cleanAttrs;
      }
    }

    result.push(cleanMark);
  }

  return result;
}

/**
 * Strip non-serializable values (undefined, functions, symbols) from an attrs object.
 * Returns a new clean object or undefined if nothing remains.
 */
function stripNonSerializable(
  obj: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  let hasKeys = false;

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (typeof value === 'function') continue;
    if (typeof value === 'symbol') continue;
    if (typeof value === 'bigint') continue;

    // Recursively clean nested objects (guard against circular references)
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const nested = stripNonSerializable(value as Record<string, unknown>);
      if (nested && Object.keys(nested).length > 0) {
        result[key] = nested;
        hasKeys = true;
      }
    } else if (Array.isArray(value)) {
      // Filter array values: remove non-serializable elements
      const cleanArr = value.filter(
        (v) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol',
      );
      if (cleanArr.length > 0) {
        result[key] = cleanArr;
        hasKeys = true;
      }
    } else {
      result[key] = value;
      hasKeys = true;
    }
  }

  return hasKeys ? result : undefined;
}

/**
 * Extract plain text from a node (for fallback when node type is invalid).
 */
function extractTextFromNode(node: TipTapNode): string {
  if (!node) return '';
  if (node.type === 'text' && typeof node.text === 'string') return node.text;

  const parts: string[] = [];
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      const text = extractTextFromNode(child);
      if (text) parts.push(text);
    }
  }
  return parts.join(' ');
}

// ─── convertTextractToTipTap — High-level companion function ────────────────

/**
 * Combined result of the full Textract → TipTap conversion pipeline,
 * including metadata for draft storage (Requirements 6.2, 6.6, 7.6, 9.1–9.5).
 */
export interface TextractConversionResult {
  /** The main TipTap document content. */
  document: TipTapDoc;
  /** Deduplicated header text as a TipTap doc, or null when no repeating header. */
  header: TipTapDoc | null;
  /** Deduplicated footer text as a TipTap doc, or null when no repeating footer. */
  footer: TipTapDoc | null;
  /** Overall document confidence (0–100), rounded to 2 decimal places. */
  documentConfidence: number;
}

/**
 * Convert a simple text string into a minimal TipTap document with a single
 * paragraph node containing that text.
 */
function textToTipTapDoc(text: string): TipTapDoc {
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text }],
      },
    ],
  };
}

/**
 * High-level companion function that wraps the full Textract → TipTap pipeline
 * and returns structured metadata for draft persistence.
 *
 * 1. Calls `textractLayoutBlocksToTipTap(blocks)` for the main document content
 * 2. Calls `extractHeadersFooters(blocks, pageCount)` for metadata
 * 3. Converts deduplicated header/footer text into TipTap docs (simple paragraph nodes)
 * 4. Computes document-level confidence via `computeDocumentConfidence`
 * 5. Returns the combined result
 *
 * The pdfBuffer, s3Client, and bucketName params are accepted for API
 * compatibility with future figure extraction (task 11.1); figure blocks
 * currently produce placeholder nodes via the main pipeline.
 *
 * This function does NOT call the repository directly — it returns data
 * for the caller to persist.
 *
 * @param blocks - Readonly array of Textract blocks from AnalyzeDocument
 * @param _pdfBuffer - Source PDF buffer (reserved for future figure extraction)
 * @param _documentId - Document identifier (reserved for future figure S3 keys)
 * @param _s3Client - S3 client instance (reserved for future figure upload)
 * @param _bucketName - S3 bucket name (reserved for future figure upload)
 */
/**
 * Sync ingest entry: body TipTap plus header/footer/confidence for draft persistence.
 * Live OCR calls this instead of `textractLayoutBlocksToTipTap` alone.
 */
export function convertTextractBlocks(blocks: readonly Block[]): TextractConversionResult {
  const document = textractLayoutBlocksToTipTap(blocks);

  const pageCount = computePageCount(blocks);
  const headerFooterResult = extractHeadersFooters([...blocks], pageCount);

  const header: TipTapDoc | null = headerFooterResult.deduplicatedHeader
    ? validateTipTapOutput(textToTipTapDoc(headerFooterResult.deduplicatedHeader))
    : null;

  const footer: TipTapDoc | null = headerFooterResult.deduplicatedFooter
    ? validateTipTapOutput(textToTipTapDoc(headerFooterResult.deduplicatedFooter))
    : null;

  const allLineConfidences = computeAllLineConfidences(blocks);
  const documentConfidence = computeDocumentConfidence(allLineConfidences);

  return { document, header, footer, documentConfidence };
}

export async function convertTextractToTipTap(
  blocks: readonly Block[],
  _pdfBuffer: Buffer,
  _documentId: string,
  _s3Client: S3Client,
  _bucketName: string,
): Promise<TextractConversionResult> {
  return convertTextractBlocks(blocks);
}

/**
 * Compute confidence values for all LINEs in the block array by extracting
 * WORD children and computing mean confidence per LINE.
 */
function computeAllLineConfidences(blocks: readonly Block[]): number[] {
  // Build a quick id → block index
  const byId = new Map<string, Block>();
  for (const block of blocks) {
    if (block.Id) byId.set(block.Id, block);
  }

  const lineConfidences: number[] = [];

  for (const block of blocks) {
    if (block.BlockType !== 'LINE') continue;

    // Find WORD children via CHILD relationships
    const wordBlocks: Block[] = [];
    for (const rel of block.Relationships ?? []) {
      if (rel.Type !== 'CHILD' || !rel.Ids) continue;
      for (const id of rel.Ids) {
        const child = byId.get(id);
        if (child && child.BlockType === 'WORD') {
          wordBlocks.push(child);
        }
      }
    }

    const result = computeLineConfidence(wordBlocks);
    // Only include lines that have WORD blocks (Requirement 7.5)
    if (wordBlocks.length > 0) {
      lineConfidences.push(result.lineConfidence);
    }
  }

  return lineConfidences;
}
