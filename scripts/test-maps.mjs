// The map in the real app: links moving the one map tab, cards, labels, the item editor, routes and
// renames. The map's internet services are stood in for, so it runs offline; `live` uses the real ones
// (a handful of requests).
//   npm run build && node scripts/test-maps.mjs [live]
import { _electron as electron } from 'playwright';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const live = process.argv[2] === 'live';
const repo = resolve(import.meta.dirname, '..');
const out = join(repo, live ? 'test-output-maps-live' : 'test-output-maps');
const userData = join(out, 'user-data');
// Outside the repository, or Locus would open that as the workspace.
const ws = join(tmpdir(), `locus-test-maps${live ? '-live' : ''}`, 'Japan trip');
await rm(out, { recursive: true, force: true });
await rm(ws, { recursive: true, force: true });
await mkdir(userData, { recursive: true });
await mkdir(join(ws, 'maps'), { recursive: true });
await mkdir(join(ws, 'docs'), { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [ws], dark: 'light' }));

const ids = { shrine: 'aaaaaaaaaaa1', ramen: 'aaaaaaaaaaa2', tower: 'aaaaaaaaaaa3', kansai: 'aaaaaaaaaaa4', day: 'aaaaaaaaaaa5' };
const item = (o) => JSON.stringify({ icon: 'pin', color: '#1f5c45', labels: [], notes: '', pictures: [], files: [], ...o });
const png = await readFile(join(repo, 'build', 'icon.png'));
await writeFile(join(ws, 'maps', 'gate.png'), png);
await writeFile(join(ws, 'maps', 'gate2.png'), png);
await writeFile(join(ws, 'maps', 'gate3.png'), png);
await writeFile(join(ws, 'docs', 'tickets.txt'), 'Two tickets\n');
await writeFile(join(ws, 'maps', 'Fushimi Inari.mapitem'), item({ type: 'place', name: 'Fushimi Inari', icon: 'landmark', labels: ['Day 2', 'Kyoto'], at: [135.7727, 34.9671], date: '2027-04-02', time: '08:00', notes: 'Go **early**, before the crowds.', pictures: ['/maps/gate.png', '/maps/gate2.png', '/maps/gate3.png'], files: ['/docs/tickets.txt'], locusId: ids.shrine }));
await writeFile(join(ws, 'maps', 'Ramen Sen no Kaze.mapitem'), item({ type: 'place', name: 'Ramen Sen no Kaze', icon: 'food', color: '#c2410c', labels: ['Day 2', 'food'], at: [135.7681, 35.0046], locusId: ids.ramen }));
await writeFile(join(ws, 'maps', 'Tokyo Tower.mapitem'), item({ type: 'place', name: 'Tokyo Tower', labels: ['Day 1'], at: [139.7454, 35.6586], locusId: ids.tower }));
await writeFile(join(ws, 'maps', 'Kansai.mapitem'), item({ type: 'area', name: 'Kansai', color: '#0e7490', box: [134.9, 34.2, 136.3, 35.4], locusId: ids.kansai }));
await writeFile(join(ws, 'maps', 'broken.mapitem'), '{ "type": "place", ');
await writeFile(
  join(ws, 'Trip.md'),
  `# Japan trip

## Day 1

Start at [Tokyo Tower](/maps/Tokyo%20Tower.mapitem#id=${ids.tower}).

| When | Where |
|---|---|
| 8:00 | [the gate](</maps/Fushimi Inari.mapitem#id=${ids.shrine}>) |

## Day 2

Morning at [the shrine](</maps/Fushimi Inari.mapitem#id=${ids.shrine}>), then the rest of [Day 2](/maps#label=Day%202).
Also [nothing](/maps#label=Nowhere) and [gone](/maps/Gone.mapitem#id=zzzzzzzzzzzz).
`,
);

