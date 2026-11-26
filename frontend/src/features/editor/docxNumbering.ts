/**
 * Remove numbering Word doesn't show before `officeparser` reads a `.docx`.
 *
 * `officeparser` (7.x) marks a paragraph as a numbered list item in cases
 * where Word displays no number:
 * - The level's format is `none`, or its number text is empty. Legal and firm
 *   templates attach numbering to body styles only for indentation, so every
 *   body paragraph imported as "1.", "2.", "3.".
 * - The paragraph points at a `w:numId` that `numbering.xml` doesn't define
 *   (or the file has no numbering part). `officeparser` defaults to ordered.
 * - The paragraph has no numbering of its own but contains a text box whose
 *   paragraph is numbered. `officeparser` takes the first `w:numPr` anywhere
 *   inside the paragraph, so the outer paragraph became a list item.
 *
 * Hidden or undefined numbering is stripped from the paragraph's own
 * properties. A paragraph that only inherits numbering from a nested text box
 * gets `numId 0` ("numbering off"), which the mapper already imports as a
 * plain paragraph. Numbering that may be visible is left alone.
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Unzipped } from 'fflate';

const STORIES = /^word\/(document|footnotes|endnotes)\.xml$/;
const NUMBERING_PART = 'word/numbering.xml';

type LevelFormat = { numFmt: string; lvlText: string | null };

/** Level formats per `w:numId`, or `null` when the levels can't be resolved. */
export type NumberingDefinitions = Map<string, Map<number, LevelFormat> | null>;

function parseXml(xml: string): Document | null {
  try {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) return null;
    return doc;
  } catch {
    return null;
  }
}

function childElements(parent: Element, name: string): Element[] {
  return Array.from(parent.childNodes).filter(
    (c): c is Element => c.nodeType === 1 && (c as Element).nodeName === name,
  );
}

function childVal(parent: Element, name: string): string | null {
  return childElements(parent, name)[0]?.getAttribute('w:val') ?? null;
}

function readLevels(parent: Element, into: Map<number, LevelFormat>): void {
  for (const lvl of childElements(parent, 'w:lvl')) {
    const ilvl = Number.parseInt(lvl.getAttribute('w:ilvl') ?? '', 10);
    if (!Number.isInteger(ilvl)) continue;
    into.set(ilvl, {
      numFmt: childVal(lvl, 'w:numFmt') ?? 'decimal',
      lvlText: childVal(lvl, 'w:lvlText'),
    });
  }
}

/**
 * Parse `word/numbering.xml`. Returns `undefined` when the part exists but
 * can't be parsed, so callers leave numbering untouched rather than guess.
 */
export function readNumberingDefinitions(xml: string | undefined): NumberingDefinitions | undefined {
  const defs: NumberingDefinitions = new Map();
  if (xml === undefined) return defs;
  const doc = parseXml(xml);
  if (!doc) return undefined;

  const abstracts = new Map<string, Element>();
  for (const el of Array.from(doc.getElementsByTagName('w:abstractNum'))) {
    const id = el.getAttribute('w:abstractNumId');
    if (id !== null) abstracts.set(id, el);
  }

  for (const num of Array.from(doc.getElementsByTagName('w:num'))) {
    const numId = num.getAttribute('w:numId');
    if (numId === null) continue;
    const abstract = abstracts.get(childVal(num, 'w:abstractNumId') ?? '');
    // A num pointing at no abstract definition is treated as undefined.
    if (!abstract) continue;
    const levels = new Map<number, LevelFormat>();
    readLevels(abstract, levels);
    // Levels defined through a numbering style live elsewhere: unknown.
    if (levels.size === 0 && childElements(abstract, 'w:numStyleLink').length > 0) {
      defs.set(numId, null);
      continue;
    }
    for (const override of childElements(num, 'w:lvlOverride')) readLevels(override, levels);
    defs.set(numId, levels);
  }
  return defs;
}

/** True when Word shows no number for this level. */
function isHiddenLevel(level: LevelFormat): boolean {
  if (level.numFmt === 'none') {
    // Only placeholders: nothing renders. Literal text ("Article ") still shows.
    return (level.lvlText ?? '').replace(/%\d/g, '').trim() === '';
  }
  return level.lvlText !== null && level.lvlText.trim() === '';
}

/**
 * True when a paragraph numbered `numId` / `ilvl` shows no number in Word:
 * the definition is missing or its level is hidden. Unknown levels count as
 * visible so real lists are never flattened.
 */
export function isInvisibleNumbering(
  defs: NumberingDefinitions,
  numId: string,
  ilvl: number,
): boolean {
  if (numId === '0') return false; // already "numbering off"; the mapper handles it
  if (!defs.has(numId)) return true;
  const levels = defs.get(numId);
  if (!levels) return false;
  const level = levels.get(ilvl);
  return level ? isHiddenLevel(level) : false;
}

const NUMBERING_OFF = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>';

