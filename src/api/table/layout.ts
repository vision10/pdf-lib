import type { Color } from '../colors';
import { rgb } from '../colors';
import { InvalidTableError, TableOverflowError } from '../errors';
import type PDFFont from '../PDFFont';
import PDFImage from '../PDFImage';
import type PDFPage from '../PDFPage';
import { TextAlignment } from '../text/alignment';
import {
  charSplit,
  cleanText,
  escapeRegExp,
  lineSplit,
  sum,
} from '../../utils';
import {
  PDFPageDrawTableOptions,
  TableCell,
  TableCellOptions,
  TableCellPadding,
  TableCellStyle,
  TableContent,
  TableImageContent,
  TableRow,
  TableRowOptions,
  TableTextContent,
  TableVerticalAlignment,
} from './options';

/** Absorbs rounding, so text always fits a column sized to that same text. */
const EPSILON = 1e-3;

type ResolvedStyle = Omit<TableCellStyle, 'padding'> & {
  font: PDFFont;
  size: number;
  color: Color;
  alignment: TextAlignment;
  verticalAlignment: TableVerticalAlignment;
  wrap: boolean;
  padding: { top: number; right: number; bottom: number; left: number };
};

interface TextBlock {
  kind: 'text';
  lines: { text: string; width: number }[];
  font: PDFFont;
  size: number;
  color: Color;
  lineHeight: number;
  alignment: TextAlignment;
  link?: string | PDFPage;
  height: number;
}

interface ImageBlock {
  kind: 'image';
  image: PDFImage;
  width: number;
  height: number;
  alignment: TextAlignment;
}

type Block = TextBlock | ImageBlock;

export interface PlacedText {
  text: string;
  x: number;
  /** Baseline. */
  y: number;
  width: number;
  font: PDFFont;
  size: number;
  color: Color;
  link?: string | PDFPage;
}

export interface PlacedImage {
  image: PDFImage;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface GridCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
  content: (TableTextContent | TableImageContent)[];
  style: ResolvedStyle;
}

interface Fragment {
  /** Offset from the page the table starts on. */
  pageOffset: number;
  x: number;
  top: number;
  rows: number[];
  texts: PlacedText[];
}

export interface TablePlan {
  fragments: Fragment[];
  columnWidths: number[];
  rowHeights: number[];
  /** `owners[row][column]` is the cell covering that slot. */
  owners: GridCell[][];
  placeCell(cell: GridCell, x: number, top: number, height: number): PlacedCell;
}

export interface PlacedCell {
  texts: PlacedText[];
  images: PlacedImage[];
}

export interface Bounds {
  x: number;
  /** Bottom edge. */
  y: number;
  width: number;
  height: number;
}

/**
 * Compute where everything in a table goes, without touching the page. All the
 * reasons a table cannot be drawn are reported from here, so that drawing never
 * stops halfway.
 */
export const planTable = (
  page: PDFPage,
  rows: TableRow[],
  options: PDFPageDrawTableOptions,
  position: { x: number; y: number },
): TablePlan => {
  const wordBreaks = page.doc.defaultWordBreaks;
  const { owners, cells, rowOptions, headerRows } = buildGrid(
    page,
    rows,
    options,
  );
  const columnCount = owners[0].length;

  const mediaBox = page.getMediaBox();
  const maxWidth =
    mediaBox.x + mediaBox.width - (options.rightMargin ?? 50) - position.x;
  const columnWidths = sizeColumns(cells, columnCount, options, maxWidth);

  const blocksOf = new Map<GridCell, Block[]>();
  for (const cell of cells) {
    const width = sum(
      columnWidths.slice(cell.column, cell.column + cell.colSpan),
    );
    blocksOf.set(cell, layoutContent(cell, width, wordBreaks));
  }

  const rowHeights = sizeRows(cells, blocksOf, rowOptions);
  const width = sum(columnWidths);

  const title = decoration(options.title, options, page, width, wordBreaks);
  const continuation = decoration(
    options.continuationText,
    options,
    page,
    width,
    wordBreaks,
  );

  const fragments = paginate({
    owners,
    rowHeights,
    headerRows,
    x: position.x,
    y: position.y,
    mediaBox,
    pageBreaks: options.pageBreaks ?? true,
    topMargin: options.topMargin ?? 50,
    bottomMargin: options.bottomMargin ?? 50,
    title,
    continuation,
  });

  return {
    fragments,
    columnWidths,
    rowHeights,
    owners,
    placeCell: (cell, x, top, height) =>
      placeBlocks(blocksOf.get(cell)!, cell.style, {
        x,
        y: top - height,
        width: sum(columnWidths.slice(cell.column, cell.column + cell.colSpan)),
        height,
      }),
  };
};

