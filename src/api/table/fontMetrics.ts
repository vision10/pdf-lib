import { PDFArray, PDFDict, PDFName, PDFNumber } from '../../core';
import { Encodings, Font, FontNames } from '../../packages/standard-fonts';

const standardFontNames = new Set<string>(Object.values(FontNames));

const winAnsiGlyphNames = (() => {
  const names = new Map<number, string>();
  for (const codePoint of Encodings.WinAnsi.supportedCodePoints) {
    const { code, name } = Encodings.WinAnsi.encodeUnicodeCodePoint(codePoint);
    if (!names.has(code)) names.set(code, name);
  }
  return names;
})();

const numberOf = (dict: PDFDict, key: string): number | undefined => {
  const value = dict.lookup(PDFName.of(key));
  return value instanceof PDFNumber ? value.asNumber() : undefined;
};

/**
 * Advance widths of a font found in a document, in thousandths of the font
 * size. This is what is needed to know where text ends, and where the next
 * text shown without repositioning starts.
 */
export class GlyphWidths {
  static forFontDict = (font: PDFDict): GlyphWidths => {
    const widths = new Map<number, number>();

    if (font.lookup(PDFName.of('Subtype')) === PDFName.of('Type0')) {
      const descendants = font.lookup(PDFName.of('DescendantFonts'));
      const descendant =
        descendants instanceof PDFArray ? descendants.lookup(0) : undefined;
      if (!(descendant instanceof PDFDict)) return new GlyphWidths(2, widths);

      const w = descendant.lookup(PDFName.of('W'));
      if (w instanceof PDFArray) {
        // `c [w1 w2 ...]` or `first last w`
        for (let idx = 0; idx + 1 < w.size(); ) {
          const first = w.lookup(idx);
          const second = w.lookup(idx + 1);
          if (!(first instanceof PDFNumber)) break;
          if (second instanceof PDFArray) {
            for (let offset = 0; offset < second.size(); offset++) {
              const width = second.lookup(offset);
              if (width instanceof PDFNumber) {
                widths.set(first.asNumber() + offset, width.asNumber());
              }
            }
            idx += 2;
          } else {
            const width = w.lookup(idx + 2);
            if (!(second instanceof PDFNumber && width instanceof PDFNumber)) {
              break;
            }
            // A malformed range must not make us loop for ever.
            const last = Math.min(second.asNumber(), first.asNumber() + 65535);
            for (let code = first.asNumber(); code <= last; code++) {
              widths.set(code, width.asNumber());
            }
            idx += 3;
          }
        }
      }
      return new GlyphWidths(2, widths, numberOf(descendant, 'DW') ?? 1000);
    }

    // The widths of a Type 3 font are in its own units, not in thousandths.
    let scale = 1;
    if (font.lookup(PDFName.of('Subtype')) === PDFName.of('Type3')) {
      const matrix = font.lookup(PDFName.of('FontMatrix'));
      const first = matrix instanceof PDFArray ? matrix.lookup(0) : undefined;
      if (first instanceof PDFNumber) scale = Math.abs(first.asNumber()) * 1000;
    }

    const firstChar = numberOf(font, 'FirstChar') ?? 0;
    const declared = font.lookup(PDFName.of('Widths'));
    if (declared instanceof PDFArray) {
      for (let idx = 0; idx < declared.size(); idx++) {
        const width = declared.lookup(idx);
        if (width instanceof PDFNumber) {
          widths.set(firstChar + idx, width.asNumber() * scale);
        }
      }
    }

    const descriptor = font.lookup(PDFName.of('FontDescriptor'));
    let missingWidth =
      descriptor instanceof PDFDict
        ? numberOf(descriptor, 'MissingWidth')
        : undefined;

    // The standard 14 fonts may leave their widths out.
    const baseFont = font.lookup(PDFName.of('BaseFont'));
    const name = baseFont instanceof PDFName ? baseFont.decodeText() : '';
    if (widths.size === 0 && standardFontNames.has(name)) {
      const metrics = Font.load(name as FontNames);
      for (const [code, glyphName] of winAnsiGlyphNames) {
        const width = metrics.getWidthOfGlyph(glyphName);
        if (typeof width === 'number') widths.set(code, width);
      }
      // Symbol and ZapfDingbats have their own encodings: use an average.
      if (widths.size === 0) missingWidth = 600;
    }

    return new GlyphWidths(1, widths, missingWidth ?? (scale === 1 ? 500 : 0));
  };

  private constructor(
    /** Number of bytes of a character code. */
    readonly codeLength: 1 | 2,
    private readonly widths: Map<number, number>,
    private readonly defaultWidth = 1000,
  ) {}

  widthOfCode(code: number): number {
    return this.widths.get(code) ?? this.defaultWidth;
  }
}
