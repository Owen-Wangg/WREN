/**
 * `.docx` import: paragraphs Word shows without a number must not import as
 * numbered list items (hidden `none` levels, undefined `numId`s, numbering
 * picked up from a nested text box). Real lists must stay lists.
 */
import type { JSONContent } from '@tiptap/react';
import { Document, LevelFormat, Packer, Paragraph, TextRun } from 'docx';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { docxBytesToTiptapContent } from './docxContentMapper';
import {
  isInvisibleNumbering,
  normalizeNumberingXml,
  readNumberingDefinitions,
} from './docxNumbering';

const p = (inner: string) => `<w:p>${inner}</w:p>`;
const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const li = (text: string, numId: number, ilvl = 0) =>
  p(
    `<w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>${run(text)}`,
  );
const textBox = (inner: string) =>
  `<w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:textbox><w:txbxContent>${inner}</w:txbxContent></v:textbox></v:shape></w:pict></w:r>`;

/**
 * Template numIds, in config order. The `docx` library prepends its own
 * default bullet list, so these are resolved from the generated
 * numbering.xml (see the check at the end of this file).
 */
const BULLET = 2;
const DECIMAL = 3;
const NONE = 4;
const EMPTY_TEXT = 5;

async function docxWithBody(bodyXml: string): Promise<Uint8Array> {
  const document = new Document({
    numbering: {
      config: [
        { reference: 'bullet', levels: [{ level: 0, format: LevelFormat.BULLET, text: '•' }] },
        { reference: 'dec', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: '%1.' }] },
        { reference: 'none', levels: [{ level: 0, format: LevelFormat.NONE, text: '' }] },
        // Patched to an explicit empty `w:lvlText` below (the library drops "").
        { reference: 'empty', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: 'EMPTY' }] },
      ],
    },
    sections: [
      {
        children: ['bullet', 'dec', 'none', 'empty'].map(
          (reference) =>
            new Paragraph({ numbering: { reference, level: 0 }, children: [new TextRun('x')] }),
        ),
      },
    ],
  });
  const files = unzipSync(new Uint8Array(await Packer.toBuffer(document)));
  files['word/numbering.xml'] = strToU8(
    strFromU8(files['word/numbering.xml']!).replace('w:val="EMPTY"', 'w:val=""'),
  );
  const xml = strFromU8(files['word/document.xml']!);
  const start = xml.indexOf('<w:body>') + '<w:body>'.length;
  const end = xml.indexOf('<w:sectPr');
  files['word/document.xml'] = strToU8(xml.slice(0, start) + bodyXml + xml.slice(end));
  return zipSync(files);
}

const textOf = (n: JSONContent): string =>
  typeof n.text === 'string' ? n.text : (n.content ?? []).map(textOf).join('');

const summary = async (bodyXml: string) =>
  ((await docxBytesToTiptapContent(await docxWithBody(bodyXml))).content ?? []).map((n) => ({
    type: n.type,
    text:
      n.type === 'orderedList' || n.type === 'bulletList'
        ? (n.content ?? []).map(textOf)
        : textOf(n),
  }));

describe('docx import: numbering Word does not show', () => {
  it('imports paragraphs on a "none" numbering level as plain paragraphs', async () => {
    expect(await summary(li('First.', NONE) + li('Second.', NONE))).toEqual([
      { type: 'paragraph', text: 'First.' },
      { type: 'paragraph', text: 'Second.' },
    ]);
  });

  it('imports paragraphs whose level has empty number text as plain paragraphs', async () => {
    expect(await summary(li('First.', EMPTY_TEXT))).toEqual([{ type: 'paragraph', text: 'First.' }]);
  });

  it('imports paragraphs pointing at an undefined numId as plain paragraphs', async () => {
    expect(await summary(li('First.', 99) + li('Second.', 99))).toEqual([
      { type: 'paragraph', text: 'First.' },
      { type: 'paragraph', text: 'Second.' },
    ]);
  });

  it('does not number a paragraph because of a numbered paragraph in its text box', async () => {
    const out = await summary(
      p(run('Outer sentence.') + textBox(li('Inside box', DECIMAL))) + p(run('Next.')),
    );
    expect(out.map((b) => b.type)).toEqual(['paragraph', 'paragraph']);
    expect(out[0]!.text).toContain('Outer sentence.');
  });

  it('keeps real numbered and bulleted lists', async () => {
    expect(await summary(li('One', DECIMAL) + li('Two', DECIMAL) + li('Dot', BULLET))).toEqual([
      { type: 'orderedList', text: ['One', 'Two'] },
      { type: 'bulletList', text: ['Dot'] },
    ]);
  });

  it('keeps a numbered paragraph that also contains a text box', async () => {
    const out = await summary(
      p(
        `<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${DECIMAL}"/></w:numPr></w:pPr>` +
          run('Numbered.') +
          textBox(p(run('Box text'))),
      ),
    );
    expect(out.map((b) => b.type)).toEqual(['orderedList']);
  });
});

describe('normalizeNumberingXml', () => {
  const numbering = (lvl: string) =>
    `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:abstractNum w:abstractNumId="0">${lvl}</w:abstractNum>` +
    `<w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
  const lvl = (fmt: string, text: string) =>
    `<w:lvl w:ilvl="0"><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/></w:lvl>`;

  it('treats "none" with literal text as visible', () => {
    const defs = readNumberingDefinitions(numbering(lvl('none', 'Article ')))!;
    expect(isInvisibleNumbering(defs, '5', 0)).toBe(false);
  });

  it('treats an undefined level of a defined list as visible', () => {
    const defs = readNumberingDefinitions(numbering(lvl('decimal', '%1.')))!;
    expect(isInvisibleNumbering(defs, '5', 3)).toBe(false);
  });

  it('leaves numbering untouched when numbering.xml cannot be parsed', () => {
    expect(readNumberingDefinitions('<w:numbering')).toBeUndefined();
  });

  it('replaces a self-closing pPr when guarding a text-box paragraph', () => {
    const defs = readNumberingDefinitions(numbering(lvl('decimal', '%1.')))!;
    const xml = `<w:p><w:pPr/>${textBox(li('In box', 5))}</w:p>`;
    const out = normalizeNumberingXml(xml, defs);
    expect(out.startsWith('<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr></w:pPr>')).toBe(true);
    expect(out).not.toContain('<w:pPr/>');
  });
});

describe('test fixture', () => {
  it('maps the fixture numIds to the intended formats', async () => {
    const files = unzipSync(await docxWithBody(''));
    const defs = readNumberingDefinitions(strFromU8(files['word/numbering.xml']!))!;
    expect(defs.get(String(BULLET))?.get(0)?.numFmt).toBe('bullet');
    expect(defs.get(String(DECIMAL))?.get(0)).toEqual({ numFmt: 'decimal', lvlText: '%1.' });
    expect(defs.get(String(NONE))?.get(0)?.numFmt).toBe('none');
    expect(defs.get(String(EMPTY_TEXT))?.get(0)).toEqual({ numFmt: 'decimal', lvlText: '' });
  });
});
