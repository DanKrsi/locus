// Locus in a browser: who gets in, and a made-up trip read through it, 88 MB PDF included.
// Everything runs on this computer (web-stub.mjs); nothing goes online but the map's streets,
// and those only with `live`.
//   npm run test:web [live]        LOCUS_ENGINE=webkit tries Safari's engine, if Playwright has it
import * as engines from 'playwright';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeTrip } from './make-web-trip.mjs';
import { fakeGitHub, runSite } from './web-stub.mjs';

const live = process.argv[2] === 'live';
const engine = process.env.LOCUS_ENGINE ?? 'chromium';
const out = join(resolve(import.meta.dirname, '..'), 'test-output-web');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

let failures = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : `\n     got ${JSON.stringify(got)}`}`);
  if (!ok) failures++;
};
const until = async (fn, ms = 15000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 80))) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
  }
};

const code = () => randomBytes(24).toString('base64url');
const ana = code();
const ben = code();
const { root } = await makeTrip(join(tmpdir(), 'locus-web-trip'));
const hub = await fakeGitHub(root, 'test-key');
let site;
let browser;
try {
  site = await runSite({ REPO: 'someone/lisbon', GITHUB_TOKEN: 'test-key', GITHUB_API: hub.url, WORKSPACE: 'Lisbon', PEOPLE: JSON.stringify({ Ana: ana, 'Ben J. Ó': ben }) }, 8791);
  const api = (path, init = {}) => fetch(`${site.url}/api/${path}`, init);
  const login = (c, origin = site.url) => api('login', { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ code: c }) });

  // ---------- The door ----------
  const head = await hub.git('rev-parse', 'HEAD');
  for (const p of ['me', 'head', `tree/${head}`, `file/${head}`, 'versions', `version/${head}`]) check((await api(p)).status === 401, `${p.split('/')[0]} needs a signed-in person`);
  check((await login('wrong')).status === 401 && (await login('')).status === 401 && (await login({ a: 1 })).status === 401, 'a wrong code is refused');
  check((await login(ana, 'https://elsewhere.example')).status === 403 && (await login(ana, null)).status === 403, 'only the site itself can sign someone in');
  const got = await login(ana);
  const set = got.headers.get('set-cookie') ?? '';
  check(got.status === 200 && /HttpOnly/.test(set) && /Secure/.test(set) && /SameSite=Strict/.test(set) && !set.includes(ana), 'the right code signs in, with a locked-down cookie', set.replace(/=[^;]+/, '=…'));
  const cookie = set.split(';')[0];
  const as = (c) => ({ headers: { cookie: c } });
  check((await (await api('me', as(cookie))).json()).name === 'Ana', 'and says who it is');
  const other = (await login(ben)).headers.get('set-cookie')?.split(';')[0] ?? '';
  check((await (await api('me', as(other))).json()).name === 'Ben J. Ó', 'a name with dots and accents works too');
  const page0 = await fetch(site.url);
  check(/script-src 'self'/.test(page0.headers.get('content-security-policy') ?? ''), 'the page is limited to its own scripts');
  const [n, until1, sig] = cookie.split('=')[1].split('.');
  for (const [bad, why] of [[`Ben%20J%2E%20%C3%93.${until1}.${sig}`, 'another name'], [`${n}.${Number(until1) + 1}.${sig}`, 'a later end'], [`${n}.1.${sig}`, 'a session that is over'], [`Zoe.${until1}.${sig}`, 'nobody known'], [`%.${until1}.${sig}`, 'nonsense']])
    check((await api('head', as(`locus_session=${bad}`))).status === 401, `a cookie changed to ${why} is refused`);
  for (const p of ['file/..%2F..%2F..%2Fuser', 'file/%2e%2e%2fuser', 'file/main', `file/${head}/x`, 'tree/main', 'version/main', 'version/HEAD~1', 'nothing', '']) check((await api(p, as(cookie))).status === 404, `/${p} is not a way to anything else`);
  for (const method of ['PUT', 'DELETE', 'PATCH']) check((await api(`file/${head}`, { method, ...as(cookie) })).status === 405, `${method} is refused`);
  check((await api('head', { method: 'POST', headers: { cookie, origin: site.url } })).status === 404, 'and nothing can be posted');
  check(hub.asked.every((u) => u.startsWith('/repos/someone/lisbon/')), 'GitHub is only asked about the one repository', hub.asked.filter((u) => !u.startsWith('/repos/someone/lisbon/')));

  // ---------- In a browser ----------
  const exe = engine === 'chromium' ? (process.env.LOCUS_CHROME ?? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe')) : undefined;
  browser = await engines[engine].launch({ executablePath: exe });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (!live) await ctx.route('https://tiles.openfreemap.org/**', (r) => r.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8efe6' } }] }) }));
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/401/.test(m.text()) && errors.push(m.text()));
  const shot = (name) => page.screenshot({ path: join(out, `${name}.png`) });

  await page.goto(site.url);
  await page.locator('.signin').waitFor();
  await shot('1-door');
  await page.getByLabel('Your invitation').fill('not it');
  await page.getByRole('button', { name: 'Open the workspace' }).click();
  check(await until(() => page.locator('.signin-wrong', { hasText: "doesn't work" }).count()), 'the door says when an invitation is wrong');
  const t0 = Date.now();
  await page.goto('about:blank');
  await page.goto(`${site.url}/#invite=${ana}`);
  const note = page.locator('[data-pane="notes"] .cm-content');
  await note.locator('text=A long weekend in Lisbon').waitFor();
  console.log(`     opened in ${Date.now() - t0} ms`);
  check(!page.url().includes(ana), 'an invitation link opens the trip and leaves the address bar');
  await page.waitForTimeout(800);
  await shot('2-note');
  const words = await page.locator('.app').innerText();
  check(!/Save version|Claude|New note|Bold/.test(words) && !(await page.locator('.toolbar select, .tab-add [data-icon="plus"], .cite').count()), 'nothing offers to change anything', words.slice(0, 300));
  await note.locator('text=Drop the bags').click();
  await page.keyboard.type('zzz');
  await page.keyboard.press('Control+Shift+S');
  check(!(await note.innerText()).includes('zzz') && !(await page.locator('.tab .dot').count()), 'typing does nothing');

  const link = (t) => note.locator('.cm-reflink, .cm-ref, a, [class*="ref"]', { hasText: t }).first();
  const tab = (t) => page.locator('[data-pane="docs"] .tab.active', { hasText: t });
  const pins = () => page.locator('.map-pin:not(.faint) .name').allInnerTexts().then((t) => t.sort().join());
  await link('tram 28').click();
  check(await until(() => tab('City guide').count()) && (await until(() => page.locator('.viewer:not(.hidden) .textLayer', { hasText: 'Martim Moniz' }).count())), 'a link opens the PDF at its page');
  await shot('3-pdf');
  await link('Guesthouse').hover();
  const hover = page.locator('.hover-card, .cm-tooltip').first();
  check(await until(async () => /Guesthouse/.test(await hover.innerText())) && !/Edit|Change|Pin/.test(await hover.innerText()), 'pointing at a link shows it, without editing', await hover.innerText().catch(() => 'no card'));
  await link('Guesthouse').click();
  check(await until(async () => (await pins()) === 'Guesthouse'), 'a place shows on the map', await pins());
  await page.waitForTimeout(live ? 6000 : 1500);
  await page.locator('.map-pin', { hasText: 'Guesthouse' }).click();
  const card = page.locator('.map-card');
  check(await until(async () => (await card.locator('.map-card-pics img').count()) === 2), 'its card has its pictures');
  const said = await card.innerText();
  check(/Breakfast is included/.test(said) && /Start here/.test(said) && !/Edit|Cite in note/.test(said), 'its notes and where it is cited, and nothing that edits', said);
  await shot('4-map');
  await card.locator('.map-files button').first().click();
  check(await until(() => tab('Packing').count()), 'an attached file opens');
  await link('the first day').click();
  check(await until(async () => (await pins()) === 'Guesthouse,Tile museum'), 'a label shows everything with it', await pins());
  await link('Coast drive').click();
  check(await until(async () => (await pins()) === 'Guesthouse,Lighthouse'), 'a route brings its stops', await pins());
  await link('What it costs').click();
  check(await until(() => page.locator('.viewer:not(.hidden)', { hasText: 'Flights' }).count()), 'the spreadsheet opens');
  await link('What to pack').click();
  check(await until(() => page.locator('.viewer:not(.hidden)', { hasText: 'Plug adapter' }).count()), 'a text file opens as it is now');
  await link('the first list').click();
  check(await until(async () => (await page.locator('.viewer:not(.hidden)', { hasText: 'Shoes' }).count()) && !(await page.locator('.viewer:not(.hidden)', { hasText: 'Plug adapter' }).count())), 'and a link to an older version shows it as it was');
  check((await page.locator('.viewer:not(.hidden) .vdot').count()) === 3 && !(await page.locator('.strip-btn', { hasText: 'Restore' }).count()), 'with its history below, and no Restore', await page.locator('.viewer:not(.hidden) .vdot').count());
  await shot('5-version');
  await page.locator('.viewer:not(.hidden) .strip-btn', { hasText: 'Compare' }).click();
  check(await until(() => page.locator('.compare-head').count()), 'two versions compare side by side');

  // ---------- The big one ----------
  const t1 = Date.now();
  await link('The big photo book').click();
  const bar = await until(() => page.locator('.viewer:not(.hidden) .load-bar').count(), 8000);
  const opened = await until(() => page.locator('.viewer:not(.hidden) .textLayer', { hasText: 'Martim Moniz' }).count(), 60000);
  console.log(`     ${((Date.now() - t1) / 1000).toFixed(1)} s for the 88 MB PDF`);
  check(opened, 'the 88 MB PDF opens at its page');
  check(bar, 'saying how far it is while it loads');
  await shot('6-big');

  // ---------- Every version, to look at ----------
  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  const win = page.locator('.workspace-dialog');
  await win.locator('.history-item', { hasText: 'First plan' }).click();
  check(await until(async () => /different/.test(await win.locator('.ws-tree').innerText())), 'the workspace window shows an older version');
  const has = await win.innerText();
  check(!/Restore|Save version|Share|Tick/.test(has) && !(await win.locator('.ws-tree input[type="checkbox"]').count()), 'with nothing that restores or saves', has.slice(0, 400));
  await shot('8-window');
  await win.getByPlaceholder('Find a file by name').fill('Packing');
  await win.locator('.tree-row', { hasText: 'Packing' }).first().hover();
  await win.getByRole('button', { name: 'Compare' }).first().click();
  check(await until(() => page.locator('.compare-head').count()), 'and two versions can be compared from it');

  await link('what to do').click();
  check(await until(() => page.locator('.react-flow', { hasText: 'Is it raining?' }).count()), 'the flowchart opens');
  check(!(await page.locator('.flow-toolbar').count()), 'to look at only');
  await shot('7-flow');
  await page.locator('[data-pane="notes"] .tab', { hasText: 'Start here' }).click();
  await link('Food ideas').click();
  check(await until(() => page.locator('[data-pane="notes"] .cm-content', { hasText: 'Custard tarts' }).count()), 'a link to another note opens it');

  // ---------- Someone else saves ----------
  await page.locator('[data-pane="notes"] .tab', { hasText: 'Start here' }).click();
  await writeFile(join(root, 'Start here.md'), (await readFile(join(root, 'Start here.md'), 'utf8')).replace('Drop the bags', 'Leave the suitcases'));
  await hub.git('commit', '-qam', 'New wording');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check(await until(() => page.locator('[data-pane="notes"] .cm-content', { hasText: 'Leave the suitcases' }).count()), 'a new version shows without reloading');

  await page.getByRole('button', { name: 'Settings' }).or(page.locator('[title="Settings"]')).first().click();
  const settings = await page.locator('.locus-dialog').innerText();
  check(!/Demo|Claude|Updates|Windows|Autosave/.test(settings), 'settings only offer what a website has', settings);
  await page.getByRole('button', { name: 'Done' }).click();
  await page.reload();
  check(await until(() => page.locator('[data-pane="notes"] .cm-content', { hasText: 'Leave the suitcases' }).count()), 'coming back stays signed in, with the same tabs');
  await page.getByRole('button', { name: 'Sign out' }).click();
  check(await until(() => page.locator('.signin').count()), 'signing out shows the door again');
  await page.reload();
  check(await until(() => page.locator('.signin').count()), 'and stays that way');
  check(!errors.length, 'no errors in the page', errors);
} catch (e) {
  failures++;
  console.log('FAIL stopped early:', e.message, site ? `\n${site.log().slice(-1500)}` : '');
} finally {
  await browser?.close();
  await site?.close();
  hub.close();
}
console.log(failures ? `${failures} FAILED` : 'All passed');
process.exit(failures ? 1 : 0);