/** Opening, closing, or self-closing `w:p` tags (not `w:pPr`, `w:pStyle`, ...). */
const P_TAG = /<(\/?)w:p(?=[\s>/])[^>]*?(\/?)>/g;

type OwnNumbering = { start: number; end: number; numId: string; ilvl: number };

type Frame = {
  /** Where to insert a `w:numPr` (inside the own `w:pPr`, or a new `w:pPr`). */
  insertAt: number;
  /** End of a self-closing `<w:pPr/>` to replace; equals `insertAt` otherwise. */
  replaceEnd: number;
  hasPPr: boolean;
  own: OwnNumbering | null;
  /** A descendant paragraph (text box) carries a `w:numPr`. */
  nestedNumbered: boolean;
};

function attr(xml: string, name: string): string | null {
  const m = new RegExp(`<w:${name}\\b[^>]*\\bw:val="([^"]*)"`).exec(xml);
  return m ? m[1]! : null;
}

/** Inspect the paragraph properties that start right after `<w:p ...>`. */
function readOwnProperties(xml: string, openEnd: number): Omit<Frame, 'nestedNumbered'> {
  const rest = xml.slice(openEnd);
  const lead = /^\s*/.exec(rest)![0].length;
  const at = openEnd + lead;
  const none = { insertAt: at, replaceEnd: at, hasPPr: false, own: null };
  const selfClosing = /^<w:pPr\s*\/>/.exec(xml.slice(at));
  if (selfClosing) return { ...none, replaceEnd: at + selfClosing[0].length };
  if (!/^<w:pPr[\s>]/.test(xml.slice(at))) return none;

  const openClose = xml.indexOf('>', at) + 1;
  const close = xml.indexOf('</w:pPr>', openClose);
  if (close < 0) return none;
  const pPr = xml.slice(openClose, close);
  const m = /<w:numPr\s*\/>|<w:numPr(?:\s[^>]*)?>[\s\S]*?<\/w:numPr>/.exec(pPr);
  const inside = { insertAt: openClose, replaceEnd: openClose, hasPPr: true };
  if (!m) return { ...inside, own: null };

  const ilvl = Number.parseInt(attr(m[0], 'ilvl') ?? '0', 10);
  return {
    ...inside,
    own: {
      start: openClose + m.index,
      end: openClose + m.index + m[0].length,
      // A numPr without numId inherits it from the style: unknown, keep it.
      numId: attr(m[0], 'numId') ?? '',
      ilvl: Number.isInteger(ilvl) ? ilvl : 0,
    },
  };
}

type Edit = { start: number; end: number; text: string };

/** Story XML with invisible and text-box-inherited numbering removed. */
export function normalizeNumberingXml(xml: string, defs: NumberingDefinitions): string {
  if (!xml.includes('<w:numPr')) return xml;
  const edits: Edit[] = [];
  const stack: Frame[] = [];

  for (const m of xml.matchAll(P_TAG)) {
    const [tag, closing, selfClose] = m;
    if (selfClose) continue;
    const index = m.index;
    if (!closing) {
      stack.push({ ...readOwnProperties(xml, index + tag.length), nestedNumbered: false });
      continue;
    }

    const frame = stack.pop();
    if (!frame) continue;
    const parent = stack[stack.length - 1];
    if (parent && (frame.own || frame.nestedNumbered)) parent.nestedNumbered = true;

    let ownVisible = frame.own !== null;
    if (frame.own && frame.own.numId !== '') {
      if (isInvisibleNumbering(defs, frame.own.numId, frame.own.ilvl)) {
        edits.push({ start: frame.own.start, end: frame.own.end, text: '' });
        ownVisible = false;
      }
    }
    if (!ownVisible && frame.nestedNumbered) {
      edits.push({
        start: frame.insertAt,
        end: frame.replaceEnd,
        text: frame.hasPPr ? NUMBERING_OFF : `<w:pPr>${NUMBERING_OFF}</w:pPr>`,
      });
    }
  }

  if (edits.length === 0) return xml;
  edits.sort((a, b) => b.start - a.start);
  let out = xml;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * `.docx` bytes with numbering Word doesn't show removed from the body,
 * footnotes and endnotes. Returns the input unchanged when nothing changes or
 * the archive / numbering part can't be read.
 */
export function normalizeDocxNumbering(bytes: Uint8Array): Uint8Array {
  let files: Unzipped;
  try {
    files = unzipSync(bytes);
  } catch {
    return bytes;
  }
  const numberingXml = files[NUMBERING_PART] ? strFromU8(files[NUMBERING_PART]) : undefined;
  const defs = readNumberingDefinitions(numberingXml);
  if (!defs) return bytes;

  let changed = false;
  for (const name of Object.keys(files)) {
    if (!STORIES.test(name)) continue;
    const xml = strFromU8(files[name]!);
    const normalized = normalizeNumberingXml(xml, defs);
    if (normalized !== xml) {
      files[name] = strToU8(normalized);
      changed = true;
    }
  }
  return changed ? zipSync(files) : bytes;
}
