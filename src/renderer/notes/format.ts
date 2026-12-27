// Formatting commands for the note editor. They work from the note's structure (the markdown
// syntax tree), so italic on bold text keeps the bold and un-bolding part of a phrase leaves the
// rest bold.
import { EditorSelection, StateEffect, StateField, type ChangeSpec, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { redoDepth, undoDepth } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { markdownLanguage } from '@codemirror/lang-markdown';
import type { SyntaxNode, Tree } from '@lezer/common';
import { BOLD, CODE, ITALIC, STRIKE, inlineMarks, inlineRegion, inlineTokens } from './inline.ts';

export type InlineMark = '**' | '*' | '~~' | '`';
export type LinePrefix = '- ' | '1. ' | '- [ ] ' | '> ';

const NODE_OF: Record<InlineMark, string> = { '**': 'StrongEmphasis', '*': 'Emphasis', '~~': 'Strikethrough', '`': 'InlineCode' };
const BIT_OF: Record<InlineMark, number> = { '**': BOLD, '*': ITALIC, '~~': STRIKE, '`': CODE };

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
  /** Whether bold, italic and the like, headings and lists apply here (not in a code block). */
  text: boolean;
  /** Whether formats that take whole lines apply here (not in a table cell). */
  blocks: boolean;
}

export const NO_FORMAT: FormatState = { bold: false, italic: false, strike: false, code: false, heading: 0, list: null, quote: false, codeBlock: false, canUndo: false, canRedo: false, text: true, blocks: true };

/** Quote and list markers at the start of a line, then a heading marker if there is one. */
const BLOCK_PREFIX = /^((?:\s*>\s?)*\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?)(#{1,6}\s+)?/;

/**
 * The formatting the next typed character takes, after Ctrl+B or the like with nothing selected.
 * It goes on for as long as text is typed there, and ends when the cursor goes elsewhere.
 */
export interface Typing {
  pos: number;
  style: number;
  /** Where text being composed (an input method) starts: it is formatted once it is finished. */
  composing?: number;
}
export const setTyping = StateEffect.define<Typing | null>();
export const typingField = StateField.define<Typing | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setTyping)) return e.value;
    if (!value) return null;
    const { main, ranges } = tr.newSelection;
    if (ranges.length > 1 || !main.empty) return null;
    if (tr.docChanged) {
      if (tr.isUserEvent('input.type.compose')) return { ...value, composing: value.composing ?? value.pos, pos: main.head };
      return tr.isUserEvent('input.type') || tr.isUserEvent('delete') ? { pos: main.head, style: value.style } : null;
    }
    return main.head === value.pos ? value : null;
  },
});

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

/** The formatting of the text a cursor stands in: what is typed there takes it. */
export function styleAt(state: EditorState, pos: number): number {
  let style = 0;
  for (const mark of Object.keys(BIT_OF) as InlineMark[]) {
    const n = enclosing(state, pos, pos, NODE_OF[mark]);
    if (n && n.from < pos && n.to > pos) style |= BIT_OF[mark];
  }
  return style;
}

const TEXTLESS = /^(FencedCode|CodeBlock|Table|HorizontalRule|HTMLBlock|CommentBlock)$/;

/** The code block, table, rule or HTML the line is part of: line formats would only break those. */
function solid(tree: Tree, line: { from: number; to: number; text: string }): SyntaxNode | null {
  const start = line.from + line.text.search(/\S|$/);
  for (const [pos, side] of [[start, 1], [line.to, -1]] as const)
    for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) if (TEXTLESS.test(n.name) && n.from <= line.to && n.to >= line.from) return n;
  return null;
}

