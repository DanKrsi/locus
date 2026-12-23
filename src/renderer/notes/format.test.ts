import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { formatState, nestList, setHeading, toggleCodeBlock, toggleLinePrefix, toggleWrap } from './format.ts';

/** A note with the selection marked by | (cursor) or « and ». Returns a stand-in for the editor. */
function note(marked: string) {
  const anchor = marked.search(/[|«]/);
  const cursor = marked[anchor] === '|';
  const doc = marked.replace(/[|«»]/g, '');
  const head = cursor ? anchor : marked.indexOf('»') - 1;
  const view = {
    state: EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [markdown({ base: markdownLanguage })] }),
    dispatch(spec: TransactionSpec) {
      this.state = this.state.update(spec).state;
      ensureSyntaxTree(this.state, this.state.doc.length, 1000);
    },
    focus() {},
  };
  ensureSyntaxTree(view.state, doc.length, 1000);
  return view as unknown as EditorView & { state: EditorState };
}
const text = (v: EditorView) => v.state.doc.toString();

test('bold wraps a selection and unwraps it again', () => {
  const v = note('say «hello» there');
  toggleWrap(v, '**');
  assert.equal(text(v), 'say **hello** there');
  assert.equal(formatState(v.state).bold, true);
  toggleWrap(v, '**');
  assert.equal(text(v), 'say hello there');
});

test('italic on bold text keeps the bold', () => {
  const v = note('**«hello»**');
  toggleWrap(v, '*');
  assert.equal(text(v), '***hello***');
  const f = formatState(v.state);
  assert.deepEqual([f.bold, f.italic], [true, true]);
  toggleWrap(v, '*');
  assert.equal(text(v), '**hello**');
});

test('un-bolding part of a phrase leaves the rest bold', () => {
  const middle = note('**one «two» three**');
  toggleWrap(middle, '**');
  assert.equal(text(middle), '**one** two **three**');
  const start = note('**«one» two**');
  toggleWrap(start, '**');
  assert.equal(text(start), 'one **two**');
});

test('a cursor inside bold text removes the bold; elsewhere it opens a pair', () => {
  const inside = note('a **bo|ld** b');
  toggleWrap(inside, '**');
  assert.equal(text(inside), 'a bold b');
  const empty = note('a | b');
  toggleWrap(empty, '**');
  assert.equal(text(empty), 'a **** b');
  assert.equal(empty.state.selection.main.head, 4);
});

test('each line of a selection is formatted separately, after its bullet', () => {
  const v = note('«- one\n- two»');
  toggleWrap(v, '**');
  assert.equal(text(v), '- **one**\n- **two**');
});

test('the text of a link can be formatted without breaking the link', () => {
  const v = note('see [«spec»](/docs/spec.pdf#page=2) now');
  toggleWrap(v, '*');
  assert.equal(text(v), 'see [*spec*](/docs/spec.pdf#page=2) now');
});

test('lists change kind in place and the same button removes them', () => {
  const v = note('«one\ntwo»');
  toggleLinePrefix(v, '- ');
  assert.equal(text(v), '- one\n- two');
  toggleLinePrefix(v, '1. ');
  assert.equal(text(v), '1. one\n2. two');
  toggleLinePrefix(v, '- [ ] ');
  assert.equal(text(v), '- [ ] one\n- [ ] two');
  toggleLinePrefix(v, '- [ ] ');
  assert.equal(text(v), 'one\ntwo');
});

test('a nested item keeps its indent when its kind changes', () => {
  const v = note('- one\n  - t|wo');
  toggleLinePrefix(v, '1. ');
  assert.equal(text(v), '- one\n  1. two');
});

test('Tab nests a list item and Shift+Tab brings it back; not outside lists', () => {
  const v = note('- one\n- t|wo');
  assert.equal(nestList(v, 1), true);
  assert.equal(text(v), '- one\n  - two');
  nestList(v, -1);
  assert.equal(text(v), '- one\n- two');
  assert.equal(nestList(note('plain| text'), 1), false);
});

