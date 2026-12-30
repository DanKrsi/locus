// Markdown tables in notes always render as real tables (UI spec §4). A clicked cell is edited in
// place with a small editor of its own, and a toolbar adds or removes rows and columns; the
// markdown is never shown. Block replacements must come from a state field, not a view plugin,
// so this lives apart from the rest of the live preview.
import { EditorState, Prec, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { parseDestination } from '../../core/link';
import { extractLinks } from '../../core/mdlinks';
import { MIN_WIDTH, columnWidths, delimiterCells, dragWidths, insertWidth, wholeWidths } from '../../core/tablewidths';
import { iconSvg, pathIcon } from '../icons';
import { inlineEditorExtensions, linkAt, refBadges, refreshEffect, revealKeymap, type LinkInfo, type NoteEditorOptions, type RefStatus } from './editor';
import { blockBelow } from './format';
import { BOLD, CODE, ITALIC, STRIKE, inlineTokens, type Token } from './inline';

interface Cell {
  text: string;
  /** Document offset of the cell's first character (for an empty cell, where text would go). */
  from: number;
}

/** Splits a table row into cells, ignoring pipes inside code, link targets and link titles. */
export function splitRow(line: string, offset: number): Cell[] {
  const cells: Cell[] = [];
  let start = 0;
  let code = false;
  let dest = 0;
  let quote = false;
  const push = (end: number) => {
    const raw = line.slice(start, end);
    const text = raw.trim();
    const lead = text ? raw.length - raw.trimStart().length : Math.min(1, raw.length);
    cells.push({ text, from: offset + start + lead });
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`' && !dest) code = !code;
    else if (code) continue;
    else if (dest) {
      if (ch === '"') quote = !quote;
      else if (!quote && ch === '(') dest++;
      else if (!quote && ch === ')') dest--;
    } else if (ch === '(' && line[i - 1] === ']') dest = 1;
    else if (ch === '|') {
      if (i > 0) push(i);
      start = i + 1;
    }
  }
  if (line.slice(start).trim()) push(line.length);
  return cells;
}

function alignments(sep: string[]): ('left' | 'center' | 'right' | undefined)[] {
  return sep.map((text) => {
    const l = text.startsWith(':');
    const r = text.endsWith(':');
    return l && r ? 'center' : r ? 'right' : l ? 'left' : undefined;
  });
}

const TAGS: [number, string][] = [
  [BOLD, 'strong'],
  [ITALIC, 'em'],
  [STRIKE, 's'],
  [CODE, 'code'],
];

/** Adds a character (or a piece that stays whole) to drawn text, joining what is formatted the same. */
function appendToken(parent: HTMLElement, text: string, style: number) {
  // "\*" shows as "*": the backslash only keeps it from being markup.
  const shown = unescapePipes(style & CODE ? text : text.replace(/^\\(?=[^\w\s]$)/, ''));
  const last = parent.lastChild;
  // Only words are joined: before a link's label comes its icon, which can't hold any.
  if (last instanceof HTMLElement ? last.dataset.style === String(style) : last instanceof Text && !style) {
    let el: Node = last!;
    while (el.lastChild) el = el.lastChild;
    (el as Text).data += shown;
    return;
  }
  let el = parent;
  for (const [bit, tag] of TAGS)
    if (style & bit) {
      el = el.appendChild(document.createElement(tag));
      if (el.parentElement === parent) el.dataset.style = String(style);
    }
  el.append(shown);
}

/** Text with its formatting. In a table "\|" is a bar, in code too. */
function drawTokens(parent: HTMLElement, tokens: Token[], style = 0) {
  tokens.forEach((t, i) => {
    if (!(t.text === '\\' && tokens[i + 1]?.text === '|')) appendToken(parent, t.text, t.style | style);
  });
}

/** A link's label, with its own formatting and what is around the link. */
function appendInline(parent: HTMLElement, text: string, style: number) {
  drawTokens(parent, inlineTokens(markdownLanguage.parser.parse(text), (a, b) => text.slice(a, b), 0, text.length), style);
}

const unescapePipes = (s: string) => s.replace(/\\\|/g, '|');
const escapePipes = (s: string) => s.replace(/\\\|/g, '|').replace(/\|/g, '\\|');

// ---------- The table in the document ----------

interface Table {
  from: number;
  to: number;
  /** Header row first, then the body rows (the alignment row is kept apart). */
  rows: Cell[][];
  sep: string[];
  /** The columns' widths in percent of the note, once they have been set. */
  widths: number[] | null;
  cols: number;
  /** What comes before the table on each line: "> " for a table inside a quote, spaces in a list. */
  prefix: string;
}

/** The quote marks and indentation a line inside a quote or list starts with. */
const LEAD = /^[ \t]*(?:>[ \t]?)*/;

function readTable(state: EditorState, pos: number): Table | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  // The table starting on pos's line. Inside a quote it starts after the "> ", not at the line's start.
  const first = state.doc.lineAt(pos);
  let node: { from: number; to: number } | null = null;
  for (let n: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, 1); n && !node; n = n.parent) if (n.name === 'Table') node = n;
  if (!node)
    tree.iterate({
      from: first.from,
      to: first.to,
      enter: (n) => {
        if (node) return false;
        if (n.name === 'Table' && n.from >= first.from && n.from <= first.to) node = { from: n.from, to: n.to };
      },
    });
  if (!node) return null;
  const from = state.doc.lineAt(node.from).from;
  const to = state.doc.lineAt(node.to).to;
  const lines = [];
  for (let p = from; p <= to; ) {
    const line = state.doc.lineAt(p);
    lines.push(line);
    p = line.to + 1;
  }
  const split = (l: { text: string; from: number }) => {
    const lead = l.text.match(LEAD)![0].length;
    return splitRow(l.text.slice(lead), l.from + lead);
  };
  const header = split(lines[0]);
  const sep = lines[1] ? split(lines[1]).map((c) => c.text) : [];
  const rows = [header, ...lines.slice(2).map(split)];
  const widths = lines[1] ? columnWidths(lines[1].text.slice(lines[1].text.match(LEAD)![0].length)) : null;
  return { from, to, rows, sep, widths: widths?.length === header.length ? widths : null, cols: header.length, prefix: lines[0].text.match(LEAD)![0] };
}

function formatTable(rows: string[][], sep: string[], prefix = ''): string {
  const line = (cells: string[]) => prefix + '| ' + cells.join(' | ') + ' |';
  return [line(rows[0]), line(sep), ...rows.slice(1).map(line)].join('\n');
}

/** A cell to start editing once the table has been redrawn after a change. */
let pendingFocus: { view: EditorView; from: number; row: number; col: number; select?: boolean } | null = null;

const wrapOpts = new WeakMap<HTMLElement, NoteEditorOptions>();

/** Dispatches a change to the note, then moves straight into the pending cell so no keys are lost. */
function dispatchThenFocus(view: EditorView, spec: Parameters<EditorView['dispatch']>[0]) {
  view.dispatch(spec);
  const p = pendingFocus;
  const wrap = p && p.view === view ? view.dom.querySelector<HTMLElement>(`.cm-md-table[data-from="${p.from}"]`) : null;
  const opts = wrap && wrapOpts.get(wrap);
  if (!p || !wrap || !opts) return;
  pendingFocus = null;
  startEdit(view, wrap, p.row, p.col, opts, p.select);
}

/** Inserts a new table below the cursor and starts editing its first header cell. */
export function insertTable(view: EditorView) {
  const { state } = view;
  const { from, to, insert, start, end } = blockBelow(state, ['| Column 1 | Column 2 |', '| --- | --- |', '|  |  |'], true);
  pendingFocus = { view, from: start, row: 0, col: 0, select: true };
  dispatchThenFocus(view, {
    changes: { from, to, insert },
    selection: { anchor: Math.min(end + 2, state.doc.length + insert.length - (to - from)) },
    scrollIntoView: true,
  });
}

/** The small editor of the table cell being edited in a note, if there is one. */
export function cellEditor(view: EditorView): EditorView | null {
  for (const wrap of view.dom.querySelectorAll<HTMLElement>('.cm-md-table.editing')) {
    const e = editing.get(wrap);
    if (e) return e.editor;
  }
  return null;
}

// ---------- Editing cells ----------

interface Editing {
  row: number;
  col: number;
  editor: EditorView;
  original: string;
}

const editing = new WeakMap<HTMLElement, Editing>();

const cellText = (ed: EditorView) => escapePipes(ed.state.doc.toString().replace(/\s*\n\s*/g, ' ').trim());

class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
    readonly key: string,
    readonly opts: NoteEditorOptions,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source && o.key === this.key && o.from === this.from;
  }
  toDOM(view: EditorView) {
    const opts = this.opts;
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-table';
    wrap.dataset.from = String(this.from);
    wrapOpts.set(wrap, opts);
    const table = document.createElement('table');
    wrap.append(table, tableTools(view, wrap, opts));
    const t = readTable(view.state, this.from);
    if (!t) return wrap;
    // A table inside a quote keeps the quote's bar.
    if (t.prefix.includes('>')) wrap.classList.add('in-quote');
    const align = alignments(t.sep);
    showWidths(table, t.widths);
    if (!view.state.readOnly) resizeColumns(view, wrap, table, opts);
    t.rows.forEach((cells, r) => {
      const tr = document.createElement('tr');
      for (let c = 0; c < t.cols; c++) {
        const td = document.createElement(r === 0 ? 'th' : 'td');
        td.dataset.row = String(r);
        td.dataset.col = String(c);
        if (align[c]) td.style.textAlign = align[c]!;
        fillCell(td, cells[c] ?? { text: '', from: -1 }, view, opts);
        td.addEventListener('mousedown', (e) => {
          if ((e.target as HTMLElement).closest('.cm-ref, .cm-weblink, a, .editing-cell')) return;
          e.preventDefault();
          if (view.state.readOnly) return;
          startEdit(view, wrap, r, c, opts);
        });
        tr.append(td);
      }
      table.append(tr);
    });
    // Normally dispatchThenFocus starts the pending cell at once; this catches redraws it misses.
    if (pendingFocus && pendingFocus.view === view && pendingFocus.from === this.from) {
      requestAnimationFrame(() => {
        const p = pendingFocus;
        if (!p || p.view !== view || p.from !== this.from || !wrap.isConnected) return;
        pendingFocus = null;
        startEdit(view, wrap, p.row, p.col, opts, p.select);
      });
    }
    return wrap;
  }
  destroy(dom: HTMLElement) {
    editing.get(dom)?.editor.destroy();
    editing.delete(dom);
  }
  ignoreEvent() {
    return true;
  }
}

function fillCell(td: HTMLElement, cell: Cell, view: EditorView, opts: NoteEditorOptions) {
  td.textContent = '';
  let last = 0;
  // Read whole, so bold that starts before a link and ends after it is still bold.
  const tokens = inlineTokens(markdownLanguage.parser.parse(cell.text), (a, b) => cell.text.slice(a, b), 0, cell.text.length);
  const between = (from: number, to: number) => {
    drawTokens(td, tokens.filter((t) => t.from >= from && t.to <= to));
  };
  for (const link of extractLinks(cell.text)) {
    between(last, link.from);
    const around = tokens.find((t) => t.from === link.from)?.style ?? 0;
    last = link.to;
    const ref = parseDestination(link.dest);
    if (!ref) continue;
    if (ref.pathKind === 'web') {
      const a = document.createElement('a');
      a.className = 'cm-weblink';
      appendInline(a, link.label, around);
      a.title = link.dest;
      a.addEventListener('mousedown', (e) => {
        e.preventDefault();
        window.open(link.dest, '_blank');
      });
      td.append(a);
      continue;
    }
    const pos = cell.from + link.from + 1;
    const info = linkAt(view.state, pos);
    const status: RefStatus = info ? opts.refStatus(info) : { state: 'unknown' };
    const span = document.createElement('span');
    span.className = 'cm-ref' + (status.state === 'broken' ? ' broken' : '');
    span.innerHTML = iconSvg(pathIcon(ref.path));
    appendInline(span, link.label, around);
    span.append(...refBadges(status));
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const fresh: LinkInfo | null = linkAt(view.state, pos);
      if (fresh) opts.onFollow(fresh);
    });
    td.append(span);
  }
  between(last, cell.text.length);
}

// ---------- Column widths ----------

/** Lays the columns out at these widths (percent of the note), or, with none, to fit their text. */
function showWidths(table: HTMLElement, widths: number[] | null) {
  table.querySelector('colgroup')?.remove();
  table.classList.toggle('sized', !!widths);
  const total = widths?.reduce((a, b) => a + b, 0) ?? 0;
  table.style.width = widths ? `${total}%` : '';
  if (!widths) return;
  const group = document.createElement('colgroup');
  for (const w of widths) group.appendChild(document.createElement('col')).style.width = `${(w / total) * 100}%`;
  table.prepend(group);
}

/** Dragging the line at a column's right edge sets its width; a double click there fits all columns to their text again. */
function resizeColumns(view: EditorView, wrap: HTMLElement, table: HTMLElement, opts: NoteEditorOptions) {
  const heads = () => [...table.querySelectorAll<HTMLElement>('th')];
  const edgeAt = (e: MouseEvent): number => {
    const box = table.getBoundingClientRect();
    if (e.clientY < box.top || e.clientY > box.bottom) return -1;
    return heads().findIndex((h) => Math.abs(h.getBoundingClientRect().right - e.clientX) <= 5);
  };
  let dragging = false;
  wrap.addEventListener('mousemove', (e) => {
    if (dragging) return;
    const on = !e.buttons && edgeAt(e) >= 0;
    wrap.classList.toggle('col-edge', on);
    table.title = on ? 'Drag to set the column width · double-click to fit the text' : '';
  });
  wrap.addEventListener('mouseleave', () => !dragging && wrap.classList.remove('col-edge'));
  wrap.addEventListener('dblclick', (e) => {
    if (edgeAt(e) < 0 || view.state.readOnly) return;
    e.preventDefault();
    e.stopPropagation();
    changeTable(view, wrap, opts, 'autoWidth');
  }, true);
  // Before the cells' own mousedown, which would start editing.
  wrap.addEventListener('mousedown', (e) => {
    const c = e.button === 0 && !view.state.readOnly ? edgeAt(e) : -1;
    const set = c < 0 ? null : readTable(view.state, tableFrom(wrap));
    if (!set || set.cols * MIN_WIDTH > 100) return;
    e.preventDefault();
    e.stopPropagation();
    const style = getComputedStyle(wrap);
    const room = wrap.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    // Columns that fit their text are rounded up, so taking their widths over doesn't wrap a word.
    let start = set.widths ?? heads().map((h) => Math.max(MIN_WIDTH, Math.ceil((h.getBoundingClientRect().width / room) * 100)));
    const total = start.reduce((a, b) => a + b, 0);
    if (total > 100) start = wholeWidths(start.map((w) => (w / total) * 100))!;
    let now: number[] | null = null;
    const pinned = editing.has(wrap) ? wrap.querySelector<HTMLElement>('.editing-cell') : null;
    const move = (ev: MouseEvent) => {
      if (!now && Math.abs(ev.clientX - e.clientX) < 3) return;
      dragging = true;
      wrap.classList.add('col-edge');
      if (pinned) pinned.style.width = pinned.style.minWidth = pinned.style.maxWidth = '';
      now = dragWidths(start, c, ((ev.clientX - e.clientX) / room) * 100);
      showWidths(table, now);
    };
    const end = (keep: boolean) => {
      window.removeEventListener('mousemove', move, true);
      window.removeEventListener('mouseup', up, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', cancel);
      dragging = false;
      wrap.classList.remove('col-edge');
      if (!now || !wrap.isConnected) return;
      const widths = keep ? wholeWidths(now) : null;
      showWidths(table, widths ?? set.widths);
      if (widths && widths.join() !== set.widths?.join()) changeTable(view, wrap, opts, null, undefined, widths);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    };
    window.addEventListener('mousemove', move, true);
    window.addEventListener('mouseup', up, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', cancel);
  }, true);
}

/** Where the table starts in the document (widgets are redrawn whenever that changes). */
const tableFrom = (wrap: HTMLElement) => Number(wrap.dataset.from);

const cellAt = (wrap: HTMLElement, row: number, col: number) =>
  wrap.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"]`);

function startEdit(view: EditorView, wrap: HTMLElement, row: number, col: number, opts: NoteEditorOptions, select = false) {
  const current = editing.get(wrap);
  if (current) {
    if (current.row !== row || current.col !== col) finishEdit(view, wrap, opts, { row, col, select });
    return;
  }
  const td = cellAt(wrap, row, col);
  const t = readTable(view.state, tableFrom(wrap));
  if (!td || !t) return;
  const original = t.rows[row]?.[col]?.text ?? '';
  // The cell keeps the size it has: its text wraps inside it while it is edited, rather than the
  // cell (and the table) growing as wide as the text, past the edge of the note.
  const width = td.getBoundingClientRect().width;
  td.style.boxSizing = 'border-box';
  td.style.width = td.style.minWidth = td.style.maxWidth = `${width}px`;
  td.textContent = '';
  td.classList.add('editing-cell');
  const move = (r: number, c: number) => {
    finishEdit(view, wrap, opts, { row: r, col: c, select: true });
    return true;
  };
  const rows = t.rows.length;
  const editor = new EditorView({
    parent: td,
    state: EditorState.create({
      doc: unescapePipes(original),
      extensions: [
        // Enter and Escape finish a link's address before they leave the cell.
        revealKeymap,
        Prec.highest(
          keymap.of([
            {
              key: 'Tab',
              run: () =>
                col + 1 < t.cols
                  ? move(row, col + 1)
                  : row + 1 < rows
                    ? move(row + 1, 0)
                    : (changeTable(view, wrap, opts, 'rowBelow', { row: row + 1, col: 0 }), true),
            },
            { key: 'Shift-Tab', run: () => (col > 0 ? move(row, col - 1) : row > 0 ? move(row - 1, t.cols - 1) : true) },
            { key: 'Enter', run: () => (row + 1 < rows ? move(row + 1, col) : (changeTable(view, wrap, opts, 'rowBelow'), true)) },
            { key: 'ArrowUp', run: () => (row > 0 ? move(row - 1, col) : false) },
            { key: 'ArrowDown', run: () => (row + 1 < rows ? move(row + 1, col) : false) },
            {
              key: 'Escape',
              run: () => {
                finishEdit(view, wrap, opts);
                view.focus();
                return true;
              },
            },
            {
              key: 'Mod-s',
              run: () => {
                finishEdit(view, wrap, opts);
                opts.onSave();
                return true;
              },
            },
          ]),
        ),
        // Formats that take whole lines don't go in a cell (nor may their keys do something else there).
        Prec.high(keymap.of(['Mod-Shift-k', 'Mod-Shift-q', 'Mod-Shift-x', 'Mod-Shift-]', 'Mod-Shift-[', 'Mod-t'].map((key) => ({ key, run: () => true })))),
        inlineEditorExtensions(opts),
        EditorView.updateListener.of((u) => {
          if (u.docChanged || u.selectionSet || u.focusChanged || u.transactions.length) opts.onCursor?.();
        }),
        EditorView.lineWrapping,
        EditorView.domEventHandlers({
          blur: () => {
            // Leaving the table (not moving to another cell or the toolbar) saves the cell.
            setTimeout(() => {
              const e = editing.get(wrap);
              if (e && e.editor === editor && !editor.hasFocus) finishEdit(view, wrap, opts);
            }, 0);
          },
        }),
      ],
    }),
  });
  editing.set(wrap, { row, col, editor, original });
  wrap.classList.add('editing');
  for (const b of wrap.querySelectorAll<HTMLButtonElement>('.cm-table-tools button')) {
    const op = b.dataset.op;
    b.disabled = (row === 0 && (op === 'rowAbove' || op === 'deleteRow')) || (t.cols < 2 && op === 'deleteCol') || (!t.widths && op === 'autoWidth');
  }
  editor.focus();
  const len = editor.state.doc.length;
  editor.dispatch({ selection: select ? { anchor: 0, head: len } : { anchor: len } });
}

/** Saves the cell being edited; then starts editing `next`, if given. */
function finishEdit(view: EditorView, wrap: HTMLElement, opts: NoteEditorOptions, next?: { row: number; col: number; select?: boolean }) {
  const e = editing.get(wrap);
  if (!e) return;
  const text = cellText(e.editor);
  const t = readTable(view.state, tableFrom(wrap));
  const cell = t?.rows[e.row]?.[e.col];
  editing.delete(wrap);
  if (!t || text === e.original) {
    // Nothing changed: show the cell again and move on without touching the document.
    e.editor.destroy();
    const td = cellAt(wrap, e.row, e.col);
    if (td) {
      td.classList.remove('editing-cell');
      td.style.boxSizing = td.style.width = td.style.minWidth = td.style.maxWidth = '';
      fillCell(td, cell ?? { text: '', from: -1 }, view, opts);
    }
    wrap.classList.remove('editing');
    opts.onCursor?.();
    if (next) startEdit(view, wrap, next.row, next.col, opts, next.select);
    return;
  }
  if (!cell) {
    // The row is short of cells: rewrite the whole table (changeTable keeps the edit).
    editing.set(wrap, e);
    return changeTable(view, wrap, opts, null, next);
  }
  e.editor.destroy();
  opts.onCursor?.();
  pendingFocus = next ? { view, from: t.from, ...next } : null;
  dispatchThenFocus(view, { changes: { from: cell.from, to: cell.from + cell.text.length, insert: text }, userEvent: 'input.table' });
}

type TableOp = 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight' | 'alignLeft' | 'alignCenter' | 'alignRight' | 'autoWidth' | 'deleteRow' | 'deleteCol' | 'deleteTable';

/** Rewrites the table with a row or column added or removed, keeping any cell edit in progress. */
function changeTable(view: EditorView, wrap: HTMLElement, opts: NoteEditorOptions, op: TableOp | null, next?: { row: number; col: number }, resized?: number[]) {
  const t = readTable(view.state, tableFrom(wrap));
  const e = editing.get(wrap);
  if (!t) return;
  editing.delete(wrap);
  e?.editor.destroy();
  if (op === 'deleteTable') {
    const end = view.state.sliceDoc(t.to, t.to + 1) === '\n' ? t.to + 1 : t.to;
    view.dispatch({ changes: { from: t.from, to: end }, selection: { anchor: t.from }, userEvent: 'delete.table' });
    view.focus();
    return;
  }
  const rows = t.rows.map((cells) => Array.from({ length: t.cols }, (_, c) => cells[c]?.text ?? ''));
  const sep = Array.from({ length: t.cols }, (_, c) => t.sep[c] || '---');
  let widths = resized ?? t.widths;
  let row = e?.row ?? 0;
  let col = e?.col ?? 0;
  if (e) rows[e.row][e.col] = cellText(e.editor);
  const blank = () => Array.from({ length: rows[0].length }, () => '');
  switch (op) {
    case 'rowAbove':
      rows.splice(Math.max(1, row), 0, blank());
      row = Math.max(1, row);
      break;
    case 'rowBelow':
      rows.splice(row + 1, 0, blank());
      row += 1;
      break;
    case 'colLeft':
      rows.forEach((r) => r.splice(col, 0, ''));
      sep.splice(col, 0, '---');
      widths = widths && insertWidth(widths, col, col);
      break;
    case 'colRight':
      rows.forEach((r) => r.splice(col + 1, 0, ''));
      sep.splice(col + 1, 0, '---');
      widths = widths && insertWidth(widths, col + 1, col);
      col += 1;
      break;
    case 'alignLeft':
    case 'alignCenter':
    case 'alignRight': {
      const want = op === 'alignLeft' ? ':---' : op === 'alignCenter' ? ':---:' : '---:';
      // The same button again goes back to no alignment.
      const now = sep[col].replace(/-+/, '---').trim();
      sep[col] = now === want ? '---' : want;
      break;
    }
    case 'autoWidth':
      widths = null;
      break;
    case 'deleteRow':
      if (row > 0) rows.splice(row, 1);
      row = Math.min(row, rows.length - 1);
      break;
    case 'deleteCol':
      if (rows[0].length > 1) {
        rows.forEach((r) => r.splice(col, 1));
        sep.splice(col, 1);
        widths = widths && widths.filter((_, i) => i !== col);
      }
      col = Math.min(col, rows[0].length - 1);
      break;
  }
  if (next) ({ row, col } = next);
  // Widths alone, with no cell being edited: only the line that holds them changes.
  if (!e && (resized || op === 'autoWidth')) {
    const line = view.state.doc.line(view.state.doc.lineAt(t.from).number + 1);
    const insert = `${line.text.match(LEAD)![0]}| ${delimiterCells(sep, widths).join(' | ')} |`;
    if (insert !== line.text) view.dispatch({ changes: { from: line.from, to: line.to, insert }, userEvent: 'input.table' });
    // So Ctrl+Z and Ctrl+S work straight after.
    view.focus();
    return;
  }
  // The line keeps its own dashes unless there are widths to write, or to take out.
  const ruled = widths || t.widths ? delimiterCells(sep, widths) : sep;
  pendingFocus = { view, from: t.from, row, col };
  dispatchThenFocus(view, { changes: { from: t.from, to: t.to, insert: formatTable(rows, ruled, t.prefix) }, userEvent: 'input.table' });
}

const TOOLS: [TableOp, string, string][] = [
  ['rowAbove', '↑ Row', 'Insert a row above'],
  ['rowBelow', '↓ Row', 'Insert a row below'],
  ['colLeft', '← Column', 'Insert a column to the left'],
  ['colRight', '→ Column', 'Insert a column to the right'],
  ['alignLeft', 'Left', 'Align this column left'],
  ['alignCenter', 'Centre', 'Centre this column'],
  ['alignRight', 'Right', 'Align this column right'],
  ['autoWidth', 'Fit widths', 'Fit every column to its text again (drag a column line to set a width)'],
  ['deleteRow', 'Delete row', 'Delete this row'],
  ['deleteCol', 'Delete column', 'Delete this column'],
  ['deleteTable', 'Delete table', 'Delete the whole table'],
];

function tableTools(view: EditorView, wrap: HTMLElement, opts: NoteEditorOptions): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'cm-table-tools';
  for (const [op, label, title] of TOOLS) {
    const b = document.createElement('button');
    b.dataset.op = op;
    b.textContent = label;
    b.title = title;
    if (op.startsWith('delete')) b.className = 'danger';
    // Keep focus in the cell being edited.
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => changeTable(view, wrap, opts, op));
    bar.append(b);
  }
  return bar;
}

