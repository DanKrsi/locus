import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { formatState, toggleWrap, type InlineMark } from './format.ts';
import { BOLD, CODE, ITALIC, STRIKE, copyText, inlineTokens, pasteText } from './inline.ts';

const parse = (s: string) => markdownLanguage.parser.parse(s);
const slice = (s: string) => (a: number, b: number) => s.slice(a, b);
const read = (s: string) => inlineTokens(parse(s), slice(s), 0, s.length);
/** What is seen: each character with its formatting. A space's formatting can't be seen. */
const shown = (s: string) =>
  read(s)
    .filter((t) => t.kind === 'text' || t.kind === 'space')
    .map((t) => ({ ch: t.text, style: t.kind === 'space' ? 0 : t.style, from: t.from, to: t.to }));
const plain = (list: { ch: string; style: number }[]) => list.map((c) => `${c.ch}${c.ch.trim() ? c.style : ''}`).join(' ');

function note(doc: string, from: number, to: number) {
  const view = {
    state: EditorState.create({ doc, selection: EditorSelection.single(from, to), extensions: [markdown({ base: markdownLanguage })] }),
    dispatch(spec: TransactionSpec) {
      this.state = this.state.update(spec).state;
      ensureSyntaxTree(this.state, this.state.doc.length, 1000);
    },
    focus() {},
  };
  ensureSyntaxTree(view.state, doc.length, 1000);
  return view as unknown as EditorView & { state: EditorState };
}
const marked = (s: string) => {
  const from = s.indexOf('«');
  return { doc: s.replace(/[«»]/g, ''), from, to: s.indexOf('»') - 1 };
};
const toggled = (s: string, times = 1, mark: InlineMark = '**') => {
  const { doc, from, to } = marked(s);
  const v = note(doc, from, to);
  for (let i = 0; i < times; i++) toggleWrap(v, mark);
  return v.state.doc.toString();
};
const copied = (s: string) => {
  const { doc, from, to } = marked(s);
  return copyText(parse(doc), slice(doc), from, to);
};
const pasted = (s: string, insert: string) => {
  const { doc, from, to } = marked(s);
  const e = pasteText(parse(doc), parse(insert), slice(doc), doc.length, from, to, insert)!;
  return doc.slice(0, e.from) + e.insert.slice(0, e.cursor - e.from) + '|' + e.insert.slice(e.cursor - e.from) + doc.slice(e.to);
};

test('bold over text that is partly bold covers all of it, and comes off all of it', () => {
  for (const s of ['«one **two» three**', '**«two** three»', '«**two** three»', '«one **two»**', '**one «two** three»']) {
    const { doc, from, to } = marked(s);
    const v = note(doc, from, to);
    toggleWrap(v, '**');
    assert.equal(formatState(v.state).bold, true, s);
    assert.ok(!v.state.doc.toString().includes('****'), v.state.doc.toString());
    toggleWrap(v, '**');
    const chars = shown(v.state.doc.toString());
    const r = v.state.selection.main;
    assert.ok(chars.every((c) => c.to <= r.from || c.from >= r.to || !(c.style & BOLD)), v.state.doc.toString());
  }
  assert.equal(toggled('**«two** three»'), '**two three**');
  assert.equal(toggled('**«two** three»', 2), 'two three');
  // Marks doubled by an earlier version come off together.
  assert.equal(toggled('«****two** three**»'), 'two three');
  assert.equal(toggled('«**one** **two**»'), 'one two');
  assert.equal(toggled('«one ~~two» three~~'), '**one ~~two~~** ~~three~~');
});

test('a copy has whole formatting where the selection cut through it', () => {
  assert.equal(copied('«say **hello»** there'), 'say **hello**');
  assert.equal(copied('**one «two** three»'), '**two** three');
  assert.equal(copied('**one« two** three»'), ' **two** three');
  assert.equal(copied('**one «two» three**'), 'two');
  assert.equal(copied('«see [the» site](https://example.com)'), 'see [the](https://example.com)');
  assert.equal(copied('«a **b** c»'), 'a **b** c');
});