let failures = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : `\n     got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
};

// ---------- Stand-ins for the services ----------
const asked = [];
let down = false;
const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url);
  asked.push(url);
  if (down) return res.writeHead(503).end('{}');
  const send = (o) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
  if (url.startsWith('/search')) {
    return send({ features: [
      { properties: { osm_type: 'W', osm_id: 1, osm_value: 'castle', type: 'house', name: 'Nijo Castle', city: 'Kyoto', country: 'Japan' }, geometry: { coordinates: [135.7481, 35.0142] } },
      { properties: { osm_type: 'R', osm_id: 357794, osm_value: 'city', type: 'city', name: 'Kyoto', state: 'Kyoto Prefecture', country: 'Japan', extent: [135.55, 35.32, 135.88, 34.87] }, geometry: { coordinates: [135.768, 35.011] } },
    ] });
  }
  if (url.startsWith('/border')) return send({ features: [{ geometry: { type: 'Polygon', coordinates: [[[135.55, 34.87], [135.88, 34.9], [135.7, 35.32], [135.55, 34.87]]] } }] });
  const [a, b] = url.match(/\/(?:drive|walk)\/([^?]+)/)[1].split(';').map((p) => p.split(',').map(Number));
  send({ code: 'Ok', waypoints: [{ distance: 5 }, { distance: 5 }], routes: [{ distance: 4200, duration: 780, geometry: { coordinates: [a, [(a[0] + b[0]) / 2 + 0.01, (a[1] + b[1]) / 2], b] } }] });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const env = { ...process.env, LOCUS_USER_DATA: userData };
if (!live) env.LOCUS_MAP_SERVICES = JSON.stringify({ search: `${base}/search`, border: `${base}/border`, drive: `${base}/drive/`, walk: `${base}/walk/` });

const app = await electron.launch({ args: [repo], env });
const win = await app.firstWindow();
await win.setViewportSize({ width: 1500, height: 900 });
const errors = [];
win.setDefaultTimeout(8000);
win.on('pageerror', (e) => errors.push(String(e)));
win.on('console', (m) => /Content Security|Refused to|violates/i.test(m.text()) && errors.push(m.text()));
if (!live)
  await app.context().route('https://tiles.openfreemap.org/**', (r) =>
    down ? r.abort() : r.fulfill({ contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8efe6' } }] }) }),
  );

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  for (const end = Date.now() + ms; ; await sleep(60)) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
  }
};
const shot = (n) => win.screenshot({ path: join(out, `${n}.png`) });
/** Resolves once the map has stopped moving: its centre, zoom, and pins with whether each is faint. */
const map = async () => {
  await win.waitForFunction(() => document.querySelector('.map-host')?.map, null, { timeout: 15000 });
  await sleep(120);
  await win.waitForFunction(() => !document.querySelector('.map-host').map.isMoving(), null, { timeout: 8000 });
  return win.evaluate(() => {
    const m = document.querySelector('.map-host').map;
    const pins = {};
    for (const p of document.querySelectorAll('.map-pin')) pins[p.getAttribute('aria-label')] = p.classList.contains('faint') ? 'faint' : 'full';
    return { center: m.getCenter().toArray(), zoom: m.getZoom(), pins, tabs: [...document.querySelectorAll('[data-pane="docs"] .tab .title')].map((t) => t.textContent) };
  });
};
const near = (c, at, d = 0.02) => Math.abs(c[0] - at[0]) < d && Math.abs(c[1] - at[1]) < d;
const link = (text) => win.locator('[data-pane="notes"] .cm-ref.cm-link-label', { hasText: text }).first();
/** Clicks a link, once the hover card of the last one is out of the way. */
const follow = async (text) => {
  await win.mouse.move(700, 20);
  await until(async () => !(await win.locator('.hover-card').count()), 2000);
  await link(text).click();
};
const files = async () => (await readdir(join(ws, 'maps'))).sort();
const read = async (name) => JSON.parse(await readFile(join(ws, 'maps', `${name}.mapitem`), 'utf8'));
const note = () => readFile(join(ws, 'Trip.md'), 'utf8');
const notes = win.locator('[data-pane="notes"]');
const docs = win.locator('[data-pane="docs"]');

try {
  await win.waitForSelector('.header', { timeout: 20000 });
  await notes.locator('.empty').getByRole('button', { name: 'Open' }).click();
  await win.locator('.locus-dialog .tree-row', { hasText: 'Trip.md' }).dblclick();
  await link('the shrine').waitFor();

  // ---------- Links ----------
  await follow('Tokyo Tower');
  let m = await map();
  check(near(m.center, [139.7454, 35.6586]) && m.zoom > 14, 'a link to a place flies the map to it', m);
  check(m.pins['Tokyo Tower'] === 'full' && Object.keys(m.pins).length === 1, 'only what the link shows is on the map', m.pins);
  await until(() => win.evaluate(() => document.querySelector('.map-host').map.loaded()), 15000);
  if (live) await sleep(2500);
  const pin = await win.locator('.map-pin').boundingBox();
  const area = await win.locator('.map-wrap').boundingBox();
  check(area.height > 500 && (await win.locator('.map-host canvas').boundingBox()).height > 500 && pin.x > area.x && pin.y > area.y && pin.y < area.y + area.height, 'the map fills its tab with the pin inside it', { pin, area });
  await shot('1-place');
  await follow('the shrine');
  await sleep(500);
  check(await win.evaluate(() => document.querySelector('.map-host').map.isMoving()), 'the map moves there rather than jumping');
  m = await map();
  check(near(m.center, [135.7727, 34.9671]), 'the next link moves the same map', m);
  check(m.tabs.length === 1 && m.tabs[0] === 'Map', 'no second map tab opens', m.tabs);
  await follow('Day 2');
  m = await map();
  check(m.pins['Fushimi Inari'] === 'full' && m.pins['Ramen Sen no Kaze'] === 'full' && !m.pins['Tokyo Tower'], 'a link to a label shows everything carrying it', m.pins);
  if (live) await sleep(2500);
  await shot('2-label');
  check(await until(() => win.locator('.cm-ref.broken', { hasText: 'nothing' }).count()), 'a label nothing carries is marked');
  check(await until(() => win.locator('.cm-ref.broken', { hasText: 'gone' }).count()), 'a link to a removed item is marked');
  check(!(await win.locator('.notice', { hasText: 'saved version' }).count()), 'map links bring up no notice about versions');
  check(await win.locator('.map-failed', { hasText: "broken.mapitem isn't shown" }).count(), 'an unreadable item is named and nothing else is lost');
  await win.locator('.map-failed', { hasText: 'broken.mapitem' }).getByRole('button').click();

  const cell = win.locator('.cm-md-table td[data-col="1"]');
  check((await cell.innerText()) === 'the gate', "links in a table's cells show their names", await cell.innerText());
  await win.mouse.move(700, 20);
  await cell.locator('.cm-ref', { hasText: 'the gate' }).click();
  m = await map();
  check(near(m.center, [135.7727, 34.9671]), 'and move the map', m.center);

  // ---------- Another tab in front ----------
  await win.keyboard.press('Control+p');
  await win.locator('.locus-dialog input').first().fill('tickets');
  await win.locator('.locus-dialog .tree-row', { hasText: 'tickets.txt' }).dblclick();
  await docs.locator('.tab', { hasText: 'tickets.txt' }).waitFor();
  await follow('Tokyo Tower');
  m = await map();
  check(near(m.center, [139.7454, 35.6586]) && m.zoom > 14, 'a link still goes to the right spot when the map was behind another tab', m);

  // ---------- The card ----------
  await follow('the shrine');
  await map();
  await win.locator('.map-pin[aria-label="Fushimi Inari"]').click();
  const card = win.locator('.map-card');
  await card.waitFor();
  const words = await card.innerText();
  check(/Go early, before the crowds/.test(words) && /Fri, Apr 2/.test(words) && /Day 2/.test(words) && /tickets\.txt/.test(words), 'a pin opens a card with its words, date, labels and files', words);
  check(await until(() => card.locator('img').count()), 'the card shows its picture');
  check(/through Day 2/.test(words) && /Morning at the shrine/.test(words), 'the card lists where it is cited, itself and through labels', words);
  await sleep(400);
  const cb = await card.boundingBox();
  const wb = await win.locator('.map-wrap').boundingBox();
  check(cb.y >= wb.y && cb.y + cb.height <= wb.y + wb.height && cb.x >= wb.x, 'the whole card is on screen', { cb, wb });
  await shot('3-card');
  await card.locator('.map-card-pics button').first().click();
  const bigger = win.locator('.map-big-picture');
  check(await until(async () => { const b = await bigger.locator('img').boundingBox(); return b.width > wb.width * 0.9 && b.height > wb.height * 0.9; }), 'a click on its picture fills the map with it');
  await shot('3b-picture');
  await bigger.click({ position: { x: 300, y: 100 } });
  check(!(await bigger.count()) && (await card.count()) === 1, 'and another click goes back to the card');
  await card.locator('.map-card-pics button').first().click();
  await win.keyboard.press('Escape');
  check(!(await bigger.count()) && (await card.count()) === 1, 'as does Escape, which leaves the card open');
  // Several pictures: through them all, and round again.
  await card.locator('.map-card-pics button').first().click();
  const which = async (n) => until(async () => (await win.locator('.map-big .count').innerText()) === `${n} of 3` && (await bigger.locator('img').getAttribute('alt')) === `gate${n === 1 ? '' : n}.png`);
  check(await which(1), 'the enlarged picture says which of how many it is');
  await win.getByRole('button', { name: 'Next picture' }).click();
  check(await which(2), 'the right arrow goes to the next one');
  await shot('3c-gallery');
  await win.keyboard.press('ArrowRight');
  check(await which(3), 'as does the arrow key');
  await win.keyboard.press('ArrowRight');
  check(await which(1), 'after the last comes the first');
  await win.getByRole('button', { name: 'Previous picture' }).click();
  check(await which(3), 'and back');
  await win.keyboard.press('Escape');
  // Dragged smaller than what is in it: the pictures are still there.
  const nudge = async (edge, dx, dy) => {
    const g = await win.locator(`.map-grip.${edge}`).boundingBox();
    const [x, y] = [g.x + g.width / 2, g.y + g.height / 2];
    await win.mouse.move(x, y);
    await win.mouse.down();
    await win.mouse.move(x + dx, y + dy, { steps: 6 });
    await win.mouse.up();
    await sleep(300);
  };
  const pic = async () => (await card.locator('.map-card-pics').boundingBox())?.height ?? 0;
  if (process.env.OLD_ROWS) await win.addStyleTag({ content: '.map-card { grid-auto-rows: auto !important; }' });
  const heights = [];
  for (const [edge, dx, dy] of [['n', 0, -60], ['n', 0, 160], ['se', 0, -60]]) {
    await nudge(edge, dx, dy);
    await card.evaluate((c) => (c.scrollTop = 0));
    heights.push(await pic());
  }
  await shot('3d-short');
  check(heights.every((h) => h >= 119), 'a resized card keeps its pictures, however short', heights);
  await card.locator('.close').click();
  await win.locator('.map-pin[aria-label="Fushimi Inari"]').click();
  await card.waitFor();
  await card.locator('.map-cited button', { hasText: 'Morning' }).first().click();
  check(await until(() => win.locator('.cm-flash, .cm-flash-line, [class*="flash"]').count()), 'a citation on the card goes to its line in the note');
  const opened = await app.evaluate(({ shell }) => {
    globalThis.__urls = [];
    shell.openExternal = async (u) => void globalThis.__urls.push(u);
  });
  void opened;
  await card.getByRole('button', { name: 'Google Maps' }).click();
  check(await until(() => app.evaluate(() => globalThis.__urls[0]?.startsWith('https://www.google.com/maps/search/?api=1&query=34.9671'))), 'Google Maps opens at the place', await app.evaluate(() => globalThis.__urls));

  // ---------- The corner button ----------
  await card.locator('.close').click();
  await win.locator('.map-view-button').click();
  await win.locator('.map-view-menu .seg button', { hasText: 'This note' }).click();
  m = await map();
  check(m.pins['Tokyo Tower'] === 'faint' && m.pins['Fushimi Inari'] === 'full', "This note adds the note's other places, fainter", m.pins);
  // Many labels, on something the note doesn't cite: not offered here, and nothing overlaps in Workspace.
  const elsewhere = join(ws, 'maps', 'Elsewhere.mapitem');
  await writeFile(elsewhere, JSON.stringify({ locusId: 'elsewhere001', type: 'place', name: 'Elsewhere', icon: 'pin', color: '#1f5c45', at: [139.7, 35.6], labels: Array.from({ length: 60 }, (_, i) => `Another trip ${i}`), notes: '', pictures: [], files: [] }, null, 2));
  const offered = () => win.locator('.map-view-menu .chip').allInnerTexts();
  await win.locator('.map-view-menu .seg button', { hasText: 'Workspace' }).click();
  check(await until(async () => (await offered()).includes('Another trip 0')), 'Workspace offers every label', await offered());
  // The view the map opens in, with a note beside it: that note's labels, the rest behind a button.
  await win.locator('.map-view-menu .seg button', { hasText: 'Only this' }).click();
  check((await offered()).join() === 'Day 2', "the default view offers the open note's labels", await offered());
  await win.locator('.map-view-menu').getByRole('button', { name: /more in the workspace/ }).click();
  check((await offered()).includes('Another trip 0'), 'and the rest of the workspace is a click away', await offered());
  await win.locator('.map-view-menu .seg button', { hasText: 'Workspace' }).click();
  if (process.env.OLD_ROWS) await win.addStyleTag({ content: '.map-view-menu { grid-auto-rows: auto !important; }' });
  const gap = await win.evaluate(() => { const m = document.querySelector('.map-view-menu'); return [m.scrollHeight > m.clientHeight, m.querySelector('.seg + .small').getBoundingClientRect().top - m.querySelector('.seg button').getBoundingClientRect().bottom]; });
  check(gap[0] && gap[1] >= 0, 'a long list of labels scrolls, and covers nothing', gap);
  await win.locator('.map-view-menu .seg button', { hasText: 'This note' }).click();
  check(!(await offered()).some((l) => /Another trip/.test(l)) && (await offered()).join() === 'Day 2', 'This note offers only the labels it links to', await offered());
  await shot('2b-note-labels');
  await rm(elsewhere);
  await win.locator('.map-view-menu .seg button', { hasText: 'Workspace' }).click();
  await until(async () => !(await offered()).includes('Another trip 0'));
  await win.locator('.map-view-menu .seg button', { hasText: 'This note' }).click();
  await win.locator('.map-view-menu .chip', { hasText: 'Day 2' }).click();
  await win.locator('.map-view-menu').getByRole('button', { name: /more on these places/ }).click();
  check((await offered()).includes('food'), 'the others on its places are a click away', await offered());
  await win.locator('.map-view-menu .chip', { hasText: 'food' }).click();
  await win.locator('.map-view-menu .seg button', { hasText: 'All of these' }).click();
  check(/Cite this 1 item/.test(await win.locator('.map-view-menu').innerText()), 'labels combine: all of them', await win.locator('.map-view-menu').innerText());
  await shot('4-corner');
  await win.locator('.map-view-menu').getByRole('button', { name: 'Clear' }).click();
  await win.locator('.map-view-menu .seg button', { hasText: 'Workspace' }).click();
  m = await map();
  check(Object.keys(m.pins).length === 3, 'Workspace shows everything', m.pins);
  await win.locator('.map-view-button').click();

  // ---------- Escape, the eye button, a bigger card ----------
  await notes.locator('.tab', { hasText: 'Trip.md' }).click();
  await follow('Tokyo Tower');
  m = await map();
  check(m.pins['Fushimi Inari'] === 'faint' && m.pins['Tokyo Tower'] === 'full', 'a link makes the rest fainter', m.pins);
  await win.locator('.map-pin[aria-label="Tokyo Tower"]').click();
  await card.waitFor();
  await map();
  const grip = async (dx, dy) => {
    const g = await win.locator('.map-grip.se').boundingBox();
    const was = await card.boundingBox();
    await win.mouse.move(g.x + 8, g.y + 8);
    await win.mouse.down();
    await win.mouse.move(g.x + 8 + dx / 2, g.y + 8 + dy / 2);
    await win.mouse.move(g.x + 8 + dx, g.y + 8 + dy, { steps: 4 });
    await win.mouse.up();
    await sleep(400);
    return { was, now: await card.boundingBox() };
  };
  const small = await card.boundingBox();
  const g1 = await grip(150, 90);
  check(Math.abs(g1.now.width - g1.was.width - 150) < 3 && Math.abs(g1.now.height - g1.was.height - 90) < 3, 'dragging its corner makes the card bigger', g1);
  check(Math.abs(g1.now.x - g1.was.x) < 3 && Math.abs(g1.now.y - g1.was.y) < 3, 'and its other corner stays put', g1);
  await shot('4b-bigger');
  const g2 = await grip(2000, 2000);
  check(g2.now.x + g2.now.width <= wb.x + wb.width && g2.now.y + g2.now.height <= wb.y + wb.height, "it can't be dragged off the map", g2);
  const centre = (await map()).center;
  await win.keyboard.press('Escape');
  m = await map();
  check(!(await card.count()) && Object.keys(m.pins).length === 3 && Object.values(m.pins).every((x) => x === 'full'), 'Escape closes the card and shows everything normally', m.pins);
  check(near(m.center, centre, 1e-6), 'without moving the map', m.center);
  await win.locator('.map-pin[aria-label="Tokyo Tower"]').click();
  await card.waitFor();
  await map();
  const again = await card.boundingBox();
  check(Math.abs(again.width - small.width) < 2 && Math.abs(again.height - small.height) < 2, 'the next card opens small again', { small, again });
  await win.getByRole('button', { name: 'Hide the pins, areas and routes' }).click();
  m = await map();
  check(!Object.keys(m.pins).length && !(await card.count()), 'the eye button hides everything', m.pins);
  await shot('4c-hidden');
  await win.getByRole('button', { name: 'Show the pins, areas and routes' }).click();
  m = await map();
  check(Object.keys(m.pins).length === 3, 'and brings it back', m.pins);
  await win.getByRole('button', { name: 'Hide the pins, areas and routes' }).click();
  await follow('the shrine');
  m = await map();
  check(m.pins['Fushimi Inari'] === 'full' && m.pins['Tokyo Tower'] === 'faint', 'following a link brings it back too', m.pins);

  // ---------- Cite together ----------
  await notes.locator('.cm-content').first().click();
  await win.keyboard.press('Control+End');
  await win.locator('.map-pin[aria-label="Tokyo Tower"]').dispatchEvent('click', { ctrlKey: true, bubbles: true });
  await win.locator('.map-pin[aria-label="Ramen Sen no Kaze"]').dispatchEvent('click', { ctrlKey: true, bubbles: true });
  await win.locator('.map-picked').getByRole('button', { name: 'Cite together' }).click();
  await win.locator('.locus-dialog input').fill('Ana & Ben’s (picks)');
  await win.locator('.locus-dialog button.primary').click();
  check(await until(async () => /\[Ana & Ben’s \(picks\)\]\(\/maps#label=Ana%20%26%20Ben%E2%80%99s%20%28picks%29\)/.test(await note())), 'Cite together labels the pins and links to the label', await note());
  check(await until(async () => (await read('Tokyo Tower')).labels.includes('Ana & Ben’s (picks)')), 'the label is saved on each item');

  // ---------- A new place ----------
  const before = await files();
  await win.locator('.tab-add[title^="New note"]').click();
  check((await win.locator('.context-menu').innerText()).replace(/\s+/g, ' ') === 'Note Ctrl+N Flowchart Map item place, area or route', 'the + button offers a note, a flowchart or a map item', await win.locator('.context-menu').innerText());
  await win.getByRole('menuitem', { name: /Map item/ }).click();
  await win.locator('.map-row').first().waitFor();
  await shot('5-list');
  check(JSON.stringify(await files()) === JSON.stringify(before), 'opening the editor writes nothing');
  await notes.getByRole('button', { name: 'Place', exact: true }).click();
  await win.locator('.map-form').waitFor();
  await win.locator('.map-host canvas').click({ position: { x: 200, y: 300 } });
  await until(async () => (await read('New place')).at);
  const placed = (await read('New place')).at;
  check(Array.isArray(placed), 'a click on the map places it', placed);
  await win.locator('.map-name').fill('Philosopher’s Path');
  await win.keyboard.press('Enter');
  check(await until(async () => (await files()).includes('Philosopher’s Path.mapitem') && !(await files()).includes('New place.mapitem')), 'its file takes its name', await files());
  await notes.getByLabel('Add a label').fill('Day 3');
  await win.keyboard.press('Enter');
  await notes.getByRole('button', { name: 'coffee' }).click();
  const box = win.locator('.map-notes .cm-content');
  await box.click();
  await win.keyboard.type('A walk along the ');
  await win.keyboard.press('Control+b');
  await win.keyboard.type('canal');
  check(await until(async () => (await read('Philosopher’s Path')).notes === 'A walk along the **canal**'), 'its notes are a real editor, saved as typed', (await read('Philosopher’s Path')).notes);
  const p = await read('Philosopher’s Path');
  check(p.labels[0] === 'Day 3' && p.icon === 'coffee', 'label and icon are saved', p);
  await shot('6-form');
  // Something else changes the file while it is open.
  await writeFile(join(ws, 'maps', 'Philosopher’s Path.mapitem'), JSON.stringify({ ...p, color: '#c92a2a', notes: p.notes + '\n\nAdded elsewhere' }));
  check(await until(() => box.innerText().then((t) => /Added elsewhere/.test(t))), 'a change made outside shows in the open form');
  await notes.getByRole('button', { name: 'Cite in note' }).click();
  check(await until(async () => /\[Philosopher’s Path\]\(<\/maps\/Philosopher’s Path\.mapitem#id=[a-z0-9]{12}>\)/.test(await note())), 'Cite in note links to it in the note last open', await note());

  check(/picks%29\) \[Philosopher/.test(await note()), 'a second citation goes after the first, not over its name', await note());

  check(!(await win.locator('.map-failed').count()), 'a notice that was closed stays closed');

  // ---------- Search ----------
  const search = win.getByLabel('Search for a place');
  await search.fill(live ? 'Nijo Castle Kyoto' : 'Nijo');
  await win.keyboard.press('Enter');
  await win.locator('.map-result').first().waitFor({ timeout: 25000 });
  await shot('7-search');
  await win.locator('.map-result .menu-item', { hasText: /Nij/ }).first().click();
  check(await until(async () => (await files()).some((f) => /^Nij/.test(f))), 'a search result becomes a place', await files());
  m = await map();
  check(near(m.center, [135.7481, 35.0142], 0.05), 'the map goes to it', m);
  await search.fill('Kyoto');
  await win.keyboard.press('Enter');
  await win.locator('.map-result', { has: win.getByRole('button', { name: 'As area' }) }).first().getByRole('button', { name: 'As area' }).click({ timeout: 25000 });
  check(await until(async () => (await read('Kyoto')).shape?.coordinates[0].length > 3, 25000), 'a region can be added with its real border');
  await map();
  if (live) await sleep(2500);
  await shot('8-area');

  // ---------- A route ----------
  await notes.getByRole('button', { name: 'All map items' }).click();
  await notes.getByRole('button', { name: 'Route', exact: true }).click();
  await search.fill('Fushimi');
  await win.keyboard.press('Enter');
  await win.locator('.map-results .menu-item', { hasText: 'yours' }).first().click();
  await search.fill('Ramen');
  await win.keyboard.press('Enter');
  await win.locator('.map-results .menu-item', { hasText: 'yours' }).first().click();
  await search.fill('Tokyo Tower');
  await win.keyboard.press('Enter');
  await win.locator('.map-results .menu-item', { hasText: 'yours' }).first().click();
  check(await until(async () => (await win.locator('.map-stop').count()) === 3), 'stops are added from the map');
  await win.getByLabel('How you travel').nth(1).selectOption('train');
  await win.getByLabel('Travel time').fill('2:15');
  await win.keyboard.press('Enter');
  check(await until(async () => { const r = await read('New route'); return r.legs[0].line?.length > 2 && r.legs[0].minutes > 5 && r.legs[1].mode === 'train' && r.legs[1].minutes === 135; }, 25000), 'the road is looked up and saved, and a train keeps the time typed', (await read('New route')).legs?.map((l) => ({ ...l, line: l.line?.length })));
  await sleep(300);
  const total = await win.locator('.map-total').innerText();
  check(/km · \d h/.test(total), 'the route adds up its distance and time', total);
  await notes.getByRole('button', { name: 'Done' }).click();
  await win.locator('.map-name').fill('Day trip');
  await win.keyboard.press('Enter');
  await until(async () => (await files()).includes('Day trip.mapitem'));
  await notes.locator('.map-stop-name', { hasText: 'Fushimi' }).waitFor();
  const n = asked.length;
  await win.locator('.map-stop').nth(0).getByRole('button', { name: 'Move down' }).click();
  check(await until(async () => (await win.locator('.map-stop').first().innerText()).includes('Ramen')), 'stops can be put in another order');
  await sleep(600);
  await win.getByLabel('How you travel').nth(1).selectOption('flight');
  await until(async () => (await read('Day trip')).legs[1].line?.length === 41);
  check((await read('Day trip')).legs[1].line.length === 41, 'a flight is a curve');
  await win.getByRole('button', { name: 'Close' }).first().isVisible().catch(() => false);
  await notes.getByRole('button', { name: 'All map items' }).click();
  await notes.locator('.map-row', { hasText: 'Day trip' }).click();
  await map();
  if (live) await sleep(2500);
  const arrows = (mode) => until(() => win.evaluate((x) => document.querySelector('.map-host').map.queryRenderedFeatures({ layers: ['l-arrow'] }).some((f) => f.properties.m === x), mode));
  check(await arrows('flight'), 'a flight carries arrowheads');
  await shot('9-route');
  await win.evaluate(() => document.querySelector('.map-host').map.jumpTo({ center: [135.7704, 34.9858], zoom: 12.6 }));
  check(await arrows('drive'), 'and so does a drive');
  if (live) await sleep(2500);
  await shot('9b-drive');
  void n;

  // ---------- Renaming a label ----------
  await notes.getByRole('button', { name: 'All map items' }).click();
  await notes.locator('.map-label-row .chip', { hasText: 'Day 2' }).click();
  await notes.getByRole('button', { name: 'Rename label' }).click();
  await win.locator('.locus-dialog input').fill('Kyoto day');
  await win.locator('.locus-dialog button.primary').click();
  check(await until(async () => /\[Kyoto day\]\(\/maps#label=Kyoto%20day\)/.test(await note())), 'renaming a label rewrites its citations', await note());
  check((await read('Fushimi Inari')).labels.includes('Kyoto day') && !(await read('Fushimi Inari')).labels.includes('Day 2'), 'and every item carrying it');

  // ---------- Renaming an item ----------
  await notes.locator('.map-label-row .chip.on').click();
  await notes.locator('.map-row', { hasText: 'Tokyo Tower' }).click();
  await win.locator('.map-name').fill('Tokyo Skytree');
  await win.keyboard.press('Enter');
  check(await until(async () => new RegExp(`\\[Tokyo Skytree\\]\\(</maps/Tokyo Skytree\\.mapitem#id=${ids.tower}>\\)`).test(await note())), 'renaming an item updates its links and their words', await note());

  // Written to by its old name, before the page has heard of the new one.
  const late = await win.evaluate(async () => {
    const api = window.api;
    const e = await api.createMapItem({ type: 'place', name: 'Before', icon: 'pin', color: '#1f5c45', labels: [], notes: '', pictures: [], files: [] });
    const renaming = api.renameMapItem(e.path, 'After', 'Before');
    const saved = await api.updateMapItem(e.path, { labels: ['late'] }).catch((x) => String(x));
    await renaming;
    const again = await api.updateMapItem(e.path, { icon: 'star' }).catch((x) => String(x));
    return [saved.path, again.path, again.item?.labels];
  });
  check(JSON.stringify(late) === '["/maps/After.mapitem","/maps/After.mapitem",["late"]]', 'a change made while an item is being renamed lands in its new file', late);

  // ---------- Several at once, and deleting a label ----------
  await win.evaluate(async () => {
    for (const name of ['Bulk one', 'Bulk two', 'Bulk three']) await window.api.createMapItem({ type: 'place', name, icon: 'pin', color: '#1f5c45', labels: ['bulk', 'spare'], notes: '', pictures: [], files: [] });
  });
  const list = notes.locator('.map-editor');
  const back = notes.getByRole('button', { name: 'All map items' });
  if (await back.isVisible()) await back.click();
  await list.getByLabel('Filter map items').fill('Bulk');
  check(await until(async () => (await list.locator('.map-row').count()) === 3), 'the filter finds the new items');
  const ticks = () => list.locator('.map-row input:checked').count();
  await list.getByRole('button', { name: 'Select all', exact: true }).click();
  check((await ticks()) === 3 && !(await list.getByRole('button', { name: 'Select all', exact: true }).count()), 'Select all ticks what the filter shows');
  await shot('10-bulk');
  await list.getByRole('button', { name: 'Remove label…' }).click();
  await win.getByRole('menuitem', { name: 'spare' }).click();
  check(await until(async () => (await Promise.all(['Bulk one', 'Bulk two', 'Bulk three'].map(read))).every((x) => x.labels.join() === 'bulk')), 'a label comes off everything ticked');
  await list.getByRole('button', { name: 'Deselect all' }).click();
  check((await ticks()) === 0, 'Deselect all clears the ticks');
  await list.getByLabel('Tick Bulk one').click();
  await list.getByLabel('Tick Bulk two').click();
  await list.getByRole('button', { name: 'Delete', exact: true }).click();
  await win.locator('.confirm-dialog button.danger').click();
  check(await until(async () => { const f = await files(); return !f.includes('Bulk one.mapitem') && !f.includes('Bulk two.mapitem') && f.includes('Bulk three.mapitem'); }), 'Delete removes the ticked items only');
  await list.locator('.map-label-row .chip', { hasText: 'bulk' }).click();
  await list.getByRole('button', { name: 'Delete label' }).click();
  await win.locator('.confirm-dialog').getByRole('button', { name: 'Cancel' }).click();
  check((await read('Bulk three')).labels.join() === 'bulk', 'cancelling keeps the label');
  await list.locator('.map-label-row .chip', { hasText: 'bulk' }).click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Delete label…' }).click();
  await win.locator('.confirm-dialog button.danger').click();
  check(await until(async () => !(await read('Bulk three')).labels.length && !(await list.locator('.map-label-row .chip', { hasText: 'bulk' }).count())), 'deleting a label takes it off its items and out of the list');
  await list.getByLabel('Filter map items').fill('');
  // A label that notes cite says so first; the notes themselves are left alone.
  const cited = await note();
  await list.locator('.map-label-row .chip', { hasText: 'Kyoto day' }).click({ button: 'right' });
  await win.getByRole('menuitem', { name: 'Delete label…' }).click();
  check(/link.* in your notes use/.test(await win.locator('.confirm-dialog').innerText()), 'deleting a cited label warns about its links', await win.locator('.confirm-dialog').innerText());
  await shot('11-delete-label');
  await win.locator('.confirm-dialog').getByRole('button', { name: 'Cancel' }).click();
  check((await note()) === cited, 'and cancelling changes nothing');

  // ---------- Exports ----------
  const dir = out.replace(/\\/g, '/');
  await app.evaluate(({ dialog }, d) => void (dialog.showSaveDialog = async (_w, o) => ({ canceled: false, filePath: d + '/' + o.filters[0].extensions[0] + (/phone/.test(o.defaultPath) ? '-phone.html' : '.html') })), dir);
  const exported = async (name, item) => {
    await notes.locator('.tab', { hasText: 'Trip.md' }).click();
    await notes.locator('.tab', { hasText: 'Trip.md' }).click({ button: 'right' });
    await win.locator('.context-menu').getByRole('menuitem', { name: item }).click();
    return until(() => readFile(join(out, name), 'utf8'), 15000);
  };
  const phone = await exported('html-phone.html', 'Export for your phone…');
  check(phone && (phone.match(/Open in Google Maps/g) ?? []).length >= 4 && /<img src="data:image\/jpeg/.test(phone) && !/href="file:/.test(phone), 'the phone page has cards, a small picture and Google Maps links');
  check(/<strong>early<\/strong>/.test(phone ?? ''), "an item's notes keep their formatting there");
  const page = await exported('html.html', 'Export as a web page…');
  check(/href="https:\/\/www\.google\.com\/maps\/search[^"]*"[^>]*>the shrine/.test(page ?? '') && !/mapitem/.test(page ?? ''), 'in a web page a place opens Google Maps');
  await win.locator('.notice button', { hasText: 'Show in folder' }).first().waitFor();

  // ---------- Offline ----------
  if (!live) {
    down = true;
    await docs.locator('.tab', { hasText: 'Map' }).locator('.close').click();
    await notes.locator('.tab', { hasText: 'Trip.md' }).click();
    await follow('the shrine');
    check(await until(() => win.locator('.map-failed', { hasText: "The map couldn't be loaded" }).count()), 'without a connection the map says so');
    m = await map();
    check(m.pins['Fushimi Inari'] === 'full', 'and still shows your places', m.pins);
    await shot('10-offline');
    check(near(m.center, [135.7727, 34.9671]), 'and moves to the one asked for', m.center);
    await win.locator('.map-failed').getByRole('button', { name: 'Try again' }).click();
    check(await until(() => win.locator('.map-failed', { hasText: "The map couldn't be loaded" }).count()), 'trying again without a connection says so again');
    down = false;
    await win.locator('.map-failed').getByRole('button', { name: 'Try again' }).click();
    check(await until(async () => !(await win.locator('.map-failed', { hasText: "couldn't be loaded" }).count()) && (await win.evaluate(() => document.querySelector('.map-host').map.getStyle()?.layers.some((l) => l.id === 'bg')))), 'Try again brings it back');
  }

  // ---------- Another start ----------
  await win.reload();
  check(await until(() => docs.locator('.tab', { hasText: 'Map' }).count()), 'the map tab comes back the next time');
  check(await until(() => notes.locator('.tab', { hasText: 'Map items' }).count()), 'and so does the Map items tab');
  if (failures) console.log('window closed:', win.isClosed(), await win.evaluate(() => document.body.innerText.slice(0, 400)).catch(String), await readFile(join(userData, 'settings.json'), 'utf8').catch(String));
  await shot('11-restart').catch(() => undefined);
  check(!errors.length, 'no errors in the window', errors);
} catch (e) {
  failures++;
  console.log('FAIL stopped:', String(e.stack ?? e).slice(0, 1400));
  await shot('stopped').catch(() => undefined);
  if (errors.length) console.log(errors);
} finally {
  await app.close();
  server.close();
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
