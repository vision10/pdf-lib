import type { Color } from '../colors';
import { InvalidTableError, TableEditError } from '../errors';
import type PDFPage from '../PDFPage';
import { TextAlignment } from '../text/alignment';
import {
  PageContent,
  TextRun,
  readPageContent,
  removeTextRuns,
} from './content';
import { DetectedTable, detectTables } from './detect';
import { paintContent } from './draw';
import {
  Bounds,
  PlacedCell,
  columnSpanOf,
  measureCell,
  planCell,
  plainText,
} from './layout';
import { TableCell, TableCellStyle } from './options';

/**
 * Represents a cell of a [[PDFTable]].
 */
export class PDFTableCell {
  /** The table to which this cell belongs. */
  readonly table: PDFTable;
  /** Index of the first row this cell covers. */
  readonly row: number;
  /** Index of the first column this cell covers. */
  readonly column: number;
  readonly rowSpan: number;
  readonly colSpan: number;

  /**
   * What was last drawn in this cell, and how. Text that was just drawn can
   * only be read from the page once its font is embedded.
   */
  private written?: { text: string; style: TableCellStyle };

  /** @ignore */
  constructor(
    table: PDFTable,
    position: { row: number; column: number; rowSpan: number; colSpan: number },
  ) {
    this.table = table;
    this.row = position.row;
    this.column = position.column;
    this.rowSpan = position.rowSpan;
    this.colSpan = position.colSpan;
  }

  /**
   * Get the rectangle of this cell, in the coordinates of its page.
   * @returns The lower-left corner and the size of this cell.
   */
  getBounds(): Bounds {
    return this.table.boundsOf(this);
  }

  /**
   * Get the text of this cell. Each line of the cell is a line of the result.
   * For example:
   * ```js
   * const price = table.getCell(1, 2).getText()
   * ```
   * @returns The text of this cell.
   */
  getText(): string {
    const content = readPageContent(this.table.page);
    if (content.incomplete && this.written) return this.written.text;
    return textOf(this.runs(content));
  }

  /**
   * Remove the text of this cell. Images and backgrounds are kept.
   *
   * The text is removed from the page content, not covered: it cannot be
   * selected or searched any more.
   *
   * @throws [[TableEditError]] if the text is part of a form XObject, which
   *         other pages may share.
   */
  clear(): void {
    const { page } = this.table;
    const runs = this.runs(readPageContent(page));
    if (runs.some((run) => run.operation === -1)) {
      throw new TableEditError(
        `the text of the cell at row ${this.row}, column ${this.column} is painted by a form XObject`,
      );
    }
    removeTextRuns(page, runs);
    this.written = this.written && { ...this.written, text: '' };
  }

  /**
   * Replace the content of this cell. For example:
   * ```js
   * import { rgb, TextAlignment } from 'pdf-lib'
   *
   * const cell = table.getCell(2, 1)
   * cell.setText('15.00')
   * cell.setText('15.00', { font: bold, color: rgb(1, 0, 0) })
   * ```
   *
   * The new text takes the size, color and position of the first line of the
   * text it replaces,
   * and wraps inside the cell. The font of the old text cannot be reused: the
   * text is drawn with `style.font`, or with the font of the page.
   *
   * Nothing changes if the new content does not fit: the rest of the page
   * cannot make room for a cell that grows.
   *
   * @param content The new content of this cell.
   * @param style How to draw it, where it should differ from the old text.
   * @throws [[TableOverflowError]] if the content does not fit in this cell.
   * @throws [[TableEditError]] if the old text cannot be removed.
   */
  setText(content: TableCell, style: TableCellStyle = {}): void {
    const { page } = this.table;
    const bounds = this.getBounds();
    const old = this.runs(readPageContent(page));
    const drawn = { ...this.styleLike(old), ...style };
    const placed = planCell(page, content, drawn, bounds);
    this.clear();
    paintContent(page, placed.texts, placed.images);
    this.remember(plainText(content), drawn);
  }

  /**
   * The style that makes new text look like the text of this cell.
   * @ignore
   */
  styleLike(runs: TextRun[], forNewRow = false): TableCellStyle {
    if (this.written) return this.written.style;
    return inferStyle(
      this.table.page,
      this.getBounds(),
      runs,
      this.table.alignmentOf(this),
      forNewRow,
    );
  }

  /** @ignore */
  remember(text: string, style: TableCellStyle): void {
    // Like the fonts of the page, the font of a cell is not passed on.
    const kept = { ...style };
    delete kept.font;
    this.written = { text, style: kept };
  }

