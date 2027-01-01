import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changesBetween, commitAll, head, init, log, uncommitted } from './git';
import { exec } from './gitexec';
import { planRestore, restoreFiles, undoRestoreFiles } from './restore';

test('a file whose path runs past 260 characters is saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'locus-long-'));
  try {
    await init(dir);
    const name = 'Appendix A - Commentary and Sample Case Studies for Engineering Law Courses and Examination Programs';
    const folder = join(dir, 'Law for Professional Engineers Canadian and Global Insights', name);
    await mkdir(folder, { recursive: true });
    const file = join(folder, `${name}.pdf`);
    assert.ok(file.length > 260, `the path is long (${file.length})`);
    await writeFile(file, 'pdf\n');
    assert.ok(await commitAll(dir, 'long'), 'the version is saved');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a lock left by a save that was cut short is cleared; one in use is explained', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'locus-lock-'));
  try {
    await init(dir);
    await writeFile(join(dir, 'a.md'), 'a\n');
    const lock = join(dir, '.git', 'index.lock');

    // Left over from an earlier run: older than this one.
    await writeFile(lock, '');
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(lock, old, old);
    assert.ok(await commitAll(dir, 'first'), 'the version is saved');
    await assert.rejects(access(lock), 'the old lock is gone');

    // Just taken, as by another program at work: left alone, and the failure says why.
    await writeFile(join(dir, 'a.md'), 'b\n');
    await writeFile(lock, '');
    const before = await head(dir);
    await assert.rejects(commitAll(dir, 'second'), /index\.lock is in use/);
    await access(lock);
    assert.equal(await head(dir), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- Putting files back ----------

const act = { ours: () => undefined, trash: (file: string) => rm(file, { recursive: true }) };
const read = (dir: string, path: string) => readFile(join(dir, path), 'utf8').catch(() => null);
const pin = (name: string, id: string) => JSON.stringify({ type: 'place', name, icon: 'pin', color: '#1f5c45', labels: ['Lima'], notes: '', at: [-77, -12], locusId: id }, null, 2);

async function trip(managed = true) {
  const dir = await mkdtemp(join(tmpdir(), 'locus-restore-'));
  await init(dir);
  for (const d of ['notes', 'maps', '.locus']) await mkdir(join(dir, d));
  await writeFile(join(dir, '.locus', 'workspace.json'), '{"managed":true}');
  await writeFile(join(dir, 'notes', 'plan.md'), 'old plan\n');
  await writeFile(join(dir, 'notes', 'day.canvas'), '{"nodes":[],"edges":[]}');
  await writeFile(join(dir, 'maps', 'Bajada de Ba\u00f1os.mapitem'), pin('Bajada', 'aaaaaaaaaaaa'));
  const first = (await commitAll(dir, 'first'))!;
  await writeFile(join(dir, 'notes', 'plan.md'), 'new plan\n');
  await writeFile(join(dir, '.locus', 'workspace.json'), '{"managed":true,"name":"x"}');
  await rm(join(dir, 'maps', 'Bajada de Ba\u00f1os.mapitem'));
  await writeFile(join(dir, 'maps', 'Barranco.mapitem'), pin('Barranco', 'bbbbbbbbbbbb'));
  if (managed) await commitAll(dir, 'second');
  await mkdir(join(dir, 'extra'));
  await writeFile(join(dir, 'extra', 'later.md'), 'unsaved\n');
  await writeFile(join(dir, 'notes', 'day.canvas'), '{"nodes":[{"id":"1"}],"edges":[]}');
  return { dir, first };
}

for (const managed of [true, false])
  test(`the whole workspace goes back to a version and Undo returns it (${managed ? 'app-managed' : 'own history'})`, async () => {
    const { dir, first } = await trip(managed);
    try {
      const before = await head(dir);
      const index = (await exec(['write-tree'], dir)).stdout;
      const r = await restoreFiles(dir, managed, first, null, true, 'Automatic version (before)', act);
      assert.deepEqual(r.failed, []);
      assert.equal(await read(dir, 'notes/plan.md'), 'old plan\n');
      assert.equal(await read(dir, 'notes/day.canvas'), '{"nodes":[],"edges":[]}');
      assert.ok(await read(dir, 'maps/Bajada de Ba\u00f1os.mapitem'), 'the deleted map item is back');
      assert.equal(await read(dir, 'maps/Barranco.mapitem'), null);
      await assert.rejects(access(join(dir, 'extra')), 'the folder left empty is gone');
      assert.match((await read(dir, '.locus/workspace.json'))!, /name/, 'the workspace settings are left alone');
      // It lands as unsaved changes, over a history that only grew.
      assert.ok((await uncommitted(dir)).length || !managed);
      assert.equal((await log(dir))[0].message, 'Automatic version (before)');
      if (!managed) {
        assert.equal(await head(dir), before, 'the branch did not move');
        assert.equal((await exec(['write-tree'], dir)).stdout, index, 'nor what is staged');
      }
      assert.deepEqual((await planRestore(dir, first, null)), { changed: [], back: [], extra: [] });

      const undone = await undoRestoreFiles(dir, act);
      assert.equal(undone.skipped, 0);
      assert.equal(await read(dir, 'notes/plan.md'), 'new plan\n');
      assert.equal(await read(dir, 'extra/later.md'), 'unsaved\n');
      assert.match((await read(dir, 'notes/day.canvas'))!, /"id"/);
      assert.ok(await read(dir, 'maps/Barranco.mapitem'));
      assert.equal(await read(dir, 'maps/Bajada de Ba\u00f1os.mapitem'), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test('chosen files go back on their own; newer ones stay unless asked; edits since survive Undo', async () => {
  const { dir, first } = await trip();
  try {
    const all = await restoreFiles(dir, true, first, null, false, 'Automatic version (before)', act);
    assert.deepEqual(all.removed, []);
    assert.ok(await read(dir, 'maps/Barranco.mapitem'), 'the newer map item stays');
    await undoRestoreFiles(dir, act);

    await restoreFiles(dir, true, first, ['/notes/plan.md'], true, 'Automatic version (before)', act);
    assert.equal(await read(dir, 'notes/plan.md'), 'old plan\n');
    assert.match((await read(dir, 'notes/day.canvas'))!, /"id"/, 'other files are left alone');
    await writeFile(join(dir, 'notes', 'plan.md'), 'edited after restoring\n');
    assert.deepEqual(await undoRestoreFiles(dir, act), { restored: 0, skipped: 1 });
    assert.equal(await read(dir, 'notes/plan.md'), 'edited after restoring\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a refusal by the Recycle Bin is told, and Windows line endings come back the same', async () => {
  const { dir, first } = await trip();
  try {
    await writeFile(join(dir, 'notes', 'plan.md'), 'one\r\ntwo\r\n');
    const refuse = { ...act, trash: () => Promise.reject(new Error('no bin here')) };
    const r = await restoreFiles(dir, true, first, null, true, 'Automatic version (before)', refuse);
    assert.ok(r.keptIn && (await read(r.keptIn, 'maps/Barranco.mapitem')), 'it says where the files are');
    await undoRestoreFiles(dir, act);
    assert.equal(await read(dir, 'notes/plan.md'), 'one\r\ntwo\r\n');
    assert.ok(await read(dir, 'maps/Barranco.mapitem'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('map items that look alike are not taken for a rename; a renamed note keeps its new name', async () => {
  const { dir, first } = await trip();
  try {
    const kinds = Object.fromEntries((await changesBetween(dir, first)).map((c) => [c.path, c.kind]));
    assert.equal(kinds['/maps/Bajada de Ba\u00f1os.mapitem'], 'deleted');
    assert.equal(kinds['/maps/Barranco.mapitem'], 'added');
    const body = 'one\ntwo\nthree\nfour\n';
    await writeFile(join(dir, 'notes', 'a.md'), `${body}<!-- locus-id: cccccccccccc -->\n`);
    const v = (await commitAll(dir, 'note'))!;
    await rename(join(dir, 'notes', 'a.md'), join(dir, 'notes', 'b.md'));
    await writeFile(join(dir, 'notes', 'b.md'), `${body}five\n<!-- locus-id: cccccccccccc -->\n`);
    await commitAll(dir, 'renamed');
    await restoreFiles(dir, true, v, ['/notes/a.md'], false, 'Automatic version (before)', act);
    assert.equal(await read(dir, 'notes/a.md'), null);
    assert.ok(!(await read(dir, 'notes/b.md'))!.includes('five'));
    // Deleted in one version, made again since: there then and there now.
    await rm(join(dir, 'notes', 'plan.md'));
    await commitAll(dir, 'gone');
    await writeFile(join(dir, 'notes', 'plan.md'), 'again\n');
    assert.deepEqual((await changesBetween(dir, first)).filter((c) => c.path === '/notes/plan.md'), [{ path: '/notes/plan.md', kind: 'modified' }]);
    // Moved away, with a copy put back where it was: not "not in that version".
    await writeFile(join(dir, 'notes', 'draft.md'), 'a\nb\nc\nd\n');
    const d = (await commitAll(dir, 'draft'))!;
    await mkdir(join(dir, 'archive'));
    await rename(join(dir, 'notes', 'draft.md'), join(dir, 'archive', 'draft.md'));
    await commitAll(dir, 'archived');
    await writeFile(join(dir, 'notes', 'draft.md'), 'a\nb\nc\nd\n');
    const drafts = async () => (await changesBetween(dir, d)).filter((c) => c.path.endsWith('draft.md'));
    assert.deepEqual(await drafts(), [{ path: '/archive/draft.md', kind: 'added' }]);
    await writeFile(join(dir, 'notes', 'draft.md'), 'edited\n');
    assert.deepEqual((await drafts()).find((c) => c.path === '/notes/draft.md'), { path: '/notes/draft.md', kind: 'modified' });
    assert.deepEqual(await planRestore(dir, d, ['/notes/draft.md']), { changed: [{ path: '/notes/draft.md', from: '/notes/draft.md' }], back: [], extra: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