/**
 * Lay out content in a box of a fixed size.
 * @throws [[TableOverflowError]] if the content is too tall.
 */
export const planCell = (
  page: PDFPage,
  cell: TableCell,
  style: TableCellStyle,
  bounds: Bounds,
): PlacedCell => {
  const {
    blocks,
    style: resolved,
    height,
  } = layoutCell(page, cell, style, bounds.width);
  if (height > bounds.height + EPSILON) {
    throw new TableOverflowError('Cell content', height, bounds.height);
  }
  return placeBlocks(blocks, resolved, bounds);
};

/** The height that content needs in a cell of the given width. */
export const measureCell = (
  page: PDFPage,
  cell: TableCell,
  style: TableCellStyle,
  width: number,
): number => layoutCell(page, cell, style, width).height;

const layoutCell = (
  page: PDFPage,
  cell: TableCell,
  style: TableCellStyle,
  width: number,
) => {
  const options = toCellOptions(cell);
  const gridCell: GridCell = {
    row: 0,
    column: 0,
    rowSpan: 1,
    colSpan: 1,
    content: toContentList(options.content),
    style: resolveStyle(page, style, options),
  };
  const blocks = layoutContent(gridCell, width, page.doc.defaultWordBreaks);
  return {
    blocks,
    style: gridCell.style,
    height: heightOfCell(blocks, gridCell.style),
  };
};

/** The text of a cell, without its appearance. */
export const plainText = (cell: TableCell): string =>
  toContentList(toCellOptions(cell).content)
    .map((item) => (isTextContent(item) ? item.text : ''))
    .filter((text) => text !== '')
    .join('\n');

export const columnSpanOf = (cell: TableCell): number =>
  toCellOptions(cell).colSpan ?? 1;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

const isTextContent = (value: unknown): value is TableTextContent =>
  isObject(value) && 'text' in value;

const isImageContent = (value: unknown): value is TableImageContent =>
  isObject(value) && 'image' in value;

const toCellOptions = (cell: TableCell): TableCellOptions => {
  if (cell === null || cell === undefined) return {};
  if (
    typeof cell === 'string' ||
    typeof cell === 'number' ||
    cell instanceof PDFImage ||
    Array.isArray(cell) ||
    isTextContent(cell) ||
    isImageContent(cell)
  ) {
    return { content: cell };
  }
  if (isObject(cell)) return cell;
  throw new InvalidTableError(`unsupported cell of type ${typeof cell}`);
};

const toContentList = (
  content: TableCellOptions['content'],
): (TableTextContent | TableImageContent)[] => {
  if (content === null || content === undefined) return [];
  const items: TableContent[] = Array.isArray(content) ? content : [content];
  return items.map((item) => {
    if (typeof item === 'string' || typeof item === 'number') {
      return { text: String(item) };
    }
    if (item instanceof PDFImage) return { image: item };
    if (isTextContent(item) && typeof item.text === 'string') return item;
    if (isImageContent(item) && item.image instanceof PDFImage) return item;
    throw new InvalidTableError(
      'cell content must be a string, a number, a PDFImage, { text } or { image }',
    );
  });
};

const isRowOptions = (row: TableRow): row is TableRowOptions =>
  !Array.isArray(row) && Array.isArray((row as TableRowOptions).cells);

const toRowOptions = (
  row: TableRow,
  options: PDFPageDrawTableOptions,
): TableRowOptions => {
  if (Array.isArray(row)) return { cells: row };
  if (!isObject(row)) throw new InvalidTableError('rows must be arrays');
  if (isRowOptions(row)) return row;

  const { columns = [] } = options;
  if (!columns.some((column) => column.key !== undefined)) {
    throw new InvalidTableError(
      'rows can only be objects when `columns` have a `key`',
    );
  }
  return {
    cells: columns.map(({ key }) => (key === undefined ? null : row[key])),
  };
};

const toPadding = (padding: TableCellPadding = 4) =>
  typeof padding === 'number'
    ? { top: padding, right: padding, bottom: padding, left: padding }
    : {
        top: padding.top ?? 4,
        right: padding.right ?? 4,
        bottom: padding.bottom ?? 4,
        left: padding.left ?? 4,
      };

