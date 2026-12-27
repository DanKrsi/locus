import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { formatState, nestList, setHeading, toggleCodeBlock, toggleLinePrefix, toggleWrap, typingField } from './format.ts';

/** A note with the selection marked by | (cursor) or « and ». Returns a stand-in for the editor. */
function note(marked: string) {
  const anchor = marked.search(/[|«]/);
  const cursor = marked[anchor] === '|';
  const doc = marked.replace(/[|«»]/g, '');
  const head = cursor ? anchor : marked.indexOf('»') - 1;
  const view = {
    state: EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [markdown({ base: markdownLanguage }), typingField] }),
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

test('a cursor inside bold text removes the bold; elsewhere it is for what is typed next', () => {
  const inside = note('a **bo|ld** b');
  toggleWrap(inside, '**');
  assert.equal(text(inside), 'a bold b');
  // With nothing to format, no marks go in: the button lights, for what is typed next.
  const empty = note('a | b');
  toggleWrap(empty, '**');
  toggleWrap(empty, '*');
  assert.equal(text(empty), 'a  b');
  assert.deepEqual([formatState(empty.state).bold, formatState(empty.state).italic], [true, true]);
  toggleWrap(empty, '**');
  assert.deepEqual([formatState(empty.state).bold, formatState(empty.state).italic], [false, true]);
  // At the end of bold text it ends the bold there, and leaves the text bold.
  const end = note('a **bold|** b');
  toggleWrap(end, '**');
  assert.equal(text(end), 'a **bold** b');
  assert.equal(formatState(end.state).bold, false);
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

const lineIt = (kind: '- ' | '1. ' | '- [ ] ' | '> ') => (v: EditorView) => toggleLinePrefix(v, kind);
const tab = (v: EditorView) => void nestList(v, 1);
const untab = (v: EditorView) => void nestList(v, -1);

test('list buttons work inside a quote, and take the bullet off again', () => {
  assert.equal(after('> - a\n> - b|', lineIt('- ')), '> - a\n>\n> b');
  assert.equal(after('> a|', lineIt('- ')), '> - a');
  assert.equal(after('> - a|', lineIt('- [ ] ')), '> - [ ] a');
  // A quote in a bullet, as an earlier version made them, comes off too.
  assert.equal(after('- > a|', lineIt('> ')), '- a');
});

test('numbers go on from the item above and count again after a change', () => {
  assert.equal(after('1. a\n2. b\nc|', lineIt('1. ')), '1. a\n2. b\n3. c');
  assert.equal(after('1. a\n2. b|\n3. c', lineIt('- ')), '1. a\n- b\n1. c');
  assert.equal(after('«1. a\n   1. b\n2. c\n   1. d»', lineIt('- ')), '- a\n  - b\n- c\n  - d');
  assert.equal(after('«- a\n  - b\n- c»', lineIt('1. ')), '1. a\n   1. b\n2. c');
});

test('Tab moves an item with what is under it, only as deep as it can go', () => {
  assert.equal(after('- a\n- b|\n  - c\n- d', tab), '- a\n  - b\n    - c\n- d');
  assert.equal(after('- a\n  - b|', tab), '- a\n  - b');
  assert.equal(after('- a|', tab), '- a');
  assert.equal(after('1. a\n2. b|\n3. c', tab), '1. a\n   1. b\n2. c');
  assert.equal(after('1. a\n   1. b|\n   2. c', untab), '1. a\n2. b\n   1. c');
  assert.equal(after('> - a\n> - b|', tab), '> - a\n>   - b');
});

test('a checkbox and a heading give way to each other: markdown has no such item', () => {
  assert.equal(after('- [x] a|', (v) => setHeading(v, 2)), '- ## a');
  assert.equal(after('## a|', lineIt('- [ ] ')), '- [ ] a');
});

test('a heading made plain stays out of the quote above it; one underlined becomes plain', () => {
  assert.equal(after('> a\n## b|', (v) => setHeading(v, 0)), '> a\n\nb');
  assert.equal(after('Title|\n===\n\nx', (v) => setHeading(v, 0)), 'Title\n\nx');
  assert.equal(after('Title|\n---', (v) => setHeading(v, 3)), '### Title');
  assert.equal(formatState(note('Tit|le\n===').state).heading, 1);
});

test('an empty bullet or number under text is an item, not part of the text', () => {
  assert.equal(after('a\n|', lineIt('- ')), 'a\n\n- ');
  assert.equal(after('a\n|', lineIt('1. ')), 'a\n\n1. ');
});

test('code blocks, tables and rules are left whole', () => {
  const doc = '```py\n# c\n```\n\n| h |\n| --- |\n| x |\n\n---';
  const whole = (run: (v: EditorView) => void) => {
    const v = note('«a»');
    v.dispatch({ changes: { from: 0, to: 1, insert: doc }, selection: { anchor: 0, head: doc.length } });
    run(v);
    return text(v);
  };
  for (const run of [lineIt('- '), lineIt('1. '), lineIt('- [ ] '), (v: EditorView) => setHeading(v, 2), (v: EditorView) => setHeading(v, 0)]) assert.equal(whole(run), doc);
  assert.equal(whole((v) => toggleWrap(v, '**')), doc.replace(/ ([hx]) /g, ' **$1** '));
  assert.equal(whole(lineIt('> ')), '> ```py\n> # c\n> ```\n\n> | h |\n> | --- |\n> | x |\n\n> ---');
  // In code there is nothing to format, and "# c" is no heading.
  assert.equal(after('```\n# c|\n```', (v) => toggleWrap(v, '**')), '```\n# c\n```');
  assert.equal(formatState(note('```\n# c|\n```').state).heading, 0);
});

test('quoting a nested item keeps it, and those after it, where they are', () => {
  assert.equal(after('- a\n  - b\n    - c|\n    - d', lineIt('> ')), '- a\n  - b\n    > - c\n    - d');
});

test('any run of line formats on any note leaves its text as it was, with no marks showing', () => {
  let seed = 11;
  const rnd = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  /** The lines as seen, without hidden marks. */
  const seen = (doc: string) => {
    const hidden = new Uint8Array(doc.length + 1);
    let wrong = '';
    markdownLanguage.parser.parse(doc).iterate({
      enter: (n) => {
        if (/^(Setext|CodeBlock)/.test(n.name)) wrong = n.name;
        if (['QuoteMark', 'ListMark', 'TaskMarker'].includes(n.name) || (n.name === 'HeaderMark' && n.node.parent!.name.startsWith('ATX'))) hidden.fill(1, n.from, n.to);
      },
    });
    return wrong || doc.split('').filter((_, i) => !hidden[i]).join('').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  };
  const blocks = ['one', 'one\ntwo', '## head', '- a\n- b\n  - c\n  - d\n- e', '1. a\n2. b\n   1. c\n   2. d\n3. e', '- [ ] a\n- [x] b', '1. a\n   - b\n2. c', '- a\n  1. b\n  2. c', '> a\n> b', '> - a\n> - b\n>   - c', '> 1. a\n> 2. b', '```js\n# x\n\n- y\n```', '| h | i |\n| --- | --- |\n| x | y |', '---'];
  const runs: [string, (v: EditorView) => void][] = [
    ['bullet', lineIt('- ')], ['number', lineIt('1. ')], ['task', lineIt('- [ ] ')], ['quote', lineIt('> ')],
    ['heading', (v) => setHeading(v, 2)], ['paragraph', (v) => setHeading(v, 0)], ['tab', tab], ['untab', untab],
  ];
  for (let k = 0; k < 1500; k++) {
    const doc = Array.from({ length: 1 + rnd(4) }, () => blocks[rnd(blocks.length)]).join('\n\n');
    const v = note('|');
    const a = rnd(doc.length + 1);
    v.dispatch({ changes: { from: 0, insert: doc }, selection: { anchor: a, head: rnd(2) ? a : Math.min(doc.length, a + rnd(50)) } });
    const did: string[] = [];
    for (let s = 0; s < 4; s++) {
      const [name, run] = runs[rnd(runs.length)];
      did.push(name);
      run(v);
      assert.equal(seen(text(v)), seen(doc), `${did.join(', ')} at ${a} of ${JSON.stringify(doc)} gave ${JSON.stringify(text(v))}`);
    }
  }
});
