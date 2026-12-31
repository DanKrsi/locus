// The workspace window: files now and in older versions, opening and comparing notes, flowcharts,
// documents and map items from it, and restoring a file, a folder and everything, with Undo.
//
//   npm run build && node scripts/make-test-workspace.mjs && node scripts/test-versions.mjs
import { _electron as electron } from 'playwright';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(repo, 'test-output-versions');
const userData = join(out, 'user-data');
const workspace = resolve(repo, '..', 'locus-test-workspace');
await rm(out, { recursive: true, force: true });
await mkdir(userData, { recursive: true });
await writeFile(join(userData, 'settings.json'), JSON.stringify({ claudeOffered: 'skip', recentWorkspaces: [workspace], dark: 'light' }));

const at = (...p) => join(workspace, ...p);
const text = (...p) => readFile(at(...p), 'utf8').catch(() => null);
const pin = (name, notes) => JSON.stringify({ type: 'place', name, icon: 'pin', color: '#1f5c45', labels: ['Lima'], notes, pictures: [], files: [], at: [-77.03, -12.12] }, null, 2) + '\n';
const flow = (label) => JSON.stringify({ nodes: [{ id: 'a', type: 'text', text: label, x: 0, y: 0, width: 200, height: 60 }], edges: [] }, null, 2) + '\n';
await mkdir(at('trip', 'deep'), { recursive: true });
await mkdir(at('maps'), { recursive: true });
await writeFile(at('trip', 'plan.md'), '# Plan\n\nFirst idea.\n');
await writeFile(at('trip', 'deep', 'gone.md'), '# Gone\n');
await writeFile(at('trip', 'steps.canvas'), flow('Fly to Lima'));
await writeFile(at('maps', 'Barranco.mapitem'), pin('Barranco', 'Stay here'));

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const app = await electron.launch({ args: [repo], env: { ...process.env, LOCUS_USER_DATA: userData } });
const proc = app.process();
const win = await app.firstWindow();
win.setDefaultTimeout(45000); // git is slow to start on a laptop saving power
await win.setViewportSize({ width: 1500, height: 900 });
const errors = [];
win.on('pageerror', (e) => errors.push(String(e)));
const shot = (n) => win.screenshot({ path: join(out, `${n}.png`) });
const pane = win.locator('.workspace-dialog');
const row = (name) => pane.locator('.ws-tree .tree-row', { has: win.locator('.name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
const openWindow = async () => {
  await win.locator('.header').getByRole('button', { name: 'Workspace', exact: true }).click();
  await pane.locator('.ws-tree .tree-row').first().waitFor();
};
const version = (name) => pane.locator('.history-item', { hasText: name }).first().click();
const settled = () => pane.locator('.ws-summary', { hasNotText: 'Loading' }).waitFor();

try {
  await win.locator('.header').getByRole('button', { name: 'Workspace', exact: true }).waitFor();
  check((await win.locator('.header').getByRole('button', { name: 'Share', exact: true }).count()) === 0, 'Share is no longer in the header');
  await win.evaluate(() => window.api.saveVersion('Trip version one'));
  await writeFile(at('trip', 'plan.md'), '# Plan\n\nSecond idea.\n');
  await rm(at('trip', 'deep'), { recursive: true });
  await writeFile(at('trip', 'steps.canvas'), flow('Fly to Cuzc'));
  await writeFile(at('maps', 'Barranco.mapitem'), pin('Barranco', 'Only for dinner'));
  await writeFile(at('trip', 'later.md'), '# Later\n');
  await win.evaluate(() => window.api.saveVersion('Trip version two'));
  await writeFile(at('trip', 'unsaved.md'), '# Unsaved\n');

  // ---- Looking
  await openWindow();
  await pane.locator('.history-item.selected', { hasText: '1 file not saved' }).waitFor();
  check(true, 'it opens on the files as they are now, with what is not saved yet');
  await shot('now');
  await version('Trip version one');
  await settled();
  await row('trip').click();
  check(/changed/.test(await row('plan.md').innerText()) && (await row('deep').count()) === 1, 'an older version shows its files and which changed since');
  check(/not in this version/.test(await row('later.md').innerText()), 'and the files it did not have');
  await shot('older');

  // ---- Opening and comparing each kind
  await row('plan.md').locator('.name').click();
  await win.locator('[data-pane="docs"] .note-view', { hasText: 'First idea.' }).waitFor();
  check(true, 'an older note opens as it was');
  await openWindow();
  check((await pane.locator('.history-item.selected').innerText()).includes('Trip version one'), 'the window comes back where it was left');
  await row('plan.md').hover();
  await row('plan.md').getByRole('button', { name: 'Compare' }).click();
  await win.locator('.viewer:not(.hidden) .diff-viewer', { hasText: 'Second idea.' }).waitFor();
  check((await win.locator('.viewer:not(.hidden) .diff-viewer').innerText()).includes('First idea.'), 'a note compares side by side');
  await openWindow();
  await row('steps.canvas').hover();
  await row('steps.canvas').getByRole('button', { name: 'Compare' }).click();
  const sides = win.locator('.viewer:not(.hidden) .compare-split .side');
  await sides.nth(0).getByText('Fly to Lima').waitFor();
  await sides.nth(1).getByText('Fly to Cuzc').waitFor();
  check(true, 'a flowchart compares as two drawings');
  await shot('flow-compare');
  await openWindow();
  await pane.getByPlaceholder('Find a file').fill('barranco');
  await row('Barranco.mapitem').hover();
  await row('Barranco.mapitem').getByRole('button', { name: 'Compare' }).click();
  await win.locator('.viewer:not(.hidden) .diff-viewer', { hasText: 'Only for dinner' }).waitFor();
  const diff = await win.locator('.viewer:not(.hidden) .diff-viewer').innerText();
  const side = await win.locator('.viewer:not(.hidden) .compare-pick select').first().evaluate((s) => s.selectedOptions[0].textContent);
  check(/202\d/.test(side), `each side is named by its date (${side})`);
  check(diff.includes('Stay here') && !diff.includes('"at"'), 'a map item compares in words');
  await shot('map-compare');
  await openWindow();
  await pane.getByPlaceholder('Find a file').fill('barranco');
  await row('Barranco.mapitem').locator('.name').click();
  await win.locator('.viewer:not(.hidden) .note-view', { hasText: 'Stay here' }).waitFor();
  check(true, 'an older map item opens in words');

  // ---- A file the version did not touch opens at the version of it that was current then
  await openWindow();
  await row('README.md').locator('.name').click();
  await win.locator('.viewer:not(.hidden) .vdot.current').waitFor();
  check(true, 'a file untouched by that version still has its place on the version strip');

  // ---- What one version changed
  await openWindow();
  await version('Trip version two');
  await pane.getByLabel('Compared with').selectOption('before');
  await settled();
  await row('later.md').waitFor();
  check(/deleted/.test(await row('gone.md').innerText()) && /new/.test(await row('later.md').innerText()) && (await row('unsaved.md').count()) === 0, 'what a version changed is one choice away');
  await pane.getByLabel('Compared with').selectOption('now');
  await pane.getByLabel('Only what’s different').uncheck();

  // ---- Restoring a folder, with an open note
  await win.keyboard.press('Escape');
  await win.evaluate(() => undefined);
  await openWindow();
  await version('As it is now');
  await settled();
  await row('later.md').locator('.name').click();
  await win.locator('[data-pane="notes"] .cm-content', { hasText: 'Later' }).waitFor();
  await openWindow();
  await row('plan.md').locator('.name').click();
  await win.locator('[data-pane="notes"] .cm-content', { hasText: 'Second idea.' }).waitFor();
  await openWindow();
  await version('Trip version one');
  await settled();
  await pane.getByLabel('Choose the folder trip').check();
  await pane.getByRole('button', { name: /Restore selected/ }).click();
  await win.locator('.restore-confirm', { hasText: 'trip/later.md' }).waitFor();
  await shot('confirm');
  await win.locator('.restore-confirm').getByRole('button', { name: 'Restore', exact: true }).click();
  await win.locator('.notice', { hasText: 'back as in the version' }).waitFor();
  check((await text('trip', 'plan.md')).includes('First') && (await text('trip', 'deep', 'gone.md')) && !existsSync(at('trip', 'later.md')), 'a folder goes back: contents, deleted files, and newer ones out');
  check((await text('maps', 'Barranco.mapitem')).includes('dinner'), 'files outside the folder are left alone');
  await win.locator('[data-pane="notes"] .cm-content', { hasText: 'First idea.' }).waitFor();
  check((await win.locator('[data-pane="notes"] .tab', { hasText: 'later.md' }).count()) === 0, 'an open note shows the older text, and a removed one closes');
  await shot('restored');
  await win.locator('.notice').getByRole('button', { name: 'Undo' }).click();
  await win.locator('.toast', { hasText: 'Undone' }).waitFor();
  check((await text('trip', 'plan.md')).includes('Second') && !existsSync(at('trip', 'deep')) && (await text('trip', 'unsaved.md')), 'Undo returns all of it, unsaved files too');

  // ---- Restoring one file, then everything
  await openWindow();
  await row('steps.canvas').hover();
  await row('steps.canvas').getByRole('button', { name: 'Restore' }).click();
  await win.locator('.restore-confirm').getByRole('button', { name: 'Restore', exact: true }).click();
  await win.locator('.notice', { hasText: 'steps.canvas is back' }).waitFor();
  check((await text('trip', 'steps.canvas')).includes('Lima') && (await text('trip', 'plan.md')).includes('Second'), 'one flowchart goes back on its own');
  await openWindow();
  await pane.getByRole('button', { name: /Restore everything/ }).click();
  await win.locator('.restore-confirm').getByRole('button', { name: 'Restore', exact: true }).click();
  await win.locator('.notice', { hasText: 'The workspace is back' }).waitFor();
  const left = await win.evaluate(async () => {
    const v = (await window.api.versions()).find((x) => x.message === 'Trip version one');
    return { plan: await window.api.planRestore(v.sha, null), map: (await window.api.mapItems()).entries.map((e) => e.item.notes), autos: (await window.api.versions()).filter((x) => /before restoring/.test(x.message)).length };
  });
  check(!left.plan.changed.length && !left.plan.back.length && !left.plan.extra.length, 'everything goes back: nothing differs from that version');
  check(left.map.includes('Stay here'), 'the map item too');
  check(left.autos >= 2, 'what was there before is in automatic versions');
  await openWindow();
  await pane.getByRole('button', { name: /automatic version/ }).click();
  await pane.locator('.history-item', { hasText: 'before restoring the workspace' }).waitFor();
  check(true, 'and they can be seen in the window');

  // ---- Share is reached from here
  await pane.getByRole('button', { name: 'Share…' }).click();
  await win.getByRole('button', { name: /Save as a file/ }).waitFor();
  check(true, 'Share opens from the window');
} catch (e) {
  check(false, String(e).slice(0, 600));
  await shot('failed').catch(() => undefined);
}
check(!errors.length, `no page errors${errors.length ? ': ' + errors[0] : ''}`);
console.log(failures ? `${failures} failed` : 'all passed');
await Promise.race([app.close(), new Promise((r) => setTimeout(r, 8000))]).catch(() => undefined);
if (proc.exitCode === null) proc.kill();
process.exit(failures ? 1 : 0);
