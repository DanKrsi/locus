// The X on a note's tab is there whether or not the note is saved, with autosave off. Closing with
// it saves first; when the file can't be written, or was changed outside Locus, the tab stays open.
//
//   npm run build && node scripts/make-test-workspace.mjs && node scripts/test-tab-close.mjs
import { _electron as electron } from 'playwright';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(repo, 'test-output', 'tab-close');
const userData = join(out, 'user-data');
const workspace = resolve(repo, '..', 'locus-test-workspace');
await rm(out, { recursive: true, force: true });
await mkdir(userData, { recursive: true });
await writeFile(
  join(userData, 'settings.json'),
  JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [workspace], dark: 'light', autosave: false }),
);

const dir = join(workspace, 'notes', 'tabs');
await mkdir(dir, { recursive: true });
const long = 'Law Ch 31 - The Competition Act and more.md';
const file = (name) => join(dir, name);
for (const name of [long, 'b.md', 'c.md']) await writeFile(file(name), '# Title\n\nalpha\n\nomega\n');

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

const app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: userData } });
const win = await app.firstWindow();
await win.setViewportSize({ width: 1500, height: 900 });
const disk = (name) => readFile(file(name), 'utf8');
const tab = (name) => win.locator('[data-pane="notes"] .tab', { hasText: name });
const toast = () => win.evaluate(() => document.querySelector('.toast')?.textContent ?? '');
const open = async (name) => {
  await win.keyboard.press('Control+O');
  await win.getByPlaceholder('Find a file by name').fill(`tabs/${name}`);
  await win.locator('.tree-row', { hasText: name }).first().waitFor();
  await win.keyboard.press('Enter');
  await tab(name).waitFor();
  await win.waitForTimeout(500);
};
const type = async (text) => {
  await win.locator('[data-pane="notes"] .editor-wrap:visible .cm-line', { hasText: 'alpha' }).click();
  await win.keyboard.press('End');
  await win.keyboard.type(text);
  await win.waitForTimeout(200);
};

try {
  await win.getByText('Bracket project').first().waitFor({ timeout: 15000 });
  for (const name of [long, 'b.md', 'c.md']) await open(name);

  await tab(long).click();
  await type(' typed');
  await win.waitForTimeout(1500);
  check((await tab(long).locator('.dot').count()) === 1 && !(await disk(long)).includes('typed'), 'an unsaved note shows the dot and is not on disk');
  const inside = await tab(long).evaluate((t) => {
    const a = t.getBoundingClientRect();
    const x = t.querySelector('.close')?.getBoundingClientRect();
    return !!x && x.width === 18 && x.right <= a.right && x.left >= a.left;
  });
  check(inside, 'its X is whole and inside the tab, with a long name');
  await win.screenshot({ path: join(out, 'tabs.png'), clip: { x: 0, y: 0, width: 760, height: 240 } });
  await tab(long).locator('.close').click();
  await win.waitForTimeout(600);
  check((await tab(long).count()) === 0 && (await disk(long)).includes('alpha typed'), 'the X saves the changes and closes the tab');

  await tab('b.md').click();
  await type(' kept');
  await chmod(file('b.md'), 0o444);
  await tab('b.md').locator('.close').click();
  await win.waitForTimeout(600);
  const refused = !(await disk('b.md')).includes('kept');
  check(refused && (await tab('b.md').count()) === 1 && /stays open/.test(await toast()), 'when the file can not be written, the tab stays open and says so');
  check((await win.locator('[data-pane="notes"] .editor-wrap:visible').innerText()).includes('alpha kept'), '…with the text still on screen');
  await chmod(file('b.md'), 0o666);
  await tab('b.md').locator('.close').click();
  await win.waitForTimeout(600);
  check((await tab('b.md').count()) === 0 && (await disk('b.md')).includes('alpha kept'), '…and the X works once it can');

  await tab('c.md').click();
  await type(' mine');
  await writeFile(file('c.md'), '# Title\n\nalpha\n\nomega theirs\n');
  await tab('c.md').locator('.dot.conflict').waitFor({ timeout: 6000 });
  await tab('c.md').locator('.close').click();
  await win.waitForTimeout(600);
  check((await tab('c.md').count()) === 1 && /Choose what to keep/.test(await toast()), 'a note changed outside Locus stays open and says why');
  // Settle it: with changes waiting, Locus asks before it quits, and the test would hang.
  await win.locator('.conflict-notice').getByRole('button', { name: "Use the file's" }).click();
  await win.waitForTimeout(400);
} catch (e) {
  failures++;
  console.log('FAIL', e);
  await win.screenshot({ path: join(out, 'failure.png') }).catch(() => undefined);
} finally {
  await app.close();
  await chmod(file('b.md'), 0o666).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
