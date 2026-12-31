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
  /** Text that is not painted, like the text behind a scanned page. */
  invisible: boolean;
  /**
   * Quarter turns, counter-clockwise, of the baseline: `0` for text that
   * reads from left to right, `1` for text that reads from bottom to top.
   */
  direction: number;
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
  /** Index in `PageContent.shapes` of the path this rule is part of. */
  shape: number;
}

/** Something painted that is not text: a path, or an image. */
export interface Shape {
  kind: 'stroke' | 'fill' | 'image';
  /** Bounding box, in page space. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: Color;
  /**
   * The operators that paint it, from `first` to `last`, in
   * `PageContent.operations`; `-1` when it is painted from a form XObject.
   */
  first: number;
  last: number;
}

export interface PageContent {
  /** Whether a font was missing, as fonts are before `PDFDocument.flush`. */
  incomplete: boolean;
  bytes: Uint8Array;
  operations: ContentStreamOperation[];
  runs: TextRun[];
  rules: Rule[];
  shapes: Shape[];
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

/** A content stream that was read, and how much of it. */
interface StreamMark {
  key: string;
  /** What `sizeOf` gave: it changes when the stream does. */
  size: number;
  /** Number of bytes that were read from it. */
  length: number;
  /** Whether the page is still appending to it. */
  growing: boolean;
}

/**
 * What was read from a page so far. Editing a table reads its page again
 * after every change, and a change only ever adds to the end of the content
 * or takes a few operators out of it, so reading goes on from where it
 * stopped instead of starting over.
 */
interface Reading {
  marks: StreamMark[];
  feed(operations: ContentStreamOperation[], base: number): void;
  /** Fonts that were not there yet: once they are, everything is read again. */
  pending: { resources: PDFDict | undefined; name: string }[];
  /** Grows as more is read. */
  content: PageContent;
  /** What callers get: it stays as it is when more is read. */
  snapshot: PageContent;
}

const readings = new WeakMap<PDFPage, Reading>();
const NEWLINE = Uint8Array.of(0x0a);

const streamsOf = (page: PDFPage) => {
  const { Contents } = page.node.normalizedEntries();
  const streams: { key: string; stream: PDFStream }[] = [];
  for (let idx = 0, len = Contents?.size() ?? 0; idx < len; idx++) {
    const stream = Contents!.lookup(idx);
    if (stream instanceof PDFStream) {
      streams.push({ key: String(Contents!.get(idx)), stream });
    }
  }
  return streams;
};

const sizeOf = (stream: PDFStream): number =>
  stream instanceof PDFContentStream
    ? stream.getUnencodedContentsSize()
    : stream.getContentsSize();

const snapshotOf = (content: PageContent): PageContent => ({
  ...content,
  runs: content.runs.slice(),
  rules: content.rules.slice(),
  shapes: content.shapes.slice(),
});

/** Forget what was read from a page, so that it is read from the start. */
export const forgetPageContent = (page: PDFPage): void => {
  readings.delete(page);
};

/** Read the text and the rules painted on a page. */
export const readPageContent = (page: PDFPage): PageContent => {
  const streams = streamsOf(page);
  let reading = readings.get(page);

  // What was read must still be how the content starts.
  if (reading) {
    const { marks } = reading;
    const stillThere =
      marks.length <= streams.length &&
      marks.every((mark, idx) => {
        if (mark.key !== streams[idx].key) return false;
        const size = sizeOf(streams[idx].stream);
        const isLast = idx === marks.length - 1;
        return (
          size === mark.size || (isLast && mark.growing && size > mark.size)
        );
      });
    const fontsArrived = reading.pending.some(
      ({ resources, name }) =>
        lookupResource(resources, 'Font', name) instanceof PDFDict,
    );
    if (!stillThere || fontsArrived) reading = undefined;
  }

  if (!reading) {
    const { Resources } = page.node.normalizedEntries();
    const content: PageContent = {
      incomplete: false,
      bytes: new Uint8Array(0),
      operations: [],
      runs: [],
      rules: [],
      shapes: [],
    };
    const pending: Reading['pending'] = [];
    reading = {
      marks: [],
      pending,
      content,
      snapshot: content,
      feed: createWalker(Resources, page.doc.context, content, {
        ctm: identityMatrix,
        editable: true,
        visited: new Set(),
        pending,
      }),
    };
    readings.set(page, reading);

    // Everything at once: an operator may be in another stream than its
    // operands.
    const parts: Uint8Array[] = [];
    for (const { key, stream } of streams) {
      const decoded = decodeStream(stream);
      // A stream may end without whitespace after its last operator.
      parts.push(decoded, NEWLINE);
      reading.marks.push({
        key,
        size: sizeOf(stream),
        length: decoded.length,
        growing: stream instanceof PDFContentStream,
      });
    }
    content.bytes = mergeIntoTypedArray(...parts);
    content.operations = parseContentStream(content.bytes);
    reading.feed(content.operations, 0);
    reading.snapshot = snapshotOf(content);
    return reading.snapshot;
  }

  // Only what was added since is read: pages only add whole operators.
  const { marks, content } = reading;
  const parts: Uint8Array[] = [content.bytes];
  let offset = content.bytes.length;
  const read = (bytes: Uint8Array) => {
    const operations = parseContentStream(bytes);
    const base = content.operations.length;
    for (const operation of operations) {
      operation.start += offset;
      operation.end += offset;
      content.operations.push(operation);
    }
    reading!.feed(operations, base);
    parts.push(bytes, NEWLINE);
    offset += bytes.length + 1;
  };

  const last = marks[marks.length - 1];
  if (last && sizeOf(streams[marks.length - 1].stream) !== last.size) {
    const { stream } = streams[marks.length - 1];
    const decoded = decodeStream(stream);
    // Go on right after what was read of it, where its newline was put.
    offset -= 1;
    parts[0] = content.bytes.subarray(0, offset);
    read(decoded.subarray(last.length));
    last.size = sizeOf(stream);
    last.length = decoded.length;
  }
  for (let idx = marks.length; idx < streams.length; idx++) {
    const { key, stream } = streams[idx];
    const decoded = decodeStream(stream);
    read(decoded);
    marks.push({
      key,
      size: sizeOf(stream),
      length: decoded.length,
      growing: stream instanceof PDFContentStream,
    });
  }
  if (parts.length > 1) {
    content.bytes = mergeIntoTypedArray(...parts);
    reading.snapshot = snapshotOf(content);
  }
  return reading.snapshot;
};

/**
 * Remove text from a page by rewriting its content. Text that follows on the
 * same line keeps its place.
 */
export const removeTextRuns = (page: PDFPage, runs: TextRun[]): void =>
  removeContent(page, runs, []);

/**
 * Remove text and shapes from a page by rewriting its content. Everything
 * given must come from the current content of the page, and be editable.
 */
export const removeContent = (
  page: PDFPage,
  runs: TextRun[],
  shapes: Shape[],
): void => {
  if (runs.length === 0 && shapes.length === 0) return;
  readPageContent(page);
  const reading = readings.get(page)!;
  const { content } = reading;
  const { bytes, operations } = content;

  const ranges = [
    ...runs.map((run) => ({
      first: run.operation,
      last: run.operation,
      replacement: run.replacement,
    })),
    ...shapes.map((shape) => ({
      first: shape.first,
      last: shape.last,
      replacement: '',
    })),
  ].sort((a, b) => a.first - b.first);

  // Write the content without them, and keep track of where the operators
  // that stay end up, so that the page does not have to be read again.
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const kept: ContentStreamOperation[] = [];
  const movedTo = new Int32Array(operations.length).fill(-1);
  let from = 0;
  let cursor = 0;
  let written = 0;
  const keep = (to: number, until: number) => {
    const shift = written - cursor;
    for (let idx = from; idx < to; idx++) {
      const operation = operations[idx];
      movedTo[idx] = kept.length;
      kept.push(
        shift === 0
          ? operation
          : {
              ...operation,
              start: operation.start + shift,
              end: operation.end + shift,
            },
      );
    }
    parts.push(bytes.subarray(cursor, until));
    written += until - cursor;
  };
  for (const { first, last, replacement } of ranges) {
    // One path can be listed for several of its rules.
    if (first < from) continue;
    keep(first, operations[first].start);
    if (replacement !== '') {
      const encoded = encoder.encode(replacement);
      for (const operation of parseContentStream(encoded)) {
        operation.start += written;
        operation.end += written;
        kept.push(operation);
      }
      parts.push(encoded);
      written += encoded.length;
    }
    from = last + 1;
    cursor = operations[last].end;
  }
  keep(operations.length, bytes.length);

  // The content already ends with the newline that reading adds.
  const merged = mergeIntoTypedArray(...parts);
  page.replaceContents(merged.subarray(0, merged.length - 1));

  const moved = (operation: number) =>
    operation === -1 ? -1 : movedTo[operation];
  const shapeMovedTo = new Int32Array(content.shapes.length).fill(-1);
  const keptShapes: Shape[] = [];
  content.shapes.forEach((shape, idx) => {
    if (shape.first !== -1 && movedTo[shape.first] === -1) return;
    shapeMovedTo[idx] = keptShapes.length;
    const [first, last] = [moved(shape.first), moved(shape.last)];
    keptShapes.push(
      first === shape.first && last === shape.last
        ? shape
        : { ...shape, first, last },
    );
  });
  content.bytes = merged;
  content.operations = kept;
  content.shapes = keptShapes;
  content.rules = content.rules
    .filter((rule) => shapeMovedTo[rule.shape] !== -1)
    .map((rule) =>
      shapeMovedTo[rule.shape] === rule.shape
        ? rule
        : { ...rule, shape: shapeMovedTo[rule.shape] },
    );
  content.runs = content.runs
    .filter((run) => run.operation === -1 || movedTo[run.operation] !== -1)
    .map((run) =>
      moved(run.operation) === run.operation
        ? run
        : { ...run, operation: moved(run.operation) },
    );

  const [stream] = streamsOf(page);
  reading.marks = [
    {
      key: stream.key,
      size: sizeOf(stream.stream),
      length: merged.length - 1,
      growing: false,
    },
  ];
  reading.snapshot = snapshotOf(content);
};

/** Whether nothing is painted on a page yet. */
export const isPageEmpty = (page: PDFPage): boolean => {
  const { runs, shapes } = readPageContent(page);
  return runs.length === 0 && shapes.length === 0;
};

/**
 * The lowest point of what is painted on a page, to continue below it.
 * Backgrounds that cover the page do not count.
 */
export const contentBottom = (page: PDFPage): number | undefined => {
  const { runs, shapes } = readPageContent(page);
  const { width, height } = page.getMediaBox();
  let bottom: number | undefined;
  const lower = (y: number) => {
    if (bottom === undefined || y < bottom) bottom = y;
  };
  for (const run of runs) lower(run.y - run.size * 0.3);
  for (const shape of shapes) {
    const covers =
      shape.x2 - shape.x1 >= width * 0.9 && shape.y2 - shape.y1 >= height * 0.9;
    if (!covers) lower(shape.y1);
  }
  return bottom;
};

/**
 * The same content, seen with the page turned clockwise by quarter turns, so
 * that text with that `direction` reads from left to right.
 */
export const turnContent = (
  content: PageContent,
  turns: number,
): PageContent => {
  if (turns === 0) return content;
  let views = turned.get(content);
  if (!views) turned.set(content, (views = new Map()));
  const cached = views.get(turns);
  if (cached) return cached;

  const point = turnPoint(turns);
  const box = (x1: number, y1: number, x2: number, y2: number) => {
    const [ax, ay] = point(x1, y1);
    const [bx, by] = point(x2, y2);
    return {
      x1: Math.min(ax, bx),
      y1: Math.min(ay, by),
      x2: Math.max(ax, bx),
      y2: Math.max(ay, by),
    };
  };
  const view: PageContent = {
    ...content,
    runs: content.runs.map((run) => {
      const [x, y] = point(run.x, run.y);
      const direction = (run.direction - turns + 4) % 4;
      return {
        ...run,
        x,
        y,
        direction,
        width: direction === 0 ? run.width : 0,
      };
    }),
    rules: content.rules.map((rule) => {
      const { x1, y1, x2, y2 } = rule.horizontal
        ? box(rule.from, rule.position, rule.to, rule.position)
        : box(rule.position, rule.from, rule.position, rule.to);
      const horizontal = turns % 2 === 0 ? rule.horizontal : !rule.horizontal;
      return horizontal
        ? { ...rule, horizontal, position: y1, from: x1, to: x2 }
        : { ...rule, horizontal, position: x1, from: y1, to: y2 };
    }),
    shapes: content.shapes.map((shape) => ({
      ...shape,
      ...box(shape.x1, shape.y1, shape.x2, shape.y2),
    })),
  };
  views.set(turns, view);
  return view;
};

const turned = new WeakMap<PageContent, Map<number, PageContent>>();

/** Page space to the space of `turnContent`. */
const turnPoint = (turns: number) => (x: number, y: number) =>
  turns === 1
    ? ([y, -x] as const)
    : turns === 2
      ? ([-x, -y] as const)
      : turns === 3
        ? ([-y, x] as const)
        : ([x, y] as const);

/**
 * The matrix that draws in page space what is laid out in the space of
 * `turnContent`.
 */
export const turnMatrix = (turns: number): TransformationMatrix =>
  turns === 1
    ? [0, 1, -1, 0, 0, 0]
    : turns === 2
      ? [-1, 0, 0, -1, 0, 0]
      : turns === 3
        ? [0, -1, 1, 0, 0, 0]
        : identityMatrix;

export const applyMatrix = (
  matrix: TransformationMatrix,
  x: number,
  y: number,
) => apply(matrix, x, y);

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
  pending: Reading['pending'];
}