  /** @ignore */
  runs(content: PageContent): TextRun[] {
    return runsIn(content, this.getBounds());
  }
}

/**
 * Represents a table found on a [[PDFPage]].
 *
 * A PDF has no table objects, only lines and text, so a table is recognised
 * from its rules:
 * * A table with horizontal and vertical rules is read exactly. Cells that no
 *   rule separates are one cell, covering several rows or columns.
 * * A table with horizontal rules only needs at least three of them. Its
 *   columns are guessed from the gaps in its text, and its rows are what lies
 *   between two rules.
 * * A table without rules is not found.
 *
 * Its text can be read and replaced, and rows can be added below it. The size
 * of its rows and columns cannot be changed, and rows cannot be inserted or
 * removed: nothing in a PDF says what should move to make room.
 */
export default class PDFTable {
  /**
   * > **NOTE:** You probably don't want to call this method directly. Instead,
   * > consider using the [[PDFPage.getTables]] method.
   *
   * @param page The page on which to look for tables.
   */
  static findAll = (page: PDFPage): PDFTable[] =>
    detectTables(readPageContent(page)).map(
      (table) => new PDFTable(page, table),
    );

  /** The page on which this table is drawn. */
  readonly page: PDFPage;

  private readonly xs: number[];
  private readonly ys: number[];
  private readonly cells: PDFTableCell[];
  private readonly verticals: boolean[];
  private readonly closed: boolean;
  private readonly borderWidth: number;
  private readonly borderColor: Color;

  private constructor(page: PDFPage, table: DetectedTable) {
    this.page = page;
    this.xs = table.xs;
    this.ys = table.ys;
    this.verticals = table.verticals;
    this.closed = table.closed;
    this.borderWidth = table.borderWidth;
    this.borderColor = table.borderColor;
    this.cells = table.cells.map((cell) => new PDFTableCell(this, cell));
  }

  getRowCount(): number {
    return this.ys.length - 1;
  }

  getColumnCount(): number {
    return this.xs.length - 1;
  }

  /**
   * Get the rectangle of this table, in the coordinates of its page.
   * @returns The lower-left corner and the size of this table.
   */
  getBounds(): Bounds {
    const { xs, ys } = this;
    const y = ys[ys.length - 1];
    return {
      x: xs[0],
      y,
      width: xs[xs.length - 1] - xs[0],
      height: ys[0] - y,
    };
  }

  getColumnWidths(): number[] {
    return this.xs.slice(1).map((x, idx) => x - this.xs[idx]);
  }

  getRowHeights(): number[] {
    return this.ys.slice(1).map((y, idx) => this.ys[idx] - y);
  }

  /**
   * Get all the cells of this table, row by row. A cell that covers several
   * rows or columns is listed once.
   */
  getCells(): PDFTableCell[] {
    return this.cells.slice();
  }

  /**
   * Get the cell at a position. A cell that covers several rows or columns is
   * returned for each of the positions it covers.
   * @param row The index of the row, from the top.
   * @param column The index of the column, from the left.
   */
  getCell(row: number, column: number): PDFTableCell {
    const cell = this.cells.find(
      (c) =>
        row >= c.row &&
        row < c.row + c.rowSpan &&
        column >= c.column &&
        column < c.column + c.colSpan,
    );
    if (!cell) {
      throw new InvalidTableError(
        `there is no cell at row ${row}, column ${column}`,
      );
    }
    return cell;
  }

  /**
   * Get the text of every cell of this table. For example:
   * ```js
   * const [header, ...rows] = table.getText()
   * ```
   * The text of a cell that covers several rows or columns is at its first
   * position, and the other positions it covers are empty.
   * @returns The rows of this table, as the text of their cells.
   */
  getText(): string[][] {
    const rows = Array.from({ length: this.getRowCount() }, () =>
      Array.from({ length: this.getColumnCount() }, () => ''),
    );
    for (const cell of this.cells) rows[cell.row][cell.column] = cell.getText();
    return rows;
  }