export function formatState(state: EditorState): FormatState {
  const r = state.selection.main;
  const typing = r.empty ? state.field(typingField, false) : null;
  const codeBlock = !!enclosing(state, r.from, r.to, 'FencedCode');
  // A very long selection isn't read through on every cursor move.
  const inside = (mark: InlineMark) =>
    typing ? !!(typing.style & BIT_OF[mark]) : r.empty || r.to - r.from > 5000 ? !!enclosing(state, r.from, r.to, NODE_OF[mark]) : covered(state, r.from, r.to, mark);
  const line = state.doc.lineAt(r.head);
  const m = line.text.match(BLOCK_PREFIX)!;
  const marker = codeBlock ? '' : m[1];
  const setext = [1, 2].find((l) => enclosing(state, line.from, line.to, `SetextHeading${l}`));
  return {
    bold: inside('**'),
    italic: inside('*'),
    strike: inside('~~'),
    code: inside('`'),
    heading: codeBlock ? 0 : m[2] ? m[2].trim().length : setext ?? 0,
    list: /\[[ xX]\]\s+$/.test(marker) ? 'task' : /\d+[.)]\s+$/.test(marker) ? 'number' : /[-*+]\s+$/.test(marker) ? 'bullet' : null,
    quote: /^\s*>/.test(marker) || lineIn(state, line, 'Blockquote'),
    codeBlock,
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
    text: !codeBlock,
    blocks: true,
  };
}

/**
 * The parts of a selection to format: one per line, without block markers or outer spaces, and one
 * per cell of a table. Code blocks, rules and pictures on their own are not text to format.
 */
export function segments(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  if (from === to) return [{ from, to }];
  const out: { from: number; to: number }[] = [];
  const tree = treeTo(state, to);
  for (let l = state.doc.lineAt(from).number; l <= state.doc.lineAt(to).number; l++) {
    const line = state.doc.line(l);
    const block = solid(tree, line);
    if (block) {
      if (block.name === 'Table')
        tree.iterate({
          from: line.from,
          to: line.to,
          enter: (n) => {
            if (n.name === 'TableCell' && n.from >= line.from && Math.max(from, n.from) < Math.min(to, n.to)) out.push({ from: Math.max(from, n.from), to: Math.min(to, n.to) });
          },
        });
      continue;
    }
    let a = Math.max(from, line.from + line.text.match(BLOCK_PREFIX)![0].length);
    let b = Math.min(to, line.to);
    while (a < b && /\s/.test(state.sliceDoc(a, a + 1))) a++;
    while (b > a && /\s/.test(state.sliceDoc(b - 1, b))) b--;
    if (a < b) out.push({ from: a, to: b });
  }
  return out;
}

const treeTo = (state: EditorState, to: number) => ensureSyntaxTree(state, Math.min(state.doc.length, to + 1), 100) ?? syntaxTree(state);

/** Whether everything selected has the format, in one piece or several. */
function covered(state: EditorState, from: number, to: number, mark: InlineMark): boolean {
  const segs = segments(state, from, to);
  const text = (a: number, b: number) => state.sliceDoc(a, b);
  const tree = treeTo(state, to);
  let any = false;
  for (const s of segs) {
    const region = inlineRegion(tree, text, s.from, s.to);
    for (const t of inlineTokens(tree, text, region.from, region.to)) {
      if (t.kind !== 'text' || t.to <= s.from || t.from >= s.to) continue;
      if (!(t.style & BIT_OF[mark])) return false;
      any = true;
    }
  }
  return any;
}

/** The changes that put the format on the given pieces of text, or take it off them. */
function restyle(state: EditorState, segs: { from: number; to: number }[], bit: number, on: boolean): { from: number; to: number; insert: string }[] {
  const text = (a: number, b: number) => state.sliceDoc(a, b);
  const tree = treeTo(state, segs[segs.length - 1].to);
  // Pieces that touch the same formatting are written again together.
  const regions: { from: number; to: number }[] = [];
  for (const s of segs) {
    const r = inlineRegion(tree, text, s.from, s.to);
    const last = regions[regions.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else regions.push(r);
  }
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const r of regions) {
    const tokens = inlineTokens(tree, text, r.from, r.to);
    for (const t of tokens)
      if ((t.kind === 'text' || t.kind === 'space') && segs.some((s) => t.from < s.to && t.to > s.from)) t.style = on ? t.style | bit : t.style & ~bit;
    const marks = inlineMarks(tokens, text(Math.max(0, r.from - 1), r.from), text(r.to, Math.min(state.doc.length, r.to + 1)));
    marks.forEach((insert, i) => {
      const from = i ? tokens[i - 1].to : r.from;
      const to = i < tokens.length ? tokens[i].from : r.to;
      if (text(from, to) !== insert) changes.push({ from, to, insert });
    });
  }
  return changes;
}

