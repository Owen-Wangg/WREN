/**
 * Client-side TipTap → PDF export via HTML render + html2canvas + jsPDF.
 *
 * Header/footer are drawn programmatically on every page using jsPDF's text API
 * after the body image is sliced. Page-number and date tokens in the
 * header/footer TipTap JSON are resolved at draw time.
 */
import DOMPurify from 'dompurify';
import html2canvas from 'html2canvas';

import {
  isSafeCssColor,
  isSafeCssFontFamily,
  isSafeCssFontSize,
  isSafeImageSrc,
  isSafeTextAlign,
} from '@wren/types';

import type { JSONContent } from '@tiptap/react';

import { LETTER_HEIGHT_PT, LETTER_WIDTH_PT, pdfPagesToBlob } from './pdfPages';
import { capInlineFontSize } from './tiptapFontSize';

import type { PageTextStamp, PdfPage } from './pdfPages';

export interface PdfExportOptions {
  /** TipTap JSON for the repeating page header; null/undefined = no header. */
  readonly header?: JSONContent | null;
  /** TipTap JSON for the repeating page footer; null/undefined = no footer. */
  readonly footer?: JSONContent | null;
  /**
   * ISO timestamp of when the document content was last edited.
   * Used to resolve dateNode chips. Falls back to empty string when absent.
   * Never use new Date() here — the timestamp must come from the stored draft.
   */
  readonly lastEditedAt?: string | null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Return `value` when it is a string accepted by `isSafe`, else undefined.
 * Attribute values come from persisted (client-controlled) TipTap JSON and are
 * interpolated into HTML attributes, so they are allowlisted *and* escaped.
 */
function safeAttr(value: unknown, isSafe: (v: string) => boolean): string | undefined {
  return typeof value === 'string' && isSafe(value) ? value : undefined;
}

function markOpen(type: string, attrs?: Record<string, unknown>): string {
  switch (type) {
    case 'bold':
      return '<strong>';
    case 'italic':
      return '<em>';
    case 'underline':
      return '<u>';
    case 'strike':
      return '<s>';
    case 'highlight': {
      const color = safeAttr(attrs?.color, isSafeCssColor) ?? '#ffff00';
      return `<span style="${escapeHtml(`background-color:${color}`)}">`;
    }
    case 'textStyle': {
      const parts: string[] = [];
      const color = safeAttr(attrs?.color, isSafeCssColor);
      const fontSize = safeAttr(attrs?.fontSize, isSafeCssFontSize);
      const fontFamily = safeAttr(attrs?.fontFamily, isSafeCssFontFamily);
      if (color) parts.push(`color:${color}`);
      if (fontSize) parts.push(`font-size:${capInlineFontSize(fontSize)}`);
      if (fontFamily) parts.push(`font-family:${fontFamily}`);
      return parts.length ? `<span style="${escapeHtml(parts.join(';'))}">` : '<span>';
    }
    default:
      return '';
  }
}

function markClose(type: string): string {
  switch (type) {
    case 'bold':
      return '</strong>';
    case 'italic':
      return '</em>';
    case 'underline':
      return '</u>';
    case 'strike':
      return '</s>';
    case 'highlight':
    case 'textStyle':
      return '</span>';
    default:
      return '';
  }
}

function renderInline(node: JSONContent): string {
  if (node.type === 'text') {
    const text = escapeHtml(node.text ?? '');
    const marks = node.marks ?? [];
    const open = marks.map((m) => markOpen(m.type, m.attrs as Record<string, unknown>)).join('');
    const close = [...marks].reverse().map((m) => markClose(m.type)).join('');
    return `${open}${text}${close}`;
  }
  if (node.type === 'hardBreak') return '<br/>';
  if (node.type === 'image') {
    const src = safeAttr(node.attrs?.src, isSafeImageSrc);
    if (!src) return '';
    const alt = typeof node.attrs?.alt === 'string' ? escapeHtml(node.attrs.alt) : '';
    return `<img src="${escapeHtml(src)}" alt="${alt}" style="max-width:100%;height:auto;" />`;
  }
  return (node.content ?? []).map(renderInline).join('');
}

function alignStyle(attrs?: Record<string, unknown> | null): string {
  const align = safeAttr(attrs?.textAlign, isSafeTextAlign) ?? 'left';
  const indent =
    typeof attrs?.indent === 'number' && Number.isFinite(attrs.indent) && attrs.indent > 0
      ? `margin-left:${attrs.indent * 24}px;`
      : '';
  return `text-align:${align};${indent}`;
}

/** Tags/attributes the renderer emits; anything else is stripped by DOMPurify. */
const EXPORT_SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    'p', 'h1', 'h2', 'h3', 'strong', 'em', 'u', 's', 'span', 'br', 'img',
    'ul', 'ol', 'li', 'blockquote', 'table', 'tbody', 'tr', 'th', 'td',
  ],
  ALLOWED_ATTR: ['style', 'src', 'alt'],
};

