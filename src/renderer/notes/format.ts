// Formatting commands for the note editor. They work from the note's structure (the markdown
// syntax tree), so italic on bold text keeps the bold and un-bolding part of a phrase leaves the
// rest bold.
import { EditorSelection, type ChangeSpec, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { redoDepth, undoDepth } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';

export type InlineMark = '**' | '*' | '~~' | '`';
export type LinePrefix = '- ' | '1. ' | '- [ ] ' | '> ';

const NODE_OF: Record<InlineMark, string> = { '**': 'StrongEmphasis', '*': 'Emphasis', '~~': 'Strikethrough', '`': 'InlineCode' };

/** What applies at the cursor: drives which toolbar buttons are lit. */
export interface FormatState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  /** 0 = paragraph. */
  heading: number;
  list: 'bullet' | 'number' | 'task' | null;
  quote: boolean;
  codeBlock: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export const NO_FORMAT: FormatState = { bold: false, italic: false, strike: false, code: false, heading: 0, list: null, quote: false, codeBlock: false, canUndo: false, canRedo: false };

/** Quote and list markers at the start of a line, then a heading marker if there is one. */
const BLOCK_PREFIX = /^((?:\s*>\s?)*\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?)(#{1,6}\s+)?/;

/** The innermost node of the given kind that contains the whole range. */
function enclosing(state: EditorState, from: number, to: number, name: string): SyntaxNode | null {
  // Straight after typing, the background parse may not have reached the cursor yet.
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, to + 1), 100) ?? syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let n: SyntaxNode | null = tree.resolveInner(from, side); n; n = n.parent) {
      if (n.name === name && n.from <= from && n.to >= to) return n;
    }
  }
  return null;
}

export function formatState(state: EditorState): FormatState {
  const r = state.selection.main;
  const inside = (mark: InlineMark) => !!enclosing(state, r.from, r.to, NODE_OF[mark]);
  const line = state.doc.lineAt(r.head);
  const text = line.text;
  const m = text.match(BLOCK_PREFIX)!;
  const marker = m[1];
  return {
    bold: inside('**'),
    italic: inside('*'),
    strike: inside('~~'),
    code: inside('`'),
    heading: m[2] ? m[2].trim().length : 0,
    list: /\[[ xX]\]\s+$/.test(marker) ? 'task' : /\d+[.)]\s+$/.test(marker) ? 'number' : /[-*+]\s+$/.test(marker) ? 'bullet' : null,
    quote: /^\s*>/.test(marker) || lineIn(state, line, 'Blockquote'),
    codeBlock: !!enclosing(state, r.from, r.to, 'FencedCode'),
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
  };
}

/** The parts of a selection to format: one per line, without block markers or outer spaces. */
function segments(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  if (from === to) return [{ from, to }];
  const out: { from: number; to: number }[] = [];
  for (let l = state.doc.lineAt(from).number; l <= state.doc.lineAt(to).number; l++) {
    const line = state.doc.line(l);
    let a = Math.max(from, line.from + line.text.match(BLOCK_PREFIX)![0].length);
    let b = Math.min(to, line.to);
    while (a < b && /\s/.test(state.sliceDoc(a, a + 1))) a++;
    while (b > a && /\s/.test(state.sliceDoc(b - 1, b))) b--;
    if (a < b) out.push({ from: a, to: b });
  }
  return out;
}

