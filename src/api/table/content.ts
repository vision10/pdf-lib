import {
  PDFArray,
  PDFContentStream,
  PDFContext,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
} from '../../core';
import { TransformationMatrix, identityMatrix } from '../../types/matrix';
import { mergeIntoTypedArray } from '../../utils';
import { Color, cmyk, grayscale, rgb } from '../colors';
import { parseContentStream } from '../extraction/ContentStreamParser';
import { FontDecoder, isStringOperand } from '../extraction/FontDecoder';
import {
  ContentStreamOperand,
  ContentStreamOperation,
} from '../extraction/types';
import type PDFPage from '../PDFPage';
import { GlyphWidths } from './fontMetrics';

/** Text painted by one show-text operator. */
export interface TextRun {
  text: string;
  /** Start of the baseline, in page space. */
  x: number;
  y: number;
  /** Length along the baseline, in page space. */
  width: number;
  /** Font size, in page space. */
  size: number;
  color: Color;
  /**
   * Index of the operator in `PageContent.operations`, or `-1` when the text
   * is painted from a form XObject, which is shared and cannot be edited.
   */
  operation: number;
  /** What to write instead of the operator to remove the text. */
  replacement: string;
}

/** A horizontal or vertical line that was stroked, or filled as a thin box. */
export interface Rule {
  horizontal: boolean;
  /** `y` of a horizontal rule, `x` of a vertical one. */
  position: number;
  from: number;
  to: number;
  thickness: number;
  color: Color;
}

export interface PageContent {
  /** Whether a font was missing, as fonts are before `PDFDocument.flush`. */
  incomplete: boolean;
  bytes: Uint8Array;
  operations: ContentStreamOperation[];
  runs: TextRun[];
  rules: Rule[];
}

/** Boxes thinner than this are rules, not backgrounds. */
const MAX_RULE_THICKNESS = 3;
/** How far from an axis a line may be, per unit of length. */
const MAX_SLANT = 0.01;

/** `a` then `b`: the matrix that applies `b` first. */
const multiply = (
  [a, b, c, d, e, f]: TransformationMatrix,
  [a2, b2, c2, d2, e2, f2]: TransformationMatrix,
): TransformationMatrix => [
  a * a2 + c * b2,
  b * a2 + d * b2,
  a * c2 + c * d2,
  b * c2 + d * d2,
  a * e2 + c * f2 + e,
  b * e2 + d * f2 + f,
];

const apply = (
  [a, b, c, d, e, f]: TransformationMatrix,
  x: number,
  y: number,
) => [a * x + c * y + e, b * x + d * y + f] as const;

const decodeStream = (stream: PDFStream): Uint8Array =>
  stream instanceof PDFRawStream
    ? decodePDFRawStream(stream).decode()
    : stream instanceof PDFContentStream
      ? stream.getUnencodedContents()
      : stream.getContents();

const cache = new WeakMap<
  PDFPage,
  { signature: string; content: PageContent }
>();

/** Changes whenever something is drawn on, or removed from, the page. */
const signatureOf = (page: PDFPage): string => {
  const { Contents } = page.node.normalizedEntries();
  const parts: (string | number)[] = [];
  for (let idx = 0, len = Contents?.size() ?? 0; idx < len; idx++) {
    const stream = Contents!.lookup(idx);
    parts.push(
      String(Contents!.get(idx)),
      stream instanceof PDFContentStream
        ? stream.getUnencodedContentsSize()
        : stream instanceof PDFStream
          ? stream.getContentsSize()
          : 0,
    );
  }
  return parts.join(' ');
};

/** Read the text and the rules painted on a page. */
export const readPageContent = (page: PDFPage): PageContent => {
  const signature = signatureOf(page);
  const cached = cache.get(page);
  if (cached?.signature === signature) return cached.content;

  const { Contents, Resources } = page.node.normalizedEntries();
  const parts: Uint8Array[] = [];
  for (let idx = 0, len = Contents?.size() ?? 0; idx < len; idx++) {
    const stream = Contents!.lookup(idx);
    // A stream may end without whitespace after its last operator.
    if (stream instanceof PDFStream) {
      parts.push(decodeStream(stream), Uint8Array.of(0x0a));
    }
  }
  const bytes = mergeIntoTypedArray(...parts);
  const operations = parseContentStream(bytes);

  const content: PageContent = {
    incomplete: false,
    bytes,
    operations,
    runs: [],
    rules: [],
  };
  walk(operations, Resources, page.doc.context, content, {
    ctm: identityMatrix,
    editable: true,
    visited: new Set(),
  });
  if (!content.incomplete) cache.set(page, { signature, content });
  return content;
};