/**
 * Render TipTap JSON to an HTML fragment (headings, marks, lists, tables).
 *
 * Output is assigned to `innerHTML` by the PDF / page-estimate hosts, so it is
 * passed through DOMPurify as a second layer behind per-attribute allowlists.
 */
export function tiptapContentToHtml(content: JSONContent): string {
  return DOMPurify.sanitize(renderNode(content), EXPORT_SANITIZE_CONFIG);
}

function renderNode(node: JSONContent): string {
  switch (node.type) {
    case 'doc':
      return (node.content ?? []).map(renderNode).join('');
    case 'paragraph':
      return `<p style="${alignStyle(node.attrs)}">${renderInline(node) || '<br/>'}</p>`;
    case 'heading': {
      const rawLevel = Number(node.attrs?.level ?? 1);
      const level = Number.isFinite(rawLevel) ? Math.min(3, Math.max(1, Math.trunc(rawLevel))) : 1;
      return `<h${level} style="${alignStyle(node.attrs)}">${renderInline(node)}</h${level}>`;
    }
    case 'bulletList':
      return `<ul>${(node.content ?? []).map(renderNode).join('')}</ul>`;
    case 'orderedList': {
      // Validated before interpolation: only a positive integer / known list type.
      const start = Number(node.attrs?.start);
      const type = node.attrs?.type;
      const startAttr = Number.isInteger(start) && start > 1 ? ` start="${start}"` : '';
      const typeAttr =
        type === 'a' || type === 'A' || type === 'i' || type === 'I' ? ` type="${type}"` : '';
      return `<ol${startAttr}${typeAttr}>${(node.content ?? []).map(renderNode).join('')}</ol>`;
    }
    case 'listItem':
      return `<li>${(node.content ?? []).map(renderNode).join('')}</li>`;
    case 'blockquote':
      return `<blockquote>${(node.content ?? []).map(renderNode).join('')}</blockquote>`;
    case 'table':
      return `<table style="border-collapse:collapse;width:100%;">${(node.content ?? [])
        .map(renderNode)
        .join('')}</table>`;
    case 'tableRow':
      return `<tr>${(node.content ?? []).map(renderNode).join('')}</tr>`;
    case 'tableHeader':
      return `<th style="border:1px solid #ccc;padding:6px;text-align:left;">${(node.content ?? [])
        .map(renderNode)
        .join('')}</th>`;
    case 'tableCell':
      return `<td style="border:1px solid #ccc;padding:6px;">${(node.content ?? [])
        .map(renderNode)
        .join('')}</td>`;
    case 'image':
      return renderInline(node);
    default:
      return (node.content ?? []).map(renderNode).join('');
  }
}

/**
 * Extract plain text from a header/footer TipTap doc, resolving pageNumber
 * and date node chips as placeholder tokens for later substitution.
 *
 * Returns an array of text segments with optional `{type}` token markers so
 * the caller can stamp the right value at page-draw time.
 */
type TextSegment =
  | { kind: 'text'; value: string }
  | { kind: 'pageNumber' }
  | { kind: 'date' };

