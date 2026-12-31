import {
  InvalidTableError,
  PDFContentStream,
  PDFDocument,
  PDFPage,
  PDFRawStream,
  StandardFonts,
  TableEditError,
  concatTransformationMatrix,
  popGraphicsState,
  pushGraphicsState,
  TableOverflowError,
  TableRow,
  TextAlignment,
  rgb,
} from '../../../src/index';
import fs from 'fs';
import {
  forgetPageContent,
  readPageContent,
} from '../../../src/api/table/content';
import { GlyphWidths } from '../../../src/api/table/fontMetrics';

const ROWS: TableRow[] = [
  ['Product', 'Qty', 'Price'],
  ['Gloves', 2, '14.00'],
  [{ content: 'Boots', rowSpan: 2 }, 1, '87.00'],
  [3, '9.50'],
  [{ content: 'Total', colSpan: 2 }, '115.00'],
];
const OPTIONS = {
  x: 50,
  y: 700,
  columns: [
    { width: 120 },
    { width: 60, alignment: TextAlignment.Center },
    { width: 60, alignment: TextAlignment.Right },
  ],
};

/** A document that was saved and loaded, as the ones to edit usually are. */
const reload = async (pdfDoc: PDFDocument) =>
  PDFDocument.load(await pdfDoc.save());

const setup = async (draw: (page: PDFPage, pdfDoc: PDFDocument) => unknown) => {
  const created = await PDFDocument.create();
  await draw(created.addPage([600, 800]), created);
  const pdfDoc = await reload(created);
  return { pdfDoc, page: pdfDoc.getPage(0) };
};

const textRuns = async (page: PDFPage) => {
  await page.doc.flush();
  return page
    .extractContents()
    .flatMap((asset) =>
      asset.kind === 'text' ? [{ ...asset, text: asset.getText().trim() }] : [],
    );
};

/** What was drawn on a page since its document was loaded. */
const drawnOn = (page: PDFPage) => {
  const { Contents } = page.node.normalizedEntries();
  let drawn = '';
  for (let idx = 0, len = Contents!.size(); idx < len; idx++) {
    const stream = Contents!.lookup(idx);
    if (stream instanceof PDFContentStream) {
      drawn += stream.getContentsString();
    }
  }
  return drawn;
};

