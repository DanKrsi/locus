// Two people looking at, comparing and restoring older versions of a made-up trip in their browsers.
// All on this computer (web-stub.mjs).
//   npm run test:web-history
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { twoPeople } from './web-people.mjs';

const { root, hub, now, count, check, until, api, errors, person, run } = await twoPeople('history', 8793);
await run(async () => {
  const [ana, ben] = await Promise.all([person('Ana'), person('Ben')]);
  const sync = async () => {
    for (const p of [ana, ben, ana]) {
      await p.look();
      await api(p.page, 'sync');
    }
  };
  const ls = async (rev = 'main') => (await hub.git('-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', rev)).split('\n');
  // As the editor does: what is written over was read first.
  const put = async (p, path, t) => {
    await p.page.evaluate((f) => window.api.readFile(f).then(() => 0, () => 0), path);
    await api(p.page, 'writeText', path, t);
  };
  const restore = (p, rev, paths, out = false) => api(p.page, 'restoreFiles', rev, paths, out);
  const tree = (rev = 'main') => hub.git('rev-parse', `${rev}^{tree}`);
  const tip = () => hub.git('rev-parse', 'main');
  const ID = '<!-- locus-id: zzzzzzzzzzzz -->\n';
  await sync();
  await put(ana, '/hist/One.md', 'one, first\n');
  await put(ana, '/hist/Two.md', 'two, first\n');
  await put(ana, '/hist/Named.md', '# Named\n\nfirst words\n\n' + ID);
  await put(ana, '/hist/Going.md', 'here at first\n');
  await api(ana.page, 'saveVersion', 'History begins');
  const v1 = await tip();
  await put(ana, '/hist/One.md', 'one, second\n');
  await put(ana, '/hist/Two.md', 'two, second\n');
  await api(ana.page, 'renameFile', '/hist/Named.md', '/hist/Renamed.md');
  await put(ana, '/hist/Renamed.md', '# Another title\n\nquite other words\n\n' + ID);
  await api(ana.page, 'trashFile', '/hist/Going.md');
  await put(ana, '/hist/Extra.md', 'not there before\n');
  await api(ana.page, 'sync');
  await sync();
  check((await api(ben.page, 'changesBetween', v1)).some((c) => c.kind === 'renamed' && c.from === '/hist/Named.md' && c.path === '/hist/Renamed.md'), 'a note renamed and then rewritten is still known as the same note', await api(ben.page, 'changesBetween', v1));
  check(/first words/.test(await api(ben.page, 'readText', '/hist/Renamed.md', v1)), 'and opens as it was, under its old name');

  // By hand, in the window.
  await ben.open('One.md');
  await ben.note.locator('text=one, second').waitFor();
  const openWindow = async (p) => {
    await p.page.getByRole('button', { name: 'Workspace', exact: true }).click();
    await p.page.locator('.ws-tree .tree-row').first().waitFor();
    return p.page.locator('.workspace-dialog');
  };
  const win = await openWindow(ben);
  check(/Ana/.test(await win.locator('.history-list').innerText()) && (await win.locator('.history-item', { hasText: 'Automatic version' }).count()) > 0, 'the window lists automatic versions too, with who made them', (await win.locator('.history-list').innerText()).slice(0, 300));
  check(/changed since the last named version/.test(await win.innerText()) && !(await win.getByRole('button', { name: /Share/ }).count()), 'counts from the last named version, and has no Share');
  await ben.shot('6-window');
  await win.locator('.history-item', { hasText: 'History begins' }).click();
  await win.getByPlaceholder('Find a file by name').fill('hist/');
  await win.locator('.tree-row', { hasText: 'Going.md' }).waitFor();
  const marks = await win.locator('.ws-tree').innerText();
  check(/Going\.md[\s\S]*deleted later/.test(marks) && /moved · Renamed\.md/.test(marks) && /not in this version/.test(marks), 'and marks what is different', marks);
  await ben.shot('7-older');
  let n = await count();
  await win.locator('.tree-row', { hasText: 'One.md' }).hover();
  await win.locator('.tree-row', { hasText: 'One.md' }).getByRole('button', { name: 'Restore' }).click();
  const ask = ben.page.getByRole('alertdialog');
  await ask.waitFor();
  const question = await ask.innerText();
  check(/for everyone/.test(question) && !/Recycle Bin|unsaved/.test(question), 'asks first, in words that are true here', question);
  await ben.shot('8-question');
  await ask.getByRole('button', { name: 'Restore' }).click();
  check(await until(() => ben.note.locator('text=one, first').count()), 'the open note shows the older text');
  check((await now('hist/One.md')) === 'one, first' && (await count()) === n + 1, 'which is one more version, with nothing else in it', await hub.git('log', '-2', '--format=%an|%s'));
  check(/^Ben\|Automatic version \(restored hist\/One\.md from /.test(await hub.git('log', '-1', '--format=%an|%s')), 'that says what was restored and by whom', await hub.git('log', '-1', '--format=%an|%s'));
  const said = await ben.page.locator('.notice').innerText();
  check(/Everyone has this now/.test(said) && !/unsaved|Recycle/.test(said), 'the notice says so', said);
  await ben.shot('9-restored');
  await ana.look();
  check(await until(async () => (await api(ana.page, 'readText', '/hist/One.md')) === 'one, first\n'), 'and the other person has it');
  await ben.page.locator('.notice').getByRole('button', { name: 'Undo' }).click();
  check(await until(async () => (await now('hist/One.md')) === 'one, second'), 'Undo puts it back');
  check(await until(() => ben.note.locator('text=one, second').count()), 'in the open note too');

  // Typing straight after a restore.
  await restore(ben, v1, ['/hist/One.md']);
  await ben.look();
  await ben.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await ben.note.locator('text=one, first').waitFor();
  await ben.type('one, first', ' and more');
  await ben.send();
  check(await until(async () => (await now('hist/One.md')) === 'one, first and more'), 'typing goes on from the restored text', await now('hist/One.md'));
  check(JSON.stringify(await api(ben.page, 'undoRestoreFiles')) === '{"restored":0,"skipped":1}' && (await now('hist/One.md')) === 'one, first and more', 'and Undo then leaves it alone');

  // From the strip under a document.
  await ben.page.keyboard.press('Control+p');
  await ben.page.getByPlaceholder('Find a file by name').fill('hist/Two.md');
  await ben.page.keyboard.press('Enter');
  const strip = ben.page.locator('.viewer:not(.hidden) .vstrip');
  await strip.locator('.vdot').first().click();
  await strip.getByRole('button', { name: 'Restore this version' }).click();
  const sure = ben.page.locator('.locus-dialog', { hasText: 'Put Two.md back' });
  check(/for everyone/.test(await sure.innerText()), 'a document can be put back from its version strip');
  await sure.getByRole('button', { name: 'Restore', exact: true }).click();
  check(await until(async () => (await now('hist/Two.md')) === 'two, first'), 'which does it', await now('hist/Two.md'));
  await api(ben.page, 'undoRestoreFiles');

  // Several, one of them renamed since; something not sent yet goes first.
  await put(ben, '/hist/Two.md', 'two, not sent\n');
  n = await count();
  let r1 = await restore(ben, v1, ['/hist/Two.md', '/hist/Renamed.md', '/hist/Going.md']);
  check(r1.written === 3 && !r1.waiting && (await count()) === n + 2 && (await hub.git('show', 'main~1:hist/Two.md')) === 'two, not sent', 'what was not sent is in the history before it is replaced', r1);
  let files = await ls();
  check((await now('hist/Two.md')) === 'two, first' && /first words/.test(await now('hist/Renamed.md')) && files.includes('hist/Going.md') && !files.includes('hist/Named.md'), 'several files come back, a renamed note under the name it has now', files.filter((f) => /^hist/.test(f)));
  await sync();
  await put(ana, '/hist/Renamed.md', 'Ana went on\n' + ID);
  await api(ana.page, 'sync');
  let u = await api(ben.page, 'undoRestoreFiles');
  files = await ls();
  check(u.restored === 2 && u.skipped === 1 && /Ana went on/.test(await now('hist/Renamed.md')) && (await now('hist/Two.md')) === 'two, not sent' && !files.includes('hist/Going.md'), 'Undo leaves what someone else changed since', u);

  // The other person changes the same file between the question and the answer.
  await sync();
  await api(ben.page, 'planRestore', v1, ['/hist/Two.md']);
  await put(ana, '/hist/Two.md', 'two, from Ana\n');
  await api(ana.page, 'sync');
  r1 = await restore(ben, v1, ['/hist/Two.md']);
  check(r1.asks.join() === '/hist/Two.md' && (await now('hist/Two.md')) === 'two, from Ana', 'changed by the other meanwhile: asks, and nothing is overwritten', r1);
  check(/Choose what to keep/.test(await restore(ben, v1, ['/hist/One.md']).then(() => '', (e) => e.message)), 'nothing more is restored until that is settled');
  await api(ben.page, 'resolveConflict', '/hist/Two.md', 'mine');
  await api(ben.page, 'sync');
  check((await now('hist/Two.md')) === 'two, first', 'choosing the older one restores it');
  await api(ben.page, 'undoRestoreFiles');
  check((await now('hist/Two.md')) === 'two, from Ana', "and Undo then brings back the other person's");
  await ben.page.locator('.locus-dialog', { hasText: 'Changed in two places' }).getByRole('button', { name: 'Decide later' }).click({ timeout: 2000 }).catch(() => undefined);

  // The same by hand: what the window and the notice say.
  await sync();
  await openWindow(ben);
  await win.locator('.history-item', { hasText: 'History begins' }).click();
  await win.getByPlaceholder('Find a file by name').fill('hist/Two');
  await win.locator('.tree-row', { hasText: 'Two.md' }).hover();
  await win.locator('.tree-row', { hasText: 'Two.md' }).getByRole('button', { name: 'Restore' }).click();
  await ask.waitFor();
  await put(ana, '/hist/Two.md', 'two, Ana again\n');
  await api(ana.page, 'sync');
  await ask.getByRole('button', { name: 'Restore' }).click();
  const clash = ben.page.locator('.locus-dialog', { hasText: 'Changed in two places' });
  await clash.waitFor();
  await ben.page.locator('.notice', { hasText: 'needs your choice' }).waitFor();
  const told = await ben.page.locator('.notice').innerText();
  check(!/Everyone has this now|is back as/.test(told) && /hist\/Two\.md was changed by someone else/.test(told), 'the notice says it waits for a choice, and not that it is done', told);
  await ben.shot('10-choice');
  await clash.getByRole('button', { name: /Keep theirs/ }).click();
  check(await until(async () => (await ben.pill()) === 'Saved') && (await now('hist/Two.md')) === 'two, Ana again', "theirs can be kept", await now('hist/Two.md'));

  // Put back here, but not sent: the connection goes in between.
  await sync();
  const stop = (r) => r.abort();
  await ben.ctx.route('**/api/save', stop);
  n = await count();
  r1 = await restore(ben, v1, ['/hist/Two.md']);
  check(r1.waiting && (await count()) === n && (await api(ben.page, 'readText', '/hist/Two.md')) === 'two, first\n', 'when it cannot be sent, it waits in this browser and says so', r1);
  u = await api(ben.page, 'undoRestoreFiles');
  check(u.restored === 1 && (await api(ben.page, 'readText', '/hist/Two.md')) === 'two, Ana again\n', 'and can be undone there', u);
  r1 = await restore(ben, v1, ['/hist/Two.md']);
  await ben.ctx.unroute('**/api/save', stop);
  await api(ben.page, 'sync');
  check((await count()) === n + 1 && (await now('hist/Two.md')) === 'two, first' && /restored hist\/Two\.md/.test(await hub.git('log', '-1', '--format=%s')), 'it goes later, under its own name', await hub.git('log', '-2', '--format=%s'));
  hub.mood.down = true;
  await api(ben.page, 'undoRestoreFiles');
  hub.mood.down = false;
  await api(ben.page, 'sync');
  check((await now('hist/Two.md')) === 'two, Ana again' && /undid restoring hist\/Two\.md/.test(await hub.git('log', '-1', '--format=%s')), 'an Undo out of reach goes later too');
  await put(ben, '/hist/Two.md', 'two, plain typing\n');
  await api(ben.page, 'sync');
  check((await hub.git('log', '-1', '--format=%s')) === 'Automatic version (Ben, in a browser)', 'and what follows has its usual name', await hub.git('log', '-1', '--format=%s'));

  // Everything, with what came later taken out, and a big document moved since.
  await sync();
  const keep = await tip();
  await writeFile(join(root, '.gitattributes'), '*.pdf binary\n');
  await hub.git('read-tree', 'main');
  await hub.git('add', '.gitattributes');
  await hub.git('update-ref', 'refs/heads/main', await hub.git('commit-tree', await hub.git('write-tree'), '-p', keep, '-m', "Git's own file"));
  await sync();
  await api(ana.page, 'renameFile', '/docs/Photo book.pdf', '/Album.pdf');
  await api(ana.page, 'sync');
  await sync();
  const full = await tip();
  const moved = [];
  const heavyOnes = new Set((await hub.git('ls-tree', '-r', '-l', 'main')).split('\n').map((l) => l.split(/\s+/)).filter((l) => Number(l[3]) > 1e6).map((l) => l[2]));
  const listen = (r) => (/\/api\/blob/.test(r.url()) || [...heavyOnes].some((s) => r.url().includes(s))) && moved.push(r.url());
  ben.page.on('request', listen);
  const plan = await api(ben.page, 'planRestore', v1, null);
  check(plan.extra.includes('/hist/Extra.md') && plan.back.some((b) => b.path === '/docs/Photo book.pdf') && ![...plan.extra, ...plan.changed.map((c) => c.path)].some((f) => /\.git/.test(f)), "the whole workspace: git's own files are left out", plan);
  r1 = await restore(ben, v1, null, true);
  const same = await hub.git('diff', '--name-only', v1, 'main');
  check(!r1.failed.length && same === '.gitattributes', 'everything is as it was then', [r1, same]);
  check((await hub.git('merge-base', '--is-ancestor', full, 'main').then(() => true, () => false)), 'on top of the history, none of it rewritten');
  check((await restore(ben, v1, null, true)).written === 0, 'doing it again does nothing');
  u = await api(ben.page, 'undoRestoreFiles');
  check(!u.skipped && (await tree()) === (await tree(full)), 'and Undo undoes all of it', u);
  ben.page.off('request', listen);
  check(heavyOnes.size >= 1 && !moved.length, 'the big documents were not sent or fetched', moved);

  await restore(ben, v1, null, true);
  await restore(ben, full, null, true);
  check((await tree()) === (await tree(full)), 'a newer state comes back the same way, as a version of its own');

  // Out of reach.
  await sync();
  hub.mood.down = true;
  n = await count();
  check(/reach|can't/.test(await restore(ben, v1, ['/hist/One.md']).then(() => '', (e) => e.message)), 'out of reach, it says so');
  hub.mood.down = false;
  await api(ben.page, 'sync');
  check((await count()) === n && (await now('hist/One.md')) === 'one, first and more', 'and nothing was changed, then or later', await now('hist/One.md'));
  check((await hub.git('fsck', '--no-dangling')).length === 0, 'the history is still sound');

  check(!errors.length, 'no errors in the pages', errors);
});
