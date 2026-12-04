// Large PDFs: long jumps, and loading. A link from page 1 to page 400 glides there and lands on its place, even when
// the pages differ in size (a cover, landscape tables, A4 among letter) and the viewer only learns
// their real sizes on the way. Several jumps, back and forth, each checked when it arrives and again
// a little later. Coming back to the window, or the file changing on disk, keeps the reader's place.
// A large file shows a progress bar that fills while it loads.
//
//   npm run build && node scripts/make-test-workspace.mjs && node scripts/test-pdf-jump.mjs
import { _electron as electron } from 'playwright';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(repo, 'test-output-pdf-jump');
const userData = join(out, 'user-data');
const workspace = resolve(repo, '..', 'locus-test-workspace');
await rm(out, { recursive: true, force: true });
await mkdir(userData, { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [workspace], dark: 'light', autosave: true }));

// Page 1 is a letter cover; most pages are A4, every 7th is landscape and every 11th is legal, so
// every estimate made from page 1 is wrong, in height and in width (fit to width changes the scale).
const PAGES = 420;
const sizeOf = (n) => (n === 1 ? [612, 792] : n % 7 === 0 ? [842, 595] : n % 11 === 0 ? [612, 1008] : [595, 842]);
const BOX = { x: 72, y: 300, w: 300, h: 60 };
{
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= PAGES; n++) {
    const [w, h] = sizeOf(n);
    const p = pdf.addPage([w, h]);
    p.drawText(`Page ${n}`, { x: 72, y: h - 80, size: 28, font });
    p.drawRectangle({ x: BOX.x, y: h - BOX.y - BOX.h, width: BOX.w, height: BOX.h, borderColor: rgb(0.8, 0.1, 0.1), borderWidth: 2 });
    p.drawText(`Target on page ${n}`, { x: BOX.x + 12, y: h - BOX.y - 38, size: 18, font });
  }
  const dir = join(workspace, 'jump');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'Long.pdf'), await pdf.save());
}
const JUMPS = [400, 37, 412, 2, 399, 210, 418];
const link = (n) => `[jump ${n}](</jump/Long.pdf#page=${n}&viewrect=${BOX.x},${BOX.y},${BOX.w},${BOX.h}>)`;
const notePath = join(workspace, 'notes', 'jump.md');
await writeFile(notePath, `# Jumps\n\n[start](</jump/Long.pdf#page=1>)\n\n${[...new Set(JUMPS)].map(link).join('\n\n')}\n\n[large file](</jump/Large.pdf#page=1>)\n`);
// A large file (60 MB: a small PDF carrying a big attachment) shows how far it has got while it loads.
{
  const pdf = await PDFDocument.create();
  pdf.addPage([595, 842]).drawText('Large', { x: 72, y: 700, size: 28 });
  await pdf.attach(randomBytes(60 * 1024 * 1024), 'filler.bin', { mimeType: 'application/octet-stream' });
  await writeFile(join(workspace, 'jump', 'Large.pdf'), await pdf.save({ useObjectStreams: false }));
}
const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
git('add', '-A');
git('commit', '-q', '-m', 'Long PDF');

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

const app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: userData } });
const win = await app.firstWindow();
await win.setViewportSize({ width: 1500, height: 950 });
const errors = [];
win.on('pageerror', (e) => errors.push(String(e)));

const open = async (query, name, key = 'Control+P') => {
  await win.keyboard.press(key);
  await win.getByPlaceholder('Find a file by name').fill(query);
  await win.locator('.tree-row', { hasText: name }).first().waitFor();
  await win.keyboard.press('Enter');
};
/** Where the view is: the page holding the cited box, how far its middle is from the view's middle, and the toolbar's page. */
const where = () =>
  win.evaluate(() => {
    const scroll = document.querySelector('[data-pane="docs"] .pdf-scroll');
    const box = scroll?.querySelector('.area-box.cited');
    const pages = [...scroll.querySelectorAll('.pdf-page')];
    const v = scroll.getBoundingClientRect();
    const mid = v.top + v.height / 2;
    // The page at the middle of the view, whatever is cited.
    const atMid = pages.findIndex((p) => {
      const r = p.getBoundingClientRect();
      return r.top <= mid && r.bottom >= mid;
    });
    const input = document.querySelector('[data-pane="docs"] .page-input')?.value;
    if (!box) return { boxPage: 0, off: null, atMid: atMid + 1, input };
    const b = box.getBoundingClientRect();
    return { boxPage: pages.findIndex((p) => p.contains(box)) + 1, off: Math.round(b.top + b.height / 2 - mid), atMid: atMid + 1, input };
  });