/**
 * Bold, italic, strikethrough or inline code on the selection (or at the cursor). When all of the
 * selection has it already it comes off all of it; otherwise it goes on all of it.
 */
export function toggleWrap(view: EditorView, mark: InlineMark) {
  const state = view.state;
  const bit = BIT_OF[mark];
  view.dispatch(
    state.changeByRange((r) => {
      if (r.empty) {
        let node = enclosing(state, r.from, r.to, NODE_OF[mark]);
        const typing = state.field(typingField, false);
        // Nothing to format yet, or the end of what was just typed: it is for what is typed next.
        if (!node || typing || r.from >= node.lastChild!.from) {
          const now = typing?.style ?? (styleAt(state, r.from) | (node ? bit : 0));
          return { range: r, effects: solid(treeTo(state, r.from), state.doc.lineAt(r.from)) ? [] : setTyping.of({ pos: r.from, style: now ^ bit }) };
        }
        for (let n = node.parent; n; n = n.parent) if (n.name === node.name) node = n;
        const set = state.changes(restyle(state, [{ from: node.from, to: node.to }], bit, false));
        return { changes: set, range: EditorSelection.cursor(set.mapPos(r.from, 1)) };
      }
      const segs = segments(state, r.from, r.to);
      if (!segs.length) return { range: r };
      let changes = covered(state, r.from, r.to, mark) ? [] : restyle(state, segs, bit, true);
      if (!changes.length) changes = restyle(state, segs, bit, false);
      const set = state.changes(changes);
      return { changes: set, range: EditorSelection.range(set.mapPos(r.anchor, r.anchor <= r.head ? 1 : -1), set.mapPos(r.head, r.head < r.anchor ? 1 : -1)) };
    }),
  );
  view.focus();
}

// ---------- Formats that take whole lines ----------

const QUOTES = /^(?:[ \t]*>[ \t]?)*/;
const ITEM = /^([-*+]|\d+[.)])(\s+|$)(\[[ xX]\](?:\s+|$))?/;

/** A line being changed. Its text starts with its quote marks (lead), then its indent. */
interface Line {
  from: number;
  old: string;
  text: string;
  /** A blank line goes in before it. */
  gap: boolean;
  /** The line goes. */
  gone: boolean;
  touched: boolean;
}

function parts(text: string) {
  const lead = text.match(QUOTES)![0];
  const indent = text.slice(lead.length).match(/^\s*/)![0];
  const rest = text.slice(lead.length + indent.length);
  const m = rest.match(ITEM);
  const box = m?.[3] ?? '';
  const mark = m ? m[0].slice(0, m[0].length - box.length) : '';
  return { lead, indent: columns(indent), mark, box, rest: rest.slice(mark.length + box.length) };
}

const columns = (indent: string) => [...indent].reduce((n, c) => (c === '\t' ? n + 4 - (n % 4) : n + 1), 0);
/** How far in the text under an item stands: its children start there. */
const markWidth = (mark: string) => (/^\S+\s{1,4}$/.test(mark) ? mark.length : mark.trimEnd().length + 1);

const kindOf = (text: string): LinePrefix | null => {
  const { mark, box } = parts(text);
  return !mark ? null : box ? '- [ ] ' : /^\d/.test(mark) ? '1. ' : '- ';
};

function shift(l: Line, by: number) {
  if (!by || !l.text.trim()) return;
  const { lead, indent } = parts(l.text);
  l.text = lead + ' '.repeat(Math.max(0, indent + by)) + l.text.slice(lead.length).trimStart();
}