/**
 * Remove text from a page by rewriting its content. Text that follows on the
 * same line keeps its place.
 */
export const removeTextRuns = (page: PDFPage, runs: TextRun[]): void => {
  if (runs.length === 0) return;
  const { bytes, operations } = readPageContent(page);
  const removed = runs
    .map((run) => ({ ...operations[run.operation], run }))
    .sort((a, b) => a.start - b.start);

  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const { start, end, run } of removed) {
    parts.push(bytes.subarray(offset, start));
    parts.push(new TextEncoder().encode(run.replacement));
    offset = end;
  }
  parts.push(bytes.subarray(offset));
  page.replaceContents(mergeIntoTypedArray(...parts));
};

interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface WalkScope {
  ctm: TransformationMatrix;
  editable: boolean;
  visited: Set<PDFStream>;
}

const BLACK = grayscale(0);

const walk = (
  operations: ContentStreamOperation[],
  resources: PDFDict | undefined,
  context: PDFContext,
  out: PageContent,
  scope: WalkScope,
) => {
  const num = (args: ContentStreamOperand[], idx: number) =>
    typeof args[idx] === 'number' ? (args[idx] as number) : 0;
  const colorOf = (args: ContentStreamOperand[], count: number) => {
    const c = (idx: number) => Math.min(1, Math.max(0, num(args, idx)));
    return count === 1
      ? grayscale(c(0))
      : count === 3
        ? rgb(c(0), c(1), c(2))
        : cmyk(c(0), c(1), c(2), c(3));
  };

  let gs = {
    ctm: scope.ctm,
    fill: BLACK as Color,
    stroke: BLACK as Color,
    lineWidth: 1,
    // Text state is part of the graphics state.
    font: undefined as
      | { decoder: FontDecoder; widths: GlyphWidths }
      | undefined,
    fontSize: 0,
    charSpacing: 0,
    wordSpacing: 0,
    horizontalScale: 1,
    leading: 0,
  };
  const stack: (typeof gs)[] = [];

  let textMatrix = identityMatrix;
  let lineMatrix = identityMatrix;

  const fonts = new Map<string, typeof gs.font>();
  const fontNamed = (name: string) => {
    if (fonts.has(name)) return fonts.get(name);
    const dict = lookupResource(resources, 'Font', name);
    const font =
      dict instanceof PDFDict
        ? {
            decoder: FontDecoder.forFontDict(dict, context),
            widths: GlyphWidths.forFontDict(dict),
          }
        : undefined;
    if (!font) out.incomplete = true;
    fonts.set(name, font);
    return font;
  };

  // --- Paths ---------------------------------------------------------------

  let subpaths: Segment[][] = [];
  let current: { x: number; y: number } | undefined;
  let subpathStart: { x: number; y: number } | undefined;

  const lineTo = (x: number, y: number) => {
    if (current && subpaths.length > 0) {
      const subpath = subpaths[subpaths.length - 1];
      subpath.push({ x1: current.x, y1: current.y, x2: x, y2: y });
    }
    current = { x, y };
  };
  const resetPath = () => {
    subpaths = [];
    current = subpathStart = undefined;
  };

  const addRule = (segment: Segment, thickness: number, color: Color) => {
    const [x1, y1] = apply(gs.ctm, segment.x1, segment.y1);
    const [x2, y2] = apply(gs.ctm, segment.x2, segment.y2);
    const [dx, dy] = [Math.abs(x2 - x1), Math.abs(y2 - y1)];
    if (dy <= dx * MAX_SLANT && dx > 0) {
      const [from, to] = x1 < x2 ? [x1, x2] : [x2, x1];
      out.rules.push({
        horizontal: true,
        position: (y1 + y2) / 2,
        from,
        to,
        thickness,
        color,
      });
    } else if (dx <= dy * MAX_SLANT && dy > 0) {
      const [from, to] = y1 < y2 ? [y1, y2] : [y2, y1];
      out.rules.push({
        horizontal: false,
        position: (x1 + x2) / 2,
        from,
        to,
        thickness,
        color,
      });
    }
  };

  const paint = (stroke: boolean, fill: boolean) => {
    const scale = Math.sqrt(
      Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2]),
    );
    if (stroke) {
      const thickness = gs.lineWidth * scale;
      for (const segment of subpaths.flat()) {
        addRule(segment, thickness, gs.stroke);
      }
    } else if (fill) {
      // Rules are often filled boxes instead of stroked lines.
      for (const subpath of subpaths) {
        const xs = subpath.flatMap((s) => [s.x1, s.x2]);
        const ys = subpath.flatMap((s) => [s.y1, s.y2]);
        const [x, y] = [Math.min(...xs), Math.min(...ys)];
        const [width, height] = [Math.max(...xs) - x, Math.max(...ys) - y];
        const isBox =
          subpath.length === 4 &&
          subpath.every((s) => s.x1 === s.x2 || s.y1 === s.y2);
        if (!isBox || Math.min(width, height) * scale > MAX_RULE_THICKNESS) {
          continue;
        }
        const segment =
          width >= height
            ? { x1: x, y1: y + height / 2, x2: x + width, y2: y + height / 2 }
            : { x1: x + width / 2, y1: y, x2: x + width / 2, y2: y + height };
        addRule(segment, Math.min(width, height) * scale, gs.fill);
      }
    }
    resetPath();
  };

  // --- Text ----------------------------------------------------------------

  const nextLine = (tx: number, ty: number) => {
    lineMatrix = multiply(lineMatrix, [1, 0, 0, 1, tx, ty]);
    textMatrix = lineMatrix;
  };

  const showText = (
    items: ContentStreamOperand[],
    operation: number,
    prefix = '',
  ) => {
    const { font, fontSize, horizontalScale } = gs;
    const matrix = multiply(gs.ctm, textMatrix);
    let text = '';
    let advance = 0;

    for (const item of items) {
      if (typeof item === 'number') {
        const shift = (-item / 1000) * fontSize * horizontalScale;
        // Wide gaps are how some producers write spaces.
        if (item < -200 && text !== '' && !text.endsWith(' ')) text += ' ';
        advance += shift;
        continue;
      }
      if (!isStringOperand(item)) continue;
      if (!font) continue;
      text += font.decoder.decode(item);

      const { codeLength } = font.widths;
      for (let idx = 0; idx + codeLength <= item.bytes.length; ) {
        let code = 0;
        for (let end = idx + codeLength; idx < end; idx++) {
          code = (code << 8) | item.bytes[idx];
        }
        const spacing =
          gs.charSpacing +
          (codeLength === 1 && code === 32 ? gs.wordSpacing : 0);
        advance +=
          ((font.widths.widthOfCode(code) / 1000) * fontSize + spacing) *
          horizontalScale;
      }
    }

    const perUnit = fontSize * horizontalScale;
    const skip = perUnit !== 0 ? (-advance * 1000) / perUnit : 0;
    out.runs.push({
      text,
      x: matrix[4],
      y: matrix[5],
      width: advance * Math.hypot(matrix[0], matrix[1]),
      size: Math.abs(fontSize) * Math.hypot(matrix[2], matrix[3]),
      color: gs.fill,
      operation: scope.editable ? operation : -1,
      replacement:
        prefix + (Math.abs(skip) > 1e-6 ? `[${formatNumber(skip)}] TJ` : ''),
    });
    textMatrix = multiply(textMatrix, [1, 0, 0, 1, advance, 0]);
  };

  // --- Operators -----------------------------------------------------------

  operations.forEach((op, index) => {
    const { name, args } = op;
    switch (name) {
      case 'q':
        stack.push({ ...gs });
        break;
      case 'Q':
        gs = stack.pop() ?? gs;
        break;
      case 'cm': {
        const m = matrixOf(args);
        if (m) gs.ctm = multiply(gs.ctm, m);
        break;
      }
      case 'w':
        gs.lineWidth = num(args, 0);
        break;
      case 'g':
        gs.fill = colorOf(args, 1);
        break;
      case 'G':
        gs.stroke = colorOf(args, 1);
        break;
      case 'rg':
        gs.fill = colorOf(args, 3);
        break;
      case 'RG':
        gs.stroke = colorOf(args, 3);
        break;
      case 'k':
        gs.fill = colorOf(args, 4);
        break;
      case 'K':
        gs.stroke = colorOf(args, 4);
        break;

      case 'm':
        current = subpathStart = { x: num(args, 0), y: num(args, 1) };
        subpaths.push([]);
        break;
      case 'l':
        lineTo(num(args, 0), num(args, 1));
        break;
      case 'c':
        current = { x: num(args, 4), y: num(args, 5) };
        break;
      case 'v':
      case 'y':
        current = { x: num(args, 2), y: num(args, 3) };
        break;
      case 'h':
        if (subpathStart) lineTo(subpathStart.x, subpathStart.y);
        break;
      case 're': {
        const [x, y, width, height] = [0, 1, 2, 3].map((i) => num(args, i));
        current = subpathStart = { x, y };
        subpaths.push([]);
        lineTo(x + width, y);
        lineTo(x + width, y + height);
        lineTo(x, y + height);
        lineTo(x, y);
        break;
      }
      case 'S':
        paint(true, false);
        break;
      case 's':
        if (subpathStart) lineTo(subpathStart.x, subpathStart.y);
        paint(true, false);
        break;
      case 'B':
      case 'B*':
        paint(true, true);
        break;
      case 'b':
      case 'b*':
        if (subpathStart) lineTo(subpathStart.x, subpathStart.y);
        paint(true, true);
        break;
      case 'f':
      case 'F':
      case 'f*':
        paint(false, true);
        break;
      case 'n':
        resetPath();
        break;

      case 'BT':
        textMatrix = lineMatrix = identityMatrix;
        break;
      case 'Tf': {
        const fontName = args[0];
        if (isName(fontName)) gs.font = fontNamed(fontName.value);
        gs.fontSize = num(args, 1);
        break;
      }
      case 'Tc':
        gs.charSpacing = num(args, 0);
        break;
      case 'Tw':
        gs.wordSpacing = num(args, 0);
        break;
      case 'Tz':
        gs.horizontalScale = num(args, 0) / 100;
        break;
      case 'TL':
        gs.leading = num(args, 0);
        break;
      case 'Tm': {
        const m = matrixOf(args);
        if (m) textMatrix = lineMatrix = m;
        break;
      }
      case 'Td':
        nextLine(num(args, 0), num(args, 1));
        break;
      case 'TD':
        gs.leading = -num(args, 1);
        nextLine(num(args, 0), num(args, 1));
        break;
      case 'T*':
        nextLine(0, -gs.leading);
        break;
      case 'Tj':
        showText(args.slice(0, 1), index);
        break;
      case 'TJ':
        showText(Array.isArray(args[0]) ? args[0] : [], index);
        break;
      case "'":
        nextLine(0, -gs.leading);
        showText(args.slice(0, 1), index, 'T* ');
        break;
      case '"':
        gs.wordSpacing = num(args, 0);
        gs.charSpacing = num(args, 1);
        nextLine(0, -gs.leading);
        showText(
          args.slice(2, 3),
          index,
          `${formatNumber(gs.wordSpacing)} Tw ${formatNumber(gs.charSpacing)} Tc T* `,
        );
        break;

      case 'Do': {
        const xObjectName = args[0];
        if (!isName(xObjectName)) break;
        const form = lookupResource(resources, 'XObject', xObjectName.value);
        if (!(form instanceof PDFStream) || scope.visited.has(form)) break;
        if (form.dict.lookup(PDFName.of('Subtype')) !== PDFName.of('Form')) {
          break;
        }
        const visited = new Set(scope.visited).add(form);
        const formMatrix = matrixOf(
          arrayNumbers(form.dict.lookup(PDFName.of('Matrix'))),
        );
        walk(
          parseContentStream(decodeStream(form)),
          form.dict.lookupMaybe(PDFName.of('Resources'), PDFDict) ?? resources,
          context,
          out,
          {
            ctm: formMatrix ? multiply(gs.ctm, formMatrix) : gs.ctm,
            editable: false,
            visited,
          },
        );
        break;
      }
      default:
        break;
    }
  });
};

const formatNumber = (value: number) => String(Math.round(value * 1e4) / 1e4);

const isName = (
  value: ContentStreamOperand | undefined,
): value is { type: 'name'; value: string } =>
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (value as { type?: unknown }).type === 'name';

const matrixOf = (args: unknown[]): TransformationMatrix | undefined =>
  args.length >= 6 && args.slice(0, 6).every((n) => typeof n === 'number')
    ? (args.slice(0, 6) as TransformationMatrix)
    : undefined;

const arrayNumbers = (array: unknown): number[] => {
  if (!(array instanceof PDFArray)) return [];
  const numbers: number[] = [];
  for (let idx = 0; idx < array.size(); idx++) {
    const value = array.lookup(idx);
    if (value instanceof PDFNumber) numbers.push(value.asNumber());
  }
  return numbers;
};

const lookupResource = (
  resources: PDFDict | undefined,
  category: string,
  name: string,
) => {
  const dict = resources?.lookup(PDFName.of(category));
  return dict instanceof PDFDict ? dict.lookup(PDFName.of(name)) : undefined;
};