describe('PDFPage.getTables()', () => {
  it('reads a table back, with the cells that span rows or columns', async () => {
    const { page } = await setup((p) => p.drawTable(ROWS, OPTIONS));

    const tables = page.getTables();
    expect(tables).toHaveLength(1);
    const [table] = tables;
    expect(table.page).toBe(page);
    expect(table.getRowCount()).toBe(5);
    expect(table.getColumnCount()).toBe(3);
    expect(table.getText()).toEqual([
      ['Product', 'Qty', 'Price'],
      ['Gloves', '2', '14.00'],
      ['Boots', '1', '87.00'],
      ['', '3', '9.50'],
      ['Total', '', '115.00'],
    ]);

    const [w0, w1, w2] = table.getColumnWidths();
    expect([w0, w1, w2].map(Math.round)).toEqual([120, 60, 60]);
    const bounds = table.getBounds();
    expect(bounds.x).toBeCloseTo(50);
    expect(bounds.y + bounds.height).toBeCloseTo(700);
    expect(bounds.width).toBeCloseTo(240);

    expect(table.getCells()).toHaveLength(13);
    const boots = table.getCell(3, 0);
    expect(boots).toBe(table.getCell(2, 0));
    expect([boots.row, boots.rowSpan, boots.colSpan]).toEqual([2, 2, 1]);
    expect(boots.getBounds().height).toBeCloseTo(
      table.getRowHeights()[2] + table.getRowHeights()[3],
    );
    const total = table.getCell(4, 1);
    expect([total.column, total.colSpan]).toEqual([0, 2]);
    expect(total.getBounds().width).toBeCloseTo(180);
    expect(() => table.getCell(5, 0)).toThrow(/no cell at row 5/);
  });

  it('finds tables whose cells are drawn one rectangle at a time', async () => {
    const { page } = await setup((p) => {
      for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 2; column++) {
          const [x, y] = [100 + column * 80, 600 - row * 20];
          p.drawRectangle({
            x,
            y,
            width: 80,
            height: 20,
            borderWidth: 0.5,
            borderColor: rgb(0, 0, 0),
          });
          p.drawText(`r${row}c${column}`, { x: x + 3, y: y + 6, size: 9 });
        }
      }
      // Not tables: a lone box, and a lone line.
      p.drawRectangle({
        x: 300,
        y: 300,
        width: 50,
        height: 50,
        borderWidth: 1,
      });
      p.drawLine({ start: { x: 20, y: 100 }, end: { x: 500, y: 100 } });
    });

    const tables = page.getTables();
    expect(tables).toHaveLength(1);
    expect(tables[0].getText()).toEqual([
      ['r0c0', 'r0c1'],
      ['r1c0', 'r1c1'],
      ['r2c0', 'r2c1'],
    ]);
    expect(tables[0].getCells().every((c) => c.rowSpan === 1)).toBe(true);
  });

  it('finds tables ruled with thin filled boxes and no outer border', async () => {
    const { page } = await setup((p) => {
      const fill = { color: rgb(0, 0, 0) };
      p.drawRectangle({ x: 100, y: 599.5, width: 200, height: 1, ...fill });
      p.drawRectangle({ x: 199.5, y: 560, width: 1, height: 80, ...fill });
      p.drawText('a', { x: 110, y: 615, size: 10 });
      p.drawText('b', { x: 210, y: 615, size: 10 });
      p.drawText('c', { x: 110, y: 575, size: 10 });
      p.drawText('d', { x: 210, y: 575, size: 10 });
      // A background is not a rule.
      p.drawRectangle({ x: 100, y: 600, width: 200, height: 40, opacity: 0.1 });
    });
    const [table] = page.getTables();
    expect(table.getText()).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(table.getColumnWidths().map(Math.round)).toEqual([100, 100]);
    expect(table.getRowHeights().map(Math.round)).toEqual([40, 40]);
  });

  it('guesses the columns of a table that only has horizontal rules', async () => {
    const { page } = await setup((p) =>
      p.drawTable(
        [
          ['Name', 'City', 'Age'],
          ['Alice', 'New York', 24],
          ['Bob', 'San Francisco', 30],
        ],
        { x: 50, y: 700, padding: 6, borders: { vertical: false } },
      ),
    );
    const [table] = page.getTables();
    expect(table.getText()).toEqual([
      ['Name', 'City', 'Age'],
      ['Alice', 'New York', '24'],
      ['Bob', 'San Francisco', '30'],
    ]);
  });
});

/** A two-cell table whose text is written by raw operators. */
const rawTable = async (text: (fontKey: string) => string) => {
  const created = await PDFDocument.create();
  const page = created.addPage([600, 800]);
  const font = created.embedStandardFont(StandardFonts.Helvetica);
  page.setFont(font);
  page.drawTable([['', '']], {
    x: 100,
    y: 620,
    columns: [{ width: 100 }, { width: 100 }],
    headerRows: 0,
    padding: 9,
  });
  const fontKey = String(page.getFont()[1]);
  await created.flush();
  const rules = created.context.lookup(
    page.node.normalizedEntries().Contents!.get(0),
  );
  const bytes = new TextEncoder().encode(
    `${(rules as any).getContentsString()}\n${text(fontKey)}\n`,
  );
  page.replaceContents(bytes);
  const pdfDoc = await reload(created);
  return { pdfDoc, page: pdfDoc.getPage(0), font };
};

