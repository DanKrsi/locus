// Bold, italic, strikethrough and inline code as a style on each character, and back to markdown.
// Formatting, copying and pasting work on the styles, so any overlap comes out as well-formed
// markup: marks are always paired, never doubled, and never left showing as text.
import type { SyntaxNode, Tree } from '@lezer/common';
import { markdownLanguage } from '@codemirror/lang-markdown';

export const BOLD = 1;
export const ITALIC = 2;
export const STRIKE = 4;
export const CODE = 8;

const STYLE: Record<string, number> = { StrongEmphasis: BOLD, Emphasis: ITALIC, Strikethrough: STRIKE, InlineCode: CODE };
const MARKS: [number, string][] = [
  [BOLD, '**'],
  [ITALIC, '*'],
  [STRIKE, '~~'],
];
/** Pieces that stay whole. */
const ATOMS = new Set(['Escape', 'Entity', 'Autolink', 'HTMLTag', 'URL', 'Image', 'HardBreak', 'QuoteMark']);
/** Pieces that take the formatting of what is on both sides, like a space. */
const NEUTRAL = new Set(['Image', 'HardBreak', 'QuoteMark']);

export interface Token {
  from: number;
  to: number;
  text: string;
  style: number;
  /** open and close are the two halves of a link's own markup, around its label. */
  kind: 'text' | 'space' | 'open' | 'close';
}

type Slice = (from: number, to: number) => string;

/** [from, to) widened to take in every inline construct and word it touches. */
export function inlineRegion(tree: Tree, text: Slice, from: number, to: number): { from: number; to: number } {
  for (let grown = true; grown; ) {
    grown = false;
    tree.iterate({
      from,
      to,
      enter: (n) => {
        if (!(n.name in STYLE) && n.name !== 'Link' && n.name !== 'Image' && n.name !== 'Escape') return;
        if (n.from < from || n.to > to) {
          from = Math.min(from, n.from);
          to = Math.max(to, n.to);
          grown = true;
        }
      },
    });
    const letter = (at: number) => at >= 0 && /[\p{L}\p{N}]/u.test(text(at, at + 1));
    for (; letter(from - 1); grown = true) from--;
    for (; letter(to); grown = true) to++;
  }
  return { from, to };
}

/** The characters of [from, to) with their styles; the marks that make the styles are left out. */
export function inlineTokens(tree: Tree, text: Slice, from: number, to: number): Token[] {
  const pieces = new Map<number, { to: number; kind: Token['kind'] | 'mark' }>();
  const styled: { from: number; to: number; bit: number }[] = [];
  tree.iterate({
    from,
    to,
    enter: (n) => {
      if (n.from < from || n.to > to || n.from === n.to) return;
      if (n.name in STYLE) {
        const mark = n.name === 'InlineCode' ? 'CodeMark' : n.name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark';
        const marks = n.node.getChildren(mark);
        if (marks.length < 2) return;
        styled.push({ from: n.from, to: n.to, bit: STYLE[n.name] });
        for (const m of [marks[0], marks[marks.length - 1]]) pieces.set(m.from, { to: m.to, kind: 'mark' });
      } else if (n.name === 'Link') {
        const marks = n.node.getChildren('LinkMark');
        if (marks.length < 2) return;
        pieces.set(n.from, { to: marks[0].to, kind: 'open' });
        pieces.set(marks[1].from, { to: n.to, kind: 'close' });
      } else if (ATOMS.has(n.name)) {
        if (!pieces.has(n.from)) pieces.set(n.from, { to: n.to, kind: NEUTRAL.has(n.name) ? 'space' : 'text' });
        return false;
      }
    },
  });
  const all = text(from, to);
  const styles = new Uint8Array(to - from);
  for (const s of styled) for (let i = s.from - from; i < s.to - from; i++) styles[i] |= s.bit;
  const out: Token[] = [];
  for (let pos = from; pos < to; ) {
    const piece = pieces.get(pos);
    const end = piece?.to ?? pos + 1;
    if (piece?.kind !== 'mark') {
      const t = all.slice(pos - from, end - from);
      out.push({ from: pos, to: end, text: t, style: styles[pos - from], kind: piece?.kind ?? (/\s/.test(t) ? 'space' : 'text') });
    }
    pos = end;
  }
  return out;
}

const isPunct = (s: string) => /^[^\p{L}\p{N}\s]/u.test(s);

