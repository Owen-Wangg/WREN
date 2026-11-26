/**
 * Page model shared by the PDF exporters and the print preview.
 *
 * An exporter describes each US Letter page once: where its captured image
 * sits on the page and which text stamps (header, footer, page number) go on
 * top, all in PDF points. The same pages are then drawn either into a jsPDF
 * document (download) or onto canvases as images (in-app preview).
 *
 * The preview shows images rather than the PDF in an iframe because the app's
 * Content-Security-Policy (no `frame-src`, `object-src 'none'`) blocks
 * `blob:` iframes and the browser PDF viewer. `data:` images are allowed.
 */
import { jsPDF } from 'jspdf';

/** jsPDF letter size in points. */
export const LETTER_WIDTH_PT = 612;
export const LETTER_HEIGHT_PT = 792;

export interface PageTextStamp {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly fontSizePt: number;
  readonly color: readonly [number, number, number];
  readonly baseline: 'top' | 'bottom' | 'alphabetic';
  readonly align?: 'left' | 'center';
}

export interface PdfPage {
  /** JPEG data URL of this page's captured content. */
  readonly imageDataUrl: string;
  readonly imageX: number;
  readonly imageY: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly texts: readonly PageTextStamp[];
}

/** jsPDF's default font is Helvetica; the preview canvas uses the closest match. */
const PREVIEW_FONT_FAMILY = 'Helvetica, Arial, sans-serif';
const PREVIEW_SCALE = 2;
const PREVIEW_JPEG_QUALITY = 0.92;

export function pdfPagesToBlob(pages: readonly PdfPage[]): Blob {
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' });
  pages.forEach((page, index) => {
    if (index > 0) pdf.addPage();
    pdf.addImage(
      page.imageDataUrl,
      'JPEG',
      page.imageX,
      page.imageY,
      page.imageWidth,
      page.imageHeight,
    );
    for (const stamp of page.texts) {
      const [r, g, b] = stamp.color;
      pdf.setFontSize(stamp.fontSizePt);
      pdf.setTextColor(r, g, b);
      pdf.text(stamp.text, stamp.x, stamp.y, {
        baseline: stamp.baseline,
        align: stamp.align ?? 'left',
      });
    }
  });
  return pdf.output('blob');
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not build a print preview.'));
    image.src = src;
  });
}

/**
 * Draw each page the way {@link pdfPagesToBlob} lays it out and return one
 * JPEG data URL per page, for display in `<img>` elements.
 */
export async function pdfPagesToImageUrls(pages: readonly PdfPage[]): Promise<string[]> {
  const urls: string[] = [];

  for (const page of pages) {
    const image = await loadImage(page.imageDataUrl);

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(LETTER_WIDTH_PT * PREVIEW_SCALE);
    canvas.height = Math.round(LETTER_HEIGHT_PT * PREVIEW_SCALE);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not build a print preview.');

    ctx.scale(PREVIEW_SCALE, PREVIEW_SCALE);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, LETTER_WIDTH_PT, LETTER_HEIGHT_PT);
    // The canvas clips to the page bounds, as the PDF page does.
    ctx.drawImage(image, page.imageX, page.imageY, page.imageWidth, page.imageHeight);

    for (const stamp of page.texts) {
      const [r, g, b] = stamp.color;
      ctx.font = `${stamp.fontSizePt}px ${PREVIEW_FONT_FAMILY}`;
      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.textBaseline = stamp.baseline;
      ctx.textAlign = stamp.align ?? 'left';
      ctx.fillText(stamp.text, stamp.x, stamp.y);
    }

    urls.push(canvas.toDataURL('image/jpeg', PREVIEW_JPEG_QUALITY));
    // Release the backing store before drawing the next page.
    canvas.width = 0;
    canvas.height = 0;
  }

  return urls;
}
