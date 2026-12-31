import fs from 'fs';

import {
  InvalidTableError,
  PDFDocument,
  PDFName,
  PDFPage,
  PDFPageDrawTableOptions,
  StandardFonts,
  TableOverflowError,
  TableRow,
  TableVerticalAlignment,
  TextAlignment,
  rgb,
} from '../../../src/index';

const jpgBytes = new Uint8Array(
  fs.readFileSync('assets/images/cat_riding_unicorn_resized.jpg'),
);

const setup = async () => {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const page = pdfDoc.addPage([600, 800]);
  page.setFont(font);
  return { pdfDoc, font, page };
};

/** The text drawn on a page, by its content. */
const textsOf = async (page: PDFPage) => {
  await page.doc.flush();
  const texts: { [text: string]: { x: number; y: number } } = {};
  for (const asset of page.extractContents()) {
    if (asset.kind === 'text') texts[asset.getText().trim()] = asset;
  }
  return texts;
};

const linesOf = (page: PDFPage) =>
  page
    .extractContents()
    .filter((asset) => asset.kind === 'graphics')
    .filter((asset) => asset.width <= 1 || asset.height <= 1);

const contentsOf = (page: PDFPage) => {
  const contents = page.node.Contents();
  return contents ? String(contents) : '';
};

describe('PDFPage.drawTable()', () => {
  it('sizes columns to their content and rows to their text', async () => {
    const { page, font } = await setup();

    const table = page.drawTable(
      [
        ['Name', 'Qty'],
        ['Gloves', 2],
      ],
      { x: 50, y: 700, size: 10, padding: 4 },
    );

    const lineHeight = font.heightAtSize(10) * 1.2;
    expect(table.columnWidths[0]).toBeCloseTo(
      font.widthOfTextAtSize('Gloves', 10) + 8,
    );
    expect(table.columnWidths[1]).toBeCloseTo(
      font.widthOfTextAtSize('Qty', 10) + 8,
    );
    expect(table.fragments).toHaveLength(1);
    expect(table.page).toBe(page);
    expect(table.y).toBeCloseTo(700 - 2 * (lineHeight + 8));

    const texts = await textsOf(page);
    expect(texts.Name.x).toBeCloseTo(54);
    expect(texts.Qty.x).toBeCloseTo(50 + table.columnWidths[0] + 4);
    expect(texts.Gloves.y).toBeLessThan(texts.Name.y);
    // The whole glyph, descender included, is inside the padding.
    const ascent = font.heightAtSize(10, { descender: false });
    expect(texts.Name.y).toBeCloseTo(
      700 - 4 - (lineHeight - font.heightAtSize(10)) / 2 - ascent,
    );
  });

  it('gives the width that is asked for to the columns without one', async () => {
    const { page } = await setup();
    const table = page.drawTable([['a', 'b', 'c']], {
      x: 50,
      y: 700,
      width: 300,
      columns: [{ width: 100 }, {}, {}],
    });
    expect(table.width).toBeCloseTo(300);
    expect(table.columnWidths[0]).toBe(100);
    // What is left is shared equally, on top of what each column needs.
    expect(table.columnWidths[1] + table.columnWidths[2]).toBeCloseTo(200);
    const font = page.getFont()[0];
    expect(table.columnWidths[1] - table.columnWidths[2]).toBeCloseTo(
      font.widthOfTextAtSize('b', 10) - font.widthOfTextAtSize('c', 10),
    );
  });

  it('wraps text that is wider than its column', async () => {
    const { page, font } = await setup();
    const text = 'one two three four five six seven eight nine ten';
    const table = page.drawTable([[text]], { x: 50, y: 700, width: 100 });

    const lineHeight = font.heightAtSize(10) * 1.2;
    const lines = Math.round((700 - table.y - 8) / lineHeight);
    expect(lines).toBeGreaterThan(2);

    const texts = await textsOf(page);
    const drawn = Object.keys(texts);
    expect(drawn).toHaveLength(lines);
    expect(drawn.join(' ')).toBe(text);
    for (const line of drawn) {
      expect(font.widthOfTextAtSize(line, 10)).toBeLessThanOrEqual(92);
    }
  });

  it('breaks a word that is wider than its column', async () => {
    const { page, font } = await setup();
    page.drawTable([['Supercalifragilisticexpialidocious']], {
      x: 50,
      y: 700,
      columns: [{ width: 60 }],
    });
    const drawn = Object.keys(await textsOf(page));
    expect(drawn.length).toBeGreaterThan(1);
    expect(drawn.join('')).toBe('Supercalifragilisticexpialidocious');
    for (const line of drawn) {
      expect(font.widthOfTextAtSize(line, 10)).toBeLessThanOrEqual(52);
    }
  });

  it('cuts text with an ellipsis when wrapping is off', async () => {
    const { page, font } = await setup();
    const table = page.drawTable([['A very long text that cannot fit']], {
      x: 50,
      y: 700,
      columns: [{ width: 80, wrap: false }],
    });
    const [drawn] = Object.keys(await textsOf(page));
    expect(drawn.endsWith('\u2026')).toBe(true);
    expect(font.widthOfTextAtSize(drawn, 10)).toBeLessThanOrEqual(72);
    expect(table.y).toBeCloseTo(700 - font.heightAtSize(10) * 1.2 - 8);
  });

  it('aligns text in its cell', async () => {
    const { page, font } = await setup();
    page.drawTable(
      [
        [
          { content: 'right', alignment: TextAlignment.Right },
          { content: 'center', alignment: TextAlignment.Center },
          'tall\ntall\ntall',
        ],
        [
          {
            content: 'bottom',
            verticalAlignment: TableVerticalAlignment.Bottom,
          },
          {
            content: 'middle',
            verticalAlignment: TableVerticalAlignment.Middle,
          },
          'tall\ntall\ntall',
        ],
      ],
      { x: 0, y: 700, columns: [{ width: 100 }, { width: 100 }, {}] },
    );
    const texts = await textsOf(page);
    expect(texts.right.x).toBeCloseTo(96 - font.widthOfTextAtSize('right', 10));
    expect(texts.center.x).toBeCloseTo(
      150 - font.widthOfTextAtSize('center', 10) / 2,
    );

    const lineHeight = font.heightAtSize(10) * 1.2;
    expect(texts.right.y - texts.bottom.y).toBeCloseTo(
      3 * lineHeight + 8 + 2 * lineHeight,
    );
    expect(texts.right.y - texts.middle.y).toBeCloseTo(
      3 * lineHeight + 8 + lineHeight,
    );
  });

  it('builds rows from objects and headers from columns', async () => {
    const { page } = await setup();
    const table = page.drawTable(
      [{ name: 'Gloves', price: '14.00', ignored: 'x' }, { name: 'Boots' }],
      {
        x: 50,
        y: 700,
        columns: [
          { key: 'name', header: 'Product' },
          { key: 'price', header: 'Price' },
        ],
      },
    );
    const texts = await textsOf(page);
    expect(Object.keys(texts).sort()).toEqual(
      ['14.00', 'Boots', 'Gloves', 'Price', 'Product'].sort(),
    );
    expect(texts.Product.y).toBeGreaterThan(texts.Gloves.y);
    expect(texts.Price.x).toBeCloseTo(50 + table.columnWidths[0] + 4);
  });

  it('does not draw rules inside cells that span rows or columns', async () => {
    const { page } = await setup();
    const options = { x: 50, y: 700, columns: [{ width: 50 }, { width: 50 }] };

    page.drawTable(
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      options,
    );
    await page.doc.flush();
    // One rule between the rows and one between the columns.
    expect(linesOf(page)).toHaveLength(2);

    const spanned = page.doc.addPage([600, 800]);
    spanned.drawTable(
      [
        [{ content: 'a', colSpan: 2 }],
        [{ content: 'c', rowSpan: 2 }, 'd'],
        ['e'],
      ],
      options,
    );
    await page.doc.flush();
    const lines = linesOf(spanned);
    // Under the first row, between `d` and `e`, and between the columns.
    expect(lines).toHaveLength(3);
    const vertical = lines.find((line) => line.height > 1)!;
    const rowHeight = (700 - vertical.y - vertical.height) / 1;
    expect(vertical.height).toBeCloseTo(2 * rowHeight);
    const texts = await textsOf(spanned);
    expect(texts.e.x).toBeCloseTo(104);
  });

  it('makes a cell with colSpan -1 cover the rest of its row', async () => {
    const { page } = await setup();
    const table = page.drawTable(
      [
        ['a', 'b', 'c'],
        ['d', { content: 'rest', colSpan: -1, alignment: TextAlignment.Right }],
      ],
      { x: 0, y: 700, columns: [{ width: 50 }, { width: 50 }, { width: 50 }] },
    );
    const texts = await textsOf(page);
    const font = page.getFont()[0];
    expect(texts.rest.x).toBeCloseTo(146 - font.widthOfTextAtSize('rest', 10));
    expect(table.columnWidths).toEqual([50, 50, 50]);
  });

  it('continues on new pages and repeats the header rows', async () => {
    const { pdfDoc, page } = await setup();
    const after = pdfDoc.addPage([600, 800]);
    const rows: TableRow[] = [['Header']];
    for (let idx = 1; idx <= 100; idx++) rows.push([`Row ${idx}`]);

    const table = page.drawTable(rows, {
      x: 50,
      y: 700,
      continuationText: 'Continued',
    });

    expect(table.fragments.length).toBeGreaterThan(2);
    const pages = pdfDoc.getPages();
    expect(pages).toHaveLength(table.fragments.length + 1);
    // New pages come right after the page of the table.
    expect(pages[0]).toBe(page);
    expect(pages[pages.length - 1]).toBe(after);
    expect(table.page).toBe(pages[pages.length - 2]);
    expect(table.page.getSize()).toEqual({ width: 600, height: 800 });

    const seen: string[] = [];
    for (const [idx, fragment] of table.fragments.entries()) {
      expect(fragment.page).toBe(pages[idx]);
      expect(fragment.y).toBeGreaterThanOrEqual(50 - 1e-6);
      expect(fragment.y + fragment.height).toBeCloseTo(idx === 0 ? 700 : 750);

      const texts = await textsOf(fragment.page);
      expect(texts.Header).toBeDefined();
      const isLast = idx === table.fragments.length - 1;
      expect(texts.Continued === undefined).toBe(isLast);
      if (!isLast) expect(texts.Continued.y).toBeGreaterThan(50);
      seen.push(...Object.keys(texts).filter((t) => t.startsWith('Row')));
    }
    expect(seen).toEqual(rows.slice(1).map((row) => (row as string[])[0]));
  });

  it('keeps the rows that a cell spans on the same page', async () => {
    const { page } = await setup();
    const rows: TableRow[] = [];
    for (let idx = 0; idx < 60; idx += 2) {
      rows.push([{ content: `Group ${idx}`, rowSpan: 2 }, `Row ${idx}`]);
      rows.push([`Row ${idx + 1}`]);
    }
    const table = page.drawTable(rows, { x: 50, y: 300, headerRows: 0 });
    expect(table.fragments.length).toBeGreaterThan(1);
    for (const fragment of table.fragments) {
      const rowCount = Object.keys(await textsOf(fragment.page)).filter((t) =>
        t.startsWith('Row'),
      ).length;
      expect(rowCount % 2).toBe(0);
    }
  });

  it('starts on a new page when not even one row fits below `y`', async () => {
    const { pdfDoc, page } = await setup();
    const table = page.drawTable([['Header'], ['Row']], { x: 50, y: 60 });
    expect(table.fragments).toHaveLength(1);
    expect(table.page).toBe(pdfDoc.getPages()[1]);
    expect(contentsOf(page)).not.toContain('Tj');
  });

  it('draws nothing when the table cannot be drawn', async () => {
    const { pdfDoc, page } = await setup();
    const before = contentsOf(page);
    const draw = (rows: TableRow[], options: PDFPageDrawTableOptions = {}) =>
      page.drawTable(rows, { x: 50, y: 700, ...options });

    const tall = Array.from({ length: 100 }, (_, idx) => [`Row ${idx}`]);
    expect(() => draw(tall, { pageBreaks: false })).toThrow(TableOverflowError);
    expect(() => draw([[Array(80).fill('line').join('\n')]])).toThrow(
      TableOverflowError,
    );
    expect(() => draw([])).toThrow(InvalidTableError);
    expect(() =>
      draw(
        [['a', { content: 'b', rowSpan: 2 }], [{ content: 'c', colSpan: 2 }]],
        { headerRows: 0 },
      ),
    ).toThrow(/cells overlap at row 1, column 1/);
    expect(() => draw([[{ content: 'a', colSpan: 0 }]])).toThrow(
      InvalidTableError,
    );
    expect(() => draw([{ name: 'a' }])).toThrow(/`columns` have a `key`/);
    expect(() =>
      draw([['a', 'b']], { width: 50, columns: [{ width: 50 }, {}] }),
    ).toThrow(/no width left/);

    expect(contentsOf(page)).toBe(before);
    expect(pdfDoc.getPageCount()).toBe(1);
  });

  it('draws images and links in cells', async () => {
    const { pdfDoc, page } = await setup();
    const image = await pdfDoc.embedJpg(jpgBytes);
    const target = pdfDoc.addPage();

    const table = page.drawTable(
      [
        [
          { image, width: 40 },
          { text: 'site', link: 'https://example.com/a b' },
        ],
        [
          { image, height: 30 },
          { text: 'page', link: target },
        ],
      ],
      { x: 50, y: 700, columns: [{}, { width: 80 }], padding: 0 },
    );
    await pdfDoc.flush();

    const images = page.extractContents().filter((a) => a.kind === 'image');
    expect(images).toHaveLength(2);
    if (images[0].kind !== 'image') throw new Error('expected an image');
    expect(images[0].drawWidth).toBeCloseTo(40);
    expect(images[0].drawHeight).toBeCloseTo((40 * image.height) / image.width);
    expect(images[0].y).toBeCloseTo(700 - images[0].drawHeight);
    // The widest image sizes the column.
    const width = Math.max(40, (30 * image.width) / image.height);
    expect(table.columnWidths[0]).toBeCloseTo(width);

    const annots = page.node.Annots()!;
    expect(annots.size()).toBe(2);
    const [uri, dest] = [0, 1].map((idx) => String(annots.lookup(idx)));
    expect(uri).toContain('/URI (https://example.com/a%20b)');
    expect(dest).toContain(`/Dest [ ${target.ref} /Fit ]`);
    const rect = /\/Rect \[ ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) \]/.exec(uri)!;
    const font = page.getFont()[0];
    expect(Number(rect[1])).toBeCloseTo(50 + width);
    expect(Number(rect[3]) - Number(rect[1])).toBeCloseTo(
      font.widthOfTextAtSize('site', 10),
    );
    expect(Number(rect[4]) - Number(rect[2])).toBeCloseTo(
      font.heightAtSize(10),
    );
    expect(Number(rect[4])).toBeLessThanOrEqual(700);
  });

  it('applies styles from the table down to the cell', async () => {
    const { pdfDoc, page, font } = await setup();
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    page.drawTable(
      [
        ['head', 'head2'],
        ['one', { content: 'cell', size: 20 }],
        { cells: ['two', 'row'], size: 16 },
      ],
      {
        x: 50,
        y: 700,
        size: 8,
        columns: [{ size: 12 }, {}],
        headerStyle: { font: bold, backgroundColor: rgb(1, 0, 0) },
        alternateRowStyle: { backgroundColor: rgb(0, 1, 0) },
      },
    );
    await pdfDoc.flush();

    const sizes: { [text: string]: number } = {};
    const fonts: { [text: string]: string } = {};
    for (const asset of page.extractContents()) {
      if (asset.kind !== 'text') continue;
      sizes[asset.getText().trim()] = asset.fontSize;
      fonts[asset.getText().trim()] = asset.fontFamily;
    }
    expect(sizes).toEqual({
      head: 12,
      head2: 8,
      one: 12,
      cell: 20,
      two: 16,
      row: 16,
    });
    expect(fonts.head).toBe('Helvetica-Bold');
    expect(fonts.one).toBe('Helvetica');

    const fills = page
      .extractContents()
      .filter((a) => a.kind === 'graphics' && a.height > 1 && a.width > 1)
      .map((a) =>
        a.kind === 'graphics' ? /fill="([^"]+)"/.exec(a.getSvg())?.[1] : '',
      );
    expect(fills.filter((fill) => fill === '#ff0000')).toHaveLength(2);
    expect(fills.filter((fill) => fill === '#00ff00')).toHaveLength(2);

    // The font of the page is left as it was, and each font is used once.
    expect(page.getFont()[0]).toBe(font);
    const fontKeys = page.node.normalizedEntries().Font.keys();
    expect(fontKeys.length).toBeLessThanOrEqual(3);
    expect(fontKeys).toContainEqual(expect.any(PDFName));
  });

  it('draws the title above the table and the borders that are asked for', async () => {
    const { page } = await setup();
    const table = page.drawTable(
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
      {
        x: 50,
        y: 700,
        title: 'Title',
        borders: { outer: false, vertical: false },
      },
    );
    const texts = await textsOf(page);
    expect(texts.Title.y).toBeGreaterThan(texts.a.y);
    expect(table.fragments[0].y + table.fragments[0].height).toBeLessThan(700);
    const graphics = page
      .extractContents()
      .filter((asset) => asset.kind === 'graphics');
    expect(graphics).toHaveLength(1);
    expect(graphics[0].width).toBeCloseTo(table.width);
  });

  it('moves a table of a single row to a new page when it does not fit', async () => {
    const { pdfDoc, page } = await setup();
    const table = page.drawTable([['only', 'row']], { x: 50, y: 55 });
    expect(pdfDoc.getPageCount()).toBe(2);
    expect(table.page).toBe(pdfDoc.getPage(1));
  });

  it('rejects a number of header rows that is not a whole number', async () => {
    const { page } = await setup();
    const rows = [['a'], ['b'], ['c']];
    for (const headerRows of [-1, 1.5]) {
      expect(() => page.drawTable(rows, { x: 50, y: 700, headerRows })).toThrow(
        InvalidTableError,
      );
    }
  });

  it('does not embed a default font for every page it adds', async () => {
    const { pdfDoc, page } = await setup();
    const font = await pdfDoc.embedFont(StandardFonts.TimesRoman);
    const rows = Array.from({ length: 200 }, (_, idx) => [`row ${idx}`]);
    page.drawTable(rows, { x: 50, y: 700, font });
    expect(pdfDoc.getPageCount()).toBeGreaterThan(3);

    const saved = await pdfDoc.save({ useObjectStreams: false });
    const text = Buffer.from(saved).toString('latin1');
    expect(text.match(/\/BaseFont \/Helvetica\b/g) ?? []).toHaveLength(1);
  });

  it('starts at the top of an empty page when it has no y', async () => {
    const { page } = await setup();
    const table = page.drawTable([['a', 'b']], { x: 50, topMargin: 30 });
    const [fragment] = table.fragments;
    expect(fragment.page).toBe(page);
    expect(fragment.y + fragment.height).toBeCloseTo(800 - 30);
  });

  it('continues below what is on the page when it has no y', async () => {
    const { page } = await setup();
    page.drawText('Heading', { x: 50, y: 600, size: 20 });
    page.drawRectangle({ x: 50, y: 500, width: 80, height: 40 });
    // A background does not count as content to stay below.
    page.drawRectangle({ x: 0, y: 0, width: 600, height: 800 });

    const [fragment] = page.drawTable([['a', 'b']], { x: 50 }).fragments;
    expect(fragment.page).toBe(page);
    // Right below the lowest thing on the page, with nothing added.
    expect(fragment.y + fragment.height).toBeCloseTo(500);
  });

  it('starts where moveTo left off when it has no y', async () => {
    const { page } = await setup();
    page.moveTo(50, 321);
    const [fragment] = page.drawTable([['a', 'b']]).fragments;
    expect(fragment.x).toBe(50);
    expect(fragment.y + fragment.height).toBeCloseTo(321);
  });

  it('makes an empty page wider for a table that is given a width', async () => {
    const { pdfDoc, page } = await setup();
    const rows = Array.from({ length: 80 }, (_, idx) => [`row ${idx}`, 'x']);
    const table = page.drawTable(rows, {
      x: 50,
      columns: [{ width: 400 }, { width: 400 }],
      rightMargin: 40,
    });
    expect(page.getWidth()).toBeCloseTo(50 + 800 + 40);
    expect(table.fragments.length).toBeGreaterThan(1);
    // The pages it adds are as wide.
    expect(pdfDoc.getPage(1).getWidth()).toBeCloseTo(page.getWidth());
  });

  it('does not make a page with content wider', async () => {
    const { page } = await setup();
    page.drawText('Already here', { x: 50, y: 700 });
    const before = contentsOf(page);
    expect(() =>
      page.drawTable([['a', 'b']], { x: 50, y: 600, width: 900 }),
    ).toThrow(InvalidTableError);
    expect(page.getWidth()).toBe(600);
    expect(contentsOf(page)).toBe(before);
  });

  it('repeats the footer rows at the bottom of every page', async () => {
    const { pdfDoc, page } = await setup();
    const rows = Array.from({ length: 100 }, (_, idx) => ({
      id: `row ${idx}`,
    }));
    const table = page.drawTable(rows, {
      x: 50,
      y: 700,
      columns: [{ key: 'id', header: 'Head', footer: 'Foot' }],
    });
    expect(table.fragments.length).toBeGreaterThan(1);
    for (const fragment of table.fragments) {
      const texts = await textsOf(fragment.page);
      expect(texts.Head.y).toBeGreaterThan(texts.Foot.y);
      // The footer is the last row of the part on this page.
      expect(texts.Foot.y - fragment.y).toBeLessThan(15);
    }
    expect(pdfDoc.getPageCount()).toBe(table.fragments.length);
  });

  it('rejects a number of footer rows that is not a whole number', async () => {
    const { page } = await setup();
    expect(() =>
      page.drawTable([['a'], ['b']], { x: 50, y: 700, footerRows: -1 }),
    ).toThrow(InvalidTableError);
  });

  it('lets cells change the lines around them', async () => {
    const { pdfDoc } = await setup();
    const rows = [
      ['a', 'b'],
      ['c', 'd'],
    ];
    const plain = pdfDoc.addPage([600, 800]);
    plain.drawTable(rows, { x: 50, y: 700 });
    // One line between the rows, one between the columns.
    expect(linesOf(plain)).toHaveLength(2);

    // A cell without lines takes away its part of both.
    const without = pdfDoc.addPage([600, 800]);
    without.drawTable(
      [
        ['a', { content: 'b', border: false }],
        ['c', 'd'],
      ],
      {
        x: 50,
        y: 700,
      },
    );
    const inner = linesOf(without);
    // The outer lines are drawn one by one once a cell changes them.
    expect(contentsOf(without)).not.toBe(contentsOf(plain));
    expect(inner.length).toBeGreaterThan(2);

    const thick = pdfDoc.addPage([600, 800]);
    thick.drawTable(rows, {
      x: 50,
      y: 700,
      headerStyle: { border: { bottom: { width: 3, color: rgb(1, 0, 0) } } },
    });
    const drawn = String(thick.node.normalizedEntries().Contents);
    expect(drawn).toBeDefined();
    const graphics = thick
      .extractContents()
      .filter((asset) => asset.kind === 'graphics');
    expect(graphics.length).toBeGreaterThan(1);
    const { readPageContent } = await import('../../../src/api/table/content');
    const rules = readPageContent(thick).rules.filter(
      (rule) => rule.thickness === 3,
    );
    expect(rules).toHaveLength(1);
    expect(rules[0].horizontal).toBe(true);
    expect(rules[0].color).toEqual(rgb(1, 0, 0));
  });

  it('splits a row that is taller than a page', async () => {
    const { pdfDoc, page } = await setup();
    const long = Array.from({ length: 150 }, (_, idx) => `line ${idx}`).join(
      '\n',
    );
    const table = page.drawTable(
      [
        ['Head', 'Head'],
        [long, 'beside'],
        ['last', 'row'],
      ],
      {
        x: 50,
        y: 700,
        footerRows: 0,
      },
    );
    expect(table.fragments.length).toBeGreaterThan(2);

    const seen: string[] = [];
    for (let idx = 0; idx < pdfDoc.getPageCount(); idx++) {
      const texts = await textsOf(pdfDoc.getPage(idx));
      expect(texts.Head).toBeDefined();
      seen.push(
        ...Object.keys(texts).filter((text) => text.startsWith('line ')),
      );
    }
    // Every line is drawn once, in order.
    expect(seen).toEqual(
      Array.from({ length: 150 }, (_, idx) => `line ${idx}`),
    );
  });

  it('keeps rows whole unless splitRows is set', async () => {
    const paragraph = Array.from(
      { length: 20 },
      (_, idx) => `line ${idx}`,
    ).join('\n');
    const rows = [['Head'], ['first'], [paragraph], ['last']];

    const whole = await setup();
    const kept = whole.page.drawTable(rows, { x: 50, y: 200 });
    expect(Object.keys(await textsOf(whole.page))).not.toContain('line 0');
    expect(kept.fragments).toHaveLength(2);

    const split = await setup();
    split.page.drawTable(rows, { x: 50, y: 200, splitRows: true });
    expect(Object.keys(await textsOf(split.page))).toContain('line 0');
    expect(Object.keys(await textsOf(split.pdfDoc.getPage(1)))).toContain(
      'line 19',
    );
  });

  it('keeps the footer in place when a row is split after it was repeated', async () => {
    const { page } = await setup();
    const long = Array.from({ length: 200 }, (_, idx) => `line ${idx}`).join(
      '\n',
    );
    const table = page.drawTable([['Head'], ['short'], [long], ['Foot']], {
      x: 50,
      y: 700,
      footerRows: 1,
    });
    expect(table.fragments.length).toBeGreaterThan(2);
    for (const fragment of table.fragments) {
      const texts = await textsOf(fragment.page);
      expect(texts.Foot).toBeDefined();
      expect(texts.Foot.y - fragment.y).toBeLessThan(15);
    }
  });

  it('calls onPageAdded for every page it adds, before drawing on it', async () => {
    const { page } = await setup();
    const rows = Array.from({ length: 150 }, (_, idx) => [`row ${idx}`]);
    const added: PDFPage[] = [];
    const table = page.drawTable(rows, {
      x: 50,
      y: 700,
      onPageAdded: (newPage) => {
        expect(contentsOf(newPage)).not.toContain('Contents');
        added.push(newPage);
      },
    });
    expect(added).toHaveLength(table.fragments.length - 1);
    expect(added).toEqual(table.fragments.slice(1).map((f) => f.page));
  });

  it('draws pieces of text with their own appearance on one line', async () => {
    const { pdfDoc, page, font } = await setup();
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    page.drawTable(
      [[{ text: ['Total: ', { text: '115.00', font: bold }, ' EUR'] }]],
      { x: 50, y: 700, headerRows: 0 },
    );
    const texts = await textsOf(page);
    const total = texts['Total:'];
    const amount = texts['115.00'];
    const unit = texts.EUR;
    expect(amount.y).toBeCloseTo(total.y);
    expect(unit.y).toBeCloseTo(total.y);
    expect(amount.x).toBeCloseTo(
      total.x + font.widthOfTextAtSize('Total: ', 10),
    );
    // It starts with a space, right where the amount ends.
    expect(unit.x).toBeCloseTo(amount.x + bold.widthOfTextAtSize('115.00', 10));
  });

  it('wraps pieces of text together', async () => {
    const { pdfDoc, page } = await setup();
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    page.drawTable(
      [
        [
          {
            text: ['one two ', { text: 'three four', font: bold }, ' five six'],
          },
        ],
      ],
      { x: 50, y: 700, headerRows: 0, columns: [{ width: 60 }] },
    );
    const texts = await textsOf(page);
    const ys = new Set(Object.values(texts).map((text) => Math.round(text.y)));
    expect(ys.size).toBeGreaterThan(2);
    expect(Object.keys(texts).join(' ')).toContain('three');
  });
});