/** The innermost list item at a place. */
function itemAt(tree: Tree, pos: number): SyntaxNode | null {
  for (let n: SyntaxNode | null = tree.resolveInner(pos, 1); n; n = n.parent) if (n.name === 'ListItem') return n;
  return null;
}

/** The note's lines, to change by number and write back as one edit. */
class Lines {
  readonly all: Line[] = [];
  readonly tree: Tree;
  readonly state: EditorState;
  private readonly view: EditorView;
  constructor(view: EditorView) {
    this.view = view;
    this.state = view.state;
    this.tree = ensureSyntaxTree(view.state, view.state.doc.length, 500) ?? syntaxTree(view.state);
    let from = 0;
    for (const text of view.state.doc.iterLines()) {
      this.all.push({ from, old: text, text, gap: false, gone: false, touched: false });
      from += text.length + 1;
    }
  }
  /** Index of the line at a place in the note as it was. */
  at(pos: number) {
    return this.state.doc.lineAt(pos).number - 1;
  }
  /** The selected lines, by index. Blank ones only count when one is all there is. */
  selected(): number[] {
    const out = new Set<number>();
    for (const r of this.state.selection.ranges) for (let i = this.at(r.from); i <= this.at(r.to); i++) out.add(i);
    return [...out].filter((i) => out.size === 1 || this.all[i].old.trim());
  }
  solid(i: number) {
    return solid(this.tree, this.state.doc.line(i + 1));
  }
  /** The innermost list item the line is part of. */
  item(i: number): SyntaxNode | null {
    const l = this.all[i];
    const { lead } = parts(l.old);
    return itemAt(this.tree, l.from + lead.length + l.old.slice(lead.length).search(/\S|$/));
  }
  /** The list item that starts on the line. */
  starts(i: number): SyntaxNode | null {
    const n = this.item(i);
    return n && this.at(n.from) === i ? n : null;
  }
  in(i: number, name: 'Blockquote' | 'ListItem') {
    if (i < 0 || i >= this.all.length || !this.all[i].old.trim()) return false;
    return name === 'ListItem' ? !!this.item(i) : lineIn(this.state, this.state.doc.line(i + 1), name);
  }
  /** Moves the lines under an item's first one along with it (not text that only follows on). */
  shiftUnder(i: number, item: SyntaxNode, by: number, least: number) {
    for (let k = i + 1; k <= this.at(item.to); k++) if (parts(this.all[k].old).indent >= least) shift(this.all[k], by);
  }

  /**
   * The rest of a list whose line has left it starts a list of its own: so deep in that markdown
   * would read it as code, it moves out.
   */
  flush(i: number) {
    let top = this.item(i);
    for (let n = top; n; n = n.parent) if (n.name === 'ListItem') top = n;
    if (!top) return;
    const rest: number[] = [];
    for (let k = i + 1; k <= this.at(top.to); k++) if (this.all[k].old.trim() && !this.all[k].touched) rest.push(k);
    const indentOf = (k: number) => parts(this.all[k].old).indent;
    if (!rest.length || indentOf(rest[0]) <= 3) return;
    const least = Math.min(...rest.map(indentOf));
    const first = rest.findIndex((k) => indentOf(k) === least);
    const lead = Math.min(...rest.slice(0, first || 1).map(indentOf));
    rest.forEach((k, n) => shift(this.all[k], -(n < first ? lead : least)));
  }

