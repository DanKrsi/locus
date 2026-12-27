// Every format of the note toolbar in the real app: its button, its keys, how it is drawn, in and
// out of lists, quotes, code blocks and tables, and dragging formatted text with the mouse.
// Usage: npm run build && node scripts/make-test-workspace.mjs && node scripts/test-formats.mjs [part]
// Parts (keys, typing, links, blocks, cells, drag) can run side by side, each in its own copy.
import { _electron as electron } from 'playwright';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const part = process.argv[2] ?? 'all';
const out = join(repo, 'test-output-formats', part);
const userData = join(out, 'user-data');
const workspace = resolve(repo, '..', 'locus-test-workspace');
await rm(out, { recursive: true, force: true });
await mkdir(userData, { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [workspace], dark: 'light' }));
const name = `format-lab-${part}`;
const file = join(workspace, 'notes', `${name}.md`);
await writeFile(file, 'Format lab\n');

const app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: userData } });
const win = await app.firstWindow();
await win.setViewportSize({ width: 1500, height: 900 });
const errors = [];
win.on('pageerror', (e) => errors.push(String(e)));
let tried = 0;
let failed = 0;

/** Puts text in the note; | is the cursor, « » a selection, and ¦ stands for a table's bars. */
const set = (marked) =>
  win.evaluate((m) => {
    const v = document.querySelector('.editor-wrap .cm-content').cmTile.root.view;
    const a = m.search(/[|«]/);
    const cursor = m[a] === '|';
    const doc = m.replace(/[|«»]/g, '').replace(/¦/g, '|');
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: doc } });
    v.dispatch({ selection: { anchor: a, head: cursor ? a : m.indexOf('»') - 1 } });
    v.focus();
  }, marked);
const get = () =>
  win.evaluate(() => {
    const v = document.querySelector('.editor-wrap .cm-content').cmTile.root.view;
    const s = v.state.selection.main;
    return { doc: v.state.doc.toString().replace(/\|/g, '¦'), sel: v.state.sliceDoc(s.from, s.to) };
  });
/** k: a key, "type …" text, "click …" a toolbar button by its title. */
const act = async (...steps) => {
  for (const s of steps) {
    if (s.startsWith('type ')) await win.keyboard.type(s.slice(5));
    else if (s.startsWith('click ')) await win.locator(`[data-pane="notes"] .toolbar button[title^="${s.slice(6)}"]`).first().click();
    else await win.keyboard.press(s);
  }
};
const lit = (title) => win.locator(`[data-pane="notes"] .toolbar button[title^="${title}"]`).first().getAttribute('aria-pressed');
const same = (what, got, want) => {
  tried++;
  if (got === want) return;
  failed++;
  console.log(`FAIL ${what}\n     got      ${JSON.stringify(got)}\n     expected ${JSON.stringify(want)}`);
};
const edit = async (start, steps, want) => {
  await set(start);
  await act(...steps);
  same(`${JSON.stringify(start)} ${steps.join(', ')}`, (await get()).doc, want);
};
/** The same by its key and by its button, and the button again (or its key) takes it off. */
const both = async (start, key, title, on, off) => {
  for (const by of [key, `click ${title}`]) {
    await edit(start, [by], on);
    if (off === undefined) continue;
    same(`${title} is lit after ${by}`, await lit(title), 'true');
    await act(by);
    same(`${JSON.stringify(start)} ${by} twice`, (await get()).doc, off);
    same(`${title} is not lit after ${by} twice`, await lit(title), 'false');
  }
};
const TABLE = '¦ h ¦ i ¦\n¦ --- ¦ --- ¦\n¦ one two ¦ y ¦\n\nafter';
const cell = win.locator('[data-pane="notes"] .cm-md-table [data-row="1"][data-col="0"]');

