import { PDFName, PDFString } from '../../core';
import { sum } from '../../utils';
import { Color, rgb } from '../colors';
import {
  LineCapStyle,
  appendBezierCurve,
  clip,
  closePath,
  concatTransformationMatrix,
  endPath,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
} from '../operators';
import type PDFFont from '../PDFFont';
import type PDFPage from '../PDFPage';
import type { TransformationMatrix } from '../../types/matrix';
import { applyMatrix } from './content';
import { Bounds, PlacedImage, PlacedText, TablePlan } from './layout';
import {
  DrawnTable,
  PDFPageDrawTableOptions,
  TableCellBorder,
} from './options';

const KAPPA = 4.0 * ((Math.sqrt(2) - 1.0) / 3.0);

/** Draw a table laid out by `planTable`, adding pages as needed. */
export const paintTable = (
  page: PDFPage,
  plan: TablePlan,
  options: PDFPageDrawTableOptions,
): DrawnTable => {
  const width = sum(plan.columnWidths);
  if (plan.pageWidth !== undefined) {
    page.setSize(plan.pageWidth, page.getHeight());
  }
  const pages = [page];
  const lastFragment = plan.fragments[plan.fragments.length - 1];
  while (pages.length <= lastFragment.pageOffset) {
    const added = insertPageAfter(pages[pages.length - 1]);
    pages.push(added);
    options.onPageAdded?.(added);
  }

  const fragments = plan.fragments.map((fragment) => {
    const height = sum(fragment.rows.map((row) => plan.rowHeights[row]));
    const bounds = {
      x: fragment.x,
      y: fragment.top - height,
      width,
      height,
    };
    paintFragment(pages[fragment.pageOffset], plan, fragment, bounds, options);
    return { page: pages[fragment.pageOffset], ...bounds };
  });

  const last = fragments[fragments.length - 1];
  return {
    fragments,
    page: last.page,
    y: last.y,
    width,
    columnWidths: plan.columnWidths,
  };
};

const insertPageAfter = (page: PDFPage): PDFPage => {
  const { width, height } = page.getSize();
  const index = page.doc.getPages().indexOf(page);
  const newPage =
    index === -1
      ? page.doc.addPage([width, height])
      : page.doc.insertPage(index + 1, [width, height]);
  newPage.setRotation(page.getRotation());
  // Otherwise every new page would embed a default font of its own.
  newPage.setFont(page.getFont()[0]);
  return newPage;
};

/** Backgrounds go first and borders last, so that nothing covers a border. */
const paintFragment = (
  page: PDFPage,
  plan: TablePlan,
  fragment: TablePlan['fragments'][number],
  bounds: Bounds,
  options: PDFPageDrawTableOptions,
) => {
  const { owners, columnWidths, rowHeights } = plan;
  const { rows } = fragment;
  const xs = offsets(columnWidths, bounds.x, 1);
  const ys = offsets(
    rows.map((row) => rowHeights[row]),
    fragment.top,
    -1,
  );
  const radius = Math.max(
    0,
    Math.min(options.borderRadius ?? 0, bounds.width / 2, bounds.height / 2),
  );

  const texts = fragment.texts.slice();
  const images: PlacedImage[] = [];

  if (radius > 0) pushRoundedClip(page, bounds, radius);
  rows.forEach((row, rowIdx) => {
    for (const cell of new Set(owners[row])) {
      if (cell.row !== row) continue;
      const x = xs[cell.column];
      const top = ys[rowIdx];
      const height = top - ys[rowIdx + cell.rowSpan];
      const { backgroundColor, backgroundOpacity } = cell.style;
      if (backgroundColor) {
        page.drawRectangle({
          x,
          y: top - height,
          width: xs[cell.column + cell.colSpan] - x,
          height,
          color: backgroundColor,
          opacity: backgroundOpacity,
        });
      }
      const placed = plan.placeCell(cell, x, top, height);
      texts.push(...placed.texts);
      images.push(...placed.images);
    }
  });
  if (radius > 0) page.pushOperators(popGraphicsState());

  paintContent(page, texts, images);
  paintBorders(page, plan, rows, xs, ys, bounds, radius, options);
};

const offsets = (sizes: number[], start: number, direction: 1 | -1) => {
  const positions = [start];
  for (const size of sizes) {
    positions.push(positions[positions.length - 1] + size * direction);
  }
  return positions;
};

/**
 * Draw with a matrix applied, for content that is laid out in another space
 * than the one of the page.
 */
