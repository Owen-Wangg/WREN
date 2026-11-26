/**
 * Real pdf.js tests for the digital text-layer path. PDFs are generated in
 * code (no committed documents) and passed as Node Buffers, which is what
 * every ingest caller provides.
 */
import type { TipTapNode } from '@wren/types';

import {
  describePdfjsFont,
  extractSpatialPagesFromPdf,
  imageCoverageFromOperatorList,
  pageNeedsOcr,
} from './digitalPdfExtract';
import { spatialPagesToTipTap } from './pdfToTipTap';
import { buildPdf, type PdfPageSpec, type PdfTextSpec } from './testFixtures/buildPdf';

const BODY =
  'The plaintiff seeks an order that a gift of a half-interest as a joint tenant was valid.';

function textPage(lines: string[] = [BODY]): PdfPageSpec {
  return { texts: lines.map((text, i) => ({ text, x: 72, y: 100 + i * 20 })) };
}

function allText(nodes: TipTapNode[]): string {
  const walk = (n: TipTapNode): string =>
    typeof n.text === 'string' ? n.text : (n.content ?? []).map(walk).join('');
  return nodes.map(walk).join('\n');
}

function textNodes(nodes: TipTapNode[]): TipTapNode[] {
  return nodes.flatMap((n) => (n.type === 'text' ? [n] : textNodes(n.content ?? [])));
}

describe('extractSpatialPagesFromPdf (real pdf.js)', () => {
  it('accepts a Node Buffer and returns positioned text items', async () => {
    const pdf = buildPdf([
      {
        texts: [
          { text: 'IN THE SUPREME COURT OF BRITISH COLUMBIA', x: 150, y: 100, size: 14 },
          { text: 'Counsel for the Defendant K. MacEwan', x: 72, y: 140 },
        ],
      },
    ]);
    expect(Buffer.isBuffer(pdf)).toBe(true);

    const pages = await extractSpatialPagesFromPdf(pdf);

    expect(pages).toHaveLength(1);
    const texts = pages[0]!.textItems.map((i) => i.text);
    expect(texts.join(' ')).toContain('IN THE SUPREME COURT OF BRITISH COLUMBIA');
    expect(texts.join(' ')).toContain('MacEwan');
    const title = pages[0]!.textItems.find((i) => i.text.startsWith('IN THE'))!;
    expect(title.x).toBeCloseTo(150, 0);
    expect(title.fontSize).toBeCloseTo(14, 0);
  });

  it('resolves real font names so bold and italic survive conversion', async () => {
    const pdf = buildPdf([
      {
        texts: [
          { text: 'Reasons for Judgment', x: 200, y: 100, size: 14, font: 'bold' },
          { text: 'Pearman v. Kuramoto', x: 72, y: 140, font: 'italic' },
          { text: BODY, x: 72, y: 170 },
        ],
      },
    ]);
    const pages = await extractSpatialPagesFromPdf(pdf);
    const fonts = pages[0]!.textItems.map((i) => i.fontName);
    expect(fonts).toEqual(expect.arrayContaining(['Helvetica-Bold', 'Helvetica-Oblique']));

    const nodes = (spatialPagesToTipTap(pages).content ?? []) as TipTapNode[];
    const runs = textNodes(nodes);
    const caseName = runs.find((n) => n.text?.includes('Pearman v. Kuramoto'));
    expect(caseName?.marks?.some((m) => m.type === 'italic')).toBe(true);
    const title = nodes.find((n) => allText([n]).includes('Reasons for Judgment'));
    const titleBold =
      title?.type === 'heading' ||
      textNodes([title!]).some((n) => n.marks?.some((m) => m.type === 'bold'));
    expect(titleBold).toBe(true);
    // Exact text: no OCR case errors.
    expect(allText(nodes)).toContain('Pearman v. Kuramoto');
  });

  it('drops a rotated margin stamp so it cannot skew layout', async () => {
    const pdf = buildPdf([
      {
        texts: [
          { text: 'Between:', x: 72, y: 100 },
          { text: BODY, x: 72, y: 130 },
          { text: '2024 BCSC 1953', x: 590, y: 500, size: 9, rotate: 90 },
          { text: '(CanLII)', x: 590, y: 420, size: 9, rotate: 90 },
        ],
      },
    ]);
    const pages = await extractSpatialPagesFromPdf(pdf);
    const texts = pages[0]!.textItems.map((i) => i.text).join(' ');
    expect(texts).not.toContain('BCSC');
    expect(texts).not.toContain('CanLII');
    expect(allText((spatialPagesToTipTap(pages).content ?? []) as TipTapNode[])).not.toContain(
      'BCSC',
    );
  });

  it('measures image coverage and classifies pages for OCR routing', async () => {
    const pdf = buildPdf([
      textPage(),
      { images: [{ x: 0, y: 0, width: 612, height: 792 }] },
      { ...textPage(), images: [{ x: 0, y: 0, width: 612, height: 600 }] },
      {},
      { ...textPage(), images: [{ x: 72, y: 20, width: 60, height: 40 }] },
    ]);
    const pages = await extractSpatialPagesFromPdf(pdf);

    expect(pages.map((p) => Number((p.imageCoverage ?? -1).toFixed(2)))).toEqual([
      0,
      1,
      Number((600 / 792).toFixed(2)),
      0,
      Number(((60 * 40) / (612 * 792)).toFixed(2)),
    ]);
    // text page, full scan, text over a big image, blank page, text + small logo
    expect(pages.map(pageNeedsOcr)).toEqual([false, true, true, false, false]);
  });
});