const BLACK = grayscale(0);

/**
 * Make a function that reads operators, and that can be called again to go
 * on with the operators that follow.
 */
const createWalker = (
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
    // Number of components of the current color spaces, 0 when unknown.
    fillComponents: 1,
    strokeComponents: 1,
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
    renderMode: 0,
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
    if (!font) {
      out.incomplete = true;
      scope.pending.push({ resources, name });
    }
    fonts.set(name, font);
    return font;
  };

  // --- Paths ---------------------------------------------------------------

  let subpaths: Segment[][] = [];
  let current: { x: number; y: number } | undefined;
  let subpathStart: { x: number; y: number } | undefined;
  // The operator that starts the path, and the box around its points.
  let pathFirst = -1;
  let box: [number, number, number, number] | undefined;
  const touch = (x: number, y: number) => {
    const [px, py] = apply(gs.ctm, x, y);
    if (!box) box = [px, py, px, py];
    else {
      if (px < box[0]) box[0] = px;
      if (py < box[1]) box[1] = py;
      if (px > box[2]) box[2] = px;
      if (py > box[3]) box[3] = py;
    }
  };
  const begin = (index: number) => {
    if (pathFirst === -1) pathFirst = index;
  };

  const lineTo = (x: number, y: number) => {
    if (current && subpaths.length > 0) {
      const subpath = subpaths[subpaths.length - 1];
      subpath.push({ x1: current.x, y1: current.y, x2: x, y2: y });
    }
    current = { x, y };
    touch(x, y);
  };
  const resetPath = () => {
    subpaths = [];
    current = subpathStart = undefined;
    pathFirst = -1;
    box = undefined;
  };

  const addRule = (segment: Segment, thickness: number, color: Color) => {
    const shape = out.shapes.length - 1;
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
        shape,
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
        shape,
      });
    }
  };

  const paint = (stroke: boolean, fill: boolean, index: number) => {
    const scale = Math.sqrt(
      Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2]),
    );
    if (box) {
      const editable = scope.editable && pathFirst !== -1;
      out.shapes.push({
        kind: stroke ? 'stroke' : 'fill',
        x1: box[0],
        y1: box[1],
        x2: box[2],
        y2: box[3],
        color: stroke ? gs.stroke : gs.fill,
        first: editable ? pathFirst : -1,
        last: editable ? index : -1,
      });
    }
    if (stroke) {
      const thickness = gs.lineWidth * scale;
      for (const segment of subpaths.flat()) {
        addRule(segment, thickness, gs.stroke);
      }
    } else if (fill) {
      // Rules are often filled boxes instead of stroked lines.
      for (const subpath of subpaths) {
        // Checked first: other shapes can have any number of segments.
        if (subpath.length !== 4) continue;
        const xs = subpath.flatMap((s) => [s.x1, s.x2]);
        const ys = subpath.flatMap((s) => [s.y1, s.y2]);
        const [x, y] = [Math.min(...xs), Math.min(...ys)];
        const [width, height] = [Math.max(...xs) - x, Math.max(...ys) - y];
        const isBox = subpath.every((s) => s.x1 === s.x2 || s.y1 === s.y2);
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
    // Spacing alone, like what is left of removed text, is not a run.
    let shown = false;

    for (const item of items) {
      if (typeof item === 'number') {
        const shift = (-item / 1000) * fontSize * horizontalScale;
        // Wide gaps are how some producers write spaces.
        if (item < -200 && text !== '' && !text.endsWith(' ')) text += ' ';
        advance += shift;
        continue;
      }
      if (!isStringOperand(item)) continue;
      shown = true;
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
    textMatrix = multiply(textMatrix, [1, 0, 0, 1, advance, 0]);
    if (!shown) return;
    out.runs.push({
      text,
      x: matrix[4],
      y: matrix[5],
      width: advance * Math.hypot(matrix[0], matrix[1]),
      size: Math.abs(fontSize) * Math.hypot(matrix[2], matrix[3]),
      color: gs.fill,
      invisible: gs.renderMode === 3 || gs.renderMode === 7,
      direction: directionOf(matrix),
      operation: scope.editable ? operation : -1,
      replacement:
        prefix + (Math.abs(skip) > 1e-6 ? `[${formatNumber(skip)}] TJ` : ''),
    });
  };

  // --- Operators -----------------------------------------------------------

  const read = (op: ContentStreamOperation, index: number) => {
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
      case 'rg':
      case 'k':
        gs.fillComponents = name === 'g' ? 1 : name === 'rg' ? 3 : 4;
        gs.fill = colorOf(args, gs.fillComponents);
        break;
      case 'G':
      case 'RG':
      case 'K':
        gs.strokeComponents = name === 'G' ? 1 : name === 'RG' ? 3 : 4;
        gs.stroke = colorOf(args, gs.strokeComponents);
        break;
      case 'cs':
      case 'CS': {
        const components = isName(args[0])
          ? componentsOf(resources, args[0].value)
          : 0;
        // Selecting a color space also selects its initial color.
        const initial = components === 4 ? cmyk(0, 0, 0, 1) : BLACK;
        if (name === 'cs') {
          gs.fillComponents = components;
          if (components > 0) gs.fill = initial;
        } else {
          gs.strokeComponents = components;
          if (components > 0) gs.stroke = initial;
        }
        break;
      }
      case 'sc':
      case 'scn':
        if (isColorIn(args, gs.fillComponents)) {
          gs.fill = colorOf(args, gs.fillComponents);
        }
        break;
      case 'SC':
      case 'SCN':
        if (isColorIn(args, gs.strokeComponents)) {
          gs.stroke = colorOf(args, gs.strokeComponents);
        }
        break;

      case 'm':
        begin(index);
        current = subpathStart = { x: num(args, 0), y: num(args, 1) };
        touch(current.x, current.y);
        subpaths.push([]);
        break;
      case 'l':
        begin(index);
        lineTo(num(args, 0), num(args, 1));
        break;
      case 'c':
        begin(index);
        touch(num(args, 0), num(args, 1));
        touch(num(args, 2), num(args, 3));
        current = { x: num(args, 4), y: num(args, 5) };
        touch(current.x, current.y);
        break;
      case 'v':
      case 'y':
        begin(index);
        touch(num(args, 0), num(args, 1));
        current = { x: num(args, 2), y: num(args, 3) };
        touch(current.x, current.y);
        break;
      case 'h':
        if (subpathStart) lineTo(subpathStart.x, subpathStart.y);
        break;
      case 're': {
        const [x, y, width, height] = [0, 1, 2, 3].map((i) => num(args, i));
        begin(index);
        current = subpathStart = { x, y };
        touch(x, y);
        subpaths.push([]);
        lineTo(x + width, y);
        lineTo(x + width, y + height);
        lineTo(x, y + height);
        lineTo(x, y);
        break;
      }
      case 'S':
        paint(true, false, index);
        break;
      case 's':
        if (subpathStart) lineTo(subpathStart.x, subpathStart.y);
        paint(true, false, index);
        break;
      case 'B':
      case 'B*':
        paint(true, true, index);
        break;
      case 'b':
      case 'b*':
        if (subpathStart) lineTo(subpathStart.x, subpathStart.y);
        paint(true, true, index);
        break;
      case 'f':
      case 'F':
      case 'f*':
        paint(false, true, index);
        break;
      case 'n':
        resetPath();
        break;
      case 'Tr':
        gs.renderMode = num(args, 0);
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
          // An image fills the unit square.
          const xs: number[] = [];
          const ys: number[] = [];
          for (const [ux, uy] of UNIT_SQUARE) {
            const [px, py] = apply(gs.ctm, ux, uy);
            xs.push(px);
            ys.push(py);
          }
          out.shapes.push({
            kind: 'image',
            x1: Math.min(...xs),
            y1: Math.min(...ys),
            x2: Math.max(...xs),
            y2: Math.max(...ys),
            color: BLACK,
            first: scope.editable ? index : -1,
            last: scope.editable ? index : -1,
          });
          break;
        }
        const visited = new Set(scope.visited).add(form);
        const formMatrix = matrixOf(
          arrayNumbers(form.dict.lookup(PDFName.of('Matrix'))),
        );
        createWalker(
          form.dict.lookupMaybe(PDFName.of('Resources'), PDFDict) ?? resources,
          context,
          out,
          {
            ctm: formMatrix ? multiply(gs.ctm, formMatrix) : gs.ctm,
            editable: false,
            visited,
            pending: scope.pending,
          },
        )(parseContentStream(decodeStream(form)), 0);
        break;
      }
      default:
        break;
    }
  };

  return (operations: ContentStreamOperation[], base: number) => {
    for (let idx = 0; idx < operations.length; idx++) {
      read(operations[idx], base + idx);
    }
  };
};