  /**
   * Add a row below this table. For example:
   * ```js
   * table.appendRow(['Boots', 1, '87.00'])
   * table.appendRow([{ content: 'Total', colSpan: 2 }, '101.00'], { font: bold })
   * ```
   *
   * The new cells look like the cells above them, and the row is at least as
   * tall as the last one. Text and rules that are in the way are detected,
   * but images and backgrounds are not.
   *
   * @param cells The cells of the row, from left to right.
   * @param style How to draw them, where they should differ from the last row.
   * @returns The cells of the new row.
   * @throws [[TableEditError]] if there is no free room below this table.
   */
  appendRow(
    cells: TableCell[],
    style: TableCellStyle & { minHeight?: number } = {},
  ): PDFTableCell[] {
    const { page, xs, ys } = this;
    const content = readPageContent(page);
    const columnCount = this.getColumnCount();
    const lastRow = this.getRowCount() - 1;
    const top = ys[ys.length - 1];

    const planned: { column: number; colSpan: number; cell: TableCell }[] = [];
    let column = 0;
    for (const cell of cells) {
      if (column >= columnCount) {
        throw new InvalidTableError(`it only has ${columnCount} columns`);
      }
      const span = columnSpanOf(cell);
      const colSpan =
        span === -1
          ? columnCount - column
          : Math.min(span, columnCount - column);
      planned.push({ column, colSpan, cell });
      column += colSpan;
    }
    if (column < columnCount) {
      planned.push({ column, colSpan: columnCount - column, cell: null });
    }

    const styles = planned.map((item) => {
      const above = this.getCell(lastRow, item.column);
      return { ...above.styleLike(above.runs(content), true), ...style };
    });
    const widthOf = (item: (typeof planned)[number]) =>
      xs[item.column + item.colSpan] - xs[item.column];
    const height = Math.max(
      style.minHeight ?? ys[lastRow] - top,
      ...planned.map((item, idx) =>
        measureCell(page, item.cell, styles[idx], widthOf(item)),
      ),
    );

    const row: Bounds = {
      x: xs[0],
      y: top - height,
      width: xs[columnCount] - xs[0],
      height,
    };
    if (row.y < page.getMediaBox().y) {
      throw new TableEditError('there is no room left on the page below it');
    }
    if (isOccupied(content, row)) {
      throw new TableEditError('other content is in the way below it');
    }

    const placed: PlacedCell = { texts: [], images: [] };
    planned.forEach((item, idx) => {
      const bounds = { ...row, x: xs[item.column], width: widthOf(item) };
      const cell = planCell(page, item.cell, styles[idx], bounds);
      placed.texts.push(...cell.texts);
      placed.images.push(...cell.images);
    });
    paintContent(page, placed.texts, placed.images);

    const line = (x1: number, y1: number, x2: number, y2: number) =>
      page.drawLine({
        start: { x: x1, y: y1 },
        end: { x: x2, y: y2 },
        thickness: this.borderWidth,
        color: this.borderColor,
      });
    // A table that is open at the bottom only has rules between its rows.
    const ruleY = this.closed ? row.y : top;
    const overhang = this.closed ? this.borderWidth / 2 : 0;
    line(
      row.x - (this.verticals[0] ? overhang : 0),
      ruleY,
      row.x + row.width + (this.verticals[columnCount] ? overhang : 0),
      ruleY,
    );
    const edges = new Set([0, columnCount, ...planned.map((p) => p.column)]);
    for (const edge of edges) {
      if (this.verticals[edge]) line(xs[edge], top, xs[edge], row.y);
    }

    ys.push(row.y);
    const added = planned.map(
      (item) =>
        new PDFTableCell(this, {
          row: lastRow + 1,
          column: item.column,
          rowSpan: 1,
          colSpan: item.colSpan,
        }),
    );
    added.forEach((cell, idx) =>
      cell.remember(plainText(planned[idx].cell), styles[idx]),
    );
    this.cells.push(...added);
    return added;
  }

  /**
   * How the text of a cell is aligned, judged from the cells of its column:
   * one cell alone does not tell left-aligned text from centered text.
   * @ignore
   */
  alignmentOf(cell: PDFTableCell): TextAlignment {
    const content = readPageContent(this.page);
    const gaps = this.cells
      .filter((c) => c.column === cell.column && c.colSpan === cell.colSpan)
      .map((c) => sideGaps(c.getBounds(), c.runs(content)))
      .filter((gap): gap is { left: number; right: number } => !!gap);
    const own = sideGaps(cell.getBounds(), cell.runs(content));
    if (!own) return TextAlignment.Left;

    const varies = (values: number[]) =>
      Math.max(...values) - Math.min(...values) > 1;
    if (gaps.length > 1) {
      if (!varies(gaps.map((gap) => gap.left))) return TextAlignment.Left;
      if (!varies(gaps.map((gap) => gap.right))) return TextAlignment.Right;
      if (!varies(gaps.map((gap) => gap.left - gap.right))) {
        return TextAlignment.Center;
      }
      return TextAlignment.Left;
    }

    if (own.right < own.left - 1) return TextAlignment.Right;
    // The edges of a column without rules are only a guess.
    const ruled = this.verticals.slice(1, -1).some(Boolean);
    const centered = Math.abs(own.left - own.right) <= 1 && own.left > 1;
    return ruled && centered ? TextAlignment.Center : TextAlignment.Left;
  }

