// Column widths of a note's table (link format §2.8). They live in the table's own "| --- | --- |"
// line, read as a ruler 100 characters long that stands for the width of the note: a column of 25
// dashes takes a quarter of it, and spaces before the last bar are the part the table leaves free.
// Any other total is ordinary markdown, and the columns fit their text.

const TOTAL = 100;
export const MIN_WIDTH = 6;

/** The columns' widths in percent of the note, or null when the line sets none. */
export function columnWidths(delimiter: string): number[] | null {
  const m = delimiter.trim().match(/^\|(.*)\|$/);
  if (!m) return null;
  const cells = m[1].split('|');
  const dashes = cells.map((c) => c.split('-').length - 1);
  const last = cells[cells.length - 1];
  const free = Math.max(0, last.length - last.trimEnd().length - 1);
  return dashes.every((d) => d >= 3) && dashes.reduce((a, b) => a + b, free) === TOTAL ? dashes : null;
}

/** Whole percentages of at least MIN_WIDTH that together fit the note, or null when there are too many columns. */
export function wholeWidths(widths: number[]): number[] | null {
  if (widths.length * MIN_WIDTH > TOTAL) return null;
  const out = widths.map((w) => Math.max(MIN_WIDTH, Math.round(w)));
  for (let over = out.reduce((a, b) => a + b, 0) - TOTAL; over > 0; over--) out[out.indexOf(Math.max(...out))]--;
  return out;
}

/** The alignment line's cells (":---", "---:") with these widths, or with none. */
export function delimiterCells(cells: string[], widths: number[] | null): string[] {
  const free = widths ? TOTAL - widths.reduce((a, b) => a + b, 0) : 0;
  return cells.map((c, i) => c.trim().replace(/-+/, '-'.repeat(widths ? widths[i] : 3)) + (widths && i === cells.length - 1 ? ' '.repeat(free) : ''));
}

/** Widths after a column is put in at `at`: from the free part if there is some, else half of the column beside it. */
export function insertWidth(widths: number[], at: number, beside: number): number[] | null {
  const out = [...widths];
  const free = TOTAL - out.reduce((a, b) => a + b, 0);
  let w = Math.min(15, free);
  if (w < 8) {
    w = Math.max(MIN_WIDTH, Math.floor(out[beside] / 2));
    out[beside] -= w;
  }
  out.splice(at, 0, w);
  return wholeWidths(out);
}

/**
 * Widths while the right edge of column `c` is dragged by `by`. The table grows or shrinks with it;
 * once it is as wide as the note, the columns to the right give way, the nearest first.
 */
export function dragWidths(widths: number[], c: number, by: number): number[] {
  const out = [...widths];
  out[c] = Math.max(MIN_WIDTH, out[c] + by);
  let over = out.reduce((a, b) => a + b, 0) - TOTAL;
  for (let i = c + 1; i < out.length && over > 0; i++) {
    const give = Math.min(over, Math.max(0, out[i] - MIN_WIDTH));
    out[i] -= give;
    over -= give;
  }
  if (over > 0) out[c] = Math.max(MIN_WIDTH, out[c] - over);
  return out;
}
