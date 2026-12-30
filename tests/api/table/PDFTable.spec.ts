import {
  PDFContentStream,
  PDFDocument,
  PDFPage,
  PDFRawStream,
  StandardFonts,
  TableEditError,
  TableOverflowError,
  TableRow,
  TextAlignment,
  rgb,
} from '../../../src/index';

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

const setup = async (draw: (page: PDFPage, pdfDoc: PDFDocument) => void) => {
  const created = await PDFDocument.create();
  draw(created.addPage([600, 800]), created);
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
});
