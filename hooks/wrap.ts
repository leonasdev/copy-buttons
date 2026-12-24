import { asPart, renderLines } from './render'
import type { Line } from './render'
import { drawn as drawnTable, WIDEST_SCROLLED } from './table'
import { clip, graphemes, widthOf, wrapAnsi } from './width'

// Where each row of a reply lands on the screen, so a code block's button
// can be drawn on it. Each rule below was taken from the terminal's drawing
// (`dev/check-rendering.ts` compares the two at a width that wraps nothing).

// A line wrapped at `columns` as the terminal wraps it: at spaces, a word
// wider than the row broken where the row ends (on a row of its own when that
// breaks it no more often), each row after the first without the one space
// it starts with, where more than spaces follows.
export function wrap(text: string, columns: number): string[] {
  if (columns <= 0) return [text]
  return wrapAnsi(text, columns, true).map((row, i) =>
    i > 0 && row.startsWith(' ') && widthOf(row.slice(1)) > 0 ? row.slice(1) : row,
  )
}

// A tab in a code line runs to the next multiple of eight columns, counted
// from where the code starts (past a quote's `▎ `), a wide character two.
const TAB_STOP = 8

function untab(text: string, from: number): string {
  let out = text.slice(0, from)
  let column = 0
  for (const grapheme of graphemes(text.slice(from))) {
    const width = grapheme === '\t' ? TAB_STOP - (column % TAB_STOP) : widthOf(grapheme)
    out += grapheme === '\t' ? ' '.repeat(width) : grapheme
    column += width
  }
  return out
}

// The row the terminal keeps under a block that scrolls sideways, blank but
// while the pointer is over the block, when the scrollbar is drawn on it.
const BAR: Line = { text: '', isBar: true }

// A code block's lines where the terminal scrolls wide blocks sideways: cut at
// the screen's edge, a row each, the scrollbar's row under them. It scrolls
// one with a line wider than the row, spaces at its end not counted, but
// wraps it when the first line to fill the row is wider than 200 columns.
function scrolled(lines: Line[], width: number): Line[] {
  const texts = lines.map(line => untab(line.text, 0).trimEnd())
  const widths = texts.map(widthOf)
  const first = widths.find(each => each >= width) ?? 0
  if (first > WIDEST_SCROLLED || widths.every(each => each <= width)) return lines
  return [...lines.map((line, i) => ({ ...line, text: clip(texts[i] ?? '', width), isScrolled: true as const })), BAR]
}

// The reply's lines, each table drawn as the terminal fits it to a screen
// `columns` wide, and, where it scrolls wide blocks (`canScroll`), each block
// too wide cut there. One in a quote wraps either way.
function fit(lines: readonly Line[], columns: number, canScroll: boolean): Line[] {
  const out: Line[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as Line
    if (line.grid !== undefined) {
      const { rows, isScrolled } = drawnTable(line.grid, columns, canScroll)
      out.push(...asPart(rows, 'table', isScrolled ? { isScrolled } : {}), ...(isScrolled ? [BAR] : []))
    } else if (canScroll && line.part === 'code' && line.isGone !== true && line.isQuote !== true) {
      let end = i + 1
      while (lines[end]?.part === 'code' && lines[end]?.isPartStart !== true) end++
      out.push(...scrolled(lines.slice(i, end), columns - 2))
      i = end - 1
    } else out.push(line)
  }
  return out
}

// The reply's rows on a screen `columns` wide, past its bullet's two columns,
// and its code blocks and tables in reading order, each by its first and
// last row (a block drawn as nothing ends a row before it starts). The rows
// are trusted only while their count is the engine's. A block that scrolls
// sideways is `isScrolled`, its rows as cut at rest.
export type Span = { kind: 'code' | 'table'; start: number; end: number; isScrolled?: true }
export type Layout = { rows: string[]; parts: Span[] }

// A quote's line wraps inside its bar, each row starting with the bar; any
// other line's wrapped rows start at its `hang`, blank before it.
const QUOTE_BAR = 2

// A list item on a screen `columns` wide has the room less fourteen for its
// indent and marker: its indent kept to the room less two, its marker's cell
// to what is left, two at least. A marker that no longer fits loses its
// space, then wraps in its cell, its rows past the first (`marker`) beside
// the item's, at column `at` in `cell` columns. Else its line is as drawn.
type Shaped = { line: Line; marker: string[]; at: number; cell: number }

function inRoom(line: Line, columns: number): Shaped {
  const asDrawn = { line, marker: [], at: 0, cell: 0 }
  if (line.item === undefined) return asDrawn
  const { indent, cell, marker } = line.item
  const room = columns - 14
  const before = Math.max(0, Math.min(indent, room - 2))
  const own = Math.max(2, Math.min(cell, room - before))
  if (before === indent && own === cell) return asDrawn
  const [first = '', ...rest] = marker === undefined ? [] : wrapAnsi(marker, own, true)
  const text = ' '.repeat(before) + first.padEnd(own) + line.text.slice(indent + cell)
  return { line: { ...line, text, hang: before + own + (line.hang ?? 0) - indent - cell }, marker: rest, at: before, cell: own }
}

export function layOut(markdown: string, columns: number, canScroll = false): Layout {
  const width = columns - 2
  const layout: Layout = { rows: [], parts: [] }
  const kinds: (Span['kind'] | undefined)[] = []
  for (const drawn of fit(renderLines(markdown), columns, canScroll)) {
    // A block drawn as nothing: a part of no rows, where it would start.
    if (drawn.isGone === true) {
      layout.parts.push({ kind: 'code', start: layout.rows.length, end: layout.rows.length - 1 })
      continue
    }
    const { line, marker, at, cell } =
      drawn.part === 'code' ? { line: { ...drawn, text: untab(drawn.text, drawn.codeAt ?? 0) }, marker: [], at: 0, cell: 0 } : inRoom(drawn, columns)
    const hang = line.isQuote === true ? QUOTE_BAR : line.isFlush === true ? 0 : (line.hang ?? 0)
    if (line.part !== undefined && line.isPartStart === true) {
      layout.parts.push({ kind: line.part, start: layout.rows.length, end: layout.rows.length, ...(line.isScrolled === true ? { isScrolled: true } : {}) })
    }
    const rows = wrap(line.text.slice(hang), width - hang).map(
      (row, i) => (i === 0 || line.isQuote === true ? line.text.slice(0, hang) : ' '.repeat(hang)) + row,
    )
    marker.forEach((mark, k) => {
      rows[k + 1] = ' '.repeat(at) + mark.padEnd(cell) + (rows[k + 1]?.slice(at + cell) ?? '')
    })
    for (const row of rows) {
      layout.rows.push(row)
      kinds.push(line.part)
    }
  }
  // A part ends at its last row of its kind before the next part starts; one
  // of no rows stays so.
  layout.parts.forEach((part, n) => {
    const next = layout.parts[n + 1]?.start ?? layout.rows.length
    while (part.end >= part.start && part.end + 1 < next && kinds[part.end + 1] === part.kind) part.end++
  })
  return layout
}
