// Editing a cell of a populated table: the cell keeps its width, long text wraps inside it, and the
// table never grows past the note. A table inside a quote is drawn, keeps the quote's bar, and stays
// inside the quote when it is edited.
//
//   npm run build && node scripts/make-test-workspace.mjs && node scripts/test-table-cells.mjs
import { _electron as electron } from 'playwright';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(repo, 'test-output-table');
const userData = join(out, 'user-data');
const workspace = resolve(repo, '..', 'locus-test-workspace');
await rm(out, { recursive: true, force: true });
await mkdir(userData, { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [workspace], dark: 'light' }));

const note = 'table-cells';
const long = 'This cell has a long explanation that wraps over several lines in the table, as notes written by Claude often do, with **bold** and `code` in it';
const text = [
  '# Table cells',
  '',
  'A populated table:',
  '',
  '| Check | Finding | Status |',
  '| --- | --- | --- |',
  `| Retry cap | ${long}. | Open |`,
  `| Jitter | Short | ${long} too. |`,
  '| Logging | [BDS-100 p5](</docs/BDS-100 Bracket Design Standard.pdf#page=5>) is cited here | Done |',
  '',
  'After the table.',
  '',
].join('\n');
await writeFile(join(workspace, 'notes', `${note}.md`), text);

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

const app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: userData } });
const proc = app.process();
const win = await app.firstWindow();
await win.setViewportSize({ width: 1500, height: 900 });
const errors = [];
win.on('pageerror', (e) => errors.push(String(e)));

/** The cell's box, the table's, the note's text column, and whether anything scrolls sideways. */
const measure = (row, col) =>
  win.evaluate(
    ([row, col]) => {
      const wrap = document.querySelector('[data-pane="notes"] .cm-md-table');
      const td = wrap.querySelector(`[data-row="${row}"][data-col="${col}"]`);
      const content = document.querySelector('[data-pane="notes"] .cm-content');
      const scroller = document.querySelector('[data-pane="notes"] .cm-scroller');
      const r = td.getBoundingClientRect();
      const t = wrap.querySelector('table').getBoundingClientRect();
      const c = content.getBoundingClientRect();
      return {
        width: Math.round(r.width),
        tableRight: Math.round(t.right),
        noteRight: Math.round(c.right),
        tableScrolls: wrap.scrollWidth > wrap.clientWidth + 1,
        noteScrolls: scroller.scrollWidth > scroller.clientWidth + 1,
      };
    },
    [row, col],
  );