function extractHFSegments(node: JSONContent): TextSegment[] {
  if (!node) return [];
  if (node.type === 'pageNumber') return [{ kind: 'pageNumber' }];
  if (node.type === 'date') return [{ kind: 'date' }];
  if (node.type === 'text') return [{ kind: 'text', value: node.text ?? '' }];
  if (node.type === 'hardBreak') return [{ kind: 'text', value: ' ' }];
  return (node.content ?? []).flatMap(extractHFSegments);
}

function resolveHFText(
  doc: JSONContent | null | undefined,
  pageNum: number,
  totalPages: number,
  dateStr: string,
): string {
  if (!doc) return '';
  return extractHFSegments(doc)
    .map((seg) => {
      if (seg.kind === 'pageNumber') return `Page ${pageNum} of ${totalPages}`;
      if (seg.kind === 'date') return dateStr;
      return seg.value;
    })
    .join('')
    .trim();
}

function formatLastEditedAt(iso: string | null | undefined): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/** Offscreen HTML host width — 8.5in at 96dpi, matching US Letter PDF export. */
export const PDF_HOST_WIDTH_PX = 816;
/** Used as both CSS px padding and PDF pt margin (existing exporter convention). */
const SIDE_MARGIN = 36;
const BASE_VERTICAL_MARGIN = 36;
const HEADER_BAND = 20;
const FOOTER_BAND = 20;
const IMAGE_WAIT_MS = 1500;

/**
 * Convert a rendered export-host height into a US Letter page count using the
 * same page-slice geometry as {@link renderTiptapPdfPages}.
 */
export function printedPageCountFromHostHeight(hostHeightPx: number): number {
  if (!Number.isFinite(hostHeightPx) || hostHeightPx <= 0) return 1;
  const usableWidthPt = LETTER_WIDTH_PT - SIDE_MARGIN * 2;
  const usableHeightPt = LETTER_HEIGHT_PT - SIDE_MARGIN * 2;
  const imgHeightPt = (hostHeightPx * usableWidthPt) / PDF_HOST_WIDTH_PX;
  return Math.max(1, Math.ceil(imgHeightPt / usableHeightPt));
}

function createPdfExportHost(content: JSONContent, options?: PdfExportOptions): HTMLDivElement {
  const top = BASE_VERTICAL_MARGIN + (options?.header != null ? HEADER_BAND : 0);
  const bottom = BASE_VERTICAL_MARGIN + (options?.footer != null ? FOOTER_BAND : 0);
  const host = document.createElement('div');
  host.setAttribute('data-pdf-export', 'true');
  host.style.cssText = [
    'position:fixed',
    'left:-10000px',
    'top:0',
    `width:${PDF_HOST_WIDTH_PX}px`,
    `padding:${top}px ${SIDE_MARGIN}px ${bottom}px`,
    'background:#fff',
    'color:#111',
    'font-family:Georgia,"Times New Roman",serif',
    'font-size:12pt',
    'line-height:1.5',
    'box-sizing:border-box',
  ].join(';');
  host.innerHTML = tiptapContentToHtml(content);
  return host;
}

function waitForHostImages(host: HTMLElement): Promise<void> {
  const images = Array.from(host.querySelectorAll('img'));
  if (images.length === 0) return Promise.resolve();
  return Promise.race([
    Promise.all(
      images.map(
        (img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                img.addEventListener('load', () => resolve(), { once: true });
                img.addEventListener('error', () => resolve(), { once: true });
              }),
      ),
    ).then(() => undefined),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, IMAGE_WAIT_MS);
    }),
  ]);
}

/**
 * Cheap printed-page estimate: same offscreen host as PDF export, no canvas.
 * Does not mutate the live editor. Safe to call on a debounce.
 */
export async function estimatePrintedPageCount(
  content: JSONContent,
  options?: PdfExportOptions,
): Promise<number> {
  const host = createPdfExportHost(content, options);
  document.body.appendChild(host);
  try {
    await waitForHostImages(host);
    return printedPageCountFromHostHeight(host.offsetHeight);
  } finally {
    host.remove();
  }
}