const STYLE_KEYS: (keyof TableCellStyle)[] = [
  'font',
  'size',
  'color',
  'lineHeight',
  'alignment',
  'verticalAlignment',
  'padding',
  'backgroundColor',
  'backgroundOpacity',
  'wrap',
];

const resolveStyle = (
  page: PDFPage,
  ...styles: (TableCellStyle | undefined)[]
): ResolvedStyle => {
  const merged: { [key: string]: unknown } = {};
  for (const style of styles) {
    if (!style) continue;
    for (const key of STYLE_KEYS) {
      if (style[key] !== undefined) merged[key] = style[key];
    }
  }
  const style = merged as TableCellStyle;
  return {
    ...style,
    font: style.font ?? page.getFont()[0],
    size: style.size ?? 10,
    color: style.color ?? rgb(0, 0, 0),
    alignment: style.alignment ?? TextAlignment.Left,
    verticalAlignment: style.verticalAlignment ?? TableVerticalAlignment.Top,
    wrap: style.wrap ?? true,
    padding: toPadding(style.padding),
  };
};

const assertSpan = (value: number, name: string) => {
  if (!Number.isInteger(value) || value < 1) {
    throw new InvalidTableError(`${name} must be a positive integer`);
  }
};

const buildGrid = (
  page: PDFPage,
  rows: TableRow[],
  options: PDFPageDrawTableOptions,
) => {
  const { columns = [] } = options;
  const rowOptions = rows.map((row) => toRowOptions(row, options));
  if (columns.some((column) => column.header !== undefined)) {
    rowOptions.unshift({ cells: columns.map((column) => column.header) });
  }
  if (rowOptions.length === 0) throw new InvalidTableError('it has no rows');

  const rowCount = rowOptions.length;
  const headerRows = Math.min(options.headerRows ?? 1, rowCount);

  const slots: (GridCell | undefined)[][] = rowOptions.map(() => []);
  const cells: GridCell[] = [];
  const toEnd: GridCell[] = [];
  let columnCount = columns.length;

  const addCell = (row: number, column: number, input: TableCell) => {
    const cell = toCellOptions(input);
    const { colSpan = 1, rowSpan = 1 } = cell;
    if (colSpan !== -1) assertSpan(colSpan, 'colSpan');
    assertSpan(rowSpan, 'rowSpan');

    const isHeader = row < headerRows;
    const isAlternate = !isHeader && (row - headerRows) % 2 === 1;
    const gridCell: GridCell = {
      row,
      column,
      rowSpan: Math.min(rowSpan, (isHeader ? headerRows : rowCount) - row),
      colSpan: colSpan === -1 ? 1 : colSpan,
      content: toContentList(cell.content),
      style: resolveStyle(
        page,
        options,
        columns[column],
        isAlternate ? options.alternateRowStyle : undefined,
        isHeader ? options.headerStyle : undefined,
        rowOptions[row],
        cell,
      ),
    };
    if (colSpan === -1) toEnd.push(gridCell);
    occupy(gridCell);
    cells.push(gridCell);
    return colSpan === -1;
  };

  const occupy = (cell: GridCell) => {
    for (let r = cell.row; r < cell.row + cell.rowSpan; r++) {
      for (let c = cell.column; c < cell.column + cell.colSpan; c++) {
        const owner = slots[r][c];
        if (owner && owner !== cell) {
          throw new InvalidTableError(
            `cells overlap at row ${r}, column ${c}; check rowSpan and colSpan`,
          );
        }
        slots[r][c] = cell;
      }
    }
    columnCount = Math.max(columnCount, cell.column + cell.colSpan);
  };

  for (let row = 0; row < rowCount; row++) {
    let column = 0;
    for (const input of rowOptions[row].cells) {
      while (slots[row][column]) column++;
      const last = addCell(row, column, input);
      if (last) break;
    }
  }
  if (columnCount === 0) throw new InvalidTableError('it has no columns');

  for (const cell of toEnd) {
    cell.colSpan = columnCount - cell.column;
    occupy(cell);
  }
  for (let row = 0; row < rowCount; row++) {
    for (let column = 0; column < columnCount; column++) {
      if (!slots[row][column]) addCell(row, column, null);
    }
  }

  return { owners: slots as GridCell[][], cells, rowOptions, headerRows };
};

// ---------------------------------------------------------------------------
// Sizes
// ---------------------------------------------------------------------------

