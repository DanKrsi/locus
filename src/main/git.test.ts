import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitAll, head, init } from './git';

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
