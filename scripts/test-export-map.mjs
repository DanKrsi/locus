// The map inside a folder exported for someone without Locus: opened from the disk in a plain
// browser, the way the recipient opens it. `live` uses the real map tiles; otherwise it is offline.
//   npm run build && node scripts/test-export-map.mjs [live]
import { _electron as electron, chromium } from 'playwright';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const live = process.argv[2] === 'live';
const repo = resolve(import.meta.dirname, '..');
const out = join(repo, 'test-output-export-map');
const ws = join(tmpdir(), 'locus-test-export-map', 'Trip');
for (const d of [out, ws]) await rm(d, { recursive: true, force: true });
for (const d of [join(out, 'user-data'), join(ws, 'maps'), join(ws, 'images'), join(ws, 'docs')]) await mkdir(d, { recursive: true });
await writeFile(join(out, 'user-data', 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [ws], dark: 'light' }));
const svg = (c, t) => `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="${c}"/><text x="40" y="160" font-size="60">${t}</text></svg>`;
await writeFile(join(ws, 'images', 'one.svg'), svg('#cde', 'One'));
await writeFile(join(ws, 'images', 'two.svg'), svg('#edc', 'Two'));
await writeFile(join(ws, 'images', 'private.svg'), svg('#e88', 'Private'));
await writeFile(join(ws, 'docs', 'booking.txt'), 'Booked: room 12\n');
await writeFile(join(ws, 'docs', 'menu.txt'), 'Soup\nFish\n');
const item = (name, more) => writeFile(join(ws, 'maps', `${name}.mapitem`), JSON.stringify({ type: 'place', name, icon: 'pin', color: '#1f5c45', labels: [], notes: '', pictures: [], files: [], ...more }, null, 2));
await item('Hotel', { locusId: 'aaaaaaaaaaaa', at: [-77.03, -12.12], icon: 'bed', labels: ['Day 1'], date: '2027-05-01', pictures: ['/images/one.svg', '/images/two.svg'], files: ['/docs/booking.txt'], notes: 'Breakfast **included**. See the [menu](/docs/menu.txt#L2) and [the museum](/maps/Museum.mapitem).' });
await item('Museum', { locusId: 'bbbbbbbbbbbb', at: [-77.05, -12.08], icon: 'landmark', labels: ['Day 1'], color: '#1d4f91' });
await item('Harbour', { locusId: 'cccccccccccc', at: [-77.15, -12.06], labels: ['Day 2'] });
await item('Old town', { type: 'area', locusId: 'dddddddddddd', box: [-77.04, -12.06, -77.02, -12.04], color: '#c2410c' });
await item('Walk', { type: 'route', locusId: 'eeeeeeeeeeee', stops: [{ item: 'aaaaaaaaaaaa' }, { item: 'cccccccccccc' }], legs: [{ mode: 'drive', line: [[-77.03, -12.12], [-77.1, -12.1], [-77.15, -12.06]], km: 16, minutes: 40 }] });
await item('Secret', { locusId: 'ffffffffffff', at: [-77.0, -12.0], labels: ['Private'], pictures: ['/images/private.svg'] });
await writeFile(join(ws, 'Trip.md'), '# Trip\n\n## Sleeping\n\nWe stay at the [Hotel](/maps/Hotel.mapitem#id=aaaaaaaaaaaa) near [Old town](/maps/Old%20town.mapitem).\n\n## Days\n\n- [Day 1](/maps#label=Day%201)\n- [Walk](/maps/Walk.mapitem)\n- [Gone](/maps/Gone.mapitem)\n- [Other note](/Other.md)\n');
await writeFile(join(ws, 'Other.md'), '# Other\n\nBack to the [Hotel again](/maps/Hotel.mapitem).\n');

