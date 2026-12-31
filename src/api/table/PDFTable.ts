import type { Color } from '../colors';
import { InvalidTableError, TableEditError } from '../errors';
import type PDFFont from '../PDFFont';
import type PDFPage from '../PDFPage';
import { TextAlignment } from '../text/alignment';
import {
  PageContent,
  Shape,
  TextRun,
  applyMatrix,
  readPageContent,
  removeContent,
  removeTextRuns,
  turnContent,
  turnMatrix,
} from './content';
import { DetectedTable, detectTables } from './detect';
import { paintContent, paintTable, withMatrix } from './draw';
import {
  Bounds,
  BorderSides,
  PlacedCell,
  columnSpanOf,
  measureCell,
  planCell,
  planTable,
  plainText,
  toCellOptions,
} from './layout';
import {
  PDFPageDrawTableOptions,
  TableCell,
  TableCellOptions,
  TableCellStyle,
  TableRowOptions,
} from './options';

/** How far from the edges of a table its own rules and text may be. */
const TOLERANCE = 2;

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
    return this.table.toPage(this.box());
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
    return this.textIn(this.table.content());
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
    const runs = this.runs(this.table.content());
    if (runs.some((run) => run.operation === -1)) {
      throw new TableEditError(
        `the text of the cell at row ${this.row}, column ${this.column} is painted by a form XObject`,
      );
    }
    removeTextRuns(this.table.page, runs);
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
   * text it replaces, and wraps inside the cell. The font of the old text
   * cannot be reused: the text is drawn with `style.font`, or with the font
   * of the page.
   *
   * Nothing changes if the new content does not fit: the size of the cell
   * stays what it is. Use [[PDFTable.setColumnWidths]] to make room.
   *
   * @param content The new content of this cell.
   * @param style How to draw it, where it should differ from the old text.
   * @throws [[TableOverflowError]] if the content does not fit in this cell.
   * @throws [[TableEditError]] if the old text cannot be removed.
   */
  setText(content: TableCell, style: TableCellStyle = {}): void {
    const { page } = this.table;
    const old = this.runs(this.table.content());
    const drawn = { ...this.styleLike(old, false, style.font), ...style };
    const placed = planCell(page, content, drawn, this.box());
    this.clear();
    this.table.paint(placed);
    this.remember(plainText(content), drawn);
  }

  /**
   * The rectangle of this cell where its table is upright.
   * @ignore
   */
  box(): Bounds {
    return this.table.boxOf(this);
  }

  /** @ignore */
  textIn(content: PageContent): string {
    if (content.incomplete && this.written) return this.written.text;
    return textOf(this.runs(content));
  }

  /**
   * The style that makes new text look like the text of this cell.
   * @ignore
   */
  styleLike(
    runs: TextRun[],
    forNewRow = false,
    font: PDFFont = this.table.page.getFont()[0],
  ): TableCellStyle {
    if (this.written) return this.written.style;
    return inferStyle(
      font,
      this.box(),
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
    return this.table.runsOf(this, content);
  }
}