  /** Writes the changes back, once lists and rules around them still read as they did. */
  apply() {
    this.settle();
    const changes: ChangeSpec[] = [];
    this.all.forEach((l, i) => {
      if (l.gone) changes.push({ from: l.from - 1, to: l.from + l.old.length });
      if (l.gone || (l.text === l.old && !l.gap)) return;
      const [a, b] = [l.old, l.text];
      let end = 0;
      while (end < a.length && end < b.length && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
      let start = 0;
      while (start < a.length - end && start < b.length - end && a[start] === b[start]) start++;
      const quoted = l.gap && i > 0 && /^\s*>/.test(l.text) && /^\s*>/.test(this.all[i - 1].text);
      const gap = l.gap ? (quoted ? l.text.match(QUOTES)![0].trimEnd() : '') + '\n' : '';
      if (gap) changes.push({ from: l.from, insert: gap });
      if (a !== b) changes.push({ from: l.from + start, to: l.from + a.length - end, insert: b.slice(start, b.length - end) });
    });
    if (changes.length) {
      // A cursor at the start of a line ends up after what was put there.
      const set = this.state.changes(changes);
      this.view.dispatch({ changes: set, selection: this.state.selection.map(set, 1), scrollIntoView: true });
    }
    this.view.focus();
  }

  private read() {
    const starts: number[] = [];
    let text = '';
    for (const l of this.all) {
      if (l.gap) text += '\n';
      starts.push(l.gone ? -1 : text.length);
      if (!l.gone) text += l.text + '\n';
    }
    const index = new Map(starts.map((s, i) => [s, i]));
    const tree = markdownLanguage.parser.parse(text);
    const lineOf = (pos: number) => {
      const s = text.lastIndexOf('\n', pos - 1) + 1;
      return index.get(s) ?? -1;
    };
    return { tree, lineOf };
  }

  /**
   * Markdown reads a line by what is above it: "2." straight under text is text, and "---" (or an
   * empty bullet) under it makes a heading. Those get a new number, or a blank line before them
   * (as does text that would become a row of the table above it).
   * Numbered lists that were touched then count up again.
   */
  private settle() {
    if (!this.all.some((l) => l.touched)) return;
    const marks = (tree: Tree, lineOf: (pos: number) => number) => {
      const items = new Set<number>();
      const under = new Set<number>();
      const rows = new Set<number>();
      tree.iterate({
        enter: (n) => {
          if (n.name === 'ListMark') items.add(lineOf(n.from));
          else if (n.name === 'HeaderMark' && n.node.parent!.name.startsWith('Setext')) under.add(lineOf(n.from));
          else if (n.name === 'TableRow') rows.add(lineOf(n.from));
        },
      });
      return { items, under, rows };
    };
    const was = marks(this.tree, (pos) => this.at(pos));
    let now = this.read();
    for (let round = 0; round < 6; round++) {
      const is = marks(now.tree, now.lineOf);
      let fixed = false;
      this.all.forEach((l, i) => {
        if (((is.under.has(i) && !was.under.has(i)) || (is.rows.has(i) && !was.rows.has(i))) && !l.gap && !l.gone) fixed = l.gap = true;
        else if (!is.items.has(i) && (l.touched || was.items.has(i)) && kindOf(l.text) && !l.gap) {
          const { lead, indent, mark, box, rest } = parts(l.text);
          if (/^\d/.test(mark) && !/^1[.)]/.test(mark)) {
            l.text = lead + ' '.repeat(indent) + mark.replace(/^\d+/, '1') + box + rest;
            l.touched = fixed = true;
          } else if (l.touched) fixed = l.gap = true;
        }
      });
      if (!fixed) break;
      now = this.read();
    }
    // The items left of a list that lost some count on, if it counted before.
    const kin = new Set<number>();
    this.tree.iterate({
      enter: (ref) => {
        if (ref.name !== 'OrderedList') return;
        const items = ref.node.getChildren('ListItem').map((n) => this.at(n.from));
        const nums = items.map((i) => parseInt(parts(this.all[i].old).mark, 10));
        if (items.some((i) => this.all[i].touched) && nums.every((n, k) => n === nums[0] + k)) for (const i of items) kin.add(i);
      },
    });
    now.tree.iterate({
      enter: (ref) => {
        if (ref.name !== 'OrderedList') return;
        const items = ref.node.getChildren('ListItem').map((n) => ({ i: now.lineOf(n.from), last: now.lineOf(n.to) }));
        if (items.some((x) => x.i < 0) || !items.some((x) => this.all[x.i].touched || kin.has(x.i))) return;
        const first = this.all[items[0].i];
        const nested = ref.node.parent?.name === 'ListItem';
        let n = (first.touched || nested) && !this.keeps.has(items[0].i) ? 1 : parseInt(parts(first.text).mark, 10);
        for (const { i, last } of items) {
          const l = this.all[i];
          const { lead, indent, mark, box, rest } = parts(l.text);
          const next = mark.replace(/^\d+/, String(n++));
          l.text = lead + ' '.repeat(indent) + next + box + rest;
          const by = next.length - mark.length;
          if (by) for (let k = i + 1; k <= last; k++) if (parts(this.all[k].text).indent >= indent + mark.length) shift(this.all[k], by);
        }
      },
    });
  }
  /** Lines whose own number stays when they start a list. */
  readonly keeps = new Set<number>();
}