const sizeColumns = (
  cells: GridCell[],
  columnCount: number,
  options: PDFPageDrawTableOptions,
  maxWidth: number,
): number[] => {
  const fixed = Array.from(
    { length: columnCount },
    (_, idx) => options.columns?.[idx]?.width,
  );
  const isAuto = (idx: number) => fixed[idx] === undefined;
  const autoColumns = fixed.map((_, idx) => idx).filter(isAuto);
  const fixedTotal = sum(fixed.map((width) => width ?? 0));
  if (autoColumns.length === 0) return fixed as number[];

  // `min` keeps every word whole, `max` keeps every line whole.
  const min: number[] = fixed.map((width) => width ?? 0);
  const max = min.slice();

  const bySpan = cells.slice().sort((a, b) => a.colSpan - b.colSpan);
  for (const cell of bySpan) {
    const spanned = min
      .map((_, idx) => idx)
      .slice(cell.column, cell.column + cell.colSpan);
    const growable = spanned.filter(isAuto);
    if (growable.length === 0) continue;

    const needed = intrinsicWidths(cell);
    const grow = (widths: number[], target: number) => {
      const missing = target - sum(spanned.map((idx) => widths[idx]));
      if (missing <= 0) return;
      for (const idx of growable) widths[idx] += missing / growable.length;
    };
    grow(min, needed.min);
    grow(max, needed.max);
  }
  for (const idx of autoColumns) max[idx] = Math.max(max[idx], min[idx]);

  const total = (widths: number[]) =>
    sum(autoColumns.map((idx) => widths[idx]));
  const available =
    options.width !== undefined
      ? options.width - fixedTotal
      : Math.min(total(max), maxWidth - fixedTotal);
  if (available <= 0) {
    throw new InvalidTableError('there is no width left for its columns');
  }

  const widths = fixed.slice() as number[];
  const [totalMin, totalMax] = [total(min), total(max)];
  for (const idx of autoColumns) {
    if (totalMax <= available) {
      widths[idx] = max[idx] + (available - totalMax) / autoColumns.length;
    } else if (totalMin <= available) {
      const share = (max[idx] - min[idx]) / (totalMax - totalMin);
      widths[idx] = min[idx] + (available - totalMin) * share;
    } else {
      // Not even single words fit: they will be broken.
      widths[idx] = (min[idx] * available) / totalMin;
    }
  }
  return widths;
};

const intrinsicWidths = ({ content, style }: GridCell) => {
  const padding = style.padding.left + style.padding.right;
  let min = 0;
  let max = 0;
  for (const item of content) {
    if (isImageContent(item)) {
      const { width } = imageSize(item, Infinity);
      max = Math.max(max, width);
      min = Math.max(min, Math.min(width, 20));
      continue;
    }
    const font = item.font ?? style.font;
    const size = item.size ?? style.size;
    for (const line of lineSplit(cleanText(item.text))) {
      max = Math.max(max, font.widthOfTextAtSize(line, size));
      if (!style.wrap) continue;
      for (const word of line.split(' ')) {
        min = Math.max(min, font.widthOfTextAtSize(word, size));
      }
    }
    if (!style.wrap) min = Math.max(min, Math.min(max, size * 2));
  }
  return { min: min + padding, max: max + padding };
};

const sizeRows = (
  cells: GridCell[],
  blocksOf: Map<GridCell, Block[]>,
  rowOptions: TableRowOptions[],
): number[] => {
  const heights = rowOptions.map((row) => row.minHeight ?? 0);
  const bySpan = cells.slice().sort((a, b) => a.rowSpan - b.rowSpan);
  for (const cell of bySpan) {
    const needed = heightOfCell(blocksOf.get(cell)!, cell.style);
    const last = cell.row + cell.rowSpan;
    const missing = needed - sum(heights.slice(cell.row, last));
    if (missing > 0) heights[last - 1] += missing;
  }
  return heights;
};

// ---------------------------------------------------------------------------
// Cell content
// ---------------------------------------------------------------------------

const heightOfCell = (blocks: Block[], { padding }: ResolvedStyle) =>
  sum(blocks.map((block) => block.height)) + padding.top + padding.bottom;

const imageSize = (
  { image, width, height }: TableImageContent,
  maxWidth: number,
) => {
  const ratio = image.width / image.height;
  const w = width ?? (height !== undefined ? height * ratio : image.width);
  const h = height ?? w / ratio;
  const scale = Math.min(1, maxWidth / w);
  return { width: w * scale, height: h * scale };
};

