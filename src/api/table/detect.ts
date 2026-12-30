import type { Color } from '../colors';
import type { PageContent, Rule, TextRun } from './content';

/** Rules this close are the same rule, or touch each other. */
const TOLERANCE = 2;
/** A column gap must be at least this wide when there are no vertical rules. */
const MIN_COLUMN_GAP = 4;

export interface DetectedCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
}

export interface DetectedTable {
  /** Column edges from left to right: one more than there are columns. */
  xs: number[];
  /** Row edges from top to bottom: one more than there are rows. */
  ys: number[];
  cells: DetectedCell[];
  /** `verticals[i]`: whether the last row has a rule on column edge `i`. */
  verticals: boolean[];
  /** Whether a rule closes the table below its last row. */
  closed: boolean;
  borderWidth: number;
  borderColor: Color;
}

interface Line {
  horizontal: boolean;
  position: number;
  from: number;
  to: number;
  rule: Rule;
}

/** Find the tables of a page from its horizontal and vertical rules. */
export const detectTables = ({ rules, runs }: PageContent): DetectedTable[] => {
  const lines = [...mergeRules(rules, true), ...mergeRules(rules, false)];

  // Rules that cross or touch belong to the same table.
  const parent = lines.map((_, idx) => idx);
  const find = (idx: number): number =>
    parent[idx] === idx ? idx : (parent[idx] = find(parent[idx]));
  lines.forEach((h, i) => {
    if (!h.horizontal) return;
    lines.forEach((v, j) => {
      if (v.horizontal) return;
      const cross =
        v.position >= h.from - TOLERANCE &&
        v.position <= h.to + TOLERANCE &&
        h.position >= v.from - TOLERANCE &&
        h.position <= v.to + TOLERANCE;
      if (cross) parent[find(i)] = find(j);
    });
  });

  const groups = new Map<number, Line[]>();
  lines.forEach((line, idx) => {
    const root = find(idx);
    groups.set(root, [...(groups.get(root) ?? []), line]);
  });

  const tables: DetectedTable[] = [];
  const lonely: Line[] = [];
  for (const group of groups.values()) {
    if (group.some((l) => l.horizontal) && group.some((l) => !l.horizontal)) {
      const table = gridTable(group, runs);
      if (table) tables.push(table);
    } else {
      lonely.push(...group);
    }
  }
  tables.push(...ruledTables(lonely, runs));

  return tables.sort((a, b) => b.ys[0] - a.ys[0] || a.xs[0] - b.xs[0]);
};

/** Join the pieces of a rule, like the borders of neighbouring cells. */
const mergeRules = (rules: Rule[], horizontal: boolean): Line[] => {
  const sorted = rules
    .filter((rule) => rule.horizontal === horizontal)
    .sort((a, b) => a.position - b.position || a.from - b.from);

  const merged: Line[] = [];
  let cluster: Rule[] = [];
  const flush = () => {
    if (cluster.length === 0) return;
    const position =
      cluster.reduce((total, rule) => total + rule.position, 0) /
      cluster.length;
    let last: Line | undefined;
    for (const rule of cluster.sort((a, b) => a.from - b.from)) {
      if (last && rule.from <= last.to + TOLERANCE) {
        last.to = Math.max(last.to, rule.to);
      } else {
        last = { horizontal, position, from: rule.from, to: rule.to, rule };
        merged.push(last);
      }
    }
    cluster = [];
  };
  for (const rule of sorted) {
    if (cluster.length > 0 && rule.position - cluster[0].position > TOLERANCE) {
      flush();
    }
    cluster.push(rule);
  }
  flush();
  return merged.filter((line) => line.to - line.from > TOLERANCE);
};

const distinct = (values: number[]): number[] => {
  const result: number[] = [];
  for (const value of values.slice().sort((a, b) => a - b)) {
    if (result.length === 0 || value - result[result.length - 1] > TOLERANCE) {
      result.push(value);
    }
  }
  return result;
};

/**
 * The edges of a grid along one axis: where its rules are, and where the
 * rules that cross them end, unless a rule is already there.
 */
const withEnds = (positions: number[], starts: number[], ends: number[]) => {
  const edges = distinct(positions);
  for (const end of [Math.min(...starts), Math.max(...ends)]) {
    if (edges.every((edge) => Math.abs(edge - end) > TOLERANCE)) {
      edges.push(end);
    }
  }
  return edges.sort((a, b) => a - b);
};