/** Settles styles where markdown can't carry them; `prev` and `next` are the characters either side. */
function settle(input: Token[], prev: string, next: string, inLabels: boolean): Token[] {
  const tokens = input.map((t) => ({ ...t }));
  const n = tokens.length;
  // "**Note:**text" isn't bold in markdown: a mark between punctuation and a letter doesn't count.
  // The punctuation at that edge goes plain, which can hardly be seen.
  const outside = [{ text: prev, style: 0, kind: 'text' }, { text: next, style: 0, kind: 'text' }];
  for (const [bit] of MARKS)
    for (const dir of [1, -1] as const)
      for (let i = dir > 0 ? 0 : n - 1; i >= 0 && i < n; i += dir) {
        const t = tokens[i];
        const p = tokens[i - dir] ?? outside[dir > 0 ? 0 : 1];
        if (t.kind !== 'text' || !(t.style & bit) || p.style & bit || p.kind !== 'text' || !p.text) continue;
        if (p.style & CODE || !/^[\p{L}\p{N}]/u.test(p.text)) continue;
        if (isPunct(t.text) && !(t.style & CODE)) t.style &= ~bit;
        // A code mark is punctuation too: code against a letter goes plain whole.
        else for (let k = i; tokens[k] && tokens[k].style & CODE && tokens[k].style & bit; k += dir) tokens[k].style &= ~bit;
      }
  // A link is formatted from outside only when the same formatting goes on beside it.
  const pairs: [number, number][] = [];
  const opens: number[] = [];
  tokens.forEach((t, i) => {
    if (t.kind === 'open') opens.push(i);
    else if (t.kind === 'close' && opens.length) pairs.push([opens.pop()!, i]);
  });
  for (const [a, b] of pairs) {
    const label = tokens.slice(a + 1, b);
    const common = !inLabels && label.some((t) => t.kind === 'text') ? label.reduce((s, t) => s & t.style, ~CODE & 15) : 0;
    tokens[a].style = tokens[b].style = common;
  }
  // Nor does a mark count between a link's bracket and a letter: there it goes inside the label.
  for (const [a, b] of pairs)
    for (const t of [tokens[a - 1] ?? outside[0], tokens[b + 1] ?? outside[1]])
      if (t.kind === 'text' && /^[\p{L}\p{N}]/u.test(t.text) && !(t.style & CODE)) {
        tokens[a].style &= t.style;
        tokens[b].style &= t.style;
      }
  // A mark can't stand beside a space inside it: spaces keep only what both sides have.
  for (let i = 0; i < n; i++) {
    if (tokens[i].kind !== 'space') continue;
    let end = i;
    while (end < n && tokens[end].kind === 'space') end++;
    const inner = (t: Token | undefined, edge: Token['kind']) => (t && t.kind !== edge ? t.style : 0);
    const l = tokens[i - 1];
    const r = tokens[end];
    // At the edge of a label the space belongs to the label.
    const both = (l?.kind === 'open' ? l.style : inner(l, 'open')) & (r?.kind === 'close' ? r.style : inner(r, 'close'));
    const run = tokens.slice(i, end).reduce((s, t) => s & t.style, both);
    for (; i < end; i++) tokens[i].style = run;
  }
  for (const [a, b] of pairs) tokens[a].style = tokens[b].style = tokens[a].style & ((tokens[a - 1]?.style ?? 0) | (tokens[b + 1]?.style ?? 0));
  return tokens;
}

/**
 * The marks to write before each token, and after the last one. Markdown can't write every mix of
 * formatting that changes in the middle of a word ("a**~~b~~**c" shows its marks): when what comes
 * out doesn't read back as the same text, that word gets the same formatting throughout.
 */
export function inlineMarks(input: Token[], prev = '', next = ''): string[] {
  const letters = input.map((t) => t.text).join('');
  const reads = (marks: string[]) => {
    const s = prev + input.map((t, i) => marks[i] + t.text).join('') + marks[input.length] + next;
    const back = inlineTokens(markdownLanguage.parser.parse(s), (a, b) => s.slice(a, b), 0, s.length);
    return back.map((t) => t.text).join('') === prev + letters + next;
  };
  const first = write(input, prev, next);
  if (reads(first)) return first;
  const apart = write(input, prev, next, true);
  if (reads(apart)) return apart;
  const words: [number, number][] = [];
  for (let i = 0; i < input.length; i++) {
    const start = i;
    while (input[i]?.kind === 'text') i++;
    if (input.slice(start, i).some((t) => t.style !== input[start].style)) words.push([start, i]);
  }
  const even = (list: Token[], [a, b]: [number, number]) => {
    const all = list.slice(a, b).reduce((s, t) => s | t.style, 0) & ~CODE;
    return list.map((t, i) => (i >= a && i < b ? { ...t, style: t.style | all } : t));
  };
  for (const w of words.slice(0, 50)) {
    const marks = write(even(input, w), prev, next, true);
    if (reads(marks)) return marks;
  }
  const marks = write(words.reduce(even, input), prev, next, true);
  return reads(marks) ? marks : first;
}