test('formatted text pasted into or beside formatting shows no marks', () => {
  assert.equal(pasted('**one «two»**', 'say **hello**'), '**one** say **hello|**');
  assert.equal(pasted('**one «two» three**', '**x**'), '**one x| three**');
  assert.equal(pasted('**«two»** three', 'say **hello**'), 'say **hello|** three');
  assert.equal(pasted('**one**«»', '**two**'), '**onetwo|**');
  assert.equal(pasted('«x»word', '**Note:**'), '**Note**:|word');
  const code = marked('```\n«x»\n```');
  assert.equal(pasteText(parse(code.doc), parse('**a**'), slice(code.doc), code.doc.length, code.from, code.to, '**a**'), null);
});

test('any mix of formatting survives formatting, copying and pasting', () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const samples = ['one **two** three', '**one two** three *four*', '***both*** and **bold *inner* bold**', '*it **strong** it* ~~gone~~ x', '`code` **b** `c`', 'a **`code` b** c', '**a** *b* ~~c~~ d', 'see [the **big** site](https://e.com) now', '**x [link](https://e.com) y** z', '*a*b**c**d', '**a\nb** c\nd *e*', '~~one **two** three~~ four'];
  const marks: [InlineMark, number][] = [['**', BOLD], ['*', ITALIC], ['~~', STRIKE], ['`', CODE]];
  for (let k = 0; k < 20000; k++) {
    const doc = samples[rnd(samples.length)];
    const from = rnd(doc.length);
    const to = from + 1 + rnd(doc.length - from);
    const before = shown(doc);
    const hit = (c: { from: number; to: number }) => c.from < to && c.to > from;
    const where = `${JSON.stringify(doc)} ${from}-${to}`;

    const [mark, bit] = marks[rnd(4)];
    const v = note(doc, from, to);
    toggleWrap(v, mark);
    const letters = before.filter((c) => hit(c) && c.ch.trim());
    const on = !letters.every((c) => c.style & bit);
    const now = v.state.doc.toString();
    // Formatting that changes inside a word may take in the whole word; no mark may ever show.
    const inWord = (str: string, at: number) => /\w/.test(str[at - 1] ?? '') && /\w/.test(str[at] ?? '');
    assert.equal(shown(now).map((c) => c.ch).join(''), before.map((c) => c.ch).join(''), `${mark} on ${where} gave ${JSON.stringify(now)}`);
    const seenDoc = before.map((c) => c.ch).join('');
    const place = (at: number) => before.filter((c) => c.to <= at).length;
    if (!inWord(seenDoc, place(from)) && !inWord(seenDoc, place(to))) assert.equal(plain(shown(now)), plain(before.map((c) => (hit(c) ? { ...c, style: on ? c.style | bit : c.style & ~bit } : c))), `${mark} on ${where} gave ${JSON.stringify(now)}`);

    const copy = copyText(parse(doc), slice(doc), from, to);
    const want = before.filter(hit);
    if (!want.length) continue;
    const got = shown(copy);
    assert.equal(got.map((c) => c.ch).join(''), want.map((c) => c.ch).join(''), `copy of ${where} gave ${JSON.stringify(copy)}`);

    const target = samples[rnd(samples.length)];
    const a = rnd(target.length + 1);
    const b = a + rnd(target.length + 1 - a);
    const edit = pasteText(parse(target), parse(copy), slice(target), target.length, a, b, copy);
    if (!edit) continue;
    const result = target.slice(0, edit.from) + edit.insert + target.slice(edit.to);
    const old = shown(target);
    const expected = [...old.filter((c) => c.to <= a), ...got, ...old.filter((c) => c.from >= b)];
    // Bold code right against a letter can't be written in markdown: only that it is code is kept.
    const seen = (list: typeof got) => plain(list.map((c) => (c.style & CODE ? { ...c, style: CODE } : c)));
    const what = `pasting ${JSON.stringify(copy)} over ${a}-${b} of ${JSON.stringify(target)} gave ${JSON.stringify(result)}`;
    assert.equal(shown(result).map((c) => c.ch).join(''), expected.map((c) => c.ch).join(''), what);
    const letters2 = expected.map((c) => c.ch).join('');
    const at = old.filter((c) => c.to <= a).length;
    if (!inWord(letters2, at) && !inWord(letters2, at + got.length)) assert.equal(seen(shown(result)), seen(expected), `pasting ${JSON.stringify(copy)} over ${a}-${b} of ${JSON.stringify(target)} gave ${JSON.stringify(result)}`);
  }
});