/** What a table is rebuilt from when its rows or columns change. */
interface ModelCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
  content: TableCell;
  style: TableCellStyle;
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
 * There are two ways to change a table:
 * * [[PDFTableCell.setText]] and [[PDFTable.appendRow]] add to what is on the
 *   page, and leave everything else as it is.
 * * [[PDFTable.insertRow]], [[PDFTable.removeRow]] and
 *   [[PDFTable.setColumnWidths]] have to move what the table is made of.
 *   Nothing in a PDF says how, so the table is erased and drawn again, with
 *   the same text, sizes, colors and alignments, but in another font: the
 *   fonts of a document cannot be reused for new text.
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

  /**
   * The font of the text when this table is drawn again, by `insertRow`,
   * `removeRow` or `setColumnWidths`. Defaults to the font of the page.
   */
  font?: PDFFont;

  private xs: number[];
  private ys: number[];
  private cells: PDFTableCell[];
  private readonly verticals: boolean[];
  private readonly closed: boolean;
  private readonly hasTop: boolean;
  private readonly borderWidth: number;
  private readonly borderColor: Color;
  private readonly turns: number;
  private removed = false;

  /** `owners[row][column]` is the cell that covers that position. */
  private owners: PDFTableCell[][] = [];
  /** What was looked up in the content of the page, until it changes. */
  private index?: {
    content: PageContent;
    runs: Map<PDFTableCell, TextRun[]>;
    gaps: Map<string, { left: number; right: number }[]>;
  };

  private constructor(page: PDFPage, table: DetectedTable) {
    this.page = page;
    this.xs = table.xs;
    this.ys = table.ys;
    this.verticals = table.verticals;
    this.closed = table.closed;
    this.hasTop = table.hasTop;
    this.borderWidth = table.borderWidth;
    this.borderColor = table.borderColor;
    this.turns = table.turns;
    this.cells = table.cells.map((cell) => new PDFTableCell(this, cell));
    this.reindex();
  }

  getRowCount(): number {
    return this.ys.length - 1;
  }

  getColumnCount(): number {
    return this.xs.length - 1;
  }

  /**
   * Get how the table is turned on its page: `90` for a table whose text
   * reads from bottom to top. Rows and columns are always the ones of the
   * table as it reads.
   * @returns The rotation of this table, in degrees, counter-clockwise.
   */
  getRotation(): number {
    return this.turns * 90;
  }

  /**
   * Get the rectangle of this table, in the coordinates of its page.
   * @returns The lower-left corner and the size of this table.
   */
  getBounds(): Bounds {
    return this.toPage(this.box());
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
    const cell = this.owners[row]?.[column];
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
    const content = this.content();
    const rows = Array.from({ length: this.getRowCount() }, () =>
      Array.from({ length: this.getColumnCount() }, () => ''),
    );
    for (const cell of this.cells) {
      rows[cell.row][cell.column] = cell.textIn(content);
    }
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
    this.assertPresent();
    const { page, xs, ys } = this;
    const content = this.content();
    const columnCount = this.getColumnCount();
    const lastRow = this.getRowCount() - 1;
    const top = ys[ys.length - 1];

    const planned = this.arrange(cells, () => true);
    const styles = planned.map((item) => {
      const above = this.getCell(lastRow, item.column);
      const like = above.styleLike(above.runs(content), true, style.font);
      return { ...like, ...style };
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
    if (!this.isOnPage(row)) {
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
    this.paint(placed, () => {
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
    });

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
    this.reindex();
    return added;
  }

  /**
   * Add a row anywhere in this table. For example:
   * ```js
   * table.insertRow(1, ['Scarf', 1, '12.00'])
   * ```
   *
   * The rows below make room, so this table is erased and drawn again: see
   * [[PDFTable]] for what that changes. The cells of this table are replaced
   * by new ones: get them again with `getCell`. To add a row below the table,
   * `appendRow` leaves the table as it is.
   *
   * @param index The position of the new row, from `0` to the number of rows.
   * @param cells The cells of the row, from left to right. A cell that
   *              covers this row from above takes the place of one.
   * @param style How to draw them, where they should differ from the row
   *              above.
   * @throws [[TableEditError]] if this table cannot be drawn again, or other
   *         content is in the way of the taller table.
   */
  insertRow(
    index: number,
    cells: TableCell[],
    style: TableCellStyle & { minHeight?: number } = {},
  ): void {
    const rowCount = this.getRowCount();
    if (!Number.isInteger(index) || index < 0 || index > rowCount) {
      throw new InvalidTableError(`there is no row ${index} to insert before`);
    }
    this.rebuild((model) => {
      // The new row looks like the one above it, or like the first one.
      const like = Math.max(0, index - 1);
      // Looked up now: the rows are about to move.
      const styles = model.columnWidths.map(
        (_, column) =>
          model.cells.find(
            (cell) =>
              cell.row <= like &&
              like < cell.row + cell.rowSpan &&
              cell.column <= column &&
              column < cell.column + cell.colSpan,
          )?.style ?? {},
      );
      const styleAt = (column: number) => styles[column];
      const likeHeight = model.rowHeights[like];

      const covered = new Set<number>();
      for (const cell of model.cells) {
        if (cell.row >= index) cell.row += 1;
        else if (cell.row + cell.rowSpan > index) {
          cell.rowSpan += 1;
          for (let c = cell.column; c < cell.column + cell.colSpan; c++) {
            covered.add(c);
          }
        }
      }
      model.rowHeights.splice(index, 0, style.minHeight ?? likeHeight);

      const { minHeight: _, ...cellStyle } = style;
      for (const item of this.arrange(
        cells,
        (column) => !covered.has(column),
      )) {
        model.cells.push({
          row: index,
          column: item.column,
          rowSpan: 1,
          colSpan: item.colSpan,
          content: item.cell,
          style: { ...withoutEdges(styleAt(item.column)), ...cellStyle },
        });
      }
    });
  }

  /**
   * Remove a row of this table. For example:
   * ```js
   * table.removeRow(2)
   * ```
   *
   * The rows below move up, so this table is erased and drawn again: see
   * [[PDFTable]] for what that changes. The cells of this table are replaced
   * by new ones: get them again with `getCell`. A cell that covers more rows
   * than the one that is removed gets one row shorter.
   *
   * @param index The index of the row, from the top.
   * @throws [[TableEditError]] if this table cannot be drawn again.
   */
  removeRow(index: number): void {
    const rowCount = this.getRowCount();
    if (!Number.isInteger(index) || index < 0 || index >= rowCount) {
      throw new InvalidTableError(`there is no row ${index}`);
    }
    if (rowCount === 1) {
      throw new TableEditError('its only row cannot be removed; use remove()');
    }
    this.rebuild((model) => {
      model.cells = model.cells.filter(
        (cell) => !(cell.row === index && cell.rowSpan === 1),
      );
      for (const cell of model.cells) {
        if (cell.row > index) cell.row -= 1;
        else if (cell.row + cell.rowSpan > index) cell.rowSpan -= 1;
      }
      model.rowHeights.splice(index, 1);
    });
  }

  /**
   * Change the widths of the columns of this table. For example:
   * ```js
   * const [first, ...others] = table.getColumnWidths()
   * table.setColumnWidths([first + 40, ...others])
   * ```
   *
   * The table keeps its left edge, and its text is wrapped again, so this
   * table is erased and drawn again: see [[PDFTable]] for what that changes.
   * The cells of this table are replaced by new ones: get them again with
   * `getCell`.
   *
   * @param widths The width of every column, from left to right.
   * @throws [[TableEditError]] if this table cannot be drawn again, or other
   *         content is in the way of the larger table.
   */
  setColumnWidths(widths: number[]): void {
    const valid =
      Array.isArray(widths) &&
      widths.length === this.getColumnCount() &&
      widths.every((width) => typeof width === 'number' && width > 0);
    if (!valid) {
      throw new InvalidTableError(
        `it needs a width above 0 for each of its ${this.getColumnCount()} columns`,
      );
    }
    this.rebuild((model) => {
      model.columnWidths = widths.slice();
    });
  }

  /**
   * Remove this table from its page: its text, its rules, the backgrounds of
   * its cells and the images in them. What is around the table stays where
   * it is. For example:
   * ```js
   * const bounds = table.getBounds()
   * table.remove()
   * page.drawTable(rows, { x: bounds.x, y: bounds.y + bounds.height })
   * ```
   *
   * @throws [[TableEditError]] if a part of this table is painted by a form
   *         XObject, which other pages may share.
   */
  remove(): void {
    this.assertPresent();
    const { runs, shapes } = this.ownContent(true);
    removeContent(this.page, runs, shapes);
    this.removed = true;
    this.cells = [];
    this.reindex();
  }

  // -------------------------------------------------------------------------
  // What follows is used by the cells of the table.
  // -------------------------------------------------------------------------

  /**
   * The content of the page, seen so that this table is upright.
   * @ignore
   */
  content(): PageContent {
    return turnContent(readPageContent(this.page), this.turns);
  }

  /** @ignore */
  runsOf(cell: PDFTableCell, content: PageContent): TextRun[] {
    this.assertOwns(cell);
    return this.lookup(content).runs.get(cell) ?? [];
  }

  /**
   * Draw what was laid out where this table is upright.
   * @ignore
   */
  paint(placed: PlacedCell, more?: () => void): void {
    const matrix = this.turns === 0 ? undefined : turnMatrix(this.turns);
    withMatrix(this.page, matrix, () => {
      paintContent(this.page, placed.texts, placed.images, matrix);
      more?.();
    });
  }

  /**
   * How the text of a cell is aligned, judged from the cells of its column:
   * one cell alone does not tell left-aligned text from centered text.
   * @ignore
   */
  alignmentOf(cell: PDFTableCell): TextAlignment {
    const content = this.content();
    const index = this.lookup(content);
    const key = `${cell.column} ${cell.colSpan}`;
    let gaps = index.gaps.get(key);
    if (!gaps) {
      gaps = [];
      for (const other of this.cells) {
        if (other.column !== cell.column || other.colSpan !== cell.colSpan) {
          continue;
        }
        const gap = sideGaps(other.box(), other.runs(content));
        if (gap) gaps.push(gap);
      }
      index.gaps.set(key, gaps);
    }
    const own = sideGaps(cell.box(), cell.runs(content));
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
  boxOf(cell: PDFTableCell): Bounds {
    this.assertOwns(cell);
    const { xs, ys } = this;
    const y = ys[cell.row + cell.rowSpan];
    return {
      x: xs[cell.column],
      y,
      width: xs[cell.column + cell.colSpan] - xs[cell.column],
      height: ys[cell.row] - y,
    };
  }

  /**
   * A rectangle of the upright table, where it is on the page.
   * @ignore
   */
  toPage(box: Bounds): Bounds {
    if (this.turns === 0) return box;
    const matrix = turnMatrix(this.turns);
    const [x1, y1] = applyMatrix(matrix, box.x, box.y);
    const [x2, y2] = applyMatrix(matrix, box.x + box.width, box.y + box.height);
    return {
      x: Math.min(x1, x2),
      y: Math.min(y1, y2),
      width: Math.abs(x2 - x1),
      height: Math.abs(y2 - y1),
    };
  }

  // -------------------------------------------------------------------------

  private box(): Bounds {
    const { xs, ys } = this;
    const y = ys[ys.length - 1];
    return {
      x: xs[0],
      y,
      width: xs[xs.length - 1] - xs[0],
      height: ys[0] - y,
    };
  }

  private assertOwns(cell: PDFTableCell): void {
    if (this.owners[cell.row]?.[cell.column] !== cell) {
      throw new TableEditError(
        this.removed
          ? 'it was removed from its page'
          : 'this cell was replaced when its table was drawn again; get it from the table again',
      );
    }
  }

  private assertPresent(): void {
    if (this.removed) throw new TableEditError('it was removed from its page');
  }

  private isOnPage(box: Bounds): boolean {
    const mediaBox = this.page.getMediaBox();
    const onPage = this.toPage(box);
    // An upright table has always only been kept from running off the bottom.
    if (this.turns === 0) return onPage.y >= mediaBox.y;
    return (
      onPage.x >= mediaBox.x &&
      onPage.y >= mediaBox.y &&
      onPage.x + onPage.width <= mediaBox.x + mediaBox.width &&
      onPage.y + onPage.height <= mediaBox.y + mediaBox.height
    );
  }

  private reindex(): void {
    this.owners = Array.from({ length: this.getRowCount() }, () => []);
    for (const cell of this.cells) {
      for (let r = cell.row; r < cell.row + cell.rowSpan; r++) {
        for (let c = cell.column; c < cell.column + cell.colSpan; c++) {
          this.owners[r][c] = cell;
        }
      }
    }
    this.index = undefined;
  }

  /** Sort the text of the page into the cells of this table, once. */
  private lookup(content: PageContent) {
    if (this.index?.content === content) return this.index;

    const runs = new Map<PDFTableCell, TextRun[]>();
    const { xs, ys, owners } = this;
    const rowCount = this.getRowCount();
    const columnCount = this.getColumnCount();
    // Text may start a little left of its cell, or sit on its bottom rule.
    const lefts = xs.map((x) => x - 1);
    const bottoms = ys
      .slice()
      .reverse()
      .map((y) => y - 0.5);
    for (const run of content.runs) {
      if (run.y >= ys[0]) continue;
      const column = bandOf(lefts, run.x);
      const band = bandOf(bottoms, run.y);
      if (column < 0 || column >= columnCount || band < 0) continue;
      const cell = owners[rowCount - 1 - band]?.[column];
      if (!cell) continue;
      const list = runs.get(cell);
      if (list) list.push(run);
      else runs.set(cell, [run]);
    }

    this.index = { content, runs, gaps: new Map() };
    return this.index;
  }

  /** Put the cells of a new row in the columns that are free. */
  private arrange(cells: TableCell[], isFree: (column: number) => boolean) {
    const columnCount = this.getColumnCount();
    const planned: { column: number; colSpan: number; cell: TableCell }[] = [];
    let column = 0;
    const skip = () => {
      while (column < columnCount && !isFree(column)) column++;
    };
    const take = (cell: TableCell, wanted: number) => {
      const start = column;
      column += 1;
      while (
        column < columnCount &&
        isFree(column) &&
        (wanted === -1 || column - start < wanted)
      ) {
        column++;
      }
      planned.push({ column: start, colSpan: column - start, cell });
    };
    for (const cell of cells) {
      skip();
      if (column >= columnCount) {
        throw new InvalidTableError(`it only has ${columnCount} columns`);
      }
      take(cell, columnSpanOf(cell));
    }
    // What is left is one empty cell per stretch of free columns.
    for (skip(); column < columnCount; skip()) take(null, -1);
    return planned;
  }

  /** The text and the shapes that this table is made of. */
  private ownContent(withImages: boolean) {
    const content = this.content();
    const box = this.box();
    const left = box.x - TOLERANCE;
    const right = box.x + box.width + TOLERANCE;
    const bottom = box.y - TOLERANCE;
    const top = box.y + box.height + TOLERANCE;

    const runs = content.runs.filter(
      (run) => run.x >= left && run.x < right && run.y >= bottom && run.y < top,
    );
    const inside = content.shapes.filter(
      (shape) =>
        shape.x1 >= left &&
        shape.x2 <= right &&
        shape.y1 >= bottom &&
        shape.y2 <= top,
    );
    const images = inside.filter((shape) => shape.kind === 'image');
    const shapes = inside.filter(
      (shape) => withImages || shape.kind !== 'image',
    );
    // A path that also paints something else cannot be taken away.
    const own = new Set(inside);
    const stray = content.rules.some((rule) => {
      const [x1, x2] = rule.horizontal
        ? [rule.from, rule.to]
        : [rule.position, rule.position];
      const [y1, y2] = rule.horizontal
        ? [rule.position, rule.position]
        : [rule.from, rule.to];
      const within = x1 >= left && x2 <= right && y1 >= bottom && y2 <= top;
      return within && !own.has(content.shapes[rule.shape]);
    });
    if (stray) {
      throw new TableEditError(
        'its rules are painted together with content that is not part of it',
      );
    }
    const shared =
      runs.some((run) => run.operation === -1) ||
      shapes.some((shape) => shape.first === -1);
    if (shared) {
      throw new TableEditError(
        'a part of it is painted by a form XObject, which cannot be changed',
      );
    }
    return { content, runs, shapes, images };
  }

  /** Erase this table and draw it again, after `change` is applied to it. */
  private rebuild(change: (model: TableModel) => void): void {
    this.assertPresent();
    if (this.turns !== 0) {
      throw new TableEditError(
        'a table that is turned on its page cannot be drawn again',
      );
    }
    const { page } = this;
    const { content, runs, shapes, images } = this.ownContent(false);
    if (images.length > 0) {
      throw new TableEditError(
        'it has images in it, which cannot be drawn again',
      );
    }

    const font = this.font ?? page.getFont()[0];
    const fills = shapes.filter((shape) => shape.kind === 'fill');
    const model: TableModel = {
      columnWidths: this.getColumnWidths(),
      rowHeights: this.getRowHeights(),
      cells: this.cells.map((cell) => {
        const cellRuns = cell.runs(content);
        const style = { ...cell.styleLike(cellRuns, false, font) };
        const background = backgroundOf(cell.box(), fills);
        if (background) style.backgroundColor = background;
        return {
          row: cell.row,
          column: cell.column,
          rowSpan: cell.rowSpan,
          colSpan: cell.colSpan,
          content: cell.textIn(content),
          style,
        };
      }),
    };
    change(model);

    const rowCount = model.rowHeights.length;
    const columnCount = model.columnWidths.length;
    const framed =
      this.hasTop &&
      this.closed &&
      this.verticals[0] &&
      this.verticals[columnCount];
    const rows: TableRowOptions[] = model.rowHeights.map((minHeight) => ({
      cells: [],
      minHeight,
    }));
    for (const cell of model.cells.sort(
      (a, b) => a.row - b.row || a.column - b.column,
    )) {
      // A new cell may come with a style of its own.
      const options: TableCellOptions = {
        ...cell.style,
        ...toCellOptions(cell.content),
        rowSpan: cell.rowSpan,
        colSpan: cell.colSpan,
      };
      if (!framed) {
        // A table that is open on a side stays open on that side.
        const border: BorderSides = {};
        if (cell.row === 0) border.top = this.hasTop;
        if (cell.row + cell.rowSpan === rowCount) border.bottom = this.closed;
        if (cell.column === 0) border.left = this.verticals[0];
        if (cell.column + cell.colSpan === columnCount) {
          border.right = this.verticals[columnCount];
        }
        options.border = border;
      }
      rows[cell.row].cells.push(options);
    }

    const before = this.box();
    const position = { x: before.x, y: before.y + before.height };
    const options: PDFPageDrawTableOptions = {
      font,
      columns: model.columnWidths.map((width) => ({ width })),
      headerRows: 0,
      pageBreaks: false,
      bottomMargin: 0,
      rightMargin: 0,
      borderWidth: this.borderWidth,
      borderColor: this.borderColor,
      borders: {
        outer: framed,
        horizontal: true,
        vertical: this.verticals.slice(1, -1).some(Boolean),
      },
    };
    const plan = planTable(page, rows, options, position);

    // The table may only grow into room that is free.
    const width = plan.columnWidths.reduce((a, b) => a + b, 0);
    const height = plan.rowHeights.reduce((a, b) => a + b, 0);
    const lower = Math.min(before.y, position.y - height);
    const below = {
      ...before,
      y: lower,
      height: before.y - lower,
      width: Math.max(width, before.width),
    };
    const beside = {
      x: before.x + before.width,
      y: lower,
      width: width - before.width,
      height: position.y - lower,
    };
    if (isOccupied(content, below, true) || isOccupied(content, beside, true)) {
      throw new TableEditError(
        'other content is in the way of the table once it is drawn again',
      );
    }

    removeContent(page, runs, shapes);
    paintTable(page, plan, options);

    this.xs = edges(position.x, plan.columnWidths, 1);
    this.ys = edges(position.y, plan.rowHeights, -1);
    this.cells = model.cells.map((cell) => {
      const drawn = new PDFTableCell(this, cell);
      drawn.remember(plainText(cell.content), cell.style);
      return drawn;
    });
    this.reindex();
  }
}

interface TableModel {
  columnWidths: number[];
  rowHeights: number[];
  cells: ModelCell[];
}

const edges = (start: number, sizes: number[], direction: 1 | -1) => {
  const positions = [start];
  for (const size of sizes) {
    positions.push(positions[positions.length - 1] + size * direction);
  }
  return positions;
};

/** A style without what belongs to the cell it was taken from. */
const withoutEdges = (style: TableCellStyle): TableCellStyle => {
  const { border: _, ...rest } = style;
  return rest;
};

/** The index of the last edge that is not above `value`, or `-1`. */
const bandOf = (ascending: number[], value: number): number => {
  let low = 0;
  let high = ascending.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ascending[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
};

/** The color of the box that was last filled behind a cell. */
const backgroundOf = (box: Bounds, fills: Shape[]): Color | undefined => {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  let color: Color | undefined;
  for (const fill of fills) {
    // Thin boxes are rules.
    if (fill.x2 - fill.x1 <= 3 || fill.y2 - fill.y1 <= 3) continue;
    if (x > fill.x1 && x < fill.x2 && y > fill.y1 && y < fill.y2) {
      color = fill.color;
    }
  }
  return color;
};

const textOf = (all: TextRun[]): string => {
  // Text that is not painted is only read when there is nothing else.
  const painted = all.filter((run) => !run.invisible && run.text !== '');
  const runs = painted.length > 0 ? painted : all;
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

/** The runs that say how the text of a cell looks. */
const visibleOf = (runs: TextRun[]): TextRun[] => {
  const withText = runs.filter((run) => run.text.trim() !== '');
  const painted = withText.filter((run) => !run.invisible);
  return painted.length > 0 ? painted : withText;
};

/** Make new text look like the text it replaces, or the text above it. */
const inferStyle = (
  font: PDFFont,
  bounds: Bounds,
  runs: TextRun[],
  alignment: TextAlignment,
  keepBottom: boolean,
): TableCellStyle => {
  const visible = visibleOf(runs);
  if (visible.length === 0) return {};

  const first = visible.reduce((a, b) => (b.y > a.y ? b : a));
  const size = Math.round(first.size * 100) / 100;

  const { left, right } = sideGaps(bounds, visible)!;
  // Centered text does not need the room beside it to stay empty.
  const side =
    alignment === TextAlignment.Center
      ? Math.min(left, right, 2)
      : alignment === TextAlignment.Right
        ? right
        : left;
  const padding = Math.max(0, side);

  // Put the first baseline where the old one was: that depends on the font
  // the new text is drawn with.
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

const isOccupied = (
  { runs, rules, shapes }: PageContent,
  area: Bounds,
  byImages = false,
): boolean => {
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
    ) ||
    (byImages &&
      shapes.some(
        (shape) =>
          shape.kind === 'image' &&
          overlaps(shape.x1, shape.y1, shape.x2, shape.y2),
      ))
  );
};

/** The room left and right of the text of a cell. */
const sideGaps = (bounds: Bounds, runs: TextRun[]) => {
  const visible = visibleOf(runs);
  if (visible.length === 0) return undefined;
  return {
    left: Math.min(...visible.map((run) => run.x)) - bounds.x,
    right:
      bounds.x +
      bounds.width -
      Math.max(...visible.map((run) => run.x + run.width)),
  };
};