/** Bold, italic, strikethrough or inline code on the selection (or at the cursor). */
export function toggleWrap(view: EditorView, mark: InlineMark) {
  const state = view.state;
  const name = NODE_OF[mark];
  view.dispatch(
    state.changeByRange((r) => {
      const changes: ChangeSpec[] = [];
      let segs = segments(state, r.from, r.to);
      const remove = segs.length > 0 && segs.every((s) => enclosing(state, s.from, s.to, name));
      if (remove) {
        // Lines that share one pair of marks are un-formatted as one piece.
        segs = segs.reduce<typeof segs>((out, s) => {
          const last = out[out.length - 1];
          if (last && enclosing(state, last.from, s.to, name)) last.to = s.to;
          else out.push({ ...s });
          return out;
        }, []);
      }
      let cursor: number | null = null;
      for (const s of segs) {
        const node = enclosing(state, s.from, s.to, name);
        if (remove && node) {
          const open = node.firstChild!;
          const close = node.lastChild!;
          let a = Math.max(s.from, open.to);
          let b = Math.min(s.to, close.from);
          // Other marks between the selection and this node's own marks (bold inside italic) don't count as text.
          const atStart = /^[*_~`]*$/.test(state.sliceDoc(open.to, a));
          const atEnd = /^[*_~`]*$/.test(state.sliceDoc(b, close.from));
          if (a >= b || (atStart && atEnd)) {
            // The cursor is in it, or all of it is selected: take the marks away.
            changes.push({ from: open.from, to: open.to }, { from: close.from, to: close.to });
          } else {
            // Part of it: end the formatting before the selection and start it again after. A mark
            // must touch the word it belongs to, so spaces stay outside.
            while (a > open.to && /\s/.test(state.sliceDoc(a - 1, a))) a--;
            while (b < close.from && /\s/.test(state.sliceDoc(b, b + 1))) b++;
            if (atStart) changes.push({ from: open.from, to: open.to });
            else changes.push({ from: a, insert: mark });
            if (atEnd) changes.push({ from: close.from, to: close.to });
            else changes.push({ from: b, insert: mark });
          }
        } else if (!remove && !node) {
          if (s.from === s.to) {
            changes.push({ from: s.from, insert: mark + mark });
            cursor = s.from;
          } else {
            // Formatting of the same kind already inside the selection is merged into the new one.
            syntaxTree(state).iterate({
              from: s.from,
              to: s.to,
              enter: (n) => {
                if (n.name !== name || n.from < s.from || n.to > s.to) return;
                const inner = n.node;
                changes.push({ from: inner.firstChild!.from, to: inner.firstChild!.to }, { from: inner.lastChild!.from, to: inner.lastChild!.to });
              },
            });
            changes.push({ from: s.from, insert: mark }, { from: s.to, insert: mark });
          }
        }
      }
      const set = state.changes(changes);
      const range = cursor !== null ? EditorSelection.cursor(set.mapPos(cursor, -1) + mark.length) : EditorSelection.range(set.mapPos(r.anchor, r.anchor <= r.head ? 1 : -1), set.mapPos(r.head, r.head < r.anchor ? 1 : -1));
      return { changes: set, range };
    }),
  );
  view.focus();
}

/** Applies changes at the starts of lines; a cursor sitting there ends up after what was inserted. */
function apply(view: EditorView, changes: ChangeSpec[]) {
  const set = view.state.changes(changes);
  view.dispatch({ changes: set, selection: view.state.selection.map(set, 1) });
}

function selectedLines(view: EditorView) {
  const lines = new Map<number, { from: number; text: string }>();
  for (const r of view.state.selection.ranges) {
    for (let l = view.state.doc.lineAt(r.from).number; l <= view.state.doc.lineAt(r.to).number; l++) {
      const line = view.state.doc.line(l);
      lines.set(line.from, { from: line.from, text: line.text });
    }
  }
  return [...lines.values()];
}

/** Paragraph (0) or heading 1-6. A heading inside a quote or list keeps the quote or bullet. */
export function setHeading(view: EditorView, level: number) {
  const changes = selectedLines(view).map(({ from, text }) => {
    const m = text.match(BLOCK_PREFIX)!;
    const at = from + m[1].length;
    return { from: at, to: at + (m[2]?.length ?? 0), insert: level > 0 ? '#'.repeat(level) + ' ' : '' };
  });
  apply(view, changes);
  view.focus();
}

