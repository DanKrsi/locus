// Puts files, folders or the whole workspace back as they were in a version. What is there now is
// saved as a version first, and what comes back lands as ordinary unsaved changes: the history only
// ever grows, and Undo is the same thing done with the version saved just before.
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RestorePlan, RestoreResult } from '../shared/api';
import * as git from './git';

/** What the app does around a write: tell its own watcher, and use the Recycle Bin for removals. */
export interface FileActions {
  ours(path: string): void;
  trash(absolute: string): Promise<void>;
}

const skip = (path: string) => path.startsWith('/.locus/');
const full = (root: string, path: string) => join(root, path.slice(1));
const present = (file: string) => fs.access(file).then(() => true, () => false);
const stamp = (file: string) => fs.stat(file).then((s) => `${s.size}:${s.mtimeMs}`, () => null);

/**
 * What putting these files (null: everything) back as they were in `rev` would do. A note that was
 * renamed since, put back on its own, gets its old contents under the name it has now, so links to
 * it keep working; putting the whole workspace back brings the old names back too.
 */
export async function planRestore(root: string, rev: string, paths: string[] | null): Promise<RestorePlan> {
  const wanted = paths && new Set(paths);
  const plan: RestorePlan = { changed: [], back: [], extra: [] };
  for (const c of await git.changesBetween(root, rev)) {
    if (skip(c.path) || (c.from && skip(c.from))) continue;
    if (c.kind === 'renamed' && c.from) {
      if (!wanted) {
        plan.back.push({ path: c.from, from: c.from });
        plan.extra.push(c.path);
      } else if (wanted.has(c.from) || wanted.has(c.path)) {
        // Only an identity proves it is the same note; two that merely look alike stay two files.
        const id = await git.idIn(root, c.path);
        if (id && id === (await git.idIn(root, c.from, rev))) plan.changed.push({ path: c.path, from: c.from });
        else if (wanted.has(c.from)) plan.back.push({ path: c.from, from: c.from });
      }
    } else if (wanted && !wanted.has(c.path)) continue;
    else if (c.kind === 'modified') plan.changed.push({ path: c.path, from: c.path });
    else if (c.kind === 'deleted') plan.back.push({ path: c.path, from: c.path });
    else plan.extra.push(c.path);
  }
  return plan;
}

/** Whether a text file ends its lines the Windows way. Git keeps such files with plain ones. */
async function windowsLines(file: string): Promise<boolean> {
  const st = await fs.stat(file).catch(() => null);
  if (!st || st.size > 8 * 1024 * 1024) return false;
  const data = await fs.readFile(file).catch(() => null);
  if (!data || data.subarray(0, 8000).includes(0)) return false;
  const text = data.toString('latin1');
  return text.includes('\r\n') && !/[^\r]\n|^\n/.test(text);
}

const withWindowsLines = (data: Buffer) => (data.includes(13) ? data : Buffer.from(data.toString('latin1').replace(/\n/g, '\r\n'), 'latin1'));

interface Last {
  root: string;
  safety: string;
  /** Every file touched, with its state right after (null: taken out), to tell what was edited since. */
  touched: Map<string, string | null>;
  /** The ones that had Windows line endings, which git does not keep. */
  windows: Set<string>;
}
let last: Last | null = null;

/** Runs over the list a few at a time: textbooks and photos are held in memory while they are written. */
async function each<T>(list: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...list];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

/** Removes folders left empty by a removal, up to the workspace itself. */
async function tidy(root: string, path: string): Promise<void> {
  for (let d = dirname(path); d !== '/' && d !== '.'; d = dirname(d)) {
    if (!(await fs.rmdir(full(root, d)).then(() => true, () => false))) return;
  }
}

const reason = (e: unknown) =>
  /EBUSY|EPERM|EACCES/.test(String((e as NodeJS.ErrnoException).code)) ? 'open in another program, or read-only' : String((e as Error).message);

export async function restoreFiles(root: string, managed: boolean, rev: string, paths: string[] | null, takeOutExtra: boolean, message: string, act: FileActions): Promise<RestoreResult> {
  const plan = await planRestore(root, rev, paths);
  const writes = [...plan.changed, ...plan.back];
  const removals = takeOutExtra ? plan.extra : [];
  const result: RestoreResult = { written: 0, removed: [], failed: [] };
  if (!writes.length && !removals.length) return result;
  // Nothing is touched until everything as it is now is in a version.
  const safety = await git.saveEverything(root, managed, message);
  if (!safety) throw new Error('A version of the workspace as it is now couldn’t be saved first, so nothing was changed.');
  const touched = new Map<string, string | null>();
  const windows = new Set<string>();
  await each([...plan.changed.map((c) => c.path), ...removals], async (path) => {
    if (await windowsLines(full(root, path))) windows.add(path);
  });
  // Removals first: a file coming back may differ from one going only in its capitals, which
  // Windows takes for the same file.
  // The Recycle Bin takes a fifth of a second for each thing put in it, so they go in as one folder.
  const bin = join(root, '.locus', 'cache', `Removed ${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}`);
  await each(removals, async (path) => {
    try {
      act.ours(path);
      await fs.mkdir(dirname(full(bin, path)), { recursive: true });
      await fs.rename(full(root, path), full(bin, path));
      touched.set(path, null);
      result.removed.push(path);
      await tidy(root, path);
    } catch (e) {
      result.failed.push({ path, why: reason(e) });
    }
  });
  if (result.removed.length) await act.trash(bin).catch(() => (result.keptIn = bin));
  const returning = new Set(plan.back);
  const target = new Map(writes.map((w) => [w.from, w]));
  await git.readBlobs(root, rev, [...target.keys()], async (from, want) => {
    const w = target.get(from)!;
    const file = full(root, w.path);
    try {
      if (!want) throw new Error('not a file in that version');
      act.ours(w.path);
      // Missing as far as versions go, yet there: a file the versions leave out. No version has it.
      if (returning.has(w) && (await present(file))) await act.trash(file);
      await fs.mkdir(dirname(file), { recursive: true });
      await fs.writeFile(file, windows.has(w.path) ? withWindowsLines(want) : want);
      touched.set(w.path, await stamp(file));
      result.written++;
    } catch (e) {
      result.failed.push({ path: w.path, why: reason(e) });
    }
  });
  last = { root, safety, touched, windows };
  return result;
}

/** Puts back what the last restoreFiles changed, except files edited since. */
export async function undoRestoreFiles(root: string, act: FileActions): Promise<{ restored: number; skipped: number }> {
  const undo = last?.root === root ? last : null;
  last = null;
  const done = { restored: 0, skipped: 0 };
  if (!undo) return done;
  const had = new Set(await git.listTree(root, undo.safety));
  const back: string[] = [];
  // Files that were brought back go first, for the same reason removals do above.
  await each([...undo.touched], async ([path, after]) => {
    const file = full(root, path);
    if ((await stamp(file)) !== after) done.skipped++;
    else if (had.has(path)) back.push(path);
    else {
      act.ours(path);
      if (await fs.rm(file, { force: true }).then(() => true, () => false)) done.restored++;
      else done.skipped++;
      await tidy(root, path);
    }
  });
  await git.readBlobs(root, undo.safety, back, async (path, data) => {
    const file = full(root, path);
    try {
      if (!data) throw new Error('missing');
      act.ours(path);
      await fs.mkdir(dirname(file), { recursive: true });
      await fs.writeFile(file, undo.windows.has(path) ? withWindowsLines(data) : data);
      done.restored++;
    } catch {
      done.skipped++;
    }
  });
  return done;
}