/** `inLabels` writes a link's formatting inside its label even when it goes on beside the link. */
function write(input: Token[], prev: string, next: string, inLabels = false): string[] {
  const tokens = settle(input, prev, next, inLabels);
  const n = tokens.length;
  const has = (i: number, bit: number) => i >= 0 && i < n && !!(tokens[i].style & bit);
  const until = (i: number, bit: number) => {
    while (has(i, bit)) i++;
    return i;
  };
  let codeOpen = '';
  let codeClose = '';
  const stack: number[] = [];
  const out: string[] = [];
  for (let i = 0; i <= n; i++) {
    const want = i < n ? tokens[i].style : 0;
    let s = '';
    const close = () => {
      const bit = stack.pop()!;
      s += bit === CODE ? codeClose : MARKS.find(([b]) => b === bit)![1];
    };
    while (stack.some((bit) => !(want & bit))) close();
    // Nothing opens before a space: the mark waits for the next word.
    const starts = i < n && tokens[i].kind !== 'space';
    let open = [BOLD, ITALIC, STRIKE].filter((bit) => starts && want & bit && !stack.includes(bit));
    // Nothing can be formatted inside code, so code is always the innermost.
    if (open.length && stack.includes(CODE)) close();
    open = open.sort((a, b) => until(i, b) - until(i, a));
    if (starts && want & CODE && !stack.includes(CODE)) {
      open.push(CODE);
      if (!has(i - 1, CODE)) {
        const code = tokens.slice(i, until(i, CODE)).map((t) => t.text).join('');
        const ticks = '`'.repeat(Math.max(0, ...[...code.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
        const pad = /^`|`$/.test(code) ? ' ' : '';
        codeOpen = ticks + pad;
        codeClose = pad + ticks;
      }
    }
    for (const bit of open) {
      stack.push(bit);
      s += bit === CODE ? codeOpen : MARKS.find(([b]) => b === bit)![1];
    }
    out.push(s);
  }
  return out;
}

/** The tokens as markdown. */
export function inlineText(tokens: Token[], prev = '', next = ''): string {
  const marks = inlineMarks(tokens, prev, next);
  return tokens.map((t, i) => marks[i] + t.text).join('') + marks[tokens.length];
}

/** Drops links that have no label left. */
function wholeLinks(tokens: Token[]): Token[] {
  const drop = new Set<Token>();
  const opens: Token[] = [];
  const filled = new Set<Token>();
  for (const t of tokens) {
    if (t.kind === 'open') opens.push(t);
    else if (t.kind === 'close') {
      const o = opens.pop();
      if (!o || !filled.has(o)) {
        drop.add(t);
        if (o) drop.add(o);
      }
    } else for (const o of opens) filled.add(o);
  }
  return tokens.filter((t) => !drop.has(t));
}

/**
 * The text to copy for a selection. Where it starts or ends inside bold, italic, code or a link
 * (whose marks are hidden, so it can't be seen), the copy gets the marks that make it whole.
 */
export function copyText(tree: Tree, text: Slice, from: number, to: number): string {
  let cut = false;
  let around = 0;
  let link = false;
  tree.iterate({
    from,
    to,
    enter: (n) => {
      if (!(n.name in STYLE) && n.name !== 'Link') return;
      if (n.from >= from && n.to <= to) return;
      const [a, b] = inner(n.node);
      if (from >= a && to <= b) {
        // All inside one piece of formatting: just the words.
        if (n.name === 'Link') link = true;
        else around |= STYLE[n.name];
      } else if (n.from < to && n.to > from) cut = true;
    },
  });
  if (!cut) return text(from, to);
  const region = inlineRegion(tree, text, from, to);
  const tokens = inlineTokens(tree, text, region.from, region.to)
    .filter((t) => (t.kind === 'open' || t.kind === 'close' ? !link || (t.from >= from && t.to <= to) : t.from < to && t.to > from))
    .map((t) => ({ ...t, style: t.style & ~around }));
  return inlineText(wholeLinks(tokens));
}

/** The text of a formatted piece or link label, inside its marks. */
function inner(node: SyntaxNode): [number, number] {
  if (node.name === 'Link') {
    const marks = node.getChildren('LinkMark');
    return marks.length < 2 ? [node.from, node.to] : [marks[0].to, marks[1].from];
  }
  return [node.firstChild?.to ?? node.from, node.lastChild?.from ?? node.to];
}

/**
 * Formatted text put in place of [from, to): the paste keeps its own formatting and what is around
 * it keeps its own, whether or not they overlap. Null when the pasted text has no formatting, or it
 * goes where markdown isn't read (code, tables), so it is pasted as it is.
 */
export function pasteText(tree: Tree, pasted: Tree, text: Slice, length: number, from: number, to: number, insert: string) {
  const added = inlineTokens(pasted, (a, b) => insert.slice(a, b), 0, insert.length);
  if (!added.some((t) => t.style)) return null;
  for (const pos of [from, to])
    for (let n: SyntaxNode | null = tree.resolveInner(pos, pos === from ? 1 : -1); n; n = n.parent) if (n.name === 'InlineCode' && n.from < from && n.to > to) return null;
  return putTokens(tree, text, length, from, to, added);
}

/** Typed text put in place of [from, to) with the given formatting, whatever is around it. */
export function typeText(tree: Tree, text: Slice, length: number, from: number, to: number, insert: string, style: number) {
  const added = [...insert].map((ch): Token => ({ from: 0, to: 0, text: ch, style, kind: /\s/.test(ch) ? 'space' : 'text' }));
  return putTokens(tree, text, length, from, to, added, style);
}

/** The text of [from, to) as it is seen, without the marks of its formatting. */
export const plainText = (tree: Tree, text: Slice, from: number, to: number) =>
  inlineTokens(tree, text, from, to)
    .filter((t) => t.kind === 'text' || t.kind === 'space')
    .map((t) => t.text)
    .join('');

/** Puts text in place of [from, to). `join` formats the spaces before it too, up to text that has the same formatting. */
function putTokens(tree: Tree, text: Slice, length: number, from: number, to: number, added: Token[], join = 0) {
  for (const pos of [from, to])
    for (let n: SyntaxNode | null = tree.resolveInner(pos, pos === from ? 1 : -1); n; n = n.parent)
      if (/^(FencedCode|CodeBlock|Table|HTMLBlock|CommentBlock)$/.test(n.name)) return null;
  let start = from;
  if (join) while (start > 0 && /[ \t]/.test(text(start - 1, start))) start--;
  const region = inlineRegion(tree, text, start, to);
  const old = inlineTokens(tree, text, region.from, region.to);
  if (join) {
    const last = old.findLast((t) => t.to <= start);
    if (last) for (const t of old) if (t.from >= start && t.to <= from) t.style |= last.style & join;
  }
  const kept = (t: Token) => t.kind === 'text' || t.kind === 'space';
  const before = old.filter((t) => t.to <= from && kept(t));
  const after = old.filter((t) => t.from >= to && kept(t));
  // A link the edit cuts through stays on the label left either side of it. Only with label on
  // both sides does the paste land inside it, unless it brings a link: links can't hold links.
  const opens: Token[] = [];
  const bringsLink = added.some((t) => t.kind === 'open');
  for (const t of old) {
    if (t.kind === 'open') opens.push(t);
    if (t.kind !== 'close' || !opens.length) continue;
    const open = opens.pop()!;
    const label = (x: Token) => x.from >= open.to && x.to <= t.from;
    const wrap = (list: Token[], start: boolean, end: boolean) => {
      const first = list.findIndex(label);
      const last = list.findLastIndex(label);
      if (first < 0) return;
      if (end) list.splice(last + 1, 0, { ...t });
      if (start) list.splice(first, 0, { ...open });
    };
    const through = before.some(label) && after.some(label) && !bringsLink;
    wrap(before, true, !through);
    wrap(after, !through, true);
  }
  const tokens = [...before, ...added, ...after];
  const marks = inlineMarks(tokens, text(Math.max(0, region.from - 1), region.from), text(region.to, Math.min(length, region.to + 1)));
  let out = '';
  let cursor = 0;
  const last = added[added.length - 1] ?? before[before.length - 1];
  tokens.forEach((t, i) => {
    out += marks[i] + t.text;
    if (t === last) cursor = out.length;
  });
  out += marks[tokens.length];
  return { from: region.from, to: region.to, insert: out, cursor: region.from + cursor };
}
