// Two people changing a made-up trip in their browsers, and nobody's work lost. All on this
// computer (web-stub.mjs).
//   npm run test:web-edit
import * as engines from 'playwright';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeTrip } from './make-web-trip.mjs';
import { fakeGitHub, runSite } from './web-stub.mjs';

const engine = process.env.LOCUS_ENGINE ?? 'chromium';
const out = join(resolve(import.meta.dirname, '..'), 'test-output-web-edit');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
let failures = 0;
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || got === undefined ? '' : `\n     got ${JSON.stringify(got)?.slice(0, 600)}`}`);
  if (!ok) failures++;
};
const until = async (fn, ms = 12000) => {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 80))) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
  }
};
const code = () => randomBytes(24).toString('base64url');
const codes = { Ana: code(), Ben: code() };
const { root } = await makeTrip(join(tmpdir(), 'locus-web-trip-edit'), 32);
const hub = await fakeGitHub(root, 'k');
// A note as Windows writes it: marked at its start, and lines that end the Windows way.
await writeFile(join(root, 'Windows.md'), '\uFEFF# Windows\r\n\r\nfirst line\r\n\r\nsecond line\r\n\r\nthird line\r\n');
await hub.git('add', '-A');
await hub.git('commit', '-qm', 'A note from Windows');
const now = (path) => hub.git('show', `main:${path}`);
const count = async () => Number(await hub.git('rev-list', '--count', 'main'));
let site;
let browser;
const errors = [];
try {
  site = await runSite({ REPO: 'someone/lisbon', GITHUB_TOKEN: 'k', GITHUB_API: hub.url, WORKSPACE: 'Lisbon', EDIT: 'yes', PEOPLE: JSON.stringify(codes) }, 8792);

  // ---------- What the server takes ----------
  const login = await fetch(`${site.url}/api/login`, { method: 'POST', headers: { origin: site.url }, body: JSON.stringify({ code: codes.Ana }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const head = await hub.git('rev-parse', 'main');
  const save = (body, h = {}) => fetch(`${site.url}/api/save`, { method: 'POST', headers: { origin: site.url, cookie, ...h }, body: JSON.stringify(body) }).then((r) => r.status);
  check((await save({ parent: head, message: 'x', files: [{ path: 'a.md', content: 'x' }] }, { cookie: '' })) === 401, 'saving needs a signed-in person');
  check((await save({ parent: head, message: 'x', files: [{ path: 'a.md', content: 'x' }] }, { origin: 'https://elsewhere.example' })) === 403, 'and this site');
  for (const path of ['../x', 'a/../b', '.git/config', 'a/.git/hooks/x', '.github/workflows/x.yml', '/x', 'a//b', 'a\\b', 'con.md', 'x.', ''])
    check((await save({ parent: head, message: 'x', files: [{ path, content: 'x' }] })) === 400, `"${path}" is refused as a name`);
  check((await save({ parent: 'main', message: 'x', files: [] })) === 400 && (await save(null)) === 400, 'nonsense is refused');
  check((await save({ parent: await hub.git('rev-parse', 'main~1'), message: 'x', files: [{ path: 'a.md', content: 'x' }] })) === 409, 'a change made from an older version is turned back');
  check((await hub.git('rev-parse', 'main')) === head, 'none of that changed anything');

  // ---------- Two people ----------
  const exe = engine === 'chromium' ? (process.env.LOCUS_CHROME ?? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe')) : undefined;
  browser = await engines[engine].launch({ executablePath: exe });
  const person = async (name) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.route('https://tiles.openfreemap.org/**', (r) => r.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify({ version: 8, sources: {}, layers: [] }) }));
    await ctx.route('https://photon.komoot.io/**', (r) => r.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify({ features: [{ properties: { name: 'Castle', city: 'Lisbon', osm_value: 'castle' }, geometry: { coordinates: [-9.1335, 38.7139] } }] }) }));
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', (e) => errors.push(`${name}: ${e}`));
    page.on('console', (m) => m.type() === 'error' && !/status of (401|409|5\d\d)|ERR_/.test(m.text()) && errors.push(`${name}: ${m.text()}`));
    page.on('dialog', (d) => void d.accept().catch(() => undefined));
    await page.goto(`${site.url}/#invite=${codes[name]}`);
    const me = {
      name, ctx, page,
      get note() {
        return me.page.locator('[data-pane="notes"] .cm-content:visible').first();
      },
      pill: () => me.page.locator('.sync-pill').innerText().then((t) => t.trim()),
      // Goes to the end of a line and types there.
      type: async (line, text) => {
        await me.note.locator('.cm-line', { hasText: line }).first().click({ position: { x: 24, y: 8 } });
        await me.page.keyboard.press('End');
        await me.page.keyboard.type(text);
      },
      open: async (file) => {
        await me.page.keyboard.press('Control+o');
        await me.page.getByPlaceholder('Find a file by name').fill(file);
        await me.page.keyboard.press('Enter');
        await me.page.locator('[data-pane="notes"] .tab.active', { hasText: file.replace(/\.md$/, '') }).waitFor();
      },
      send: async () => {
        await me.page.waitForTimeout(1000); // the note saves itself 0.9 s after typing
        await me.page.locator('.sync-pill').click({ timeout: 3000 }).catch(() => undefined);
        return until(async () => /^(Saved|.*choice)$/.test(await me.pill()), 15000);
      },
      look: () => me.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))),
      shot: (n) => me.page.screenshot({ path: join(out, `${n}.png`) }),
    };
    await me.note.locator('text=A long weekend').waitFor();
    return me;
  };
  const [ana, ben] = await Promise.all([person('Ana'), person('Ben')]);
  check((await ana.pill()) === 'Saved' && (await ana.page.getByRole('button', { name: /Save version/ }).count()) === 1, 'the header has the saving state and Save version');
  const words = await ana.page.locator('.app').innerText();
  check(!/Claude|Reading only|Workspace\b/.test(words), 'and nothing of the desktop app', words.slice(0, 200));

  let n = await count();
  await ana.type('Drop the bags', ' by noon');
  check(await until(async () => /Saving soon/.test(await ana.pill())), 'typing waits in the browser');
  check((await count()) === n, 'without a version for every word');
  await ana.send();
  check((await count()) === n + 1 && /by noon/.test(await now('Start here.md')), 'then goes out as one version', await hub.git('log', '-1', '--format=%s'));
  check((await hub.git('log', '-1', '--format=%an|%s')) === 'Ana|Automatic version (Ana, in a browser)', 'which says who made it', await hub.git('log', '-1', '--format=%an|%s'));
  check((await hub.git('diff', '--stat', 'main~1', 'main')).includes('1 insertion(+), 1 deletion(-)'), 'and changes one line only', await hub.git('diff', '--stat', 'main~1', 'main'));
  await ben.look();
  check(await until(() => ben.note.locator('text=by noon').count()), 'the other person sees it without reloading');

  // Different places in the same note, one of them still unsent.
  await ana.type('Everything on', ' (morning)');
  await ben.type('A made-up trip', ' Ben was here.');
  await Promise.all([ana.send(), ben.send()]);
  await until(async () => /morning/.test(await now('Start%20here.md').catch(() => now('Start here.md'))) && /Ben was here/.test(await now('Start here.md')));
  let text = await now('Start here.md');
  check(/\(morning\)/.test(text) && /Ben was here/.test(text), 'changes to different parts, sent at the same moment, both stay');
  check(!(await ana.page.locator('.locus-dialog').count()) && !(await ben.page.locator('.locus-dialog').count()), 'without asking anyone');
  await Promise.all([ana.look(), ben.look()]);
  check((await until(() => ana.note.locator('text=Ben was here').count())) && (await until(() => ben.note.locator('text=(morning)').count())), 'and both see both');

  // The same line.
  await ana.type('Take', ' at nine');
  await ben.type('Take', ' at ten');
  await ana.send();
  await ben.send();
  const dialog = ben.page.locator('.locus-dialog', { hasText: 'Changed in two places' });
  check(await until(() => dialog.count()), 'changes to the same line ask');
  text = await now('Start here.md');
  check(/at nine/.test(text) && !/at ten/.test(text), 'and nothing is overwritten meanwhile');
  await until(() => dialog.locator('.conflict-sides').count());
  const asked = await dialog.innerText().catch(() => '');
  check(/Ana/.test(asked) && /at nine/.test(asked) && /at ten/.test(asked), 'showing both, and who wrote the other', asked);
  await ben.shot('1-clash');
  await dialog.getByRole('button', { name: 'Decide later' }).click();
  check(await until(async () => /1 file needs your choice/.test(await ben.pill())), 'it can wait', await ben.pill());
  await ben.page.reload();
  check(await until(() => dialog.count(), 15000), 'and is still there after a reload');
  await dialog.getByRole('button', { name: 'Keep both' }).click();
  check(await until(async () => /at ten/.test(await now('Start here.md')) && /at nine/.test(await now("Start here (Ana's copy).md"))), "keeping both leaves two notes", await hub.git('ls-tree', '--name-only', 'main'));
  await until(async () => (await ben.pill()) === 'Saved');

  // While a note is open with something typed in it that isn't written yet.
  await Promise.all([ana.look(), ben.look()]);
  await until(() => ana.note.locator('text=at ten').count());

  // Windows' ways stay.
  await ana.open('Windows.md');
  await ana.type('second line', ' changed');
  await ana.send();
  await until(async () => /changed/.test(await now('Windows.md')));
  const raw = await hub.git('diff', '--stat', 'main~1', 'main');
  check(/Windows\.md/.test(raw) && raw.includes('1 insertion(+), 1 deletion(-)'), 'a note from Windows keeps its line ends', raw);

  // Offline, and closing the tab.
  hub.mood.down = true;
  await ana.type('third line', ' kept');
  await ana.page.waitForTimeout(1200);
  await ana.page.locator('.sync-pill').click();
  check(await until(async () => /Not sent yet/.test(await ana.pill())), 'out of reach, it says so', await ana.pill());
  await ana.page.close({ runBeforeUnload: false });
  hub.mood.down = false;
  ana.page = await ana.ctx.newPage();
  await ana.page.goto(site.url);
  check(await until(async () => /third line kept/.test(await now('Windows.md')), 20000), 'what a closed tab had not sent goes the next time');

  // A key that can only read.
  hub.mood.readOnly = true;
  await ben.type('A made-up trip', ' And drink.');
  await ben.page.waitForTimeout(1200);
  await ben.page.locator('.sync-pill').click();
  check(await until(async () => /can only read/.test((await ben.page.locator('.sync-pill').getAttribute('title')) ?? '')), 'a key that cannot write is explained', await ben.page.locator('.sync-pill').getAttribute('title'));
  hub.mood.readOnly = false;
  await ben.send();
  check(/And drink/.test(await now('Start here.md')), 'and the change is still sent once it can');

  // ---------- The map ----------
  const api = (p, fn, ...a) => p.evaluate(([f, x]) => window.api[f](...x), [fn, a]);
  await ben.look();
  const a1 = api(ana.page, 'updateMapItem', '/maps/Lighthouse.mapitem', { color: '#112233' });
  const b1 = api(ben.page, 'updateMapItem', '/maps/Lighthouse.mapitem', { notes: 'Windy' });
  await Promise.all([a1, b1]);
  await Promise.all([api(ana.page, 'sync'), api(ben.page, 'sync')]);
  const item = JSON.parse(await now('maps/Lighthouse.mapitem'));
  check(item.color === '#112233' && item.notes === 'Windy', 'two people changing different things about one place: both stay', item);
  check((await api(ben.page, 'mapSearch', 'castle'))[0]?.name === 'Castle', 'places can be searched for');
  const made = await api(ben.page, 'createMapItem', { type: 'place', name: 'Castle', at: [-9.1335, 38.7139], icon: 'pin', color: '#1f5c45', labels: ['Day 1'], notes: '', pictures: [], files: [] });
  const renamed = await api(ben.page, 'renameMapItem', '/maps/Guesthouse.mapitem', 'Casa Azul', 'Guesthouse');
  await api(ben.page, 'saveVersion', 'Castle and a new guesthouse');
  check(made.path === '/maps/Castle.mapitem' && renamed.links >= 1 && /\[Casa Azul\]\(<\/maps\/Casa Azul\.mapitem/.test(await now('Start here.md')), 'a renamed place takes its links along');
  check((await hub.git('log', '-1', '--format=%s')) === 'Castle and a new guesthouse', 'and a version can have a name', await hub.git('log', '-3', '--format=%s'));
  await ben.shot('2-map');

  // ---------- As people do it ----------
  await ana.look();
  await ana.open('Start here.md');
  await ana.note.locator('.cm-reflink, .cm-ref, a, [class*="ref"]', { hasText: 'tram 28' }).first().click();
  const words2 = ana.page.locator('.viewer:not(.hidden) .textLayer span', { hasText: 'Martim Moniz' }).first();
  await words2.waitFor();
  await words2.evaluate((s) => {
    const r = document.createRange();
    r.selectNodeContents(s);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    s.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await ana.page.waitForTimeout(400);
  await ana.page.keyboard.press('Control+Shift+L');
  const cited = await until(async () => {
    await api(ana.page, 'sync');
    return (await now('Start here.md')).match(/City(?:%20| )guide\.pdf#[^)>]*(?:rev|at)=(\w+)/)?.[1];
  });
  check(cited && (await hub.git('cat-file', '-t', `${cited}:docs/City guide.pdf`)) === 'blob', 'words in a PDF can be cited, with a version that has the file', cited);
  await ana.note.locator('.cm-line', { hasText: 'A made-up trip' }).first().click({ position: { x: 24, y: 8 } });
  await ana.page.keyboard.press('End');
  await ana.note.evaluate((el) => {
    const c = document.createElement('canvas');
    c.width = c.height = 40;
    c.getContext('2d').fillRect(0, 0, 40, 40);
    const raw = atob(c.toDataURL('image/png').split(',')[1]);
    const d = new DataTransfer();
    d.items.add(new File([Uint8Array.from(raw, (x) => x.charCodeAt(0))], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  });
  check(await until(async () => {
    await ana.page.waitForTimeout(1000);
    await api(ana.page, 'sync');
    return /images\/Start here\/pasted-/.test(await hub.git('ls-tree', '-r', '--name-only', 'main')) && /!\[[^\]]*\]\(<?\/images\/Start/.test(await now('Start here.md'));
  }), 'a picture can be pasted into a note', (await now('Start here.md')).slice(0, 300));
  await ana.page.getByRole('button', { name: 'Map', exact: true }).first().click();
  const box = ana.page.locator('.map-bar input').first();
  await box.fill('castle');
  await box.press('Enter');
  await ana.page.locator('.map-result', { hasText: 'Lisbon' }).locator('button').first().click();
  await ana.page.waitForTimeout(500);
  await ana.shot('4-search');
  await ana.page.getByRole('button', { name: /^(Add|Save|Keep)/ }).first().click({ timeout: 4000 }).catch(() => undefined);
  await ana.page.locator('.map-editor input[type="file"]').first().setInputFiles({ name: 'View.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  check(await until(async () => {
    await ana.page.waitForTimeout(1000);
    await api(ana.page, 'sync');
    const all = await hub.git('ls-tree', '-r', '--name-only', 'main');
    const path = all.split('\n').find((x) => /Castle 2\.mapitem$/.test(x));
    return path && /maps\/pictures\/View\.png/.test(await now(path)) && all.includes('maps/pictures/View.png');
  }), 'a place found by searching can be added, with a photo', await hub.git('ls-tree', '-r', '--name-only', 'main'));
  await ana.shot('5-place');

  // ---------- Files ----------
  await ben.page.keyboard.press('Control+p');
  const [pick] = await Promise.all([ben.page.waitForEvent('filechooser'), ben.page.getByRole('button', { name: 'Add files…' }).click()]);
  const big = randomBytes(12 * 1024 * 1024);
  await pick.setFiles([{ name: 'Tickets: day 1?.pdf', mimeType: 'application/pdf', buffer: big }, { name: 'huge.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(31 * 1024 * 1024, 1) }]);
  await ben.page.getByLabel('Folder').selectOption('/docs');
  await ben.page.getByRole('button', { name: 'Add', exact: true }).click();
  check(await until(() => ben.page.locator('.error-text', { hasText: 'up to 30 MB' }).count()), 'a file that is too big says so');
  await ben.shot('3-files');
  await ben.page.keyboard.press('Escape');
  await ben.send();
  const size = await until(async () => Number(await hub.git('cat-file', '-s', 'main:docs/Tickets day 1.pdf')));
  check(size === big.length, 'the other one arrives whole, under a name every computer takes', size);
  const sent = [];
  const watch = (r) => /\/api\/(blob|file)/.test(r.url()) && sent.push(r.url().replace(/.*api/, ''));
  ben.page.on('request', watch);
  await api(ben.page, 'renameFile', '/docs', '/papers');
  await api(ben.page, 'sync');
  ben.page.off('request', watch);
  // Notes, map items and flowcharts are read to follow their links; documents are not touched.
  const texts = new Set((await hub.git('ls-tree', '-r', 'main')).split('\n').filter((l) => /\.(md|canvas|mapitem)$/.test(l)).map((l) => l.split(/\s+/)[2]));
  const before = new Set((await hub.git('ls-tree', '-r', 'main~1')).split('\n').filter((l) => /\.(md|canvas|mapitem)$/.test(l)).map((l) => l.split(/\s+/)[2]));
  const heavy = sent.filter((x) => !x.startsWith('/file/') || !(texts.has(x.slice(6)) || before.has(x.slice(6))));
  check(!heavy.length, 'moving a folder with big files in it sends and fetches none of them', heavy);
  text = await now('Start here.md');
  check(/\/papers\/City guide\.pdf/.test(text) && !/\/docs\/City/.test(text) && !(await hub.git('ls-tree', '--name-only', 'main')).split('\n').includes('docs'), 'moving a folder moves its files and the links to them');
  check((await api(ben.page, 'renameFile', '/papers/Ideas.md', '/papers/ideas.md').then(() => api(ben.page, 'sync')), (await hub.git('ls-tree', '-r', '--name-only', 'main')).includes('papers/ideas.md')), 'a name can change its capitals only');
  check(/isn't allowed|doesn't allow/.test(await api(ben.page, 'writeText', '/bad?.md', 'x').then(() => '', (e) => e.message)), "a name Windows can't have is refused");
  await api(ben.page, 'trashFile', '/papers/Packing.txt');
  await api(ben.page, 'sync');
  check(!(await hub.git('ls-tree', '-r', '--name-only', 'main')).includes('Packing.txt'), 'a deleted file is gone for everyone');
  // Deleted by one, changed by the other.
  await ana.page.locator('.sync-pill').waitFor();
  await api(ana.page, 'sync');
  await api(ben.page, 'trashFile', '/Windows.md');
  await api(ana.page, 'writeText', '/Windows.md', 'still wanted\n');
  await api(ben.page, 'sync');
  const r = await api(ana.page, 'sync');
  check(r.conflicts.join() === '/Windows.md', 'deleted by one and changed by the other: asks', r);
  await api(ana.page, 'resolveConflict', '/Windows.md', 'mine');
  await api(ana.page, 'sync');
  check((await now('Windows.md')) === 'still wanted', 'and keeping mine brings it back');

  // Two tabs of one person are kept apart.
  const second = await ben.ctx.newPage();
  await second.goto(site.url);
  await second.locator('.sync-pill').waitFor();
  await Promise.all([api(ben.page, 'writeText', '/one.md', 'one'), api(second, 'writeText', '/two.md', 'two')]);
  await Promise.all([api(ben.page, 'sync'), api(second, 'sync')]);
  const names = await hub.git('ls-tree', '--name-only', 'main');
  check(names.includes('one.md') && names.includes('two.md'), 'two tabs both save');
  await second.close();

  // A computer with the installed app, bringing in what the browsers did and sending its own.
  const pc = join(tmpdir(), 'locus-web-trip-pc');
  await rm(pc, { recursive: true, force: true });
  await hub.git('clone', '-q', root, pc);
  const at = (...a) => hub.git('-C', pc, '-c', 'user.name=PC', '-c', 'user.email=pc@example.invalid', ...a);
  await writeFile(join(pc, 'From the PC.md'), 'hello\n');
  await at('add', '-A');
  await at('commit', '-qm', 'From the PC');
  await ben.look();
  await ben.type('Day 2', '');
  await api(ben.page, 'writeText', '/three.md', 'three');
  await api(ben.page, 'sync');
  await at('fetch', '-q', 'origin');
  await at('merge', '-q', '--no-edit', 'origin/main');
  await hub.git('fetch', '-q', pc, 'HEAD');
  await hub.git('update-ref', 'refs/heads/main', 'FETCH_HEAD');
  await api(ben.page, 'writeText', '/four.md', 'four');
  await api(ben.page, 'sync');
  const all = await hub.git('ls-tree', '--name-only', 'main');
  check(['From the PC.md', 'three.md', 'four.md'].every((x) => all.includes(x)), "a computer's own versions and the browsers' go together", all);
  check((await hub.git('fsck', '--no-dangling')).length === 0, 'the history is sound');

  await ben.page.getByRole('button', { name: 'Sign out' }).click();
  check(await until(() => ben.page.locator('.signin').count()), 'signing out sends first, then shows the door');
  check(!errors.length, 'no errors in the pages', errors);
} catch (e) {
  failures++;
  console.log('FAIL stopped early:', e.stack?.split('\n').slice(0, 6).join('\n'), site ? `\n${site.log().slice(-1500)}` : '');
  for (const c of browser?.contexts() ?? []) for (const p of c.pages()) await p.screenshot({ path: join(out, `stopped-${browser.contexts().indexOf(c)}.png`) }).catch(() => undefined);
} finally {
  await browser?.close();
  await site?.close();
  hub.close();
}
console.log(failures ? `${failures} FAILED` : 'All passed');
process.exit(failures ? 1 : 0);