try {
  await win.getByText('Bracket project').first().waitFor({ timeout: 15000 });
  await win.keyboard.press('Control+O');
  await win.getByPlaceholder('Find a file by name').fill(note);
  await win.locator('.tree-row', { hasText: `${note}.md` }).first().waitFor();
  await win.keyboard.press('Enter');
  const table = win.locator('[data-pane="notes"] .cm-md-table');
  await table.waitFor({ timeout: 10000 });
  await win.waitForTimeout(500);

  const cells = [
    [1, 1, 'long finding'],
    [2, 2, 'long status'],
    [1, 0, 'short check'],
    [3, 1, 'cell with a link'],
  ];
  for (const [row, col, what] of cells) {
    const before = await measure(row, col);
    // Click the cell's text but not a link in it.
    const td = table.locator(`[data-row="${row}"][data-col="${col}"]`);
    const box = await td.boundingBox();
    await win.mouse.click(box.x + box.width - 6, box.y + 6);
    await table.locator('.editing-cell .cm-content').waitFor({ timeout: 5000 });
    await win.waitForTimeout(200);
    const editing = await measure(row, col);
    check(Math.abs(editing.width - before.width) <= 2, `${what}: the cell keeps its width when editing starts (${before.width} → ${editing.width})`);
    check(editing.tableRight <= before.noteRight + 1 && editing.noteRight === before.noteRight && !editing.tableScrolls && !editing.noteScrolls, `${what}: the table stays inside the note (${editing.tableRight} ≤ ${before.noteRight})`);
    await win.keyboard.press('Control+End');
    await win.keyboard.type(' and then a great deal more typed text so the cell has to wrap again and again without ever widening');
    await win.waitForTimeout(150);
    const typed = await measure(row, col);
    check(Math.abs(typed.width - before.width) <= 2, `${what}: typing a lot wraps instead of widening (${before.width} → ${typed.width})`);
    check(typed.tableRight <= before.noteRight + 1 && typed.noteRight === before.noteRight && !typed.tableScrolls && !typed.noteScrolls, `${what}: after typing, the table stays inside the note`);
    await win.screenshot({ path: join(out, `${what.replace(/\W+/g, '-')}.png`) });
    await win.keyboard.press('Control+Z');
    await win.keyboard.press('Escape');
    await win.waitForTimeout(150);
  }
  await win.keyboard.press('Control+S');
  await win.waitForTimeout(500);
  const saved = await readFile(join(workspace, 'notes', `${note}.md`), 'utf8');
  check(saved === text, 'undoing the typing and leaving each cell leaves the note as it was');

  // ---------- Column widths ----------
  const file = join(workspace, 'notes', `${note}.md`);
  const onDisk = async () => {
    await win.keyboard.press('Control+S');
    await win.waitForTimeout(500);
    return (await readFile(file, 'utf8')).split('\n');
  };
  const heads = () => table.locator('th').evaluateAll((l) => l.map((h) => Math.round(h.getBoundingClientRect().width)));
  const dragLine = async (t, col, dx, drop = true) => {
    const b = await t.locator(`th[data-col="${col}"]`).boundingBox();
    await win.mouse.move(b.x + b.width - 1, b.y + 40);
    await win.mouse.down();
    await win.mouse.move(b.x + b.width - 1 + dx / 2, b.y + 40);
    await win.mouse.move(b.x + b.width - 1 + dx, b.y + 40, { steps: 4 });
    if (drop) await win.mouse.up();
    await win.waitForTimeout(200);
  };
  const ruler = (l) => l.slice(1, -1).split('|').map((c) => c.split('-').length - 1);
  const near = (a, b) => Math.abs(a - b) <= 12;
  const w0 = await heads();
  await dragLine(table, 0, 120, false);
  await win.keyboard.press('Escape');
  await win.mouse.up();
  check((await heads()).join() === w0.join() && (await onDisk()).join('\n') === text, 'Escape while dragging puts the widths back');
  await dragLine(table, 0, 120);
  const w1 = await heads();
  let lines = await onDisk();
  check(near(w1[0], w0[0] + 120), `dragging a column line widens the column (${w0} → ${w1})`);
  check(ruler(lines[5]).length === 3 && lines.filter((l, i) => l !== text.split('\n')[i]).length === 1, `only the alignment line changes (${lines[5]})`);
  check(!(await table.locator('.editing-cell').count()), '…and no cell is opened');
  const fits = await measure(1, 1);
  check(!fits.tableScrolls && !fits.noteScrolls && fits.tableRight <= fits.noteRight + 1, '…and the table stays inside the note');
  await win.screenshot({ path: join(out, 'widths.png') });
  await win.keyboard.press('Control+Z');
  check((await onDisk()).join('\n') === text && (await heads()).join() === w0.join(), 'one undo takes the resize back');
  await win.keyboard.press('Control+Y');
  check((await heads()).join() === w1.join(), 'redo brings it back');
  await dragLine(table, 1, -80);
  const w2 = await heads();
  check(near(w2[1], w1[1] - 80) && near(w2[2], w1[2]), `narrowing a column leaves the others (${w1} → ${w2})`);
  // A resize while a cell is being edited keeps what was typed.
  const open = async (row, col) => {
    const b = await table.locator(`[data-row="${row}"][data-col="${col}"]`).boundingBox();
    await win.mouse.click(b.x + b.width - 9, b.y + 6);
    await table.locator('.editing-cell .cm-content').waitFor({ timeout: 5000 });
  };
  await open(1, 0);
  await win.keyboard.press('Control+End');
  await win.keyboard.type(' typed');
  await dragLine(table, 0, 40);
  await win.keyboard.type('!');
  check(/typed!/.test(await table.locator('.editing-cell').innerText()), 'resizing with a cell open keeps the typing, and the cell');
  // Columns added, aligned and removed keep the others' widths.
  const w3 = await heads();
  await table.locator('.cm-table-tools [data-op="alignCenter"]').click();
  await win.waitForTimeout(150);
  check((await heads()).join() === w3.join() && (await table.locator('th').first().evaluate((h) => h.style.textAlign)) === 'center', 'aligning a column keeps the widths');
  await table.locator('.cm-table-tools [data-op="colRight"]').click();
  await win.waitForTimeout(150);
  const w4 = await heads();
  check(w4.length === 4 && near(w4[2], w3[1]) && near(w4[3], w3[2]), `a new column finds room (${w3} → ${w4})`);
  await table.locator('.cm-table-tools [data-op="deleteCol"]').click();
  await win.waitForTimeout(150);
  check((await heads()).length === 3 && near((await heads())[2], w3[2]), 'and removing it keeps the rest');
  await win.keyboard.press('Escape');
  lines = await onDisk();
  check(ruler(lines[5]).length === 3 && /typed!/.test(lines[6]), 'saved with its widths');
  // Closing and opening the note.
  const kept = await heads();
  await win.locator('[data-pane="notes"] .tab.active .close, [data-pane="notes"] .tab.on .close, [data-pane="notes"] .tab .close').last().click();
  await table.waitFor({ state: 'detached' });
  await win.keyboard.press('Control+O');
  await win.getByPlaceholder('Find a file by name').fill(note);
  await win.locator('.tree-row', { hasText: `${note}.md` }).first().waitFor();
  await win.keyboard.press('Enter');
  await table.waitFor();
  await win.waitForTimeout(500);
  check((await heads()).join() === kept.join(), 'the widths are there when the note is opened again');
  const hb = await table.locator('th[data-col="1"]').boundingBox();
  await win.mouse.dblclick(hb.x + hb.width - 1, hb.y + 40);
  await win.waitForTimeout(200);
  await win.screenshot({ path: join(out, 'fit.png') });
  check(!(await table.locator('table.sized').count()) && /^\| :---: \| --- \| --- \|$/.test((await onDisk())[5]), 'double-clicking a line fits the text again');
  // Lines padded by another app are not widths.
  await writeFile(file, text.replace('| --- | --- | --- |', '|---------|-----------------------|--------|'));
  await win.waitForTimeout(1200);
  check(!(await table.locator('table.sized').count()) && (await heads()).join() === w0.join(), 'a table padded by another app looks as before');

  // ---------- A table inside a quote ----------
  const quotedPath = join(workspace, 'notes', 'quoted-table.md');
  await writeFile(quotedPath, '# Quoted\n\n> **Book:** one line\n> **Links** the next\n\n> | Item | Status |\n> |---|---|\n> | I.1 Professionalism | ◐ started |\n> | I.4 Value | ✅ |\n\nAfter.\n');
  await win.keyboard.press('Control+O');
  await win.getByPlaceholder('Find a file by name').fill('quoted-table');
  await win.locator('.tree-row', { hasText: 'quoted-table.md' }).first().waitFor();
  await win.keyboard.press('Enter');
  const qt = win.locator('[data-pane="notes"] .cm-md-table:visible');
  await qt.waitFor({ timeout: 10000 });
  await win.waitForTimeout(500);
  const shown = await qt.evaluate((w) => ({ rows: [...w.querySelectorAll('tr')].map((tr) => [...tr.cells].map((c) => c.textContent.trim())), quote: w.classList.contains('in-quote') }));
  await win.screenshot({ path: join(out, 'quoted-table.png') });
  check(
    JSON.stringify(shown.rows) === JSON.stringify([['Item', 'Status'], ['I.1 Professionalism', '◐ started'], ['I.4 Value', '✅']]),
    `a table inside a quote is drawn, cell by cell (${JSON.stringify(shown.rows)})`,
  );
  check(shown.quote, '…with the quote’s bar beside it');
  // Edit a cell, then add a row: the table stays inside the quote.
  const cell = qt.locator('[data-row="1"][data-col="1"]');
  const cb = await cell.boundingBox();
  await win.mouse.click(cb.x + cb.width - 6, cb.y + 6);
  await qt.locator('.editing-cell .cm-content').waitFor({ timeout: 5000 });
  await win.keyboard.press('Control+A');
  await win.keyboard.type('done');
  await qt.locator('.cm-table-tools button[data-op="rowBelow"]').click();
  await win.waitForTimeout(300);
  await win.keyboard.press('Escape');
  await win.keyboard.press('Control+S');
  await win.waitForTimeout(600);
  const quotedNow = await readFile(quotedPath, 'utf8');
  const tableLines = quotedNow.split('\n').filter((l) => l.includes('|'));
  check(
    tableLines.length === 5 && tableLines.every((l) => l.startsWith('> |')) && /> \| I\.1 Professionalism \| done \|/.test(quotedNow),
    `editing it and adding a row keeps every line inside the quote (${JSON.stringify(tableLines)})`,
  );
  await dragLine(qt, 0, 60);
  await win.keyboard.press('Control+S');
  await win.waitForTimeout(500);
  const ql = (await readFile(quotedPath, 'utf8')).split('\n').filter((l) => l.includes('|'));
  check(ql.length === 5 && ql.every((l) => l.startsWith('> |')) && /-{10}/.test(ql[1]) && (await qt.locator('table.sized').count()) === 1, `a table in a quote can be resized (${ql[1]})`);
  await rm(quotedPath, { force: true });
} catch (e) {
  check(false, String(e).split('\n')[0]);
  await win.screenshot({ path: join(out, 'error.png') }).catch(() => undefined);
}
check(errors.length === 0, `no page errors${errors.length ? ` (${errors[0]})` : ''}`);
await Promise.race([app.close(), new Promise((r) => setTimeout(r, 8000))]);
proc.kill();
await rm(join(workspace, 'notes', `${note}.md`), { force: true });
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