/** Paragraph (0) or heading 1-6. A heading inside a quote or list keeps the quote or bullet. */
export function setHeading(view: EditorView, level: number) {
  const lines = new Lines(view);
  const picked = lines.selected().filter((i) => !lines.solid(i));
  for (const i of picked) {
    const l = lines.all[i];
    const m = l.text.match(BLOCK_PREFIX)!;
    // A heading made by the line under it ("===" or "---") is written the usual way.
    const at = l.from + m[1].length;
    const setext = ['SetextHeading1', 'SetextHeading2'].map((n) => enclosing(view.state, at, l.from + l.old.length, n)).find((n) => n);
    if (setext) lines.all[lines.at(setext.to)].gone = true;
    if (l.gone || (!level && !m[2] && !setext)) continue;
    // A checkbox can't hold a heading: it gives way to it.
    const before = level ? m[1].replace(/\[[ xX]\]\s+$/, '') : m[1];
    l.text = before + (level ? '#'.repeat(level) + ' ' : '') + l.text.slice(m[0].length);
    l.touched = true;
    if (kindOf(l.text) === '1. ') lines.keeps.add(i);
    // As plain text it would join the quote or list item above it.
    for (const name of ['Blockquote', 'ListItem'] as const)
      if (!level && !picked.includes(i - 1) && lines.in(i - 1, name) && !lines.in(i, name) && lines.all[i - 1].old.replace(/[>\s]/g, '')) l.gap = true;
  }
  lines.apply();
}

const INDENT = /^\s*/;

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
  if (prefix === '> ') toggleQuote(view);
  else toggleList(view, prefix);
}

function toggleList(view: EditorView, prefix: LinePrefix) {
  const lines = new Lines(view);
  const picked = lines.selected().filter((i) => !lines.solid(i));
  const remove = picked.length > 0 && picked.every((i) => kindOf(lines.all[i].old) === prefix);
  for (const i of picked) {
    const l = lines.all[i];
    if (!remove && kindOf(l.old) === prefix) continue;
    const { mark } = parts(l.old);
    const next = remove ? '' : prefix === '1. ' ? '1. ' : '- ';
    // What is nested under an item stays under it, at the place its new marker needs.
    const item = mark ? lines.starts(i) : null;
    if (item) lines.shiftUnder(i, item, (next ? next.length : 0) - markWidth(mark), parts(l.old).indent + markWidth(mark));
  }
  for (const i of picked) {
    const l = lines.all[i];
    if (!remove && kindOf(l.old) === prefix) continue;
    const { lead, indent, rest } = parts(l.text);
    // A checkbox can't stand before a heading: the heading gives way to it.
    const text = prefix === '- [ ] ' && !remove ? rest.replace(/^#{1,6}\s+/, '') : rest;
    l.text = lead + ' '.repeat(indent) + (remove ? '' : prefix) + text;
    l.touched = true;
    if (!remove) continue;
    if (!picked.includes(i - 1) && lines.in(i - 1, 'ListItem')) l.gap = true;
    // A number straight under plain text would read as more of that text.
    const below = lines.all[i + 1];
    if (below && !picked.includes(i + 1) && kindOf(below.old) === '1. ') below.gap = true;
  }
  lines.apply();
}

/** A quote mark at the start of a line, or after a bullet. */
const QUOTE_MARK = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)?)>[ \t]?/;

