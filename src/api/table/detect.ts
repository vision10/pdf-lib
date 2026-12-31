import type { Color } from '../colors';
import { PageContent, Rule, TextRun, turnContent } from './content';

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
  /** Whether a rule closes the table above its first row. */
  hasTop: boolean;
  /**
   * Quarter turns, counter-clockwise, of the text of the table. Everything
   * else here is in the space of `turnContent`, where the table is upright.
   */
  turns: number;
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

/**
 * Find the tables of a page from its horizontal and vertical rules. A table
 * whose text is turned is found with the page turned the other way.
 */
export const detectTables = (content: PageContent): DetectedTable[] => {
  const directions = new Set([0]);
  for (const run of content.runs) directions.add(run.direction);

  const tables: DetectedTable[] = [];
  for (const turns of Array.from(directions).sort()) {
    const view = turnContent(content, turns);
    for (const table of detectUpright(view)) {
      if (directions.size === 1 || readsUpright(view, table, turns)) {
        tables.push({ ...table, turns });
      }
    }
  }
  return tables;
};

/** Whether most of the text of a table reads from left to right. */
const readsUpright = (
  { runs }: PageContent,
  { xs, ys }: DetectedTable,
  turns: number,
): boolean => {
  const counts = [0, 0, 0, 0];
  const [left, right] = [xs[0], xs[xs.length - 1]];
  const [top, bottom] = [ys[0], ys[ys.length - 1]];
  for (const run of runs) {
    const inside =
      run.x >= left - TOLERANCE &&
      run.x <= right &&
      run.y >= bottom - TOLERANCE &&
      run.y <= top;
    if (inside) counts[run.direction] += 1;
  }
  if (counts[0] < Math.max(...counts)) return false;
  // What reads the same either way belongs to the page as it is.
  return turns === 0 || counts[0] > counts[(4 - turns) % 4];
};

/** The first index whose value is not less than `target`. */
const lowerBound = (sorted: number[], target: number): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
};

const detectUpright = ({ rules, runs }: PageContent): DetectedTable[] => {
  const lines = [...mergeRules(rules, true), ...mergeRules(rules, false)];

  // Rules that cross or touch belong to the same table.
  const parent = lines.map((_, idx) => idx);
  const find = (idx: number): number => {
    let root = idx;
    while (parent[root] !== root) root = parent[root];
    while (parent[idx] !== root) [parent[idx], idx] = [root, parent[idx]];
    return root;
  };
  // Only the vertical rules between the ends of a horizontal one can cross it.
  const verticalIdx = lines
    .map((_, idx) => idx)
    .filter((idx) => !lines[idx].horizontal)
    .sort((a, b) => lines[a].position - lines[b].position);
  const verticalAt = verticalIdx.map((idx) => lines[idx].position);
  lines.forEach((h, i) => {
    if (!h.horizontal) return;
    const last = h.to + TOLERANCE;
    for (
      let k = lowerBound(verticalAt, h.from - TOLERANCE);
      k < verticalIdx.length && verticalAt[k] <= last;
      k++
    ) {
      const j = verticalIdx[k];
      const v = lines[j];
      const cross =
        h.position >= v.from - TOLERANCE && h.position <= v.to + TOLERANCE;
      if (cross) parent[find(i)] = find(j);
    }
  });

  const groups = new Map<number, Line[]>();
  lines.forEach((line, idx) => {
    const root = find(idx);
    const group = groups.get(root);
    if (group) group.push(line);
    else groups.set(root, [line]);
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
  tables.push(
    ...ruledTables(
      lonely.filter((line) => line.horizontal),
      runs,
    ),
  );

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
  // Not `Math.min(...starts)`: a page can have more rules than a call can
  // take arguments.
  const first = starts.reduce((a, b) => Math.min(a, b), Infinity);
  const last = ends.reduce((a, b) => Math.max(a, b), -Infinity);
  for (const end of [first, last]) {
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

  // The rules on each edge of the grid, so that none is looked for twice.
  const onEdges = (candidates: Line[], edges: number[]) =>
    edges.map((edge) =>
      candidates.filter((line) => Math.abs(line.position - edge) <= TOLERANCE),
    );
  const verticalsOn = onEdges(verticals, xs);
  const horizontalsOn = onEdges(horizontals, ys);
  const covers = (candidates: Line[], from: number, to: number) =>
    candidates.some(
      (line) =>
        Math.min(line.to, to) - Math.max(line.from, from) > (to - from) / 2,
    );
  const hasVertical = (row: number, edge: number) =>
    covers(verticalsOn[edge], ys[row + 1], ys[row]) ||
    (framedOnly && edge > 0 && edge < columnCount);
  const hasHorizontal = (edge: number, column: number) =>
    covers(horizontalsOn[edge], xs[column], xs[column + 1]);

  // Slots that no rule separates are one cell.
  const slot = (row: number, column: number) => row * columnCount + column;
  const parent = Array.from({ length: rowCount * columnCount }, (_, i) => i);
  const find = (idx: number): number => {
    let root = idx;
    while (parent[root] !== root) root = parent[root];
    while (parent[idx] !== root) [parent[idx], idx] = [root, parent[idx]];
    return root;
  };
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
    const slots = members.get(root);
    if (slots) slots.push(idx);
    else members.set(root, [idx]);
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
      covers(verticalsOn[edge], ys[rowCount], ys[rowCount - 1]),
    ),
    closed: covers(horizontalsOn[rowCount], xs[0], xs[columnCount]),
    hasTop: covers(horizontalsOn[0], xs[0], xs[columnCount]),
    turns: 0,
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

  // Rules that start and end at the same places are the rules of one table.
  const cluster = (items: Line[], key: (line: Line) => number): Line[][] => {
    const clusters: Line[][] = [];
    let start = -Infinity;
    for (const line of items.slice().sort((a, b) => key(a) - key(b))) {
      if (key(line) - start > TOLERANCE) {
        clusters.push([]);
        start = key(line);
      }
      clusters[clusters.length - 1].push(line);
    }
    return clusters;
  };
  const sameEnds = cluster(lines, (line) => line.from).flatMap((group) =>
    cluster(group, (line) => line.to),
  );

  for (const group of sameEnds) {
    // Two rules are more often a header and a footer than a table.
    if (group.length < 3) continue;
    const same = group.sort((a, b) => b.position - a.position);
    const [first] = same;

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
      hasTop: true,
      turns: 0,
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