const layoutContent = (
  { content, style, column }: GridCell,
  width: number,
  wordBreaks: string[],
): Block[] => {
  const available = width - style.padding.left - style.padding.right;
  if (content.length > 0 && available <= 0) {
    throw new InvalidTableError(
      `column ${column} is too narrow for the padding of its cells`,
    );
  }

  return content.map((item): Block => {
    const alignment = item.alignment ?? style.alignment;
    if (isImageContent(item)) {
      const size = imageSize(item, available);
      return { kind: 'image', image: item.image, alignment, ...size };
    }
    return layoutText(item, style, alignment, available, wordBreaks);
  });
};

const layoutText = (
  item: TableTextContent,
  style: ResolvedStyle,
  alignment: TextAlignment,
  maxWidth: number,
  wordBreaks: string[],
): TextBlock => {
  const font = item.font ?? style.font;
  const size = item.size ?? style.size;
  const measure = (text: string) => font.widthOfTextAtSize(text, size);
  const lineHeight =
    item.lineHeight ?? style.lineHeight ?? font.heightAtSize(size) * 1.2;

  const lines: string[] = [];
  for (const line of lineSplit(cleanText(item.text))) {
    if (style.wrap) {
      lines.push(...wrapLine(line, maxWidth, wordBreaks, measure));
    } else lines.push(truncateLine(line, maxWidth, font, measure));
  }

  return {
    kind: 'text',
    lines: lines.map((text) => ({ text, width: measure(text) })),
    font,
    size,
    color: item.color ?? style.color,
    lineHeight,
    alignment,
    link: item.link,
    height: lines.length * lineHeight,
  };
};

/**
 * Unlike `breakTextIntoLines`, this keeps empty lines, does not leave trailing
 * spaces that would shift aligned text, and breaks words that are too long.
 */
const wrapLine = (
  text: string,
  maxWidth: number,
  wordBreaks: string[],
  measure: (text: string) => number,
): string[] => {
  const fits = (line: string) => measure(line.trimEnd()) <= maxWidth + EPSILON;
  if (fits(text)) return [text.trimEnd()];

  // Split after every word break, keeping the break with the word before it.
  const breaks = wordBreaks
    .filter((wordBreak) => wordBreak !== '')
    .map(escapeRegExp)
    .join('|');
  const words = wordBreaks.includes('')
    ? charSplit(text)
    : breaks === ''
      ? [text]
      : (text.match(
          new RegExp(`(?:(?!${breaks})[^])*(?:${breaks}|$)`, 'g'),
        ) ?? [text]);

  const lines: string[] = [];
  let line = '';
  const add = (part: string) => {
    if (line !== '' && !fits(line + part)) {
      lines.push(line.trimEnd());
      line = '';
    }
    line += part;
  };
  for (const word of words) {
    if (fits(word)) add(word);
    else charSplit(word).forEach(add);
  }
  lines.push(line.trimEnd());
  return lines;
};

const truncateLine = (
  text: string,
  maxWidth: number,
  font: PDFFont,
  measure: (text: string) => number,
): string => {
  if (measure(text) <= maxWidth + EPSILON) return text;
  const ellipsis = font.getCharacterSet().includes(0x2026) ? '\u2026' : '...';
  const chars = charSplit(text);
  let low = 0;
  let high = chars.length;
  const cut = (length: number) =>
    chars.slice(0, length).join('').trimEnd() + ellipsis;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(cut(middle)) <= maxWidth) low = middle;
    else high = middle - 1;
  }
  return cut(low);
};

const alignedX = (
  alignment: TextAlignment,
  left: number,
  available: number,
  width: number,
) =>
  alignment === TextAlignment.Center
    ? left + (available - width) / 2
    : alignment === TextAlignment.Right
      ? left + available - width
      : left;

const placeBlocks = (
  blocks: Block[],
  style: ResolvedStyle,
  bounds: Bounds,
): PlacedCell => {
  const { padding, verticalAlignment } = style;
  const left = bounds.x + padding.left;
  const available = bounds.width - padding.left - padding.right;
  const free = bounds.height - heightOfCell(blocks, style);

  let top = bounds.y + bounds.height - padding.top;
  if (verticalAlignment === TableVerticalAlignment.Middle) top -= free / 2;
  if (verticalAlignment === TableVerticalAlignment.Bottom) top -= free;

  const placed: PlacedCell = { texts: [], images: [] };
  for (const block of blocks) {
    if (block.kind === 'image') {
      const { image, width, height, alignment } = block;
      const x = alignedX(alignment, left, available, width);
      placed.images.push({ image, x, y: top - height, width, height });
      top -= height;
      continue;
    }

    const { font, size, color, link, lineHeight } = block;
    const ascent = font.heightAtSize(size, { descender: false });
    const leading = lineHeight - font.heightAtSize(size);
    for (const { text, width } of block.lines) {
      const x = alignedX(block.alignment, left, available, width);
      const y = top - leading / 2 - ascent;
      if (text !== '') {
        placed.texts.push({ text, x, y, width, font, size, color, link });
      }
      top -= lineHeight;
    }
  }
  return placed;
};

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