export const withMatrix = (
  page: PDFPage,
  matrix: TransformationMatrix | undefined,
  draw: () => void,
) => {
  if (!matrix) return draw();
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(...matrix),
  );
  draw();
  page.pushOperators(popGraphicsState());
};

export const paintContent = (
  page: PDFPage,
  texts: PlacedText[],
  images: PlacedImage[],
  matrix?: TransformationMatrix,
) => {
  for (const { image, ...box } of images) page.drawImage(image, box);

  // Every font change adds an entry to the page's resources, so draw all the
  // text that shares a font together.
  const byFont = new Map<PDFFont, PlacedText[]>();
  for (const text of texts) {
    const group = byFont.get(text.font);
    if (group) group.push(text);
    else byFont.set(text.font, [text]);
  }

  const [originalFont] = page.getFont();
  for (const [font, group] of byFont) {
    if (page.getFont()[0] !== font) page.setFont(font);
    for (const { text, x, y, size, color } of group) {
      page.drawText(text, { x, y, size, color });
    }
  }
  if (page.getFont()[0] !== originalFont) page.setFont(originalFont);

  for (const text of texts) if (text.link) addLink(page, text, matrix);
};

const addLink = (
  page: PDFPage,
  text: PlacedText,
  matrix?: TransformationMatrix,
) => {
  const { context } = page.doc;
  const { x, y, width, font, size, link } = text;
  const ascent = font.heightAtSize(size, { descender: false });
  const descent = font.heightAtSize(size) - ascent;

  // Annotations are not part of the content: they are always in page space.
  let rect = [x, y - descent, x + width, y + ascent];
  if (matrix) {
    const [x1, y1] = applyMatrix(matrix, rect[0], rect[1]);
    const [x2, y2] = applyMatrix(matrix, rect[2], rect[3]);
    rect = [
      Math.min(x1, x2),
      Math.min(y1, y2),
      Math.max(x1, x2),
      Math.max(y1, y2),
    ];
  }

  const annotation = context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: rect,
    Border: [0, 0, 0],
    F: 4, // Print
  });
  if (typeof link === 'string') {
    const uri = PDFString.of(
      link
        .replace(/[^\x21-\x7e]+/g, encodeURIComponent)
        .replace(
          /[()\\]/g,
          (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        ),
    );
    annotation.set(
      PDFName.of('A'),
      context.obj({ Type: 'Action', S: 'URI', URI: uri }),
    );
  } else {
    annotation.set(PDFName.of('Dest'), context.obj([link!.ref, 'Fit']));
  }
  page.node.addAnnot(context.register(annotation));
};

const pushRoundedClip = (
  page: PDFPage,
  { x, y, width, height }: Bounds,
  radius: number,
) => {
  const [right, top] = [x + width, y + height];
  const near = radius * (1 - KAPPA);
  page.pushOperators(
    pushGraphicsState(),
    moveTo(x + radius, y),
    lineTo(right - radius, y),
    appendBezierCurve(right - near, y, right, y + near, right, y + radius),
    lineTo(right, top - radius),
    appendBezierCurve(
      right,
      top - near,
      right - near,
      top,
      right - radius,
      top,
    ),
    lineTo(x + radius, top),
    appendBezierCurve(x + near, top, x, top - near, x, top - radius),
    lineTo(x, y + radius),
    appendBezierCurve(x, y + near, x + near, y, x + radius, y),
    closePath(),
    clip(),
    endPath(),
  );
};

interface Stroke {
  width: number;
  color: Color;
  dashArray?: number[];
}

