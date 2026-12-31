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
import { isPageEmpty } from './content';
import {
  PDFPageDrawTableOptions,
  TableCell,
  TableCellBorder,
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

export interface BorderSides {
  top?: TableCellBorder;
  right?: TableCellBorder;
  bottom?: TableCellBorder;
  left?: TableCellBorder;
}

type ResolvedStyle = Omit<TableCellStyle, 'padding' | 'border'> & {
  font: PDFFont;
  size: number;
  color: Color;
  alignment: TextAlignment;
  verticalAlignment: TableVerticalAlignment;
  wrap: boolean;
  padding: { top: number; right: number; bottom: number; left: number };
  border: BorderSides;
};

interface SpanStyle {
  font: PDFFont;
  size: number;
  color: Color;
  link?: string | PDFPage;
}

/** A word, or a character of a word that is broken. */
interface Atom {
  text: string;
  /** Index in the spans of its text. */
  span: number;
  width: number;
  /** Without the spaces that end it: they do not count at the end of a line. */
  trimmedWidth: number;
}

/** Text that is measured, but not yet fitted to a width. */
interface PreparedText {
  kind: 'text';
  spans: SpanStyle[];
  /** The words of each line that the text itself asks for. */
  paragraphs: Atom[][];
  lineHeight: number;
  ascent: number;
  fontHeight: number;
  alignment: TextAlignment;
}

interface PreparedImage {
  kind: 'image';
  item: TableImageContent;
  alignment: TextAlignment;
}

type Prepared = PreparedText | PreparedImage;

interface Segment extends SpanStyle {
  text: string;
  width: number;
}

interface Line {
  segments: Segment[];
  width: number;
}

interface TextBlock {
  kind: 'text';
  lines: Line[];
  lineHeight: number;
  ascent: number;
  fontHeight: number;
  alignment: TextAlignment;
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

export interface GridCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
  items: Prepared[];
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
  /** The width the page has to be given for the table to fit on it. */
  pageWidth?: number;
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

// ---------------------------------------------------------------------------
// Measuring
// ---------------------------------------------------------------------------

/**
 * Tables repeat the same words over and over, and measuring text is what
 * laying out a table spends its time on: the widths of short strings are
 * kept, per font, for a size of 1.
 */
const widthCaches = new WeakMap<PDFFont, Map<string, number>>();
const MAX_CACHED_LENGTH = 48;
const MAX_CACHED_WIDTHS = 20000;

const measure = (font: PDFFont, size: number, text: string): number => {
  if (text === '') return 0;
  if (text.length > MAX_CACHED_LENGTH) {
    return font.widthOfTextAtSize(text, size);
  }
  let cache = widthCaches.get(font);
  if (!cache) widthCaches.set(font, (cache = new Map()));
  let unit = cache.get(text);
  if (unit === undefined) {
    if (cache.size >= MAX_CACHED_WIDTHS) cache.clear();
    unit = font.widthOfTextAtSize(text, 1000) / 1000;
    cache.set(text, unit);
  }
  return unit * size;
};

/** What the layout of one table shares between its cells. */
interface Context {
  page: PDFPage;
  /** Split a line after every word break, keeping the break with its word. */
  words(line: string): string[];
  heights(font: PDFFont, size: number): { full: number; ascent: number };
  ellipsis(font: PDFFont): string;
}

const createContext = (page: PDFPage): Context => {
  const wordBreaks = page.doc.defaultWordBreaks;
  const breaks = wordBreaks
    .filter((wordBreak) => wordBreak !== '')
    .map(escapeRegExp)
    .join('|');
  const everyChar = wordBreaks.includes('');
  const pattern =
    breaks === ''
      ? undefined
      : new RegExp(`(?:(?!${breaks})[^])*(?:${breaks}|$)`, 'g');

  const heightCache = new Map<
    PDFFont,
    Map<number, { full: number; ascent: number }>
  >();
  const ellipsisCache = new Map<PDFFont, string>();

  return {
    page,
    words: (line) => {
      if (line === '') return [];
      if (everyChar) return charSplit(line);
      if (!pattern) return [line];
      return (line.match(pattern) ?? [line]).filter((word) => word !== '');
    },
    heights: (font, size) => {
      let sizes = heightCache.get(font);
      if (!sizes) heightCache.set(font, (sizes = new Map()));
      let heights = sizes.get(size);
      if (!heights) {
        heights = {
          full: font.heightAtSize(size),
          ascent: font.heightAtSize(size, { descender: false }),
        };
        sizes.set(size, heights);
      }
      return heights;
    },
    ellipsis: (font) => {
      let ellipsis = ellipsisCache.get(font);
      if (ellipsis === undefined) {
        ellipsis = font.getCharacterSet().includes(0x2026) ? '\u2026' : '...';
        ellipsisCache.set(font, ellipsis);
      }
      return ellipsis;
    },
  };
};

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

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
  const context = createContext(page);
  const { owners, cells, rowOptions, headerRows, footerRows } = buildGrid(
    context,
    rows,
    options,
  );
  const columnCount = owners[0].length;

  const mediaBox = page.getMediaBox();
  const rightMargin = options.rightMargin ?? 50;
  const pageRight = mediaBox.x + mediaBox.width;
  const maxWidth = pageRight - rightMargin - position.x;
  const columnWidths = sizeColumns(cells, columnCount, options, maxWidth);
  const width = sum(columnWidths);

  // Only widths that were asked for can be wider than the page.
  let pageWidth: number | undefined;
  if (position.x + width > pageRight + EPSILON) {
    if (!isPageEmpty(page)) {
      throw new InvalidTableError(
        `it is ${width.toFixed(2)} wide, but the page only has ${(pageRight - position.x).toFixed(2)} right of x = ${position.x}; a page with content is not made wider`,
      );
    }
    pageWidth = position.x + width + rightMargin - mediaBox.x;
  }

  const spanWidth = (cell: GridCell) => {
    let total = 0;
    for (let c = cell.column; c < cell.column + cell.colSpan; c++) {
      total += columnWidths[c];
    }
    return total;
  };

  const blocksOf = new Map<GridCell, Block[]>();
  for (const cell of cells) {
    blocksOf.set(cell, layoutItems(context, cell, spanWidth(cell)));
  }

  const rowHeights = sizeRows(cells, blocksOf, rowOptions);

  /** Cut a row in two, so that its first part is at most `height` tall. */
  const splitRow = (row: number, height: number): boolean => {
    const rowCells = Array.from(new Set(owners[row]));
    if (rowCells.some((cell) => cell.rowSpan !== 1)) return false;

    const parts = rowCells.map((cell) => {
      const { top, bottom } = cell.style.padding;
      return splitBlocks(blocksOf.get(cell)!, height - top - bottom);
    });
    if (!parts.some((part) => part.head.length > 0)) return false;

    for (const cell of cells) if (cell.row > row) cell.row += 1;
    const tails = rowCells.map((cell, idx): GridCell => {
      const tail = { ...cell, row: row + 1 };
      blocksOf.set(cell, parts[idx].head);
      blocksOf.set(tail, parts[idx].tail);
      return tail;
    });
    cells.push(...tails);
    owners.splice(
      row + 1,
      0,
      owners[row].map((owner) => tails[rowCells.indexOf(owner)]),
    );

    const tallest = (parted: GridCell[]) =>
      Math.max(
        ...parted.map((cell) => heightOfCell(blocksOf.get(cell)!, cell.style)),
      );
    rowHeights[row] = tallest(rowCells);
    rowHeights.splice(row + 1, 0, tallest(tails));
    return true;
  };

  const title = decoration(context, options.title, options, width);
  const continuation = decoration(
    context,
    options.continuationText,
    options,
    width,
  );

  const fragments = paginate({
    owners,
    rowHeights,
    headerRows,
    footerRows,
    x: position.x,
    y: position.y,
    mediaBox,
    pageBreaks: options.pageBreaks ?? true,
    splitRows: options.splitRows ?? false,
    splitRow,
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
    pageWidth,
    placeCell: (cell, x, top, height) =>
      placeBlocks(blocksOf.get(cell)!, cell.style, {
        x,
        y: top - height,
        width: spanWidth(cell),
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
  const context = createContext(page);
  const options = toCellOptions(cell);
  const resolved = resolveStyle(page, style, options);
  const gridCell: GridCell = {
    row: 0,
    column: 0,
    rowSpan: 1,
    colSpan: 1,
    items: prepareItems(context, toContentList(options.content), resolved),
    style: resolved,
  };
  const blocks = layoutItems(context, gridCell, width);
  return { blocks, style: resolved, height: heightOfCell(blocks, resolved) };
};

const textOfContent = (item: TableTextContent): string =>
  typeof item.text === 'string'
    ? item.text
    : item.text
        .map((span) => (typeof span === 'string' ? span : span.text))
        .join('');

/** The text of a cell, without its appearance. */
export const plainText = (cell: TableCell): string =>
  toContentList(toCellOptions(cell).content)
    .map((item) => (isTextContent(item) ? textOfContent(item) : ''))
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

export const toCellOptions = (cell: TableCell): TableCellOptions => {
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

const isSpanList = (text: unknown): boolean =>
  Array.isArray(text) &&
  text.every(
    (span) =>
      typeof span === 'string' ||
      (isObject(span) && typeof (span as { text?: unknown }).text === 'string'),
  );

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
    if (
      isTextContent(item) &&
      (typeof item.text === 'string' || isSpanList(item.text))
    ) {
      return item;
    }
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

const NO_BORDERS: BorderSides = {};

const toBorderSides = (border: TableCellStyle['border']): BorderSides => {
  if (border === undefined) return NO_BORDERS;
  const isSides =
    isObject(border) &&
    ('top' in border ||
      'right' in border ||
      'bottom' in border ||
      'left' in border);
  if (isSides) return border as BorderSides;
  const side = border as TableCellBorder;
  return { top: side, right: side, bottom: side, left: side };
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
  'border',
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
    border: toBorderSides(style.border),
  };
};

const assertSpan = (value: number, name: string) => {
  if (!Number.isInteger(value) || value < 1) {
    throw new InvalidTableError(`${name} must be a positive integer`);
  }
};

const assertRowCount = (value: number, name: string) => {
  if (!Number.isInteger(value) || value < 0) {
    throw new InvalidTableError(`${name} must be a whole number, 0 or more`);
  }
};

const buildGrid = (
  context: Context,
  rows: TableRow[],
  options: PDFPageDrawTableOptions,
) => {
  const { page } = context;
  const { columns = [] } = options;
  const rowOptions = rows.map((row) => toRowOptions(row, options));
  if (columns.some((column) => column.header !== undefined)) {
    rowOptions.unshift({ cells: columns.map((column) => column.header) });
  }
  const hasFooterRow = columns.some((column) => column.footer !== undefined);
  if (hasFooterRow) {
    rowOptions.push({ cells: columns.map((column) => column.footer) });
  }
  if (rowOptions.length === 0) throw new InvalidTableError('it has no rows');

  const rowCount = rowOptions.length;
  const { headerRows: wantedHeaderRows = 1 } = options;
  const { footerRows: wantedFooterRows = hasFooterRow ? 1 : 0 } = options;
  assertRowCount(wantedHeaderRows, 'headerRows');
  assertRowCount(wantedFooterRows, 'footerRows');
  const footerRows = Math.min(wantedFooterRows, rowCount);
  const headerRows = Math.min(wantedHeaderRows, rowCount - footerRows);
  const footerStart = rowCount - footerRows;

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
    const isFooter = row >= footerStart;
    const isAlternate = !isHeader && !isFooter && (row - headerRows) % 2 === 1;
    // Cells do not reach out of the part of the table they are in.
    const sectionEnd = isHeader
      ? headerRows
      : isFooter
        ? rowCount
        : footerStart;
    const style = resolveStyle(
      page,
      options,
      columns[column],
      isAlternate ? options.alternateRowStyle : undefined,
      isHeader ? options.headerStyle : undefined,
      isFooter ? options.footerStyle : undefined,
      rowOptions[row],
      cell,
    );
    const gridCell: GridCell = {
      row,
      column,
      rowSpan: Math.min(rowSpan, sectionEnd - row),
      colSpan: colSpan === -1 ? 1 : colSpan,
      items: prepareItems(context, toContentList(cell.content), style),
      style,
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

  return {
    owners: slots as GridCell[][],
    cells,
    rowOptions,
    headerRows,
    footerRows,
  };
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

  const grow = (widths: number[], cell: GridCell, target: number) => {
    const end = cell.column + cell.colSpan;
    let missing = target;
    let growable = 0;
    for (let idx = cell.column; idx < end; idx++) {
      missing -= widths[idx];
      if (isAuto(idx)) growable += 1;
    }
    if (missing <= 0 || growable === 0) return;
    for (let idx = cell.column; idx < end; idx++) {
      if (isAuto(idx)) widths[idx] += missing / growable;
    }
  };
  // Cells of one column first: the wider ones share what is still missing.
  const single = cells.filter((cell) => cell.colSpan === 1);
  const spanning = cells
    .filter((cell) => cell.colSpan > 1)
    .sort((a, b) => a.colSpan - b.colSpan);
  for (const cell of [...single, ...spanning]) {
    const needed = intrinsicWidths(cell);
    grow(min, cell, needed.min);
    grow(max, cell, needed.max);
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

const intrinsicWidths = ({ items, style }: GridCell) => {
  const padding = style.padding.left + style.padding.right;
  let min = 0;
  let max = 0;
  for (const item of items) {
    if (item.kind === 'image') {
      const { width } = imageSize(item.item, Infinity);
      max = Math.max(max, width);
      min = Math.max(min, Math.min(width, 20));
      continue;
    }
    let widest = 0;
    for (const atoms of item.paragraphs) {
      let line = 0;
      for (let idx = 0; idx < atoms.length; idx++) {
        const atom = atoms[idx];
        line += idx === atoms.length - 1 ? atom.trimmedWidth : atom.width;
        if (style.wrap) min = Math.max(min, atom.trimmedWidth);
      }
      widest = Math.max(widest, line);
    }
    max = Math.max(max, widest);
    if (!style.wrap) {
      min = Math.max(min, Math.min(widest, item.spans[0].size * 2));
    }
  }
  return { min: min + padding, max: max + padding };
};

const sizeRows = (
  cells: GridCell[],
  blocksOf: Map<GridCell, Block[]>,
  rowOptions: TableRowOptions[],
): number[] => {
  const heights = rowOptions.map((row) => row.minHeight ?? 0);
  const spanning: GridCell[] = [];
  for (const cell of cells) {
    if (cell.rowSpan > 1) {
      spanning.push(cell);
      continue;
    }
    const needed = heightOfCell(blocksOf.get(cell)!, cell.style);
    if (needed > heights[cell.row]) heights[cell.row] = needed;
  }
  for (const cell of spanning.sort((a, b) => a.rowSpan - b.rowSpan)) {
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

const heightOfCell = (blocks: Block[], { padding }: ResolvedStyle) => {
  let height = padding.top + padding.bottom;
  for (const block of blocks) height += block.height;
  return height;
};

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

const makeAtom = (text: string, span: number, style: SpanStyle): Atom => {
  const width = measure(style.font, style.size, text);
  const trimmed = text.trimEnd();
  return {
    text,
    span,
    width,
    trimmedWidth:
      trimmed.length === text.length
        ? width
        : measure(style.font, style.size, trimmed),
  };
};

const prepareItems = (
  context: Context,
  content: (TableTextContent | TableImageContent)[],
  style: ResolvedStyle,
): Prepared[] =>
  content.map((item): Prepared => {
    const alignment = item.alignment ?? style.alignment;
    if (isImageContent(item)) return { kind: 'image', item, alignment };

    const inputs =
      typeof item.text === 'string'
        ? [{ text: item.text }]
        : item.text.map((span) =>
            typeof span === 'string' ? { text: span } : span,
          );
    if (inputs.length === 0) inputs.push({ text: '' });

    const spans: SpanStyle[] = [];
    const paragraphs: Atom[][] = [[]];
    let fontHeight = 0;
    let ascent = 0;
    inputs.forEach((input, idx) => {
      const own = input as Partial<SpanStyle>;
      const span: SpanStyle = {
        font: own.font ?? item.font ?? style.font,
        size: own.size ?? item.size ?? style.size,
        color: own.color ?? item.color ?? style.color,
        link: own.link ?? item.link,
      };
      spans.push(span);
      const heights = context.heights(span.font, span.size);
      fontHeight = Math.max(fontHeight, heights.full);
      ascent = Math.max(ascent, heights.ascent);

      lineSplit(cleanText(input.text)).forEach((line, lineIdx) => {
        if (lineIdx > 0) paragraphs.push([]);
        const paragraph = paragraphs[paragraphs.length - 1];
        for (const word of context.words(line)) {
          paragraph.push(makeAtom(word, idx, span));
        }
      });
    });

    return {
      kind: 'text',
      spans,
      paragraphs,
      lineHeight: item.lineHeight ?? style.lineHeight ?? fontHeight * 1.2,
      ascent,
      fontHeight,
      alignment,
    };
  });

const layoutItems = (
  context: Context,
  { items, style, column }: GridCell,
  width: number,
): Block[] => {
  if (items.length === 0) return [];
  const available = width - style.padding.left - style.padding.right;
  if (available <= 0) {
    throw new InvalidTableError(
      `column ${column} is too narrow for the padding of its cells`,
    );
  }

  return items.map((item): Block => {
    if (item.kind === 'image') {
      const size = imageSize(item.item, available);
      return {
        kind: 'image',
        image: item.item.image,
        alignment: item.alignment,
        ...size,
      };
    }

    const lines: Line[] = [];
    for (const atoms of item.paragraphs) {
      if (style.wrap) {
        for (const line of wrapAtoms(atoms, available, item.spans)) {
          lines.push(toLine(line, item.spans));
        }
      } else {
        lines.push(truncateLine(context, atoms, available, item.spans));
      }
    }
    const { lineHeight, ascent, fontHeight, alignment } = item;
    return {
      kind: 'text',
      lines,
      lineHeight,
      ascent,
      fontHeight,
      alignment,
      height: lines.length * lineHeight,
    };
  });
};

/**
 * Unlike `breakTextIntoLines`, this keeps empty lines, does not leave trailing
 * spaces that would shift aligned text, and breaks words that are too long.
 */
const wrapAtoms = (
  atoms: Atom[],
  maxWidth: number,
  spans: SpanStyle[],
): Atom[][] => {
  const limit = maxWidth + EPSILON;
  const lines: Atom[][] = [];
  let line: Atom[] = [];
  let width = 0;
  const add = (atom: Atom) => {
    if (line.length > 0 && width + atom.trimmedWidth > limit) {
      lines.push(line);
      line = [];
      width = 0;
    }
    line.push(atom);
    width += atom.width;
  };
  for (const atom of atoms) {
    if (atom.trimmedWidth <= limit) add(atom);
    else {
      for (const char of charSplit(atom.text)) {
        add(makeAtom(char, atom.span, spans[atom.span]));
      }
    }
  }
  lines.push(line);
  return lines;
};

/** Join the words of a line into the pieces that share an appearance. */
const toLine = (atoms: Atom[], spans: SpanStyle[], suffix = ''): Line => {
  const pieces: { span: number; text: string }[] = [];
  for (const atom of atoms) {
    const last = pieces[pieces.length - 1];
    if (last && last.span === atom.span) last.text += atom.text;
    else pieces.push({ span: atom.span, text: atom.text });
  }
  // Spaces at the end of a line would shift text that is not left-aligned.
  while (pieces.length > 0) {
    const last = pieces[pieces.length - 1];
    last.text = last.text.trimEnd();
    if (last.text !== '') break;
    pieces.pop();
  }
  if (suffix !== '') {
    if (pieces.length === 0) {
      pieces.push({ span: atoms[0]?.span ?? 0, text: '' });
    }
    pieces[pieces.length - 1].text += suffix;
  }

  const segments = pieces.map(({ span, text }): Segment => {
    const style = spans[span];
    return { ...style, text, width: measure(style.font, style.size, text) };
  });
  let width = 0;
  for (const segment of segments) width += segment.width;
  return { segments, width };
};

const truncateLine = (
  context: Context,
  atoms: Atom[],
  maxWidth: number,
  spans: SpanStyle[],
): Line => {
  const whole = toLine(atoms, spans);
  if (whole.width <= maxWidth + EPSILON) return whole;

  const chars: Atom[] = [];
  for (const atom of atoms) {
    for (const char of charSplit(atom.text)) {
      chars.push({ text: char, span: atom.span, width: 0, trimmedWidth: 0 });
    }
  }
  const cut = (length: number) => {
    const kept = chars.slice(0, length);
    const span = (kept[kept.length - 1] ?? chars[0]).span;
    const line = toLine(kept, spans, context.ellipsis(spans[span].font));
    return line;
  };
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (cut(middle).width <= maxWidth) low = middle;
    else high = middle - 1;
  }
  return low === 0
    ? toLine(
        [{ ...chars[0], text: '' }],
        spans,
        context.ellipsis(spans[chars[0].span].font),
      )
    : cut(low);
};

/** The blocks that fit in `room`, and the ones that are left over. */
const splitBlocks = (blocks: Block[], room: number) => {
  const head: Block[] = [];
  const tail: Block[] = [];
  let left = room + EPSILON;
  let open = true;
  for (const block of blocks) {
    if (open && block.height <= left) {
      head.push(block);
      left -= block.height;
      continue;
    }
    if (open && block.kind === 'text') {
      const count = Math.floor(left / block.lineHeight);
      if (count > 0) {
        const { lines, lineHeight } = block;
        head.push({
          ...block,
          lines: lines.slice(0, count),
          height: count * lineHeight,
        });
        tail.push({
          ...block,
          lines: lines.slice(count),
          height: (lines.length - count) * lineHeight,
        });
        open = false;
        continue;
      }
    }
    open = false;
    tail.push(block);
  }
  return { head, tail };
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

    const { lineHeight, ascent, fontHeight } = block;
    const leading = lineHeight - fontHeight;
    for (const line of block.lines) {
      let x = alignedX(block.alignment, left, available, line.width);
      const y = top - leading / 2 - ascent;
      for (const { text, width, font, size, color, link } of line.segments) {
        if (text !== '') {
          placed.texts.push({ text, x, y, width, font, size, color, link });
        }
        x += width;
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
  context: Context,
  content: string | TableTextContent | undefined,
  options: PDFPageDrawTableOptions,
  width: number,
): Decoration | undefined => {
  if (content === undefined) return undefined;
  const { font, size, color } = options;
  const style = resolveStyle(context.page, {
    font,
    size,
    color,
    alignment: TextAlignment.Center,
    padding: { left: 0, right: 0 },
  });
  const cell: GridCell = {
    row: 0,
    column: 0,
    rowSpan: 1,
    colSpan: 1,
    items: prepareItems(context, toContentList(content), style),
    style,
  };
  const blocks = layoutItems(context, cell, width);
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
  footerRows: number;
  x: number;
  y: number;
  mediaBox: Bounds;
  pageBreaks: boolean;
  splitRows: boolean;
  splitRow(row: number, height: number): boolean;
  topMargin: number;
  bottomMargin: number;
  title?: Decoration;
  continuation?: Decoration;
}): Fragment[] => {
  const { owners, rowHeights, headerRows, footerRows, mediaBox } = table;
  const { title, continuation } = table;
  const heightOf = (rows: number[]) => {
    let height = 0;
    for (const row of rows) height += rowHeights[row];
    return height;
  };
  const range = (from: number, to: number) =>
    Array.from({ length: Math.max(0, to - from) }, (_, idx) => from + idx);

  const header = range(0, headerRows);
  // Rows are added when one is split: the footer rows are always the last.
  const footer = () => range(rowHeights.length - footerRows, rowHeights.length);
  // Rows joined by a rowSpan have to stay on the same page.
  const groups: number[][] = [];
  for (let row = headerRows; row < rowHeights.length - footerRows; row++) {
    const joined =
      row > headerRows &&
      owners[row].some((cell, column) => cell === owners[row - 1][column]);
    if (joined) groups[groups.length - 1].push(row);
    else groups.push([row]);
  }
  const footerHeight = heightOf(footer());
  const repeated = heightOf(header) + footerHeight;
  const continuationHeight = continuation?.height ?? 0;
  /** What a page that has nothing but the table has room for. */
  const fullPage =
    mediaBox.height - table.topMargin - table.bottomMargin - continuationHeight;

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
    const needed = repeated + heightOf(rest);

    // The footer rows are added at the end: splitting a row moves them.
    const push = (rows: number[], isLast: boolean) => {
      const texts = titleDue?.place(x, top) ?? [];
      const tableTop = top - titleHeight;
      if (!isLast && continuation) {
        const height = heightOf(rows) + footerHeight;
        texts.push(...continuation.place(x, tableTop - height));
      }
      fragments.push({ pageOffset, x, top: tableTop, rows, texts });
      titleDue = undefined;
    };

    if (needed <= available + EPSILON) {
      push([...header, ...rest], true);
      const footerRows = footer();
      for (const fragment of fragments) fragment.rows.push(...footerRows);
      return fragments;
    }
    if (!table.pageBreaks) {
      throw new TableOverflowError('Table', needed, available);
    }

    const rows = header.slice();
    const limit = available - continuationHeight + EPSILON;
    let room = limit - repeated;
    let end = next;
    while (end < groups.length && heightOf(groups[end]) <= room) {
      room -= heightOf(groups[end]);
      rows.push(...groups[end++]);
    }

    // The row that does not fit goes to the next page whole, unless it would
    // not fit there either, or rows may be split.
    const group = groups[end];
    if (group?.length === 1) {
      const [row] = group;
      const fitsNowhere =
        repeated + rowHeights[row] > fullPage - titleHeight + EPSILON;
      if ((table.splitRows || fitsNowhere) && table.splitRow(row, room)) {
        rows.push(row);
        for (let idx = end + 1; idx < groups.length; idx++) {
          groups[idx] = groups[idx].map((later) => later + 1);
        }
        groups.splice(end + 1, 0, [row + 1]);
        end += 1;
      }
    }

    if (end > next) {
      push(rows, false);
      next = end;
    } else if (pageOffset > 0) {
      const tooTall = groups[next] ?? [];
      throw new TableOverflowError(
        tooTall.length > 0
          ? `Row ${tooTall[0]}, with the rows it is joined to and the rows that are repeated,`
          : 'The header and the footer of the table',
        repeated + heightOf(tooTall),
        limit,
      );
    }
    // Otherwise nothing fits below what is already on the first page, or the
    // page is full: go on at the top of a new page.
    turnPage();
  }
};
