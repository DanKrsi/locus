// Ana and Ben, each in a browser of their own, on a made-up trip that only exists on this computer
// (web-stub.mjs). For test-web-edit.mjs and test-web-history.mjs, which can run at the same time.
import * as engines from 'playwright';
import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeTrip } from './make-web-trip.mjs';
import { fakeGitHub, runSite } from './web-stub.mjs';

/** `name` keeps its folders apart from another test's. */
export async function twoPeople(name, port) {
  const engine = process.env.LOCUS_ENGINE ?? 'chromium';
  const out = join(resolve(import.meta.dirname, '..'), `test-output-web-${name}`);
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
  const { root } = await makeTrip(join(tmpdir(), `locus-web-trip-${name}`), 32);
  const hub = await fakeGitHub(root, 'k');
  const now = (path) => hub.git('show', `main:${path}`);
  const count = async () => Number(await hub.git('rev-list', '--count', 'main'));
  const api = (p, fn, ...a) => p.evaluate(([f, x]) => window.api[f](...x), [fn, a]);
  const errors = [];
  let site;
  let browser;
  const exe = engine === 'chromium' ? (process.env.LOCUS_CHROME ?? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe')) : undefined;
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
  /** Starts the site and a browser, runs the test, says how it went, and ends. */
  const run = async (test) => {
    try {
      site = await runSite({ REPO: 'someone/lisbon', GITHUB_TOKEN: 'k', GITHUB_API: hub.url, WORKSPACE: 'Lisbon', EDIT: 'yes', PEOPLE: JSON.stringify(codes) }, port);
      browser = await engines[engine].launch({ executablePath: exe });
      await test(site);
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
  };
  return { root, hub, now, count, codes, check, until, api, errors, person, run };
}