const paintBorders = (
  page: PDFPage,
  { owners }: TablePlan,
  rows: number[],
  xs: number[],
  ys: number[],
  bounds: Bounds,
  radius: number,
  options: PDFPageDrawTableOptions,
) => {
  const { borderWidth = 1, borderColor = rgb(0, 0, 0) } = options;
  const {
    outer = true,
    horizontal = true,
    vertical = true,
  } = options.borders ?? {};
  const base: Stroke | undefined =
    borderWidth > 0
      ? {
          width: borderWidth,
          color: borderColor,
          dashArray: options.borderDashArray,
        }
      : undefined;

  /** `undefined` when the cell does not say, `null` when it wants no line. */
  const strokeOf = (spec: TableCellBorder | undefined) => {
    if (spec === undefined) return undefined;
    if (spec === false) return null;
    if (spec === true) return base ?? null;
    const stroke: Stroke = {
      width: spec.width ?? (borderWidth > 0 ? borderWidth : 1),
      color: spec.color ?? borderColor,
      dashArray: spec.dashArray ?? options.borderDashArray,
    };
    return stroke.width > 0 ? stroke : null;
  };
  /** The line between two cells, or between a cell and the outside. */
  const resolve = (
    byDefault: boolean,
    first: TableCellBorder | undefined,
    second: TableCellBorder | undefined,
  ): Stroke | undefined => {
    const a = strokeOf(first);
    const b = strokeOf(second);
    if (a === undefined && b === undefined) return byDefault ? base : undefined;
    if (a && b) return b.width > a.width ? b : a;
    return a || b || undefined;
  };

  const rowCount = rows.length;
  const columnCount = xs.length - 1;
  const ownerAt = (row: number, column: number) =>
    row >= 0 && row < rowCount && column >= 0 && column < columnCount
      ? owners[rows[row]][column]
      : undefined;

  const horizontalEdge = (edge: number, column: number) => {
    const above = ownerAt(edge - 1, column);
    const below = ownerAt(edge, column);
    if (above === below) return undefined;
    return resolve(
      edge === 0 || edge === rowCount ? outer : horizontal,
      above?.style.border.bottom,
      below?.style.border.top,
    );
  };
  const verticalEdge = (edge: number, row: number) => {
    const left = ownerAt(row, edge - 1);
    const right = ownerAt(row, edge);
    if (left === right) return undefined;
    return resolve(
      edge === 0 || edge === columnCount ? outer : vertical,
      left?.style.border.right,
      right?.style.border.left,
    );
  };

  // The outer lines are one rectangle, for the sake of its corners, unless a
  // cell wants its part of them to be different.
  const saysOuter = () => {
    for (let column = 0; column < columnCount; column++) {
      const { top } = ownerAt(0, column)!.style.border;
      const { bottom } = ownerAt(rowCount - 1, column)!.style.border;
      if (top !== undefined || bottom !== undefined) return true;
    }
    for (let row = 0; row < rowCount; row++) {
      const { left } = ownerAt(row, 0)!.style.border;
      const { right } = ownerAt(row, columnCount - 1)!.style.border;
      if (left !== undefined || right !== undefined) return true;
    }
    return false;
  };
  const asRectangle = radius > 0 || !saysOuter();

  const keyOf = (stroke: Stroke | undefined) =>
    stroke
      ? `${stroke.width} ${JSON.stringify(stroke.color)} ${stroke.dashArray}`
      : '';
  /** Draw the edges along one line, joining the ones that look the same. */
  const drawAlong = (
    length: number,
    edgeAt: (idx: number) => Stroke | undefined,
    isOuter: boolean,
    line: (from: number, to: number) => [number, number, number, number],
  ) => {
    let from = 0;
    let stroke = edgeAt(0);
    for (let idx = 1; idx <= length; idx++) {
      const next = idx < length ? edgeAt(idx) : undefined;
      if (idx < length && keyOf(next) === keyOf(stroke)) continue;
      if (stroke) {
        const [x1, y1, x2, y2] = line(from, idx);
        page.drawLine({
          start: { x: x1, y: y1 },
          end: { x: x2, y: y2 },
          thickness: stroke.width,
          color: stroke.color,
          dashArray: stroke.dashArray,
          // So that the corners of the table are filled.
          lineCap: isOuter ? LineCapStyle.Projecting : undefined,
        });
      }
      from = idx;
      stroke = next;
    }
  };

  for (let edge = 0; edge <= rowCount; edge++) {
    const isOuter = edge === 0 || edge === rowCount;
    if (isOuter && asRectangle) continue;
    drawAlong(
      columnCount,
      (column) => horizontalEdge(edge, column),
      isOuter,
      (from, to) => [xs[from], ys[edge], xs[to], ys[edge]],
    );
  }
  for (let edge = 0; edge <= columnCount; edge++) {
    const isOuter = edge === 0 || edge === columnCount;
    if (isOuter && asRectangle) continue;
    drawAlong(
      rowCount,
      (row) => verticalEdge(edge, row),
      isOuter,
      (from, to) => [xs[edge], ys[from], xs[edge], ys[to]],
    );
  }
  if (asRectangle && outer && base) {
    page.drawRectangle({
      ...bounds,
      rx: radius,
      ry: radius,
      borderWidth,
      borderColor,
      borderDashArray: options.borderDashArray,
    });
  }
};