describe('pageNeedsOcr', () => {
  it('treats a text-poor page with unknown coverage as scanned', () => {
    expect(pageNeedsOcr({ textItems: [], textChars: 0 })).toBe(true);
    expect(pageNeedsOcr({ textItems: [], textChars: 200 })).toBe(false);
  });

  it('routes half-covered text-poor pages to OCR but keeps text-rich ones', () => {
    expect(pageNeedsOcr({ textItems: [], textChars: 5, imageCoverage: 0.5 })).toBe(true);
    expect(pageNeedsOcr({ textItems: [], textChars: 500, imageCoverage: 0.5 })).toBe(false);
    expect(pageNeedsOcr({ textItems: [], textChars: 500, imageCoverage: 0.51 })).toBe(true);
    expect(pageNeedsOcr({ textItems: [], textChars: 0, imageCoverage: 0 })).toBe(false);
  });
});

describe('describePdfjsFont', () => {
  it('strips subset tags and adds style suffixes from flags', () => {
    expect(describePdfjsFont({ name: 'ABCDEF+Arial-BoldMT', bold: true })).toBe('Arial-BoldMT');
    expect(describePdfjsFont({ name: 'TimesNewRoman', italic: true })).toBe(
      'TimesNewRoman-Italic',
    );
    expect(describePdfjsFont({ name: 'Calibri', bold: true, italic: true })).toBe(
      'Calibri-Bold-Italic',
    );
    expect(describePdfjsFont(null)).toBeUndefined();
  });
});

describe('imageCoverageFromOperatorList', () => {
  const ops = { save: 1, restore: 2, transform: 3, paintImageXObject: 4 };

  it('tracks the CTM through save / transform / restore and clips to the page', () => {
    const coverage = imageCoverageFromOperatorList(
      {
        fnArray: [1, 3, 3, 4, 2, 4],
        // translate then scale to 200×100, then an image at identity (1pt²)
        argsArray: [null, [1, 0, 0, 1, 50, 50], [200, 0, 0, 100, 0, 0], ['img', 2, 2], null, ['i', 1, 1]],
      },
      ops,
      [0, 0, 400, 400],
    );
    expect(coverage).toBeCloseTo((200 * 100 + 1) / (400 * 400), 5);
  });
});

describe('ruled tables (real pdf.js)', () => {
  const rowYs = [200, 230, 275, 305];
  const colXs = [72, 222, 372, 522];
  const left = colXs[0]!;
  const right = colXs[colXs.length - 1]!;
  const top = rowYs[0]!;
  const bottom = rowYs[rowYs.length - 1]!;
  const cell = (s: string, col: number, baseline: number, font?: 'bold'): PdfTextSpec => ({
    text: s,
    x: colXs[col]! + 6,
    y: baseline,
    size: 10,
    ...(font ? { font } : {}),
  });
  const texts: PdfTextSpec[] = [
    { text: 'The parties are listed in the table below.', x: 72, y: 150, size: 12 },
    cell('Party', 0, 218, 'bold'),
    cell('Role', 1, 218, 'bold'),
    cell('Counsel', 2, 218, 'bold'),
    cell('Smith', 0, 246),
    // Column 1 left empty on purpose.
    cell('Jane Doe of Doe', 2, 246),
    cell('and Partners LLP', 2, 258),
    cell('Jones', 0, 294),
    cell('Defendant', 1, 294),
    cell('Self', 2, 294),
    { text: 'The table above is complete.', x: 72, y: 360, size: 12 },
  ];

  function rowTexts(table: TipTapNode): string[][] {
    return (table.content ?? []).map((row) => (row.content ?? []).map((c) => allText([c])));
  }

  async function convert(spec: PdfPageSpec): Promise<TipTapNode[]> {
    const pages = await extractSpatialPagesFromPdf(buildPdf([spec]));
    return (spatialPagesToTipTap(pages).content ?? []) as TipTapNode[];
  }

  it('keeps empty cells and joins wrapped cell text from stroked borders', async () => {
    const lines = [
      ...rowYs.map((y) => ({ x1: left, y1: y, x2: right, y2: y })),
      ...colXs.map((x) => ({ x1: x, y1: top, x2: x, y2: bottom })),
    ];
    const content = await convert({ texts, lines });
    expect(content.map((n) => n.type)).toEqual(['paragraph', 'table', 'paragraph']);
    expect(rowTexts(content[1]!)).toEqual([
      ['Party', 'Role', 'Counsel'],
      ['Smith', '', 'Jane Doe of Doe and Partners LLP'],
      ['Jones', 'Defendant', 'Self'],
    ]);
  });

  it('reads borders drawn as thin filled rectangles', async () => {
    const fills = [
      ...rowYs.map((y) => ({ x: left, y: y - 0.25, width: right - left, height: 0.5 })),
      ...colXs.map((x) => ({ x: x - 0.25, y: top, width: 0.5, height: bottom - top })),
    ];
    const content = await convert({ texts, fills });
    expect(content.map((n) => n.type)).toEqual(['paragraph', 'table', 'paragraph']);
    expect(rowTexts(content[1]!)[1]).toEqual(['Smith', '', 'Jane Doe of Doe and Partners LLP']);
  });
});