function toggleQuote(view: EditorView) {
  const lines = new Lines(view);
  const set = new Set(lines.selected());
  // A code block or table is quoted whole: cut in two it would be neither.
  for (const i of [...set]) {
    const block = lines.solid(i);
    if (block) for (let k = lines.at(block.from); k <= lines.at(block.to); k++) set.add(k);
  }
  const picked = [...set].sort((a, b) => a - b);
  const marked = (i: number) => QUOTE_MARK.test(lines.all[i].old);
  const remove = picked.length > 0 && picked.every((i) => marked(i) || lines.in(i, 'Blockquote'));
  // A nested item is quoted where it stands, inside the item it is under.
  const indentOf = (i: number) => columns(lines.all[i].old.match(INDENT)![0]);
  const filled = picked.filter((i) => lines.all[i].old.trim());
  const least = Math.min(...filled.map(indentOf));
  const base = filled.length && lines.in(filled[0], 'ListItem') && least < Infinity ? least : 0;
  // Four spaces after the quote mark would make it code: lines before the first at the base move out.
  const lead = filled.slice(0, base === least ? filled.findIndex((i) => indentOf(i) === least) : undefined);
  const out = Math.min(...lead.map(indentOf)) - base;
  for (const i of picked) {
    const l = lines.all[i];
    if (remove) l.text = l.text.replace(QUOTE_MARK, '$1');
    else {
      if (lead.includes(i) && indentOf(filled[0]) - base > 3) shift(l, -out);
      const text = l.text.trim() ? l.text.replace(INDENT, (m) => ' '.repeat(Math.max(0, columns(m) - base))) : '';
      l.text = ' '.repeat(base) + (text ? '> ' + text : picked.length > 1 ? '>' : '> ');
    }
    l.touched = true;
    if (kindOf(l.text) === '1. ') lines.keeps.add(i);
    if (remove && !set.has(i - 1) && lines.in(i - 1, 'Blockquote') && lines.all[i - 1].old.replace(/[>\s]/g, '')) l.gap = true;
    const below = lines.all[i + 1];
    if (remove && !set.has(i + 1)) lines.flush(i);
    if (!below || set.has(i + 1) || !below.old.trim() || marked(i + 1)) continue;
    // Text under the selection keeps what it was: quoted, or not.
    if (lines.in(i + 1, 'Blockquote')) {
      if (remove) below.text = below.text.replace(INDENT, '$&> ');
    } else if (!remove && enclosing(view.state, l.from + l.old.length, below.from + below.old.match(INDENT)![0].length + 1, 'Paragraph')) below.gap = true;
  }
  lines.apply();
}

/** What comes before a node; inside a quote there are quote marks in between. */
function previous(node: SyntaxNode): SyntaxNode | null {
  let n = node.prevSibling;
  while (n?.name === 'QuoteMark') n = n.prevSibling;
  return n;
}

/** Tab and Shift+Tab on list items: one level in or out, with what is under them. False outside lists. */
export function nestList(view: EditorView, dir: 1 | -1): boolean {
  const lines = new Lines(view);
  const picked = lines.selected();
  if (!picked.length || !picked.every((i) => lines.in(i, 'ListItem') && !lines.solid(i))) return false;
  const items = picked.flatMap((i) => lines.starts(i) ?? []);
  if (!items.length) return false;
  const moved = new Map<number, number>();
  for (const item of items) {
    if (items.some((o) => o !== item && o.from <= item.from && o.to >= item.to)) continue;
    const i = lines.at(item.from);
    const { indent } = parts(lines.all[i].old);
    let to: number | undefined;
    if (dir > 0) {
      // It goes under the item before it, so the first item of a list stays where it is.
      const list = item.parent!;
      const beside = previous(list);
      const before = previous(item) ?? (/List$/.test(beside?.name ?? '') ? beside!.getChildren('ListItem').at(-1) : null);
      if (before && items.some((o) => o.from === before.from)) to = moved.get(before.from);
      else if (before) {
        const p = parts(lines.all[lines.at(before.from)].old);
        to = p.indent + markWidth(p.mark);
      }
    } else {
      const parent = item.parent?.parent;
      if (parent?.name === 'ListItem') to = parts(lines.all[lines.at(parent.from)].old).indent;
    }
    if (to === undefined) continue;
    moved.set(item.from, to);
    const by = to - indent;
    shift(lines.all[i], by);
    lines.shiftUnder(i, item, by, indent + 1);
    lines.all[i].touched = true;
  }
  if (moved.size) lines.apply();
  return true;
}