try {
  await win.getByText('Bracket project').first().waitFor({ timeout: 15000 });
  await open('jump.md', 'jump.md', 'Control+O');
  await win.locator('.cm-ref', { hasText: 'start' }).first().waitFor({ timeout: 10000 });
  await win.locator('.cm-ref', { hasText: 'start' }).first().click();
  await win.locator('[data-pane="docs"] .pdf-page canvas').first().waitFor({ timeout: 15000 });
  // Just past the moment later jumps glide, while the page sizes are still being learnt.
  await win.waitForTimeout(700);

  for (const [k, n] of JUMPS.entries()) {
    await win.locator('.cm-ref', { hasText: new RegExp(`^jump ${n}$`) }).first().click();
    // A glide takes at most 820 ms; look just after it arrives, then again once everything has settled.
    await win.waitForTimeout(1000);
    const soon = await where();
    await win.waitForTimeout(2200);
    const later = await where();
    await win.screenshot({ path: join(out, `${String(k + 1).padStart(2, '0')}-page-${n}.png`) });
    const fine = (w) => w.boxPage === n && w.off !== null && Math.abs(w.off) <= 30;
    check(fine(soon), `jump to page ${n} lands on its box as it arrives (box on page ${soon.boxPage}, ${soon.off}px from the middle, middle shows page ${soon.atMid})`);
    check(fine(later) && later.input === String(n), `…and is still there a moment later (box on page ${later.boxPage}, ${later.off}px, toolbar ${later.input})`);
  }

  // ---------- Reading on after a link: the view stays put ----------
  // Scrolled away from the last link (page 418), the window coming back to the front (which looks
  // for changes on disk) leaves the view where it is: the PDF is not reloaded, nor sent back.
  const scrollEl = win.locator('[data-pane="docs"] .pdf-scroll:visible');
  await scrollEl.evaluate((el) => (el.scrollTop = el.scrollTop * 0.4));
  await win.waitForTimeout(600);
  const spot = () =>
    scrollEl.evaluate((el) => {
      const v = el.getBoundingClientRect();
      const pages = [...el.querySelectorAll('.pdf-page')];
      const i = pages.findIndex((p) => p.getBoundingClientRect().bottom > v.top);
      return { page: i + 1, into: Math.round(v.top - pages[i].getBoundingClientRect().top) };
    });
  await scrollEl.evaluate((el) => (window.__viewer = el));
  const readingAt = await spot();
  for (let i = 0; i < 2; i++) {
    await win.evaluate(() => window.dispatchEvent(new Event('focus')));
    await win.waitForTimeout(1500);
  }
  const afterFocus = await spot();
  const sameViewer = await scrollEl.evaluate((el) => el === window.__viewer);
  check(sameViewer && afterFocus.page === readingAt.page && Math.abs(afterFocus.into - readingAt.into) <= 2, `coming back to the window leaves the view where it was (page ${readingAt.page} → ${afterFocus.page}, the same viewer: ${sameViewer})`);
  // The file really changing on disk reopens it, on the same page.
  await utimes(join(workspace, 'jump', 'Long.pdf'), new Date(), new Date());
  await win.evaluate(() => window.dispatchEvent(new Event('focus')));
  await win.waitForTimeout(3000);
  const afterChange = await spot();
  check(afterChange.page === readingAt.page && Math.abs(afterChange.into - readingAt.into) <= 30, `a change on disk reopens the PDF on the same page (page ${readingAt.page} → ${afterChange.page}, ${readingAt.into} → ${afterChange.into}px into it)`);

  // ---------- A large file loading ----------
  await win.evaluate(() => {
    window.__progress = [];
    new MutationObserver(() => {
      const bar = document.querySelector('[data-pane="docs"] .load-bar[aria-valuenow]');
      if (bar) window.__progress.push(Number(bar.getAttribute('aria-valuenow')));
    }).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
  await win.locator('.cm-ref', { hasText: 'large file' }).first().click();
  await win.locator('[data-pane="docs"] .pdf-page canvas:visible').first().waitFor({ timeout: 30000 });
  const seen = await win.evaluate(() => window.__progress);
  check(seen.length > 0 && seen.every((v, i) => i === 0 || v >= seen[i - 1]), `a large file shows a progress bar that fills as it loads (${[...new Set(seen)].join(', ')}%)`);
  check(await win.locator('[data-pane="docs"] .loading:visible').count() === 0, '…and it is gone once the PDF is shown');

  check(!errors.length, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
} catch (e) {
  console.log('FAIL', e);
  failures++;
  await win.screenshot({ path: join(out, 'error.png') }).catch(() => {});
} finally {
  await app.close();
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