/**
 * Render TipTap JSON to letter-size pages, with header and footer text
 * stamped on every page. Feed the result to `pdfPagesToBlob` (export) or
 * `pdfPagesToImageUrls` (preview).
 *
 * Each page is captured separately through a page-sized window, so canvas
 * size stays constant regardless of document length. A single full-document
 * capture exceeds browser canvas limits (Safari ~16.7M px) after a few pages
 * and comes back blank or truncated.
 */
export async function renderTiptapPdfPages(
  content: JSONContent,
  options?: PdfExportOptions,
): Promise<PdfPage[]> {
  const dateStr = formatLastEditedAt(options?.lastEditedAt);
  const usableWidth = LETTER_WIDTH_PT - SIDE_MARGIN * 2;
  const usableHeight = LETTER_HEIGHT_PT - SIDE_MARGIN * 2;
  /** Host pixels that fill one page's usable height (1088px for US Letter). */
  const sliceHeightPx = Math.round((usableHeight * PDF_HOST_WIDTH_PX) / usableWidth);

  const host = createPdfExportHost(content, options);
  // The shell is the offscreen page-sized window; the host scrolls inside it.
  host.style.position = 'static';
  host.style.left = '';
  host.style.top = '';
  const shell = document.createElement('div');
  shell.setAttribute('data-pdf-export-shell', 'true');
  shell.style.cssText = [
    'position:fixed',
    'left:-10000px',
    'top:0',
    `width:${PDF_HOST_WIDTH_PX}px`,
    `height:${sliceHeightPx}px`,
    'overflow:hidden',
    'background:#fff',
  ].join(';');
  shell.appendChild(host);
  document.body.appendChild(shell);

  const pageImages: string[] = [];
  let totalPages: number;
  try {
    await waitForHostImages(host);
    totalPages = printedPageCountFromHostHeight(host.offsetHeight);

    for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
      host.style.transform = `translateY(${-pageIndex * sliceHeightPx}px)`;
      const canvas = await html2canvas(shell, {
        scale: 2,
        useCORS: true,
        backgroundColor: '#ffffff',
        logging: false,
        width: PDF_HOST_WIDTH_PX,
        height: sliceHeightPx,
        windowWidth: PDF_HOST_WIDTH_PX,
        windowHeight: sliceHeightPx,
      });
      pageImages.push(canvas.toDataURL('image/jpeg', 0.92));
      // Release the backing store before capturing the next page.
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    shell.remove();
  }

  const stampsFor = (pageNum: number): PageTextStamp[] => {
    const stamps: PageTextStamp[] = [];
    const header = resolveHFText(options?.header, pageNum, totalPages, dateStr);
    if (header) {
      stamps.push({
        text: header,
        x: SIDE_MARGIN,
        y: SIDE_MARGIN - 6,
        fontSizePt: 8,
        color: [100, 100, 100],
        baseline: 'bottom',
      });
    }
    const footer = resolveHFText(options?.footer, pageNum, totalPages, dateStr);
    if (footer) {
      stamps.push({
        text: footer,
        x: SIDE_MARGIN,
        y: LETTER_HEIGHT_PT - SIDE_MARGIN + 6,
        fontSizePt: 8,
        color: [100, 100, 100],
        baseline: 'top',
      });
    }
    return stamps;
  };

  return pageImages.map((imageDataUrl, index) => ({
    imageDataUrl,
    imageX: SIDE_MARGIN,
    imageY: SIDE_MARGIN,
    imageWidth: usableWidth,
    imageHeight: usableHeight,
    texts: stampsFor(index + 1),
  }));
}

/**
 * Render TipTap JSON to a PDF Blob (letter size, multi-page).
 * Header and footer are drawn programmatically on every page.
 */
export async function tiptapContentToPdfBlob(
  content: JSONContent,
  options?: PdfExportOptions,
): Promise<Blob> {
  return pdfPagesToBlob(await renderTiptapPdfPages(content, options));
}
