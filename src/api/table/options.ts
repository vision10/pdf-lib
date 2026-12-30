import type { Color } from '../colors';
import type PDFFont from '../PDFFont';
import type PDFImage from '../PDFImage';
import type PDFPage from '../PDFPage';
import type { TextAlignment } from '../text/alignment';

/** Vertical placement of the content of a table cell. */
export enum TableVerticalAlignment {
  Top = 0,
  Middle = 1,
  Bottom = 2,
}

export type TableCellPadding =
  | number
  | { top?: number; right?: number; bottom?: number; left?: number };

/**
 * Appearance of table cells. Styles cascade: the table's own style is
 * overridden by the column, then `alternateRowStyle`, then `headerStyle`,
 * then the row, then the cell.
 */
export interface TableCellStyle {
  /** Defaults to the page's current font. */
  font?: PDFFont;
  /** Font size. Defaults to `10`. */
  size?: number;
  /** Text color. Defaults to black. */
  color?: Color;
  /** Defaults to 1.2 times the height of the font. */
  lineHeight?: number;
  /** Horizontal alignment. Defaults to `TextAlignment.Left`. */
  alignment?: TextAlignment;
  /** Defaults to `TableVerticalAlignment.Top`. */
  verticalAlignment?: TableVerticalAlignment;
  /** Space between the cell's edges and its content. Defaults to `4`. */
  padding?: TableCellPadding;
  backgroundColor?: Color;
  /** Opacity of `backgroundColor`, between `0` and `1`. */
  backgroundOpacity?: number;
  /**
   * Wrap text that is wider than the cell. When `false`, each line is cut
   * with an ellipsis instead. Defaults to `true`.
   */
  wrap?: boolean;
}

/** Text with its own appearance. Set `link` to make it clickable. */
export interface TableTextContent {
  text: string;
  font?: PDFFont;
  size?: number;
  color?: Color;
  lineHeight?: number;
  alignment?: TextAlignment;
  /** A URL, or a page of the same document. */
  link?: string | PDFPage;
}

/** An image, scaled down (never up) to fit the width of its cell. */
export interface TableImageContent {
  image: PDFImage;
  width?: number;
  height?: number;
  alignment?: TextAlignment;
}

export type TableContent =
  | string
  | number
  | PDFImage
  | TableTextContent
  | TableImageContent;

export interface TableCellOptions extends TableCellStyle {
  /** Several items are stacked from top to bottom. */
  content?: TableContent | TableContent[] | null;
  /** Number of columns covered. `-1` covers all the remaining columns. */
  colSpan?: number;
  /** Number of rows covered. */
  rowSpan?: number;
}

export type TableCell =
  | TableContent
  | TableContent[]
  | TableCellOptions
  | null
  | undefined;

export interface TableRowOptions extends TableCellStyle {
  cells: TableCell[];
  minHeight?: number;
}

/**
 * Either the cells from left to right, `{ cells, ...style }`, or an object
 * whose keys are the `key`s of the table's `columns`.
 */
export type TableRow =
  | TableCell[]
  | TableRowOptions
  | { [columnKey: string]: TableCell };

export interface TableColumn extends TableCellStyle {
  /** Property holding this column's cells when rows are objects. */
  key?: string;
  /** When any column has a `header`, a header row is added to the table. */
  header?: TableCell;
  /** Fixed width. Columns without a width are sized from their content. */
  width?: number;
}

export interface PDFPageDrawTableOptions extends TableCellStyle {
  /** Left edge of the table. */
  x?: number;
  /** **Top** edge of the table: it grows downwards from here. */
  y?: number;
  /**
   * Total width. By default, the table is as wide as its content, up to
   * `rightMargin`.
   */
  width?: number;
  columns?: TableColumn[];

  /**
   * Number of rows, from the first one, that are headers. They are repeated on
   * every page. Defaults to `1`. A row built from `columns[].header` counts.
   */
  headerRows?: number;
  headerStyle?: TableCellStyle;
  /** Style of every second body row. */
  alternateRowStyle?: TableCellStyle;

  /** Which lines are drawn. They all default to `true`. */
  borders?: { outer?: boolean; horizontal?: boolean; vertical?: boolean };
  /** Defaults to `1`. */
  borderWidth?: number;
  /** Defaults to black. */
  borderColor?: Color;
  borderDashArray?: number[];
  /** Radius of the corners of the table. */
  borderRadius?: number;

  /** Text drawn above the table. */
  title?: string | TableTextContent;

  /**
   * Continue on new pages, inserted after this one, when the table is too tall.
   * When `false`, a table that is too tall throws. Defaults to `true`.
   */
  pageBreaks?: boolean;
  /** Free space above the table on new pages. Defaults to `50`. */
  topMargin?: number;
  /** Free space below the table. Defaults to `50`. */
  bottomMargin?: number;
  /** Free space right of a table without a `width`. Defaults to `50`. */
  rightMargin?: number;
  /** Text drawn below the table on every page but the last. */
  continuationText?: string | TableTextContent;
}

/** The part of a table that was drawn on one page. */
export interface DrawnTableFragment {
  page: PDFPage;
  x: number;
  /** Bottom edge. */
  y: number;
  width: number;
  height: number;
}

export interface DrawnTable {
  /** One per page. */
  fragments: DrawnTableFragment[];
  /** Page on which the table ends. */
  page: PDFPage;
  /** Bottom edge of the table on `page`. Continue drawing from here. */
  y: number;
  width: number;
  columnWidths: number[];
}