  /** @ignore */
  boundsOf(cell: PDFTableCell): Bounds {
    const { xs, ys } = this;
    const y = ys[cell.row + cell.rowSpan];
    return {
      x: xs[cell.column],
      y,
      width: xs[cell.column + cell.colSpan] - xs[cell.column],
      height: ys[cell.row] - y,
    };
  }
}

const runsIn = ({ runs }: PageContent, { x, y, width, height }: Bounds) =>
  runs.filter(
    (run) =>
      run.x >= x - 1 &&
      run.x < x + width - 1 &&
      run.y >= y - 0.5 &&
      run.y < y + height,
  );

const textOf = (runs: TextRun[]): string => {
  const sorted = runs
    .filter((run) => run.text !== '')
    .sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: TextRun[][] = [];
  for (const run of sorted) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line[0].y - run.y) <= line[0].size * 0.4) {
      line.push(run);
    } else {
      lines.push([run]);
    }
  }

  return lines
    .map((line) => {
      let text = '';
      let end = -Infinity;
      for (const run of line.sort((a, b) => a.x - b.x)) {
        const apart = run.x - end > run.size * 0.15;
        if (text !== '' && apart && !text.endsWith(' ')) text += ' ';
        text += run.text;
        end = run.x + run.width;
      }
      return text.trimEnd();
    })
    .join('\n');
};

/** Make new text look like the text it replaces, or the text above it. */
const inferStyle = (
  page: PDFPage,
  bounds: Bounds,
  runs: TextRun[],
  alignment: TextAlignment,
  keepBottom: boolean,
): TableCellStyle => {
  const visible = runs.filter((run) => run.text.trim() !== '');
  if (visible.length === 0) return {};

  const first = visible.reduce((a, b) => (b.y > a.y ? b : a));
  const size = Math.round(first.size * 100) / 100;
  const [font] = page.getFont();

  const { left, right } = sideGaps(bounds, visible)!;
  // Centered text does not need the room beside it to stay empty.
  const side =
    alignment === TextAlignment.Center
      ? Math.min(left, right, 2)
      : alignment === TextAlignment.Right
        ? right
        : left;
  const padding = Math.max(0, side);

  // Put the first baseline where the old one was.
  const height = font.heightAtSize(size);
  const ascent = font.heightAtSize(size, { descender: false });
  const lineHeight = height * 1.2;
  const top = Math.max(
    0,
    bounds.y + bounds.height - first.y - ascent - (lineHeight - height) / 2,
  );

  const last = visible.reduce((a, b) => (b.y < a.y ? b : a));
  const bottom = Math.max(
    0,
    last.y - (height - ascent) - (lineHeight - height) / 2 - bounds.y,
  );

  return {
    size,
    color: first.color,
    alignment,
    padding: {
      top,
      // Replaced text may use the room below it, a new row has its own.
      bottom: keepBottom ? bottom : Math.min(top, bottom, 2),
      left: alignment === TextAlignment.Right ? 0 : padding,
      right: alignment === TextAlignment.Left ? 0 : padding,
    },
  };
};

const isOccupied = ({ runs, rules }: PageContent, area: Bounds): boolean => {
  const left = area.x + 1;
  const right = area.x + area.width - 1;
  const bottom = area.y + 1;
  const top = area.y + area.height - 1;
  if (right <= left || top <= bottom) return false;

  const overlaps = (x1: number, y1: number, x2: number, y2: number) =>
    x1 < right && x2 > left && y1 < top && y2 > bottom;
  return (
    runs.some(
      (run) =>
        run.text.trim() !== '' &&
        overlaps(run.x, run.y, run.x + run.width, run.y + run.size * 0.7),
    ) ||
    rules.some((rule) =>
      rule.horizontal
        ? overlaps(rule.from, rule.position, rule.to, rule.position)
        : overlaps(rule.position, rule.from, rule.position, rule.to),
    )
  );
};

/** The room left and right of the text of a cell. */
const sideGaps = (bounds: Bounds, runs: TextRun[]) => {
  const visible = runs.filter((run) => run.text.trim() !== '');
  if (visible.length === 0) return undefined;
  return {
    left: Math.min(...visible.map((run) => run.x)) - bounds.x,
    right:
      bounds.x +
      bounds.width -
      Math.max(...visible.map((run) => run.x + run.width)),
  };
};