// ---------- Decorations ----------

function buildTables(state: EditorState, opts: NoteEditorOptions): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const decos: Range<Decoration>[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name !== 'Table') return;
      const from = state.doc.lineAt(n.from).from;
      const to = state.doc.lineAt(n.to).to;
      const source = state.sliceDoc(from, to);
      // Statuses go into the key so badges and broken marks refresh after link checks.
      const key = extractLinks(source)
        .map((l) => {
          const info = linkAt(state, from + l.from + 1);
          const st = info ? opts.refStatus(info) : null;
          return `${st?.state}:${st?.badge ?? ''}:${st?.changed ?? ''}`;
        })
        .join(',');
      decos.push(Decoration.replace({ widget: new TableWidget(source, from, key, opts), block: true }).range(from, to));
      return false;
    },
  });
  return Decoration.set(decos, true);
}

export function renderedTables(opts: NoteEditorOptions): Extension {
  const field = StateField.define<DecorationSet>({
    create: (state) => buildTables(state, opts),
    update(value, tr) {
      if (tr.docChanged || tr.effects.some((e) => e.is(refreshEffect))) return buildTables(tr.state, opts);
      return value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return [field, keymap.of([{ key: 'Mod-t', run: (v) => (v.state.readOnly ? false : (insertTable(v), true)) }])];
}