const isColorIn = (args: ContentStreamOperand[], components: number) =>
  components > 0 &&
  args.length === components &&
  args.every((arg) => typeof arg === 'number');

/**
 * How many components the colors of a color space have, when they can be read
 * as gray, RGB or CMYK. Other spaces, like patterns and spot colors, give 0:
 * their colors are not ones we can draw again.
 */
const componentsOf = (resources: PDFDict | undefined, name: string): number => {
  const device: { [name: string]: number } = {
    DeviceGray: 1,
    DeviceRGB: 3,
    DeviceCMYK: 4,
    CalGray: 1,
    CalRGB: 3,
  };
  if (name in device) return device[name];

  const space = lookupResource(resources, 'ColorSpace', name);
  if (space instanceof PDFName) return device[space.decodeText()] ?? 0;
  if (!(space instanceof PDFArray)) return 0;
  const family = space.lookup(0);
  if (!(family instanceof PDFName)) return 0;
  if (family.decodeText() !== 'ICCBased') {
    return device[family.decodeText()] ?? 0;
  }
  const profile = space.lookup(1);
  const n =
    profile instanceof PDFStream
      ? profile.dict.lookup(PDFName.of('N'))
      : undefined;
  const count = n instanceof PDFNumber ? n.asNumber() : 0;
  return count === 1 || count === 3 || count === 4 ? count : 0;
};

const UNIT_SQUARE = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

/** Quarter turns of the baseline of text drawn with a matrix. */
const directionOf = (matrix: TransformationMatrix): number => {
  const turns = Math.atan2(matrix[1], matrix[0]) / (Math.PI / 2);
  const nearest = Math.round(turns);
  // Text at other angles is read as if it were upright.
  return Math.abs(turns - nearest) < 0.05 ? (nearest + 4) % 4 : 0;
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