const borderOf = (lines: Line[]) => {
  // The style most rules share.
  const counts = new Map<string, { rule: Rule; count: number }>();
  for (const { rule } of lines) {
    const key = `${rule.thickness.toFixed(2)} ${JSON.stringify(rule.color)}`;
    const entry = counts.get(key) ?? { rule, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  const [{ rule }] = [...counts.values()].sort((a, b) => b.count - a.count);
  return { borderWidth: rule.thickness, borderColor: rule.color };
};

/** A table whose rows and columns are both separated by rules. */
const gridTable = (
  lines: Line[],
  runs: TextRun[],
): DetectedTable | undefined => {
  const horizontals = lines.filter((line) => line.horizontal);
  const verticals = lines.filter((line) => !line.horizontal);

  // The outer rules may be missing: the rules they would close stand in for
  // them. Only the outermost ends count, as rounded corners shorten rules.
  const xs = withEnds(
    verticals.map((line) => line.position),
    horizontals.map((line) => line.from),
    horizontals.map((line) => line.to),
  );
  const ys = withEnds(
    horizontals.map((line) => line.position),
    verticals.map((line) => line.from),
    verticals.map((line) => line.to),
  ).reverse();
  const framedOnly = xs.length === 2;
  if (framedOnly) {
    xs.splice(
      0,
      2,
      ...inferColumns(runs, xs[0], xs[1], ys[0], ys[ys.length - 1]),
    );
  }

  const columnCount = xs.length - 1;
  const rowCount = ys.length - 1;
  if (columnCount < 1 || rowCount < 1 || columnCount * rowCount < 2) {
    return undefined;
  }

  const covers = (
    candidates: Line[],
    position: number,
    from: number,
    to: number,
  ) =>
    candidates.some(
      (line) =>
        Math.abs(line.position - position) <= TOLERANCE &&
        Math.min(line.to, to) - Math.max(line.from, from) > (to - from) / 2,
    );
  const hasVertical = (row: number, edge: number) =>
    covers(verticals, xs[edge], ys[row + 1], ys[row]) ||
    (framedOnly && edge > 0 && edge < columnCount);
  const hasHorizontal = (edge: number, column: number) =>
    covers(horizontals, ys[edge], xs[column], xs[column + 1]);

  // Slots that no rule separates are one cell.
  const slot = (row: number, column: number) => row * columnCount + column;
  const parent = Array.from({ length: rowCount * columnCount }, (_, i) => i);
  const find = (idx: number): number =>
    parent[idx] === idx ? idx : (parent[idx] = find(parent[idx]));
  for (let row = 0; row < rowCount; row++) {
    for (let column = 0; column < columnCount; column++) {
      if (column > 0 && !hasVertical(row, column)) {
        parent[find(slot(row, column))] = find(slot(row, column - 1));
      }
      if (row > 0 && !hasHorizontal(row, column)) {
        parent[find(slot(row, column))] = find(slot(row - 1, column));
      }
    }
  }

  const members = new Map<number, number[]>();
  parent.forEach((_, idx) => {
    const root = find(idx);
    members.set(root, [...(members.get(root) ?? []), idx]);
  });
  const cells: DetectedCell[] = [];
  for (const slots of members.values()) {
    const rows = slots.map((idx) => Math.floor(idx / columnCount));
    const columns = slots.map((idx) => idx % columnCount);
    const cell = {
      row: Math.min(...rows),
      column: Math.min(...columns),
      rowSpan: Math.max(...rows) - Math.min(...rows) + 1,
      colSpan: Math.max(...columns) - Math.min(...columns) + 1,
    };
    if (cell.rowSpan * cell.colSpan === slots.length) {
      cells.push(cell);
    } else {
      // Not a rectangle: keep its slots apart rather than guess.
      slots.forEach((idx) =>
        cells.push({
          row: Math.floor(idx / columnCount),
          column: idx % columnCount,
          rowSpan: 1,
          colSpan: 1,
        }),
      );
    }
  }

  return {
    xs,
    ys,
    cells: cells.sort((a, b) => a.row - b.row || a.column - b.column),
    verticals: xs.map((_, edge) =>
      covers(verticals, xs[edge], ys[rowCount], ys[rowCount - 1]),
    ),
    closed: covers(horizontals, ys[rowCount], xs[0], xs[columnCount]),
    ...borderOf(lines),
  };
};

/**
 * Tables that only have horizontal rules. Their columns are where no row has
 * any text, which cannot be told with certainty: a row whose text runs across
 * the whole table hides every column.
 */
const ruledTables = (lines: Line[], runs: TextRun[]): DetectedTable[] => {
  const tables: DetectedTable[] = [];
  const rest = lines.slice().sort((a, b) => b.position - a.position);

  while (rest.length > 0) {
    const [first] = rest;
    const same = rest.filter(
      (line) =>
        Math.abs(line.from - first.from) <= TOLERANCE &&
        Math.abs(line.to - first.to) <= TOLERANCE,
    );
    same.forEach((line) => rest.splice(rest.indexOf(line), 1));
    // Two rules are more often a header and a footer than a table.
    if (same.length < 3) continue;

    const ys = same.map((line) => line.position);
    const xs = inferColumns(
      runs,
      first.from,
      first.to,
      ys[0],
      ys[ys.length - 1],
    );
    if (xs.length < 3) continue;

    const cells: DetectedCell[] = [];
    for (let row = 0; row < ys.length - 1; row++) {
      for (let column = 0; column < xs.length - 1; column++) {
        cells.push({ row, column, rowSpan: 1, colSpan: 1 });
      }
    }
    tables.push({
      xs,
      ys,
      cells,
      verticals: xs.map(() => false),
      closed: true,
      ...borderOf(same),
    });
  }
  return tables;
};

/**
 * Column edges of a table without vertical rules: a column starts wherever no
 * row has text for a while.
 */
const inferColumns = (
  runs: TextRun[],
  left: number,
  right: number,
  top: number,
  bottom: number,
): number[] => {
  const spans = runs
    .filter(
      (run) =>
        run.text.trim() !== '' &&
        run.y > bottom &&
        run.y < top &&
        run.x >= left - TOLERANCE &&
        run.x <= right,
    )
    .map((run) => [run.x, run.x + run.width])
    .sort((a, b) => a[0] - b[0]);

  const xs = [left];
  let end = spans.length > 0 ? spans[0][1] : left;
  for (const [from, to] of spans) {
    if (from - end >= MIN_COLUMN_GAP) xs.push((from + end) / 2);
    end = Math.max(end, to);
  }
  xs.push(right);
  return xs;
};