const INDENT = /^\s*/;
const LIST_MARK = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
const QUOTE_MARK = /^>\s?/;

const kindOf = (rest: string): LinePrefix | null =>
  /^[-*+]\s+\[[ xX]\]\s/.test(rest) ? '- [ ] ' : /^[-*+]\s/.test(rest) ? '- ' : /^\d+[.)]\s/.test(rest) ? '1. ' : null;

/**
 * Whether a line is part of a quote or list, by the note's structure. A line of plain text straight
 * under a quoted one (or a list item) belongs to it without having a marker of its own.
 */
function lineIn(state: EditorState, line: { from: number; to: number; text: string }, name: 'Blockquote' | 'ListItem'): boolean {
  return !!line.text.trim() && !!enclosing(state, line.from + line.text.match(INDENT)![0].length, line.to, name);
}

/**
 * Bulleted, numbered or task list, or quote. A list changes kind in place; the same button again
 * removes it, from the selected lines only: a blank line goes in where a neighbour would otherwise
 * take them back in (or be left without its own format).
 */
export function toggleLinePrefix(view: EditorView, prefix: LinePrefix) {
  const { state } = view;
  const lines = selectedLines(view).filter((l, _i, all) => all.length === 1 || l.text.trim());
  const parts = lines.map((l) => {
    const line = state.doc.lineAt(l.from);
    const indent = l.text.match(INDENT)![0];
    return { line, from: l.from, indent, rest: l.text.slice(indent.length) };
  });
  const quote = prefix === '> ';
  const has = (l: (typeof parts)[number]) => (quote ? QUOTE_MARK.test(l.rest) || lineIn(state, l.line, 'Blockquote') : kindOf(l.rest) === prefix);
  const remove = parts.length > 0 && parts.every(has);
  const selected = new Set(parts.map((l) => l.line.number));
  /** The line next to a selected one, when it has text and isn't selected itself. */
  const beside = (n: number) => {
    if (n < 1 || n > state.doc.lines || selected.has(n)) return null;
    const line = state.doc.line(n);
    return line.text.trim() ? line : null;
  };
  const counters = new Map<string, number>();
  const changes: ChangeSpec[] = [];
  for (const { line, from, indent, rest } of parts) {
    const at = from + indent.length;
    const above = beside(line.number - 1);
    const below = beside(line.number + 1);
    if (remove && above && above.text.replace(/[>\s]/g, '') && lineIn(state, above, quote ? 'Blockquote' : 'ListItem')) changes.push({ from, insert: '\n' });
    if (quote) {
      if (!remove) changes.push({ from: at, insert: '> ' });
      else if (QUOTE_MARK.test(rest)) changes.push({ from: at, to: at + rest.match(QUOTE_MARK)![0].length });
      if (below && !QUOTE_MARK.test(below.text.trimStart())) {
        // Text under the selection keeps what it was: quoted, or not.
        if (lineIn(state, below, 'Blockquote')) {
          if (remove) changes.push({ from: below.from, insert: '> ' });
        } else if (!remove && enclosing(state, line.to, below.from + below.text.match(INDENT)![0].length + 1, 'Paragraph')) {
          changes.push({ from: below.from, insert: '\n' });
        }
      }
      continue;
    }
    const old = rest.match(LIST_MARK)?.[0].length ?? 0;
    // Numbers count separately at each level of nesting.
    const n = (counters.get(indent) ?? 0) + 1;
    counters.set(indent, n);
    changes.push({ from: at, to: at + old, insert: remove ? '' : prefix === '1. ' ? `${n}. ` : prefix });
    // A number other than 1 straight under plain text would read as more of that text.
    if (remove && below && kindOf(below.text.trimStart()) === '1. ') changes.push({ from: below.from, insert: '\n' });
  }
  apply(view, changes);
  view.focus();
}

