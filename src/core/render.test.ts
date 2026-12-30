import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from './render.ts';
import { slugify } from './link.ts';

const opts = {
  href: (dest: string) => (dest.startsWith('#') ? dest : `F:${dest}`),
  img: (dest: string) => `I:${dest}`,
  headingId: slugify,
};
const html = (md: string) => renderMarkdown(md, opts);

test('headings carry the slug a section link points at', () => {
  assert.equal(html('# Retry handling'), '<h1 id="retry-handling">Retry handling</h1>');
  assert.equal(html('### Loads & forces ###'), '<h3 id="loads--forces">Loads &amp; forces</h3>');
  assert.match(html('Title\n====\n'), /^<h1 id="title">Title<\/h1>$/);
});

test('inline formatting comes out as it looked', () => {
  assert.equal(html('a *b* **c** `d` ~~e~~'), '<p>a <em>b</em> <strong>c</strong> <code>d</code> <del>e</del></p>');
  assert.equal(html('***both***'), '<p><em><strong>both</strong></em></p>');
  assert.equal(html('5 < 6 & "x"'), '<p>5 &lt; 6 &amp; &quot;x&quot;</p>');
  assert.equal(html('a \\* b'), '<p>a * b</p>');
});

test('references become links, with the quote as the tooltip', () => {
  assert.equal(
    html('See [the loop](/src/a.py#L4-L9&at=aaaaaaaaaa "for x in y").'),
    '<p>See <a href="F:/src/a.py#L4-L9&amp;at=aaaaaaaaaa" title="for x in y">the loop</a>.</p>',
  );
  // A link inside angle brackets, and formatting inside a label.
  assert.equal(html('[*BDS* p5](</docs/B D.pdf#page=5>)'), '<p><a href="F:/docs/B D.pdf#page=5"><em>BDS</em> p5</a></p>');
  assert.equal(html('[here](#loads)'), '<p><a href="#loads">here</a></p>');
});

test('pictures keep the width the note gave them', () => {
  assert.equal(html('![a shot](/images/n/x.png#w=320)'), '<p><img src="I:/images/n/x.png#w=320" alt="a shot" width="320"></p>');
  assert.equal(renderMarkdown('![x](/p.png)', { ...opts, img: () => null }), '<p></p>');
});

test('lists, tasks and quotes', () => {
  assert.equal(html('- one\n- two'), '<ul><li>one</li>\n<li>two</li></ul>');
  assert.equal(html('3. three\n4. four'), '<ol start="3"><li>three</li>\n<li>four</li></ol>');
  assert.equal(
    html('- [x] done\n- [ ] not'),
    '<ul><li class="task"><input type="checkbox" disabled checked> done</li>\n<li class="task"><input type="checkbox" disabled> not</li></ul>',
  );
  assert.equal(html('> quoted *text*'), '<blockquote><p>quoted <em>text</em></p></blockquote>');
});

test('tables keep their column alignment', () => {
  assert.equal(
    html('| Item | Load |\n|---|--:|\n| Bracket | 12 |'),
    '<table><thead><tr><th>Item</th><th style="text-align:right">Load</th></tr></thead>' +
      '<tbody><tr><td>Bracket</td><td style="text-align:right">12</td></tr></tbody></table>',
  );
});

test('tables keep the column widths set in the note', () => {
  const out = html(`> | A | B |\n> | ${'-'.repeat(20)} | ${'-'.repeat(60)}:${' '.repeat(20)} |\n> | x | y |`);
  assert.match(out, /<table class="sized" style="width:80%"><colgroup><col style="width:25.00%"><col style="width:75.00%"><\/colgroup><thead>/);
  assert.match(out, /<td style="text-align:right">y<\/td>/);
});

test('code blocks are not run through the formatter', () => {
  assert.equal(html('```py\nx = *1*\n```'), '<pre><code class="language-py">x = *1*</code></pre>');
  assert.equal(html('---'), '<hr>');
});

test('raw HTML in a note is dropped, not passed through', () => {
  assert.equal(html('<script>alert(1)</script>'), '');
  assert.equal(html('a <b>bold</b> tag'), '<p>a &lt;b&gt;bold&lt;/b&gt; tag</p>');
  assert.equal(html('[x](javascript:alert(1))'), '<p><a href="F:javascript:alert(1)">x</a></p>');
});

test("a quote's later lines don't show their \">\"", () => {
  assert.equal(html('> **Book:** one line\n> **Links** the next\n'), '<blockquote><p><strong>Book:</strong> one line\n<strong>Links</strong> the next</p></blockquote>');
  assert.equal(html('> one *two\n> three* four\n'), '<blockquote><p>one <em>two\nthree</em> four</p></blockquote>');
  assert.ok(!html('- item\n  > quote\n  > more\n').includes('&gt;'));
  const code = html('> ```js\n> let a = 1;\n> let b = 2;\n> ```\n');
  assert.ok(!code.includes('&gt;'), code);
  assert.ok(code.includes('let a = 1;\nlet b = 2;'), code);
});

test('a view of a highlighted area opens the place it shows, drawn or not', () => {
  const md = '![Book p59](</Book.pdf#page=59&viewrect=72,166,509,228>)';
  const attrs = { ...opts, linkAttrs: () => 'data-path="/Book.pdf"' };
  // Drawn by the app: the picture is the link.
  const drawn = renderMarkdown(md, { ...attrs, embed: () => '<span class="embed"><img src="data:x"></span>' });
  assert.equal(drawn, '<p><a href="F:/Book.pdf#page=59&amp;viewrect=72,166,509,228" class="embed-link" data-path="/Book.pdf"><span class="embed"><img src="data:x"></span></a></p>');
  // Not drawn: its name is the link, and it still carries where it goes.
  assert.equal(renderMarkdown(md, attrs), '<p><a href="F:/Book.pdf#page=59&amp;viewrect=72,166,509,228" data-path="/Book.pdf">Book p59</a></p>');
});

test('lists in quotes, items under a checkbox, and empty or barred table cells come out whole', () => {
  const flat = (md: string) => html(md).replace(/\n/g, '');
  assert.equal(flat('> - a\n>   - b\n> - c'), '<blockquote><ul><li><p>a</p><ul><li>b</li></ul></li><li>c</li></ul></blockquote>');
  assert.equal(flat('- [ ] a\n  - b'), '<ul><li class="task"><input type="checkbox" disabled> a<ul><li>b</li></ul></li></ul>');
  assert.equal(flat('| h | i |\n| --- | --- |\n|  | x |\n| y |  |'), '<table><thead><tr><th>h</th><th>i</th></tr></thead><tbody><tr><td></td><td>x</td></tr><tr><td>y</td><td></td></tr></tbody></table>');
  assert.equal(flat('| h |\n| --- |\n| `a \\| b` |'), '<table><thead><tr><th>h</th></tr></thead><tbody><tr><td><code>a | b</code></td></tr></tbody></table>');
});