test('a heading inside a quote or list keeps the quote or bullet', () => {
  const q = note('> quo|ted');
  setHeading(q, 2);
  assert.equal(text(q), '> ## quoted');
  assert.equal(formatState(q.state).heading, 2);
  setHeading(q, 0);
  assert.equal(text(q), '> quoted');
  const l = note('- it|em');
  setHeading(l, 3);
  assert.equal(text(l), '- ### item');
});

test('the toolbar state names the list kind and quote at the cursor', () => {
  assert.equal(formatState(note('- [ ] to|do').state).list, 'task');
  assert.equal(formatState(note('1. fi|rst').state).list, 'number');
  assert.equal(formatState(note('- bul|let').state).list, 'bullet');
  assert.equal(formatState(note('> quo|te').state).quote, true);
  assert.equal(formatState(note('pla|in').state).list, null);
});

const after = (marked: string, run: (v: EditorView) => void) => {
  const v = note(marked);
  run(v);
  return text(v);
};
const quote = (v: EditorView) => toggleLinePrefix(v, '> ');

test('the quote button takes out just the selected lines, with or without their own ">"', () => {
  // A line straight under a quote belongs to it: the button is lit, and takes it out.
  const v = note('> a\n«b»\n\n> c');
  assert.equal(formatState(v.state).quote, true);
  quote(v);
  assert.equal(text(v), '> a\n\nb\n\n> c');
  assert.equal(formatState(v.state).quote, false);
  quote(v);
  assert.equal(text(v), '> a\n\n> b\n\n> c');
  assert.equal(after('> a\n> «b»\n> c', quote), '> a\n\nb\n> c');
  assert.equal(after('> a\n> b|\nc', quote), '> a\n\nb\n> c');
  assert.equal(after('«> a\nb»', quote), 'a\nb');
  assert.equal(after('> |a', quote), 'a');
  // Quoting a line leaves the text under it as it was.
  assert.equal(after('«a»\nb', quote), '> a\n\nb');
});

test('a cursor at the start of a line stays with its text when the line leaves the quote', () => {
  for (const marked of ['> a\n|b', '> a\n|> b']) {
    const v = note(marked);
    quote(v);
    assert.equal(v.state.doc.lineAt(v.state.selection.main.head).text, 'b');
  }
});

test('an item taken out of a list is its own paragraph', () => {
  assert.equal(after('- a\n- «b»\n- c', (v) => toggleLinePrefix(v, '- ')), '- a\n\nb\n- c');
  assert.equal(after('1. a\n2. «b»\n3. c', (v) => toggleLinePrefix(v, '1. ')), '1. a\n\nb\n\n3. c');
});

test('several lines inside one bold passage are un-bolded together', () => {
  assert.equal(after('**«a\nb»**', (v) => toggleWrap(v, '**')), 'a\nb');
  assert.equal(after('**a\n«b\nc»\nd**', (v) => toggleWrap(v, '**')), '**a**\nb\nc\n**d**');
});

test('the code block button wraps the selected lines and takes them out again', () => {
  const v = note('x\n«a\nb»\ny');
  toggleCodeBlock(v);
  assert.equal(text(v), 'x\n```\na\nb\n```\ny');
  assert.equal(formatState(v.state).codeBlock, true);
  toggleCodeBlock(v);
  assert.equal(text(v), 'x\na\nb\ny');
  assert.equal(after('```js\na\n«b»\nc\n```', toggleCodeBlock), '```js\na\n```\nb\n```js\nc\n```');
  assert.equal(after('```js\na|\nb\n```\nc', toggleCodeBlock), 'a\nb\nc');
  assert.equal(after('> «a»\n> b', toggleCodeBlock), '> ```\n> a\n> ```\n> b');
  assert.equal(after('> ```\n> a|\n> ```', toggleCodeBlock), '> a');
  assert.equal(after('```\n|```', toggleCodeBlock), '');
  const empty = note('|');
  toggleCodeBlock(empty);
  assert.equal(text(empty), '```\n\n```\n');
  assert.equal(empty.state.selection.main.head, 4);
});