/**
 * Code block: puts the selected lines in one, or opens an empty one at the cursor. Inside a code
 * block it takes the selected lines out, or the whole block when nothing is selected.
 */
export function toggleCodeBlock(view: EditorView) {
  const { state } = view;
  const { doc } = state;
  const r = state.selection.main;
  const block = enclosing(state, r.from, r.to, 'FencedCode');
  if (block) {
    const open = doc.lineAt(block.from);
    const last = doc.lineAt(block.to);
    const marks = block.getChildren('CodeMark');
    const close = marks.length > 1 && last.number > open.number ? last : null;
    const first = open.number + 1;
    const end = close ? close.number - 1 : last.number;
    let a = r.empty ? first : Math.max(first, doc.lineAt(r.from).number);
    let b = r.empty ? end : Math.min(end, doc.lineAt(r.to).number);
    if (first > end) {
      // Nothing in it.
      apply(view, [{ from: block.from, to: block.to }]);
      view.focus();
      return;
    }
    if (a > b) [a, b] = [first, end];
    // What stands before the fence (a quote's ">") goes before each new one too.
    const lead = doc.sliceString(open.from, block.from).replace(/[^>\s]/g, ' ');
    const fence = doc.sliceString(marks[0].from, marks[0].to);
    const info = open.text.slice(block.from - open.from);
    const changes: ChangeSpec[] = [];
    if (a > first) changes.push({ from: doc.line(a).from, insert: `${lead}${fence}\n` });
    else if (/^[>\s]*$/.test(doc.sliceString(open.from, block.from))) changes.push({ from: open.from, to: Math.min(doc.length, open.to + 1) });
    else changes.push({ from: block.from, to: open.to });
    if (b < end) changes.push({ from: doc.line(b).to, insert: `\n${lead}${info}` });
    else if (close) changes.push({ from: close.from - 1, to: close.to });
    apply(view, changes);
  } else if (r.empty) {
    const line = doc.lineAt(r.from);
    const before = r.from === line.from ? '' : '\n';
    view.dispatch({ changes: { from: r.from, insert: `${before}\`\`\`\n\n\`\`\`\n` }, selection: { anchor: r.from + before.length + 4 }, scrollIntoView: true });
  } else {
    const a = doc.lineAt(r.from);
    const b = doc.lineAt(r.to);
    const text = doc.sliceString(a.from, b.to);
    const quoted = a.text.match(/^(?:\s*>\s?)*/)![0];
    const lead = text.split('\n').every((l) => l.startsWith(quoted)) ? quoted : '';
    // A fence longer than any in the text, so the text can't end the block.
    const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)));
    const set = state.changes([{ from: a.from, insert: `${lead}${fence}\n` }, { from: b.to, insert: `\n${lead}${fence}` }]);
    view.dispatch({ changes: set, selection: { anchor: set.mapPos(r.from, 1), head: set.mapPos(r.to, -1) } });
  }
  view.focus();
}

/** Tab and Shift+Tab on list items: one level in or out. False when the cursor isn't in a list. */
export function nestList(view: EditorView, dir: 1 | -1): boolean {
  const lines = selectedLines(view);
  const items = lines.map((l) => {
    const indent = l.text.match(INDENT)![0];
    const mark = l.text.slice(indent.length).match(LIST_MARK)?.[0];
    return { ...l, indent, mark };
  });
  if (!items.length || items.some((l) => !l.mark)) return false;
  const changes: ChangeSpec[] = [];
  for (const l of items) {
    // A nested item starts under its parent's text: two spaces for a bullet, three for "1. ".
    const step = /^\d/.test(l.mark!) ? 3 : 2;
    if (dir > 0) changes.push({ from: l.from, insert: ' '.repeat(step) });
    else if (l.indent.length) changes.push({ from: l.from, to: l.from + Math.min(step, l.indent.length) });
  }
  if (changes.length) apply(view, changes);
  return true;
}
