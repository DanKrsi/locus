// The map from nothing: a workspace with no maps folder, then pictures, files, deleting, right-click,
// leaving in the middle of typing, a tour, the folder export and dark mode. Services stood in for.
//   npm run build && node scripts/test-maps-first.mjs
import { _electron as electron } from 'playwright';
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const out = join(repo, 'test-output-maps-first');
const userData = join(out, 'user-data');
const base = join(tmpdir(), 'locus-test-maps-first');
const ws = join(base, 'Empty');
const other = join(base, 'Other');
await rm(out, { recursive: true, force: true });
await rm(base, { recursive: true, force: true });
for (const d of [userData, join(ws, 'docs'), other]) await mkdir(d, { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [ws], dark: 'light' }));
await writeFile(join(ws, 'Trip.md'), '# Trip\n\nPlan.\n');
await writeFile(join(ws, 'docs', 'booking.txt'), 'Booked\n');
await writeFile(join(other, 'Other.md'), '# Other\n');

let failures = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : `\n     got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; ; await sleep(60)) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
  }
};
const errors = [];
let app, win, notes, docs;
const start = async () => {
  app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: userData, LOCUS_MAP_SERVICES: '{"search":"http://127.0.0.1:9/","border":"http://127.0.0.1:9/","drive":"http://127.0.0.1:9/","walk":"http://127.0.0.1:9/"}' } });
  win = await app.firstWindow();
  await win.setViewportSize({ width: 1500, height: 900 });
  win.setDefaultTimeout(8000);
  win.on('pageerror', (e) => errors.push(String(e)));
  await app.context().route('https://tiles.openfreemap.org/**', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8efe6' } }] }) }));
  // Deleting must not fill this computer's Recycle Bin.
  await app.evaluate(({ shell }) => { globalThis.__bin = []; shell.trashItem = async (p) => { globalThis.__bin.push(p); process.getBuiltinModule('node:fs').rmSync(p); }; });
  notes = win.locator('[data-pane="notes"]');
  docs = win.locator('[data-pane="docs"]');
  await win.waitForSelector('.header', { timeout: 20000 });
};
const read = async (name) => JSON.parse(await readFile(join(ws, 'maps', `${name}.mapitem`), 'utf8'));
const shot = (n) => win.screenshot({ path: join(out, `${n}.png`) });
const name = async (to) => {
  await win.locator('.map-name').fill(to);
  await win.keyboard.press('Enter');
  await until(() => read(to));
};

try {
  await start();
  await notes.locator('.empty').getByRole('button', { name: 'Open' }).click();
  await win.locator('.locus-dialog .tree-row', { hasText: 'Trip.md' }).dblclick();
  await notes.locator('.tab', { hasText: 'Trip.md' }).waitFor();

  // ---------- Settings ----------
  // Many saves and reads at once: none may read a half-written file and put the defaults back.
  const kept = await win.evaluate(async () => {
    const first = await window.api.getSettings();
    const all = await Promise.all(Array.from({ length: 120 }, (_, i) => (i % 3 ? window.api.getSettings() : window.api.setSettings(i % 2 ? { splitRatio: 0.5 + i / 10000 } : { claudeWidth: 400 + i }))));
    const last = await window.api.getSettings();
    return { every: all.every((s) => s.recentWorkspaces.length === first.recentWorkspaces.length && s.claudeOffered === 'skip'), split: last.splitRatio, width: last.claudeWidth };
  });
  check(kept.every && kept.split === 0.5117 && kept.width === 514, 'settings survive many saves at once', kept);

  // ---------- From nothing ----------
  await win.locator('.tab-add[title^="New note"]').click();
  await win.getByRole('menuitem', { name: /Map item/ }).click();
  await win.waitForFunction(() => document.querySelector('.map-host')?.map, null, { timeout: 15000 });
  check(/Nothing on the map yet/.test(await win.locator('.map-editor').innerText()), 'an empty map says so and what to do');
  check(!(await win.locator('.map-failed').count()), 'and opens with no error');
  check(!(await access(join(ws, 'maps')).then(() => true, () => false)), 'no maps folder is made by looking');
  await shot('1-empty');
  await win.locator('.map-editor .toolbar').getByRole('button', { name: 'Place', exact: true }).click();
  await win.locator('.map-form').waitFor();
  await win.locator('.map-host canvas').click({ position: { x: 300, y: 300 } });
  check(await until(async () => (await read('New place')).at), 'the first place is made and put where the map is clicked');
  await name('Hotel');
  await sleep(1200);
  check((await docs.locator('.tab', { hasText: 'Map' }).count()) === 1, 'the map tab stays when the maps folder appears');

  // ---------- Pictures and files ----------
  await win.locator('.map-editor input[type="file"]').first().setInputFiles({ name: 'my photo #1.png', mimeType: 'image/png', buffer: await readFile(join(repo, 'build', 'icon.png')) });
  check(await until(async () => (await read('Hotel')).pictures[0] === '/maps/pictures/my photo 1.png'), 'a picture from the computer is copied in', (await read('Hotel')).pictures);
  check(await until(() => win.locator('.map-pic img').evaluate((i) => i.naturalWidth > 0)), 'and shows in the form');
  await win.getByRole('button', { name: 'Attach a file' }).click();
  await win.getByRole('menuitem', { name: 'From this workspace…' }).click();
  await win.locator('.locus-dialog input').first().fill('booking');
  await win.locator('.locus-dialog .tree-row', { hasText: 'booking.txt' }).dblclick();
  check(await until(async () => (await read('Hotel')).files[0] === '/docs/booking.txt'), 'a workspace file is attached', (await read('Hotel')).files);
  await win.locator('.map-pin[aria-label="Hotel"]').click();
  await win.locator('.map-card .map-files button').click();
  check(await until(() => docs.locator('.tab.active', { hasText: 'booking.txt' }).count()), 'an attached file opens from the card');
  await docs.locator('.tab', { hasText: 'Map' }).click();

  // ---------- Right-click ----------
  await win.keyboard.press('Escape');
  await win.locator('.map-host canvas').click({ button: 'right', position: { x: 450, y: 420 } });
  await win.getByRole('button', { name: 'Add a place here' }).click();
  check(await until(async () => (await read('New place')).at), 'right-click adds a place there');
  await name('Dinner');

  // ---------- A route losing a stop ----------
  await notes.getByRole('button', { name: 'All map items' }).click();
  await notes.getByRole('button', { name: 'Route', exact: true }).click();
  await sleep(300);
  await win.waitForFunction(() => !document.querySelector('.map-host').map.isMoving());
  for (const p of ['Hotel', 'Dinner']) await win.locator(`.map-pin[aria-label="${p}"]`).click();
  await until(async () => (await win.locator('.map-stop').count()) === 2);
  check(await until(async () => /couldn't|looked up/i.test(await win.locator('.map-stops').innerText())), 'a road that cannot be looked up is said to be', await win.locator('.map-stops').innerText());
  await notes.getByRole('button', { name: 'Done' }).click().catch(() => undefined);
  await name('Evening');
  await notes.getByRole('button', { name: 'Cite in note' }).click();
  await until(async () => /Evening/.test(await readFile(join(ws, 'Trip.md'), 'utf8')));
  await win.keyboard.press('Enter');
  for (const p of ['Dinner', 'Hotel']) {
    await notes.locator('.tab', { hasText: 'Map items' }).click();
    if (await notes.getByRole('button', { name: 'All map items' }).count()) await notes.getByRole('button', { name: 'All map items' }).click();
    await notes.locator('.map-row', { hasText: p }).click();
    await notes.getByRole('button', { name: 'Cite in note' }).click();
    await until(async () => (await readFile(join(ws, 'Trip.md'), 'utf8')).includes(`[${p}]`));
    await win.keyboard.press('Enter');
  }

  // ---------- Dark ----------
  await win.getByTitle('Switch to dark mode').click();
  await notes.locator('.tab', { hasText: 'Map items' }).click();
  await win.locator('.map-pin[aria-label="Hotel"]').click();
  await win.locator('.map-view-button').click();
  await sleep(500);
  await shot('2-dark');
  await win.getByTitle('Switch to light mode').click();
  await win.keyboard.press('Escape');

  // ---------- Tour ----------
  const md = (await readFile(join(ws, 'Trip.md'), 'utf8')).trimEnd();
  await notes.locator('.tab', { hasText: 'Trip.md' }).click();
  await notes.locator('.cm-content:visible').first().click();
  await win.keyboard.press('Control+End');
  await win.keyboard.type('\n\nSee [the booking](/docs/booking.txt)');
  await until(async () => (await readFile(join(ws, 'Trip.md'), 'utf8')).includes('booking.txt'));
  await notes.locator('.pill', { hasText: 'Tour' }).click();
  await win.locator('.tour-bar').waitFor();
  const seen = [];
  const count = Number((await win.locator('.tour-bar').innerText()).match(/of (\d+)/)[1]);
  for (let i = 0; i < count; i++) {
    await sleep(700);
    seen.push([(await win.locator('.tour-bar .label').textContent()).trim(), (await docs.locator('.tab.active .title').innerText()).trim(), await notes.locator('.cm-ref.active, .cm-link-active, .cm-ref.touring').count()]);
    if (i < count - 1) await win.keyboard.press('ArrowRight');
  }
  check(count === 4 && seen.slice(0, 3).every((x) => x[1] === 'Map') && seen[3][1] === 'booking.txt', 'a tour goes through map links and on to a file', seen);
  check((await notes.locator('.tab.active .title').innerText()) === 'Trip.md', 'and the note stays in front');
  await win.keyboard.press('Escape');
  void md;

  // ---------- Folder export ----------
  const dest = join(out, 'folder');
  await win.evaluate(async ([n, d]) => window.api.writeExport(n, new TextDecoder().decode(await window.api.readFile(n)), 'linked', d), ['/Trip.md', dest]).catch(async () => win.evaluate(async ([n, t, d]) => window.api.writeExport(n, t, 'linked', d), ['/Trip.md', await readFile(join(ws, 'Trip.md'), 'utf8'), dest]));
  const page = (await readdir(dest)).find((f) => f.startsWith('START HERE'));
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: process.env.LOCUS_CHROME ?? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe') });
  const ctx = await browser.newContext();
  await ctx.route('https://www.google.com/**', (r) => r.fulfill({ body: 'maps' }));
  const pg = await ctx.newPage();
  await pg.goto('file:///' + join(dest, page).replace(/\\/g, '/'));
  const [popup] = await Promise.all([ctx.waitForEvent('page', { timeout: 8000 }), pg.locator('.note a', { hasText: 'Hotel' }).click()]);
  check(/^https:\/\/www\.google\.com\/maps\/search/.test(popup.url()), 'in the exported folder a place opens Google Maps', popup.url());
  await browser.close();

  // ---------- Deleting ----------
  await notes.locator('.tab', { hasText: 'Map items' }).click();
  if (await notes.getByRole('button', { name: 'All map items' }).count()) await notes.getByRole('button', { name: 'All map items' }).click();
  await notes.locator('.map-row', { hasText: 'Dinner' }).click();
  await notes.getByRole('button', { name: 'Delete this place' }).click();
  const ask = await win.locator('.locus-dialog').innerText();
  check(/Recycle Bin/.test(ask) && /1 link/.test(ask) && /stop on Evening/.test(ask), 'deleting says what it affects', ask);
  await shot('3-delete');
  await win.locator('.locus-dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  check(await until(async () => (await app.evaluate(() => globalThis.__bin)).some((p) => /Dinner\.mapitem$/.test(p))), 'it goes to the Recycle Bin');
  await sleep(600);
  check(!(await readdir(join(ws, 'maps'))).includes('Dinner.mapitem'), 'and is not written again');
  await notes.locator('.map-row', { hasText: 'Evening' }).click();
  check(/Removed place/.test(await win.locator('.map-stops').innerText()), 'its route shows the stop as removed', await win.locator('.map-stops').innerText());
  await notes.locator('.tab', { hasText: 'Trip.md' }).click();
  check(await until(() => win.locator('.cm-ref.broken', { hasText: 'Dinner' }).count()), 'its link is marked');

  // ---------- Leaving in the middle of typing ----------
  const type = async (words) => {
    await notes.locator('.tab', { hasText: 'Map items' }).click();
    if (await notes.getByRole('button', { name: 'All map items' }).count()) await notes.getByRole('button', { name: 'All map items' }).click();
    await notes.locator('.map-row', { hasText: 'Hotel' }).click();
    await win.locator('.map-notes .cm-content').click();
    await win.keyboard.press('Control+End');
    await win.keyboard.type(words);
  };
  await type('before switching');
  await app.evaluate(({ dialog }, d) => void (dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] })), other);
  await win.locator('.ws-name').click();
  check(await until(() => win.locator('.header', { hasText: 'Other' }).count(), 12000), 'another workspace opens');
  check((await read('Hotel')).notes === 'before switching', 'what was typed just before switching is saved', (await read('Hotel')).notes);
  await until(() => win.evaluate(() => !document.querySelector('.map-pin')));
  check(!(await win.locator('.map-pin').count()), "the other workspace doesn't show this one's pins");
  await app.close();

  const s = JSON.parse(await readFile(join(userData, 'settings.json'), 'utf8'));
  s.recentWorkspaces = [ws, other];
  await writeFile(join(userData, 'settings.json'), JSON.stringify(s));
  await start();
  await notes.locator('.tab', { hasText: 'Map items' }).waitFor();
  await type(' and before closing');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  check(await until(async () => (await read('Hotel')).notes === 'before switching and before closing', 6000), 'and so is what was typed just before closing', (await read('Hotel')).notes);
  await app.close().catch(() => undefined);
  await start();
  await notes.locator('.tab', { hasText: 'Trip.md' }).click();
  await notes.locator('.cm-content:visible').first().click();
  await win.keyboard.press('Control+End');
  await win.keyboard.type(' reloaded words');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.reload());
  check(await until(async () => (await readFile(join(ws, 'Trip.md'), 'utf8')).includes('reloaded words'), 6000), 'a reload saves the last words');
  await sleep(1500);
  check(!win.isClosed() && (await until(() => notes.locator('.tab', { hasText: 'Trip.md' }).count())), 'and reloads rather than closing');
  await notes.locator('.tab', { hasText: 'Trip.md' }).click();
  await notes.locator('.cm-content:visible').first().click();
  await win.keyboard.press('Control+End');
  await win.keyboard.type(' last words');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  check(await until(async () => (await readFile(join(ws, 'Trip.md'), 'utf8')).includes('last words'), 6000), 'and the last words of a note');
  check(await until(async () => app.process().exitCode !== null || app.process().killed || !(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length).catch(() => 0)), 6000), 'and the window does close');
  check(!errors.length, 'no errors in the window', errors);
} catch (e) {
  failures++;
  console.log('FAIL stopped:', String(e.stack ?? e).slice(0, 1200));
  await shot('stopped').catch(() => undefined);
} finally {
  await app.close().catch(() => undefined);
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