let failures = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : `\n     got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
};
const until = async (fn, ms = 10000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 80))) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
  }
};

// ---------- Written by the app ----------
const app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: join(out, 'user-data') } });
let browser;
try {
  const win = await app.firstWindow();
  await win.locator('.ws-name', { hasText: 'Trip' }).waitFor({ timeout: 40000 });
  const md = await readFile(join(ws, 'Trip.md'), 'utf8');
  const plan = await win.evaluate((t) => window.api.planExport('/Trip.md', t, 'linked'), md);
  check(plan.mapItems === 5 && plan.pictures === 2 && plan.attached === 1 && plan.files === 1 && plan.notes === 2 && !plan.missing, 'the dialog counts what goes in', plan);
  const whole = await win.evaluate((t) => window.api.planExport('/Trip.md', t, 'workspace'), md);
  check(whole.mapItems === 5 && whole.pictures === 2, 'the whole workspace has the same map: that choice is about plain files', whole);
  const all = await win.evaluate(([t, d]) => window.api.writeExport('/Trip.md', t, 'workspace', d), [md, join(out, 'whole')]);
  const copies = await readdir(join(out, 'whole', 'Trip'), { recursive: true });
  check(!all.failed.length && copies.some((f) => /private\.svg$/.test(f)) && !copies.some((f) => /\.(md|mapitem)$/.test(f)), 'and copies every plain file, without the notes and map items', copies);
  const dest = join(out, 'folder');
  const done = await win.evaluate(([t, d]) => window.api.writeExport('/Trip.md', t, 'linked', d), [md, dest]);
  check(!done.failed.length, 'the folder is written', done);
  const inside = (await Promise.all((await readdir(join(dest, 'Locus viewer'))).filter((f) => f !== 'viewer.js').map((f) => readFile(join(dest, 'Locus viewer', f), 'utf8')))).join('');
  check(!/Secret|private\.svg|Day 2/.test(inside), 'what the notes never point at stays out, labels too');
  check((await readdir(join(dest, 'Original files'))).sort().join() === 'booking.txt,menu.txt', 'attached files have plain copies', await readdir(join(dest, 'Original files')));
  await app.close();

  // ---------- Read in a plain browser ----------
  browser = await chromium.launch({ executablePath: process.env.LOCUS_CHROME ?? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe') });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  if (!live) await ctx.route('https://tiles.openfreemap.org/**', (r) => r.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8efe6' } }] }) }));
  await ctx.route('https://www.google.com/**', (r) => r.fulfill({ body: 'maps' }));
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  const url = 'file:///' + join(dest, (await readdir(dest)).find((f) => f.startsWith('START HERE'))).replace(/\\/g, '/');
  await page.goto(url);
  const link = (t) => page.locator('.note a', { hasText: t }).first();
  const pins = () => page.locator('.map-pin:not(.faint) .name').allInnerTexts().then((t) => t.sort().join());
  const shot = (n) => page.screenshot({ path: join(out, `${n}.png`) });

  await link('Hotel').click();
  check(await until(async () => (await pins()) === 'Hotel'), 'a place in the note shows on the map in the folder', await pins());
  await page.waitForTimeout(live ? 6000 : 2300);
  await shot('1-place');
  await page.locator('.map-pin', { hasText: 'Hotel' }).click();
  const card = page.locator('.map-card');
  await card.waitFor();
  check(await until(async () => (await card.locator('.map-card-pics img').count()) === 2), 'its card has its pictures');
  const words = await card.innerText();
  check(/Breakfast included/.test(words) && /Trip · Sleeping/.test(words) && /Other/.test(words), 'its notes, and where it is cited', words);
  check(!/Edit|Cite in note/.test(words) && !(await page.locator('.map-bar .cite').count()), 'and nothing that edits', words);
  await page.waitForTimeout(600);
  await shot('2-card');
  await card.locator('.map-card-pics button').first().click();
  await page.locator('.map-big img').waitFor();
  await page.keyboard.press('ArrowRight');
  check(await until(async () => /2 of 2/.test(await page.locator('.map-big .count').innerText())), 'a picture opens large, and turns to the next');
  await page.keyboard.press('Escape');
  check(await until(async () => !(await page.locator('.map-big').count())), 'Escape closes it');
  const before = await page.locator('.map-popup-box').boundingBox();
  const grip = await page.locator('.map-grip.ne').boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + 90, grip.y - 60, { steps: 5 });
  await page.mouse.up();
  const after = await page.locator('.map-popup-box').boundingBox();
  check(after.width > before.width + 40, 'the card can be dragged bigger', [before, after]);
  const [popup] = await Promise.all([ctx.waitForEvent('page'), card.getByRole('button', { name: 'Google Maps' }).click()]);
  check(popup.url().startsWith('https://www.google.com/maps'), 'Google Maps is one click away', popup.url());
  await popup.close();
  await card.locator('.map-cited button', { hasText: 'Other' }).click();
  check(await until(() => page.locator('.note a.found', { hasText: 'Hotel again' }).count()), 'Cited in goes to the link in the other note');
  await card.locator('.map-words a', { hasText: 'menu' }).click();
  check(await until(() => page.locator('[data-pane="docs"] .tab.active', { hasText: 'menu.txt' }).count()), 'a link in its notes opens the document');
  await page.getByRole('button', { name: 'Map', exact: true }).click();
  await card.locator('.map-files button').click();
  check(await until(() => page.locator('[data-pane="docs"] .tab.active', { hasText: 'booking.txt' }).count()), 'an attached file opens');

  await page.locator('[data-pane="notes"] .tab', { hasText: 'Trip' }).click();
  await link('Day 1').click();
  check(await until(async () => (await pins()) === 'Hotel,Museum'), 'a label shows everything with it', await pins());
  await link('Walk').click();
  check(await until(async () => (await pins()) === 'Harbour,Hotel'), 'a route brings its stops', await pins());
  await page.waitForTimeout(live ? 5000 : 2300);
  await shot('3-route');
  const drawn = await page.locator('.map-host').evaluate((h) => [h.map.queryRenderedFeatures({ layers: ['l-drive'] }).length, h.map.queryRenderedFeatures({ layers: ['l-arrow'] }).length]);
  check(drawn[0] > 0 && drawn[1] > 0, 'its line and arrowheads are drawn', drawn);
  check(!(await page.locator('.note a', { hasText: 'Gone' }).count()), 'something no longer on the map is just its words');

  await page.locator('.map-view-button').click();
  await page.locator('.map-view-menu .seg button', { hasText: 'Everything' }).click();
  check(await until(async () => (await page.locator('.map-pin').count()) === 3), 'Everything shows the rest, fainter', await page.locator('.map-pin').count());
  await shot('4-menu');
  await page.locator('.map-view-menu .chip', { hasText: 'Day 1' }).click();
  check(await until(async () => (await page.locator('.map-pin').allInnerTexts()).sort().join() === 'Hotel,Museum'), 'labels filter it', await page.locator('.map-pin').allInnerTexts());
  await page.locator('.map-view-menu button', { hasText: 'Clear' }).click();
  await page.locator('.map-view-button').click();
  await page.getByRole('button', { name: 'Hide the pins, areas and routes' }).click();
  check(await until(async () => !(await page.locator('.map-pin').count())), 'the pins can be hidden');
  await page.getByRole('button', { name: 'Show the pins, areas and routes' }).click();
  await page.getByLabel('Search for a place').fill('muse');
  await page.keyboard.press('Enter');
  await page.locator('.map-results .menu-item', { hasText: 'Museum' }).click();
  check(await until(() => page.locator('.map-card h3', { hasText: 'Museum' }).count()), 'search finds what is on the map');
  await page.locator('.map-host canvas').click({ button: 'right', position: { x: 60, y: 60 } });
  await page.waitForTimeout(300);
  check(!(await page.locator('text=Add a place here').count()), 'a right-click offers nothing to add');
  check(!errors.length, 'nothing failed in the page', errors.slice(0, 4));

  // ---------- Without a connection ----------
  const off = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await off.setOffline(true);
  const p2 = await off.newPage();
  await p2.goto(url);
  await p2.locator('.note a', { hasText: 'Day 1' }).click();
  check(await until(async () => (await p2.locator('.map-pin').count()) === 2 && /in this folder/.test(await p2.locator('.map-failed').innerText())), 'without a connection the pins still show, and it says why the streets do not');
  await p2.screenshot({ path: join(out, '5-offline.png') });
} catch (e) {
  check(false, String(e).slice(0, 500));
} finally {
  await browser?.close();
  await app.close().catch(() => undefined);
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