interface Decoration {
  height: number;
  place(x: number, top: number): PlacedText[];
}

/** The title and the continuation text are cells as wide as the table. */
const decoration = (
  content: string | TableTextContent | undefined,
  options: PDFPageDrawTableOptions,
  page: PDFPage,
  width: number,
  wordBreaks: string[],
): Decoration | undefined => {
  if (content === undefined) return undefined;
  const { font, size, color } = options;
  const style = resolveStyle(page, {
    font,
    size,
    color,
    alignment: TextAlignment.Center,
    padding: { left: 0, right: 0 },
  });
  const cell = { row: 0, column: 0, rowSpan: 1, colSpan: 1, style };
  const blocks = layoutContent(
    { ...cell, content: toContentList(content) },
    width,
    wordBreaks,
  );
  const height = heightOfCell(blocks, style);
  return {
    height,
    place: (x, top) =>
      placeBlocks(blocks, style, { x, y: top - height, width, height }).texts,
  };
};

const paginate = (table: {
  owners: GridCell[][];
  rowHeights: number[];
  headerRows: number;
  x: number;
  y: number;
  mediaBox: Bounds;
  pageBreaks: boolean;
  topMargin: number;
  bottomMargin: number;
  title?: Decoration;
  continuation?: Decoration;
}): Fragment[] => {
  const { owners, rowHeights, headerRows, mediaBox, title, continuation } =
    table;
  const heightOf = (rows: number[]) => sum(rows.map((row) => rowHeights[row]));

  const header = rowHeights.map((_, row) => row).slice(0, headerRows);
  // Rows joined by a rowSpan have to stay on the same page.
  const groups: number[][] = [];
  for (let row = headerRows; row < rowHeights.length; row++) {
    const joined =
      row > headerRows &&
      owners[row].some((cell, column) => cell === owners[row - 1][column]);
    if (joined) groups[groups.length - 1].push(row);
    else groups.push([row]);
  }

  const fragments: Fragment[] = [];
  let next = 0;
  let pageOffset = 0;
  let { x, y: top } = table;
  let bottom = mediaBox.y + table.bottomMargin;
  let titleDue = title;

  const turnPage = () => {
    pageOffset += 1;
    // New pages have their origin in the lower-left corner.
    x = table.x - mediaBox.x;
    top = mediaBox.height - table.topMargin;
    bottom = table.bottomMargin;
  };

  for (;;) {
    const titleHeight = titleDue?.height ?? 0;
    const available = top - titleHeight - bottom;
    const rest = groups.slice(next).flat();
    const needed = heightOf(header) + heightOf(rest);

    const push = (rows: number[], isLast: boolean) => {
      const texts = titleDue?.place(x, top) ?? [];
      const tableTop = top - titleHeight;
      if (!isLast && continuation) {
        texts.push(...continuation.place(x, tableTop - heightOf(rows)));
      }
      fragments.push({ pageOffset, x, top: tableTop, rows, texts });
      titleDue = undefined;
    };

    if (needed <= available + EPSILON) {
      push([...header, ...rest], true);
      return fragments;
    }
    if (!table.pageBreaks) {
      throw new TableOverflowError('Table', needed, available);
    }

    const rows = header.slice();
    const limit = available - (continuation?.height ?? 0) + EPSILON;
    let end = next;
    while (
      end < groups.length &&
      heightOf(rows) + heightOf(groups[end]) <= limit
    ) {
      rows.push(...groups[end++]);
    }

    if (end > next) {
      push(rows, false);
      next = end;
    } else if (pageOffset > 0 || groups.length === 0) {
      const tooTall = groups[next] ?? [];
      throw new TableOverflowError(
        tooTall.length > 0
          ? `Row ${tooTall[0]}, with the rows it is joined to and the header rows,`
          : 'The header of the table',
        heightOf(header) + heightOf(tooTall),
        limit,
      );
    }
    // Otherwise not a single row fits below other content: start on a new page.
    turnPage();
  }
};