describe('borderless false tables (real pdf.js)', () => {
  const at = (text: string, x: number, y: number, font?: 'italic'): PdfTextSpec => ({
    text,
    x,
    y,
    ...(font ? { font } : {}),
  });

  async function convert(texts: PdfTextSpec[]): Promise<TipTapNode[]> {
    const pages = await extractSpatialPagesFromPdf(buildPdf([{ texts }]));
    return (spatialPagesToTipTap(pages).content ?? []) as TipTapNode[];
  }

  function hasTable(nodes: TipTapNode[]): boolean {
    return nodes.some((n) => n.type === 'table' || hasTable(n.content ?? []));
  }

  it('keeps tabbed numbered paragraphs with a hanging indent as a list', async () => {
    const content = await convert([
      at('1.', 72, 100),
      at('The plaintiff relies on', 108, 100),
      at('Pecore v. Pecore', 228, 100, 'italic'),
      at('for the presumption that', 318, 100),
      at('applies to gratuitous transfers between a parent and adult child.', 108, 116),
      at('2.', 72, 140),
      at('The defendant says the evidence shows the father kept control.', 108, 140),
    ]);
    expect(hasTable(content)).toBe(false);
    expect(content.map((n) => n.type)).toEqual(['orderedList']);
    const items = (content[0]!.content ?? []).map((item) => allText([item]));
    expect(items).toEqual([
      'The plaintiff relies on Pecore v. Pecore for the presumption that applies to gratuitous transfers between a parent and adult child.',
      'The defendant says the evidence shows the father kept control.',
    ]);
  });

  it('keeps bracketed paragraph numbers as whole paragraphs', async () => {
    for (const wrapX of [126, 72]) {
      const content = await convert([
        at('[12]', 72, 100),
        at('The plaintiff says the transfer of the property was a gift and that', 126, 100),
        at('her father intended to benefit her. The defendants say it was not.', wrapX, 116),
        at('[13]', 72, 140),
        at('For the reasons that follow, I find that the plaintiff has proven the', 126, 140),
        at('gift on a balance of probabilities and the claim is allowed.', wrapX, 156),
      ]);
      expect(hasTable(content)).toBe(false);
      expect(content.map((n) => allText([n]))).toEqual([
        '[12] The plaintiff says the transfer of the property was a gift and that her father intended to benefit her. The defendants say it was not.',
        '[13] For the reasons that follow, I find that the plaintiff has proven the gift on a balance of probabilities and the claim is allowed.',
      ]);
    }
  });

  it('does not turn tab-separated "Issue" sentences into a table', async () => {
    const content = await convert([
      at('Issue 1:', 72, 100),
      at('Was the transfer a gift to the plaintiff?', 160, 100),
      at('Issue 2:', 72, 116),
      at('If so, did the father have capacity at the time?', 160, 116),
    ]);
    expect(hasTable(content)).toBe(false);
    expect(content.map((n) => allText([n]))).toEqual([
      'Issue 1: Was the transfer a gift to the plaintiff?',
      'Issue 2: If so, did the father have capacity at the time?',
    ]);
  });

  it('never splits a sentence across columns', async () => {
    // Row 2's gap at x=228 used to add a column that cut row 1 mid-sentence.
    const content = await convert([
      at('Ref', 72, 100),
      at('The plaintiff relies on', 108, 100),
      at('Pecore v. Pecore', 228, 100, 'italic'),
      at('Ref', 72, 124),
      at('Under s. 3,', 108, 124),
      at('the court may vary', 228, 124),
      at('Ref', 72, 148),
      at('Costs', 108, 148),
      at('to the plaintiff', 228, 148),
    ]);
    const first = content[0]!;
    expect(first.type).toBe('paragraph');
    expect(allText([first])).toBe('Ref The plaintiff relies on Pecore v. Pecore');
  });

  it('still detects a short borderless table', async () => {
    const content = await convert([
      at('Party', 72, 100),
      at('Role', 250, 100),
      at('Smith', 72, 116),
      at('Plaintiff', 250, 116),
      at('Jones', 72, 132),
      at('Defendant', 250, 132),
    ]);
    expect(content.map((n) => n.type)).toEqual(['table']);
  });
});
