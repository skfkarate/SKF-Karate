declare module 'fontkit' {
  type Glyph = { id: number; bbox: { minX: number; minY: number; maxX: number; maxY: number }; path: { toSVG(): string } }
  export type Font = {
    unitsPerEm: number; ascent: number; descent: number; postscriptName: string; version: string
    familyName?: string
    hasGlyphForCodePoint(code: number): boolean
    layout(text: string): { glyphs: Glyph[]; positions: { xAdvance: number; yAdvance: number; xOffset: number; yOffset: number }[] }
  }
  export function create(buffer: Buffer, postscriptName?: string): Font
}