/**
 * Where a block of its own (code, a table, a rule) goes: under the line the cursor is on, or on it
 * when it is blank, inside the same quote or list item. With `apart` it stands clear of the text
 * around it, which it would otherwise be read as part of.
 */
export function blockBelow(state: EditorState, block: string[], apart: boolean): { from: number; to: number; insert: string; start: number; end: number } {
  const { doc } = state;
  const tree = treeTo(state, doc.length);
  let line = doc.lineAt(state.selection.main.to);
  const whole = solid(tree, line);
  if (whole && whole.name !== 'HorizontalRule') line = doc.lineAt(whole.to);
  const quotes = line.text.match(QUOTES)![0];
  const blank = !line.text.slice(quotes.length).trim();
  let lead = quotes;
  if (!blank) {
    const item = itemAt(tree, line.from + quotes.length + line.text.slice(quotes.length).match(INDENT)![0].length);
    const p = item && parts(doc.lineAt(item.from).text);
    if (p) lead = quotes + ' '.repeat(p.indent + markWidth(p.mark));
  }
  if (lead.includes('>') && !/\s$/.test(lead)) lead += ' ';
  const filled = (n: number) => n >= 1 && n <= doc.lines && !!doc.line(n).text.replace(/^[>\s]+/, '');
  const gap = lead.trimEnd() + '\n';
  const before = blank ? (apart && filled(line.number - 1) ? gap : '') : '\n' + (apart ? gap : '');
  const text = block.map((l) => lead + l).join('\n');
  const after = line.number === doc.lines ? (apart ? '\n\n' : '\n') : apart && filled(line.number + 1) ? '\n' + lead.trimEnd() : '';
  const from = blank ? line.from : line.to;
  return { from, to: line.to, insert: before + text + after, start: from + before.length, end: from + before.length + text.length };
}

/** A rule under the cursor's line, with the cursor on the line after it. */
export function insertRule(view: EditorView) {
  const { from, to, insert, end } = blockBelow(view.state, ['---'], true);
  // At the end of the note two lines come after it: the cursor goes on the second, clear of it.
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: insert.slice(end - from) === '\n\n' ? end + 2 : end + 1 }, scrollIntoView: true });
  view.focus();
}

function apply(view: EditorView, changes: ChangeSpec[]) {
  const set = view.state.changes(changes);
  view.dispatch({ changes: set, selection: view.state.selection.map(set, 1) });
}

/**
 * Code block: puts the selected lines in one, or opens an empty one under the
 * cursor's line. Inside a code block it takes the selected lines out, or the whole block when nothing is selected.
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
    const { from, to, insert, start } = blockBelow(state, ['```', '', '```'], false);
    // The cursor goes on the line between the fences.
    const lead = insert.slice(start - from).indexOf('`');
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: start + 2 * lead + 4 }, scrollIntoView: true });
  } else {
    let a = doc.lineAt(r.from);
    let b = doc.lineAt(r.to);
    // A code block or table that is partly selected goes in whole.
    const tree = treeTo(state, doc.length);
    const [first, last] = [solid(tree, a), solid(tree, b)];
    if (first) a = doc.lineAt(first.from);
    if (last) b = doc.lineAt(last.to);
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
