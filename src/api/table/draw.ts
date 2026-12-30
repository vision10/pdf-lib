import { PDFName, PDFString } from '../../core';
import { sum } from '../../utils';
import { rgb } from '../colors';
import {
  appendBezierCurve,
  clip,
  closePath,
  endPath,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
} from '../operators';
import type PDFFont from '../PDFFont';
import type PDFPage from '../PDFPage';
import { Bounds, PlacedImage, PlacedText, TablePlan } from './layout';
import { DrawnTable, PDFPageDrawTableOptions } from './options';

const KAPPA = 4.0 * ((Math.sqrt(2) - 1.0) / 3.0);

/** Draw a table laid out by `planTable`, adding pages as needed. */
export const paintTable = (
  page: PDFPage,
  plan: TablePlan,
  options: PDFPageDrawTableOptions,
): DrawnTable => {
  const width = sum(plan.columnWidths);
  const pages = [page];
  const lastFragment = plan.fragments[plan.fragments.length - 1];
  while (pages.length <= lastFragment.pageOffset) {
    pages.push(insertPageAfter(pages[pages.length - 1]));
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

export const paintContent = (
  page: PDFPage,
  texts: PlacedText[],
  images: PlacedImage[],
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

  for (const text of texts) if (text.link) addLink(page, text);
};

const addLink = (page: PDFPage, text: PlacedText) => {
  const { context } = page.doc;
  const { x, y, width, font, size, link } = text;
  const ascent = font.heightAtSize(size, { descender: false });
  const descent = font.heightAtSize(size) - ascent;

  const annotation = context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [x, y - descent, x + width, y + ascent],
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
  if (borderWidth <= 0) return;

  const drawLine = (x1: number, y1: number, x2: number, y2: number) =>
    page.drawLine({
      start: { x: x1, y: y1 },
      end: { x: x2, y: y2 },
      thickness: borderWidth,
      color: borderColor,
      dashArray: options.borderDashArray,
    });
  const ownerAt = (row: number, column: number) => owners[rows[row]][column];
  const columnCount = xs.length - 1;

  if (horizontal) {
    for (let row = 1; row < rows.length; row++) {
      runs(columnCount, (c) => ownerAt(row - 1, c) !== ownerAt(row, c)).forEach(
        ([from, to]) => drawLine(xs[from], ys[row], xs[to], ys[row]),
      );
    }
  }
  if (vertical) {
    for (let column = 1; column < columnCount; column++) {
      runs(
        rows.length,
        (r) => ownerAt(r, column - 1) !== ownerAt(r, column),
      ).forEach(([from, to]) =>
        drawLine(xs[column], ys[from], xs[column], ys[to]),
      );
    }
  }
  if (outer) {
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

/** Ranges `[from, to)` of consecutive indices for which `test` is true. */
const runs = (length: number, test: (idx: number) => boolean) => {
  const ranges: [number, number][] = [];
  for (let idx = 0; idx < length; idx++) {
    if (!test(idx)) continue;
    const last = ranges[ranges.length - 1];
    if (last && last[1] === idx) last[1] = idx + 1;
    else ranges.push([idx, idx + 1]);
  }
  return ranges;
};