const parts = {
  async keys() {
    await both('a «word» b', 'Control+B', 'Bold', 'a **word** b', 'a word b');
    await both('a «word» b', 'Control+I', 'Italic', 'a *word* b', 'a word b');
    await both('a «word» b', 'Alt+Shift+Digit5', 'Strikethrough', 'a ~~word~~ b', 'a word b');
    await both('a «word» b', 'Control+E', 'Inline code', 'a `word` b', 'a word b');
    await both('«word»', 'Control+Shift+K', 'Code block', '```\nword\n```', 'word');
    await both('wo|rd', 'Control+Shift+BracketRight', 'Bulleted', '- word', 'word');
    await both('wo|rd', 'Control+Shift+BracketLeft', 'Numbered', '1. word', 'word');
    await both('wo|rd', 'Control+Shift+X', 'Task list', '- [ ] word', 'word');
    await both('wo|rd', 'Control+Shift+Q', 'Quote', '> word', 'word');
    for (let l = 1; l <= 6; l++) await edit('wo|rd', [`Control+Digit${l}`], `${'#'.repeat(l)} word`);
    await edit('## wo|rd', ['Control+Digit0'], 'word');
    await set('wo|rd');
    const style = win.locator('[data-pane="notes"] .toolbar select').first();
    await style.selectOption('3');
    same('Heading 3 from the list', (await get()).doc, '### word');
    await style.selectOption('0');
    same('Paragraph from the list', (await get()).doc, 'word');
    // What is drawn: the formatting, and none of its marks.
    await set('# H **b**\n\n- one\n  - two\n\n1. n\n\n- [x] t\n\n> q *i* ~~s~~ `c`\n\n---\n\nend|');
    const text = await win.evaluate(() => document.querySelector('.editor-wrap .cm-content').innerText);
    same('marks showing', String(text.match(/[*_`~#>[\]]|---|- /g)), 'null');
    same('pieces drawn', await win.evaluate(() => ['.cm-h1', '.cm-strong', '.cm-em', '.cm-strike', '.cm-inline-code', '.cm-quote', '.cm-task.done', '.cm-listmark'].filter((c) => !document.querySelector(`.editor-wrap ${c}`)).join()), '');
    await set('Title\n===\n\nSub\n---\n\nend|');
    same('headings by a line under them', await win.evaluate(() => [...document.querySelectorAll('.editor-wrap .cm-h1, .editor-wrap .cm-h2')].map((l) => l.textContent).join()), 'Title,Sub');
  },
  async typing() {
    for (const [key, title, mark] of [['Control+B', 'Bold', '**'], ['Control+I', 'Italic', '*'], ['Alt+Shift+Digit5', 'Strikethrough', '~~'], ['Control+E', 'Inline code', '`']]) {
      await edit('ab |', [key], 'ab ');
      same(`${title} lit for what is typed next`, await lit(title), 'true');
      await act(key);
      same(`${title} off again`, await lit(title), 'false');
      await edit('ab |', [key, 'type two words', key, 'type  and more'], `ab ${mark}two words${mark} and more`);
      await edit('ab |', [`click ${title}`, 'type x'], `ab ${mark}x${mark}`);
      await edit(`ab ${mark}x|${mark}`, [key, 'type yz'], `ab ${mark}x${mark}yz`);
      await edit('ab |', [key, 'type xy', 'Backspace', 'Backspace', 'type z'], `ab ${mark}z${mark}`);
      await edit('ab |', [key, 'ArrowLeft', 'ArrowRight', 'type x'], 'ab x');
    }
    await edit('ab |', ['Control+B', 'Control+I', 'type xy', 'Control+I', 'type  z'], 'ab ***xy* z**');
    await edit('**bo|ld**', ['Control+I', 'type x'], '**bo*x*ld**');
    await edit('|', ['Control+B', 'type Note:', 'Control+B', 'type x'], '**Note**:x');
    await edit('- |', ['Control+B', 'type one', 'Enter', 'type two'], '- **one**\n- two');
    // Letters beside formatting that ends in punctuation don't undo it.
    await edit('**Note:**| text', ['ArrowRight', 'ArrowLeft', 'type x'], '**Note**:x text');
    await edit('a |**(b)** c', ['Backspace'], 'a(**b)** c');
    await edit('**Note:** |text', ['Backspace'], '**Note**:text');
    // Tab: list items nest with what is under them; plain text never becomes code.
    await edit('- a\n- b|\n  - c', ['Tab'], '- a\n  - b\n    - c');
    await edit('- a\n- b|', ['Tab', 'Tab'], '- a\n  - b');
    await edit('- a\n  - b|', ['Shift+Tab', 'Shift+Tab'], '- a\n- b');
    await edit('- a|', ['Tab'], '- a');
    await edit('1. a\n2. b|\n3. c', ['Tab'], '1. a\n   1. b\n2. c');
    await edit('1. a\n   1. b|\n   2. c', ['Shift+Tab'], '1. a\n2. b\n   1. c');
    await edit('> - a\n> - b|', ['Tab'], '> - a\n>   - b');
    await edit('par|a **b**', ['Tab', 'Tab', 'Tab'], '  para **b**');
    await edit('```\nx|\n```', ['Tab', 'Tab'], '```\n    x\n```');
  },
  async links() {
    for (const by of ['Control+K', 'click Web link']) {
      await edit('one «two» three', [by, 'type https://e.com', 'Enter', 'type !'], 'one [two](https://e.com)! three');
      await edit('one| two', [by, 'type https://e.com', 'Escape'], 'one[link](https://e.com) two');
    }
    await edit('a **b« c** d»', ['Control+K', 'type u.com'], 'a **b** [**c** d](u.com)');
    await edit('«a [x](http://y.z) b»', ['Control+K', 'type u.com'], '[a x b](u.com)');
    await edit('«a]b»', ['Control+K', 'type u.com'], '[a\\]b](u.com)');
    await edit('`co«de»` x', ['Control+K', 'type u.com'], '[`code`](u.com) x');
    await edit('«- a\n- b»', ['Control+K', 'type u.com'], '- [a](u.com)\n- b');
    await edit('see [x|y](http://y.z) b', ['Control+K', 'type u.com', 'Enter'], 'see [xy](u.com) b');
    await edit('```\nx|\n```', ['Control+K'], '```\nx\n```');
    await set('see [xy](http://y.z) b|');
    same('a link shows only its label', await win.evaluate(() => document.querySelector('.editor-wrap .cm-line').innerText), 'see xy b');
  },
  async blocks() {
    // A rule goes under the line, never splits it or takes text away, and is always a rule.
    await edit('pa|ra', ['click Horizontal', 'type x'], 'para\n\n---\n\nx');
    await edit('a «sel» b\nnext', ['click Horizontal'], 'a sel b\n\n---\n\nnext');
    await edit('> qu|o\n> b', ['click Horizontal'], '> quo\n>\n> ---\n>\n> b');
    await edit('- it|em\n- b', ['click Horizontal'], '- item\n\n  ---\n\n- b');
    same('the rule is drawn', String(await win.locator('.editor-wrap .cm-hr-widget').count()), '1');
    await edit('pa|ra\nnext', ['Control+Shift+K', 'type code'], 'para\n```\ncode\n```\nnext');
    await edit('1. it|em\n2. b', ['Control+Shift+K', 'type code'], '1. item\n   ```\n   code\n   ```\n2. b');
    await edit('> qu|o\n> b', ['Control+Shift+K', 'type code'], '> quo\n> ```\n> code\n> ```\n> b');
    await edit('pa|ra', ['Control+T', 'type A', 'Tab', 'type B', 'Escape'], 'para\n\n¦ A ¦ B ¦\n¦ --- ¦ --- ¦\n¦  ¦  ¦\n\n');
    await edit('```\nx|x\n```\nend', ['Control+T', 'Escape'], '```\nxx\n```\n\n¦ Column 1 ¦ Column 2 ¦\n¦ --- ¦ --- ¦\n¦  ¦  ¦\n\nend');
    // An empty item under text is an item, not a line of the text.
    await edit('aa\n|', ['Control+Shift+BracketRight', 'type x'], 'aa\n\n- x');
    // Code and tables are left as they are by formats that would only break them.
    const whole = 'aa\n\n```py\n# c\n```\n\n¦ h ¦ i ¦\n¦ --- ¦ --- ¦\n¦ x ¦ y ¦\n\n---\n\nbb';
    await edit(`«${whole}»`, ['Control+B'], whole.replace('aa', '**aa**').replace('bb', '**bb**').replace(/ ([hixy]) /g, ' **$1** '));
    await act('Control+B');
    same('all of it un-bolded', (await get()).doc, whole);
    await edit(`«${whole}»`, ['Control+Shift+BracketRight'], whole.replace('aa', '- aa').replace('bb', '- bb'));
    await edit(`«${whole}»`, ['Control+Digit2'], whole.replace('aa', '## aa').replace('bb', '## bb'));
    await edit('```\n# x|\n```', ['Control+B', 'Control+Digit2', 'Control+Shift+X', 'type y'], '```\n# xy\n```');
    same('buttons that do nothing in code', String(await win.locator('[data-pane="notes"] .toolbar button[aria-disabled="true"]').count()), '8');
    // One Ctrl+Z takes back one format.
    await edit('1. a\n2. b|\n3. c', ['Control+Shift+BracketRight'], '1. a\n- b\n1. c');
    await act('Control+Z');
    same('undone', (await get()).doc, '1. a\n2. b\n3. c');
  },
  async cells() {
    const cellIs = (text) => TABLE.replace('one two', text);
    for (const [key, title, mark] of [['Control+B', 'Bold', '**'], ['Control+I', 'Italic', '*'], ['Alt+Shift+Digit5', 'Strikethrough', '~~'], ['Control+E', 'Inline code', '`']])
      for (const by of [key, `click ${title}`]) {
        await set(`${TABLE}|`);
        await cell.click();
        await act('Control+A', by);
        same(`${title} is lit in a cell after ${by}`, await lit(title), 'true');
        await act('Escape');
        same(`cell ${by}`, (await get()).doc, cellIs(`${mark}one two${mark}`));
        await cell.click();
        await act('Control+A', by, 'Escape');
        same(`cell ${by} again`, (await get()).doc, TABLE);
      }
    await set(`${TABLE}|`);
    await cell.click();
    await act('Control+A', 'click Web link', 'type u.com', 'Enter', 'Escape');
    same('link in a cell', (await get()).doc, cellIs('[one two](u.com)'));
    for (const by of ['Control+Shift+K', 'Control+Shift+Q', 'Control+Shift+X', 'Control+Shift+BracketRight', 'Control+T']) {
      await set(`${TABLE}|`);
      await cell.click();
      await act(by, 'Escape');
      same(`cell ${by} leaves it alone`, (await get()).doc, TABLE);
    }
    for (const title of ['Bulleted', 'Numbered', 'Task list', 'Quote', 'Code block', 'Table', 'Horizontal']) {
      await set(`${TABLE}|`);
      await cell.click();
      await win.locator(`[data-pane="notes"] .toolbar button[title^="${title}"]`).first().click({ force: true });
      same(`cell still edited after ${title}`, String(await win.locator('.cm-md-table .editing-cell').count()), '1');
      await act('Escape');
      same(`cell, click ${title}`, (await get()).doc, TABLE);
    }
    await set('¦ h ¦ i ¦\n¦ --- ¦ --- ¦\n¦ ~~s~~ ***bi*** **b *i* b** _u_ __w__ ¦ `a \\¦ b` \\* **[x](http://a.b)** [**y**](http://a.b) ¦\n\nafter|');
    const html = await win.evaluate(() => [...document.querySelectorAll('.cm-md-table td')].map((td) => td.innerHTML.replace(/ (class|title|data-style)="[^"]*"/g, '')).join(' ¦ '));
    same('cells as drawn', html, '<s>s</s> <strong><em>bi</em></strong> <strong>b </strong><strong><em>i</em></strong><strong> b</strong> <em>u</em> <strong>w</strong> ¦ <code>a | b</code> * <a><strong>x</strong></a> <a><strong>y</strong></a>');
  },
  async drag() {
    const place = (word, side) =>
      win.evaluate(([w, side]) => {
        const walk = document.createTreeWalker(document.querySelector('.editor-wrap .cm-content'), NodeFilter.SHOW_TEXT);
        for (let t = walk.nextNode(); t; t = walk.nextNode()) {
          const i = t.data.indexOf(w);
          if (i < 0) continue;
          const r = document.createRange();
          r.setStart(t, i);
          r.setEnd(t, i + w.length);
          const q = r.getBoundingClientRect();
          return [side < 0 ? q.left + 1 : side > 0 ? q.right - 1 : (q.left + q.right) / 2, q.top + q.height / 2];
        }
      }, [word, side]);
    const drag = async (start, word, to, side, want) => {
      await set(start);
      await win.waitForTimeout(600); // not a double click with the one before
      const a = await place(word, 0);
      const b = await place(to, side);
      await win.mouse.move(...a);
      await win.mouse.down();
      await win.mouse.move(a[0] + 8, a[1] + 8, { steps: 4 });
      await win.mouse.move(...b, { steps: 10 });
      await win.waitForTimeout(100);
      await win.mouse.up();
      await win.waitForTimeout(100);
      same(`drag in ${JSON.stringify(start)}`, (await get()).doc, want);
      await act('Control+Z');
      same('drag undone', (await get()).doc, start.replace(/[«»]/g, ''));
    };
    await drag('«say **hello»** there\n\nplain target', 'hello', 'target', -1, ' there\n\nplain say **hello**target');
    await drag('«say **hello»** there\n\nmore **bold words** here', 'hello', 'words', -1, ' there\n\nmore **bold** say **hellowords** here');
    await drag('«say **hello»** there\n\nmore **bold** here', 'hello', 'bold', 1, ' there\n\nmore **bold**say **hello** here');
    await drag('a «*it* b» c\n\nmore **bold words** here', 'it', 'words', -1, 'a  c\n\nmore **bold** *it* b**words** here');
  },
};

try {
  await win.getByText('Bracket project').first().waitFor({ timeout: 15000 });
  await win.keyboard.press('Control+O');
  await win.getByPlaceholder('Find a file by name').fill(name);
  await win.locator('.tree-row', { hasText: `${name}.md` }).first().waitFor();
  await win.keyboard.press('Enter');
  await win.locator('.editor-wrap .cm-line', { hasText: 'Format lab' }).waitFor({ timeout: 10000 });
  for (const [key, run] of Object.entries(parts)) if (part === 'all' || part === key) await run();
} catch (e) {
  failed++;
  console.log('FAIL', e.message);
} finally {
  if (failed) await win.screenshot({ path: join(out, 'last.png') }).catch(() => {});
  await app.close();
  await rm(file, { force: true });
}
if (errors.length) console.log('Page errors:\n  ' + errors.slice(0, 10).join('\n  '));
console.log(`${part}: ${tried} checks, ${failed} failed`);
process.exit(failed || errors.length ? 1 : 0);