describe('PDFTableCell', () => {
  it('replaces the text of a cell where the old text was', async () => {
    const { pdfDoc, page } = await setup((p) =>
      p.drawTable(ROWS, { ...OPTIONS, color: rgb(0, 0, 1), size: 9 }),
    );
    const before = await textRuns(page);
    const at = (text: string) => before.find((run) => run.text === text)!;

    const [table] = page.getTables();
    table.getCell(1, 0).setText('Mittens');
    table.getCell(1, 2).setText('1,115.00');
    table.getCell(1, 1).setText('12');
    expect(table.getCell(1, 0).getText()).toBe('Mittens');

    const reloaded = (await reload(pdfDoc)).getPage(0);
    expect(reloaded.getTables()[0].getText()[1]).toEqual([
      'Mittens',
      '12',
      '1,115.00',
    ]);

    const after = await textRuns(reloaded);
    const now = (text: string) => after.find((run) => run.text === text)!;
    const font = reloaded.doc.embedStandardFont(StandardFonts.Helvetica);
    const width = (text: string) => font.widthOfTextAtSize(text, 9);

    expect(after.map((run) => run.text)).not.toContain('Gloves');
    expect(after).toHaveLength(before.length);
    expect(now('Mittens').x).toBeCloseTo(at('Gloves').x);
    expect(now('Mittens').y).toBeCloseTo(at('Gloves').y);
    expect(now('Mittens').fontSize).toBe(9);
    // Right-aligned and centered text stays so.
    expect(now('1,115.00').x + width('1,115.00')).toBeCloseTo(
      at('14.00').x + width('14.00'),
    );
    expect(now('12').x + width('12') / 2).toBeCloseTo(
      at('2').x + width('2') / 2,
    );
    // Everything else is where it was.
    for (const text of ['Product', 'Boots', '87.00', 'Total', '115.00']) {
      expect(now(text).x).toBeCloseTo(at(text).x);
      expect(now(text).y).toBeCloseTo(at(text).y);
    }
  });

  it('keeps the color of the text it replaces, unless told otherwise', async () => {
    const { pdfDoc, page } = await setup((p) =>
      p.drawTable(ROWS, { ...OPTIONS, color: rgb(0, 0, 1) }),
    );
    const [table] = page.getTables();
    table.getCell(1, 0).setText('Mittens');
    expect(drawnOn(page)).toMatch(/0 0 1 rg\n\/\S+ 10 Tf[^]*Tj/);

    // Removing text rewrites the page: only the new text is drawn after it.
    table.getCell(2, 0).setText('Shoes', { color: rgb(1, 0, 0), size: 14 });
    expect(drawnOn(page)).toMatch(/1 0 0 rg\n\/\S+ 14 Tf[^]*Tj/);
    expect(drawnOn(page)).not.toMatch(/0 0 1 rg/);
    await pdfDoc.flush();
    expect(table.getText()[1][0]).toBe('Mittens');
    expect(table.getText()[2][0]).toBe('Shoes');
  });

  it('changes nothing when the new text does not fit', async () => {
    const { page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const [table] = page.getTables();
    const before = String(page.node.Contents());

    expect(() =>
      table.getCell(1, 1).setText('much too long to fit in a cell this narrow'),
    ).toThrow(TableOverflowError);
    expect(String(page.node.Contents())).toBe(before);
    expect(table.getCell(1, 1).getText()).toBe('2');
  });

  it('wraps new text inside the cell', async () => {
    const { pdfDoc, page } = await setup((p) =>
      p.drawTable([['short', 'x\nx\nx\nx']], { ...OPTIONS, headerRows: 0 }),
    );
    const cell = page.getTables()[0].getCell(0, 0);
    cell.setText('this text is wrapped onto two lines');
    await pdfDoc.flush();
    expect(cell.getText()).toBe('this text is wrapped onto\ntwo lines');
    const { x, width } = cell.getBounds();
    for (const run of await textRuns(page)) {
      if (!run.text.startsWith('t')) continue;
      const font = page.getFont()[0];
      expect(run.x).toBeGreaterThanOrEqual(x);
      expect(run.x + font.widthOfTextAtSize(run.text, 10)).toBeLessThan(
        x + width,
      );
    }
  });

  it('removes text without moving the text that follows it', async () => {
    // `right` is only placed by the width of `left`, which ends at 203.
    const helvetica = (await PDFDocument.create()).embedStandardFont(
      StandardFonts.Helvetica,
    );
    const start = 203 - helvetica.widthOfTextAtSize('left', 10);
    const { pdfDoc, page } = await rawTable(
      (key) =>
        `BT ${key} 10 Tf ${start} 605 Td (left) Tj (right) Tj 0 -12 Td (below) ' ET`,
    );
    const [table] = page.getTables();
    expect(table.getText()).toEqual([['left\nbelow', 'right']]);

    table.getCell(0, 0).clear();
    expect(table.getText()).toEqual([['', 'right']]);

    const reloaded = (await reload(pdfDoc)).getPage(0);
    const runs = await textRuns(reloaded);
    expect(runs.map((run) => run.text)).toEqual(['right']);
    const [again] = reloaded.getTables();
    expect(again.getText()).toEqual([['', 'right']]);
    again.getCell(0, 1).setText('new');
    await reloaded.doc.flush();
    const moved = (await textRuns(reloaded)).find((r) => r.text === 'new')!;
    expect(moved.x).toBeCloseTo(203);
    expect(moved.y).toBeCloseTo(605);
  });

  it('removes the old content streams from the document', async () => {
    const { pdfDoc, page } = await setup((p, doc) => {
      p.drawTable(ROWS, OPTIONS);
      doc.addPage([600, 800]).drawTable(ROWS, OPTIONS);
    });
    const streams = () =>
      pdfDoc.context
        .enumerateIndirectObjects()
        .filter(([, object]) => object instanceof PDFRawStream).length;
    const before = streams();

    page.getTables()[0].getCell(0, 0).clear();
    expect(streams()).toBe(before);
    expect(pdfDoc.getPage(1).getTables()[0].getText()[0][0]).toBe('Product');

    const reloaded = await reload(pdfDoc);
    expect(reloaded.getPage(0).getTables()[0].getText()[0][0]).toBe('');
    expect(reloaded.getPage(1).getTables()[0].getText()[0][0]).toBe('Product');
  });

  it('refuses to change text that a form XObject paints', async () => {
    const source = await PDFDocument.create();
    source.addPage([600, 800]).drawTable(ROWS, OPTIONS);
    const created = await PDFDocument.create();
    const [embedded] = await created.embedPdf(await source.save());
    created.addPage([600, 800]).drawPage(embedded);
    const pdfDoc = await reload(created);

    const [table] = pdfDoc.getPage(0).getTables();
    expect(table.getText()[1]).toEqual(['Gloves', '2', '14.00']);
    expect(() => table.getCell(1, 0).setText('Mittens')).toThrow(
      TableEditError,
    );
    expect(() => table.getCell(1, 0).clear()).toThrow(/form XObject/);
    expect(table.getText()[1]).toEqual(['Gloves', '2', '14.00']);
  });
});

describe('PDFTable.appendRow()', () => {
  it('adds a row that looks like the last one', async () => {
    const { pdfDoc, page } = await setup((p) =>
      p.drawTable(ROWS.slice(0, 2), OPTIONS),
    );
    const [table] = page.getTables();
    const bounds = table.getBounds();
    const [, rowHeight] = table.getRowHeights();

    const cells = table.appendRow(['Boots', 1, '87.00']);
    expect(cells).toHaveLength(3);
    expect(table.getRowCount()).toBe(3);
    expect(table.getText()[2]).toEqual(['Boots', '1', '87.00']);
    expect(table.getBounds().y).toBeCloseTo(bounds.y - rowHeight);
    table.appendRow([{ content: 'Total', colSpan: 2 }, '101.00']);

    const reloaded = (await reload(pdfDoc)).getPage(0);
    const [again] = reloaded.getTables();
    expect(again.getText()).toEqual([
      ['Product', 'Qty', 'Price'],
      ['Gloves', '2', '14.00'],
      ['Boots', '1', '87.00'],
      ['Total', '', '101.00'],
    ]);
    expect(again.getCell(3, 1).colSpan).toBe(2);
    expect(again.getRowHeights()[2]).toBeCloseTo(rowHeight);
    expect(again.getColumnWidths().map(Math.round)).toEqual([120, 60, 60]);

    const runs = await textRuns(reloaded);
    const at = (text: string) => runs.find((run) => run.text === text)!;
    const font = reloaded.getFont()[0];
    const right = (text: string) =>
      at(text).x + font.widthOfTextAtSize(text, 10);
    expect(at('Boots').x).toBeCloseTo(at('Gloves').x);
    expect(at('Gloves').y - at('Boots').y).toBeCloseTo(rowHeight);
    expect(right('87.00')).toBeCloseTo(right('14.00'));
    expect(right('101.00')).toBeCloseTo(right('14.00'));
  });

  it('grows the row to fit its content', async () => {
    const { page } = await setup((p) => p.drawTable(ROWS.slice(0, 2), OPTIONS));
    const [table] = page.getTables();
    const [, rowHeight] = table.getRowHeights();
    const lineHeight = page.getFont()[0].heightAtSize(10) * 1.2;
    table.appendRow(['a text that needs more than a single line to fit', 1]);
    expect(table.getRowHeights()[2]).toBeCloseTo(rowHeight + lineHeight);
    table.appendRow(['x'], { minHeight: 60 });
    expect(table.getRowHeights()[3]).toBeCloseTo(60);
    expect(table.getText()[3]).toEqual(['x', '', '']);
  });

  it('refuses to draw over other content or off the page', async () => {
    const { page } = await setup((p) => {
      p.drawTable(ROWS.slice(0, 2), OPTIONS);
      p.drawText('in the way', { x: 60, y: 650, size: 10 });
      p.drawTable(ROWS.slice(0, 2), { ...OPTIONS, y: 45, bottomMargin: 0 });
      p.drawTable(ROWS.slice(0, 2), { ...OPTIONS, x: 320, y: 700 });
    });
    const [blocked, free, low] = page.getTables();
    expect(low.getBounds().y).toBeLessThan(10);
    expect(free.getBounds().x).toBeCloseTo(320);
    const before = String(page.node.Contents());

    expect(() => blocked.appendRow(['a'])).toThrow(
      /other content is in the way/,
    );
    expect(() => low.appendRow(['a'])).toThrow(/no room left on the page/);
    expect(() => free.appendRow(['a', 'b', 'c', 'd'])).toThrow(
      /only has 3 columns/,
    );
    expect(String(page.node.Contents())).toBe(before);
    expect(blocked.getRowCount()).toBe(2);

    free.appendRow(['a']);
    expect(free.getRowCount()).toBe(3);
  });

  it('ignores shapes with very many segments', async () => {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([600, 800]);
    const operators = ['0 0 m'];
    for (let idx = 0; idx < 200000; idx++) {
      operators.push(`${idx % 300} ${(idx * 7) % 300} l`);
    }
    operators.push('f');
    page.replaceContents(new TextEncoder().encode(operators.join('\n')));
    expect(page.getTables()).toHaveLength(0);
  });

  it('keeps the baseline when the new text has another font', async () => {
    const { pdfDoc, page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const courier = await pdfDoc.embedFont(StandardFonts.Courier);
    const before = (await textRuns(page)).find((run) => run.text === 'Gloves')!;

    page.getTables()[0].getCell(1, 0).setText('Mittens', { font: courier });
    const after = (await textRuns(page)).find((run) => run.text === 'Mittens')!;
    expect(after.y).toBeCloseTo(before.y, 2);
    expect(after.x).toBeCloseTo(before.x, 2);
  });

  it('reads colors that are set in a named color space', async () => {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([600, 800]);
    page.drawTable(
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      { x: 50, y: 700 },
    );
    await pdfDoc.flush();

    // The same table, with its text colored the way most producers do it.
    const { bytes } = readPageContent(page);
    const content = new TextDecoder('latin1')
      .decode(bytes)
      .replace(/0 0 0 rg(?=[^]*?Tj)/g, '/DeviceRGB cs 1 0 0 sc');
    expect(content).toContain('/DeviceRGB cs 1 0 0 sc');
    page.replaceContents(Uint8Array.from(content, (c) => c.charCodeAt(0)));

    const cell = page.getTables()[0].getCell(1, 1);
    expect(cell.getText()).toBe('d');
    cell.setText('e');
    await pdfDoc.flush();
    const run = readPageContent(page).runs.find((r) => r.text === 'e')!;
    expect(run.color).toEqual(rgb(1, 0, 0));
  });

  it('inserts a row and draws the table again', async () => {
    const { pdfDoc, page } = await setup((p) => {
      p.drawText('Above', { x: 50, y: 750 });
      p.drawTable(ROWS, OPTIONS);
      p.drawText('Below', { x: 50, y: 300 });
    });
    const [table] = page.getTables();
    const before = table.getBounds();
    table.insertRow(2, ['Scarf', 5, '12.00']);

    expect(table.getRowCount()).toBe(6);
    expect(table.getText()[2]).toEqual(['Scarf', '5', '12.00']);
    // It keeps its place and its columns, and grows downwards.
    const after = table.getBounds();
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y + after.height).toBeCloseTo(before.y + before.height);
    expect(after.height).toBeGreaterThan(before.height);
    expect(table.getColumnWidths()).toEqual([120, 60, 60]);

    const again = (await reload(pdfDoc)).getPage(0);
    const [found] = again.getTables();
    expect(found.getText()).toEqual([
      ['Product', 'Qty', 'Price'],
      ['Gloves', '2', '14.00'],
      ['Scarf', '5', '12.00'],
      ['Boots', '1', '87.00'],
      ['', '3', '9.50'],
      ['Total', '', '115.00'],
    ]);
    expect(found.getCell(3, 0).rowSpan).toBe(2);
    expect(found.getCell(5, 0).colSpan).toBe(2);
    // What is around the table is still there.
    const texts = (await textRuns(again)).map((run) => run.text);
    expect(texts).toContain('Above');
    expect(texts).toContain('Below');
    // The new cells are aligned like the ones above them.
    const { runs } = readPageContent(again);
    const right = (text: string) => {
      const run = runs.find((r) => r.text === text)!;
      return run.x + run.width;
    };
    expect(right('12.00')).toBeCloseTo(right('14.00'), 0);
  });

  it('makes a cell that covers rows longer when a row is inserted in it', async () => {
    const { page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const [table] = page.getTables();
    table.insertRow(3, [7, '1.00']);
    expect(table.getCell(2, 0).rowSpan).toBe(3);
    expect(table.getText()[3]).toEqual(['', '7', '1.00']);
  });

  it('removes a row and draws the table again', async () => {
    const { pdfDoc, page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const [table] = page.getTables();
    const before = table.getBounds();
    table.removeRow(1);
    expect(table.getRowCount()).toBe(4);
    expect(table.getBounds().height).toBeLessThan(before.height);
    // A cell that covers the removed row gets shorter, and keeps its text.
    table.removeRow(1);
    expect(table.getCell(1, 0).rowSpan).toBe(1);

    const [found] = (await reload(pdfDoc)).getPage(0).getTables();
    expect(found.getText()).toEqual([
      ['Product', 'Qty', 'Price'],
      ['Boots', '3', '9.50'],
      ['Total', '', '115.00'],
    ]);
    expect(() => table.removeRow(7)).toThrow(InvalidTableError);
  });

  it('changes the widths of the columns', async () => {
    const { pdfDoc, page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const [table] = page.getTables();
    table.setColumnWidths([200, 50, 80]);
    expect(table.getColumnWidths()).toEqual([200, 50, 80]);
    expect(() => table.setColumnWidths([200, 50])).toThrow(InvalidTableError);

    const [found] = (await reload(pdfDoc)).getPage(0).getTables();
    const widths = found.getColumnWidths();
    expect(widths[0]).toBeCloseTo(200, 0);
    expect(widths[2]).toBeCloseTo(80, 0);
    expect(found.getText()[1]).toEqual(['Gloves', '2', '14.00']);
  });

  it('keeps the backgrounds of cells when the table is drawn again', async () => {
    const { pdfDoc, page } = await setup((p) =>
      p.drawTable(ROWS, {
        ...OPTIONS,
        headerStyle: { backgroundColor: rgb(0.8, 0.9, 1) },
      }),
    );
    page.getTables()[0].removeRow(1);
    const again = (await reload(pdfDoc)).getPage(0);
    const fills = readPageContent(again).shapes.filter(
      (shape) => shape.kind === 'fill' && shape.y2 - shape.y1 > 3,
    );
    expect(fills).toHaveLength(3);
    expect(fills[0].color).toEqual(rgb(0.8, 0.9, 1));
  });

  it('replaces the cells of a table that is drawn again', async () => {
    const { page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const [table] = page.getTables();
    const cell = table.getCell(1, 0);
    table.removeRow(4);
    expect(() => cell.getText()).toThrow(TableEditError);
    expect(table.getCell(1, 0).getText()).toBe('Gloves');
    table.getCell(1, 0).setText('Mittens');
    expect(table.getCell(1, 0).getText()).toBe('Mittens');
  });

  it('does not draw a table again over other content', async () => {
    const { page } = await setup((p) => {
      const drawn = p.drawTable(ROWS, OPTIONS);
      p.drawText('Right below', { x: 50, y: drawn.y - 12 });
    });
    const [table] = page.getTables();
    const before = drawnOn(page);
    expect(() => table.insertRow(1, ['a', 'b', 'c'])).toThrow(TableEditError);
    expect(() => table.setColumnWidths([120, 60, 300])).not.toThrow();
    expect(drawnOn(page)).not.toBe(before);
    expect(table.getRowCount()).toBe(5);
  });

  it('does not draw a table with images again', async () => {
    const { page } = await setup((p, doc) => {
      const jpg = fs.readFileSync(
        'assets/images/cat_riding_unicorn_resized.jpg',
      );
      return doc.embedJpg(new Uint8Array(jpg)).then((image) => {
        p.drawTable(
          [
            ['a', { image, width: 30 }],
            ['c', 'd'],
          ],
          { x: 50, y: 700 },
        );
      });
    });
    const [table] = page.getTables();
    expect(() => table.removeRow(1)).toThrow(TableEditError);
  });

  it('removes a table and leaves what is around it', async () => {
    const { pdfDoc, page } = await setup((p) => {
      p.drawText('Above', { x: 50, y: 750 });
      p.drawTable(ROWS, {
        ...OPTIONS,
        headerStyle: { backgroundColor: rgb(0.8, 0.9, 1) },
      });
      p.drawText('Below', { x: 50, y: 300 });
      p.drawLine({ start: { x: 50, y: 280 }, end: { x: 300, y: 280 } });
    });
    const [table] = page.getTables();
    table.remove();
    expect(page.getTables()).toHaveLength(0);
    expect(() => table.appendRow(['a'])).toThrow(TableEditError);

    const again = (await reload(pdfDoc)).getPage(0);
    expect((await textRuns(again)).map((run) => run.text)).toEqual([
      'Above',
      'Below',
    ]);
    const { shapes } = readPageContent(again);
    expect(shapes).toHaveLength(1);
    expect(shapes[0].kind).toBe('stroke');
  });

  it('reads and edits a table that is turned on its page', async () => {
    const { pdfDoc, page } = await setup((p) => {
      p.drawText('Upright text', { x: 50, y: 750 });
      p.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(0, 1, -1, 0, 450, 50),
      );
      p.drawTable(
        [
          ['Name', 'Value'],
          ['alpha', '1'],
          ['beta', '2'],
        ],
        {
          x: 0,
          y: 300,
          width: 200,
          columns: [{}, { alignment: TextAlignment.Right }],
        },
      );
      p.pushOperators(popGraphicsState());
    });
    const [table] = page.getTables();
    expect(table.getRotation()).toBe(90);
    expect(table.getText()).toEqual([
      ['Name', 'Value'],
      ['alpha', '1'],
      ['beta', '2'],
    ]);
    // On the page, the table is taller than it is wide.
    const bounds = table.getBounds();
    expect(bounds.height).toBeCloseTo(200);
    expect(bounds.width).toBeLessThan(100);
    expect(bounds.x).toBeCloseTo(150);
    expect(bounds.y).toBeCloseTo(50);

    table.getCell(1, 1).setText('100');
    table.appendRow(['gamma', '3']);
    expect(() => table.removeRow(1)).toThrow(TableEditError);

    const [found] = (await reload(pdfDoc)).getPage(0).getTables();
    expect(found.getRotation()).toBe(90);
    expect(found.getText()).toEqual([
      ['Name', 'Value'],
      ['alpha', '100'],
      ['beta', '2'],
      ['gamma', '3'],
    ]);
  });

  it('reads text that is not painted only when there is no other', async () => {
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([600, 800]);
    page.drawTable(
      [
        ['a', 'b'],
        ['c', ''],
      ],
      { x: 50, y: 700, width: 200 },
    );
    await pdfDoc.flush();
    const [table] = page.getTables();
    const [, [first, second]] = [0, 1].map((row) =>
      [0, 1].map((column) => table.getCell(row, column).getBounds()),
    );
    const { bytes } = readPageContent(page);
    const fontName = /\/(\S+) \d+ Tf/.exec(
      new TextDecoder('latin1').decode(bytes),
    )![1];
    const hidden = (x: number, y: number, text: string) =>
      `BT 3 Tr /${fontName} 10 Tf ${x} ${y} Td (${text}) Tj 0 Tr ET\n`;
    const extra =
      hidden(first.x + 4, first.y + 6, 'ghost') +
      hidden(second.x + 4, second.y + 6, 'scanned');
    page.replaceContents(
      Uint8Array.from([...bytes, ...new TextEncoder().encode(extra)]),
    );

    const [found] = page.getTables();
    expect(found.getCell(1, 0).getText()).toBe('c');
    expect(found.getCell(1, 1).getText()).toBe('scanned');
  });

  it('goes on reading a page from where it stopped, with the same result', async () => {
    const { page } = await setup((p) => {
      p.drawTable(ROWS, OPTIONS);
      p.drawText('Below', { x: 50, y: 300 });
    });
    const [table] = page.getTables();
    const plain = (content: ReturnType<typeof readPageContent>) =>
      JSON.stringify({
        bytes: Array.from(content.bytes),
        operations: content.operations.map(({ name, start, end }) => [
          name,
          start,
          end,
        ]),
        runs: content.runs,
        rules: content.rules,
        shapes: content.shapes,
      });
    const check = () => {
      const incremental = plain(readPageContent(page));
      forgetPageContent(page);
      expect(incremental).toBe(plain(readPageContent(page)));
    };

    table.getCell(1, 0).setText('Mittens');
    check();
    table.getCell(4, 2).clear();
    page.drawText('More', { x: 300, y: 300 });
    check();
    table.appendRow(['Hat', 1, '5.00']);
    page.drawLine({ start: { x: 50, y: 100 }, end: { x: 300, y: 100 } });
    check();
    table.removeRow(2);
    check();
    table.remove();
    check();
  });

  it('reads the widths of Type 3 fonts in their own units', async () => {
    const { context } = await PDFDocument.create();
    const font = context.obj({
      Type: 'Font',
      Subtype: 'Type3',
      FontMatrix: [0.01, 0, 0, 0.01, 0, 0],
      FirstChar: 65,
      Widths: [50, 70],
    });
    const widths = GlyphWidths.forFontDict(font);
    // Half of the font size, like a width of 500 in any other font.
    expect(widths.widthOfCode(65)).toBeCloseTo(500);
    expect(widths.widthOfCode(66)).toBeCloseTo(700);
  });

  it('inserts a row above the first one, looking like it', async () => {
    const { page } = await setup((p) => p.drawTable(ROWS, OPTIONS));
    const [table] = page.getTables();
    table.insertRow(0, ['First', 'x', '0.50']);
    expect(table.getText().slice(0, 2)).toEqual([
      ['First', 'x', '0.50'],
      ['Product', 'Qty', 'Price'],
    ]);

    await page.doc.flush();
    const { runs } = readPageContent(page);
    const right = (text: string) => {
      const run = runs.find((r) => r.text === text)!;
      return run.x + run.width;
    };
    expect(right('0.50')).toBeCloseTo(right('Price'), 0);
  });
});
