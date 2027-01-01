// Version history through the git bundled with the app (dugite), so users never install git.
import { exec } from './gitexec';
import { createReadStream, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isCanvas } from '../core/canvas';
import { isMapItem } from '../core/mapitem';
import { readNoteId } from '../core/noteid';
import type { FileChange, Version } from '../shared/api';

export const SNAPSHOT_REF = 'refs/locus/snapshots';
export const AUTO_PREFIX = 'Automatic version';
const MAX_BUFFER = 1024 * 1024 * 1024;

export class GitError extends Error {}

/** Git commands this app has running; while any is, a lock file may be one of ours at work. */
let running = 0;
const STARTED = Date.now();
const LOCK_HELD = /Unable to create '([^']+\.lock)': File exists/;

/**
 * Git leaves a lock file (index.lock) behind when a save is cut short: the app closed, the computer
 * slept. Every later save then fails until it is gone. A lock is taken to be left over when none of
 * our commands is running and it is older than this run of the app, or older than ten minutes.
 */
export async function clearStaleLock(lock: string): Promise<boolean> {
  if (running > 0) return false;
  const st = await fs.stat(lock).catch(() => null);
  if (!st) return true;
  if (st.mtimeMs > STARTED && Date.now() - st.mtimeMs < 10 * 60_000) return false;
  return fs.rm(lock, { force: true }).then(() => true, () => false);
}

async function git(cwd: string, args: string[], env?: Record<string, string>, retried = false): Promise<string> {
  running++;
  const r = await exec(args, cwd, { env, maxBuffer: MAX_BUFFER }).finally(() => running--);
  if (r.exitCode === 0) return r.stdout;
  const lock = r.stderr.match(LOCK_HELD)?.[1];
  if (lock && !retried && (await clearStaleLock(lock))) return git(cwd, args, env, true);
  if (lock) throw new GitError('Another program is using this folder’s version history right now (git’s index.lock is in use), so nothing was saved. Try again in a moment.');
  // What went wrong, without the warnings git prints along the way.
  const why = r.stderr.split('\n').filter((l) => l.trim() && !/^warning:/i.test(l.trim())).join(' ').trim() || r.stderr.trim();
  throw new GitError(`git ${args[0]} failed: ${why}`);
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  const r = await exec(args, cwd);
  return r.exitCode === 0;
}

/** Strips the leading "/" of a workspace path for git. */
const gp = (path: string) => path.replace(/^\/+/, '');
const wp = (path: string) => '/' + path;

export async function isRepo(dir: string): Promise<boolean> {
  return gitOk(dir, ['rev-parse', '--is-inside-work-tree']);
}

export async function topLevel(dir: string): Promise<string | null> {
  const r = await exec(['rev-parse', '--show-toplevel'], dir);
  return r.exitCode === 0 ? r.stdout.trim() : null;
}

export async function init(dir: string): Promise<void> {
  await git(dir, ['init', '-b', 'main']);
  await ensureIdentity(dir);
}

/** A fresh machine has no git identity, which makes commits fail; give the repo a local one. */
export async function ensureIdentity(dir: string): Promise<void> {
  const name = await exec(['config', 'user.name'], dir);
  if (name.exitCode !== 0 || !name.stdout.trim()) await git(dir, ['config', 'user.name', 'Locus']);
  const email = await exec(['config', 'user.email'], dir);
  if (email.exitCode !== 0 || !email.stdout.trim()) await git(dir, ['config', 'user.email', 'noreply@locus.local']);
}

/** Replaces the placeholder identity (set by ensureIdentity) with the signed-in person's. */
export async function setIdentityIfPlaceholder(dir: string, name: string, email: string): Promise<void> {
  const current = (await exec(['config', 'user.email'], dir)).stdout.trim();
  if (current && !current.endsWith('@locus.local')) return;
  await git(dir, ['config', 'user.name', name]);
  await git(dir, ['config', 'user.email', email]);
}

export async function head(dir: string): Promise<string | null> {
  const r = await exec(['rev-parse', '--verify', '--quiet', 'HEAD'], dir);
  return r.exitCode === 0 ? r.stdout.trim() : null;
}

async function refExists(dir: string, ref: string): Promise<boolean> {
  return gitOk(dir, ['rev-parse', '--verify', '--quiet', ref]);
}

/**
 * Every rename between a version and the files as they are now, newest name to the name then.
 * Rename detection needs the whole tree, so this is asked for once per version and held for a
 * moment: a run of links being checked all want the same answer.
 */
const renameCache = new Map<string, { at: number; renames: Promise<Map<string, string>> }>();

function renamesSince(dir: string, rev: string): Promise<Map<string, string>> {
  const key = `${dir}\u0000${rev}`;
  const hit = renameCache.get(key);
  if (hit && Date.now() - hit.at < 2000) return hit.renames;
  const renames = git(dir, ['-c', 'core.quotepath=off', 'diff', '--name-status', '-M', '-z', rev, '--'])
    .then((out) => new Map(parseNameStatus(out).filter((c) => c.kind === 'renamed').map((c) => [c.path, c.from!])))
    .catch(() => new Map<string, string>());
  if (renameCache.size > 8) renameCache.clear();
  renameCache.set(key, { at: Date.now(), renames });
  return renames;
}

/** Every file in a version by content, so a file moved but not yet saved can be found by its bytes. */
const treeCache = new Map<string, Promise<Map<string, string[]>>>();

function blobsIn(dir: string, rev: string): Promise<Map<string, string[]>> {
  const key = `${dir}\u0000${rev}`;
  const hit = treeCache.get(key);
  if (hit) return hit;
  const blobs = git(dir, ['-c', 'core.quotepath=off', 'ls-tree', '-r', '-z', rev])
    .then((out) => {
      const byBlob = new Map<string, string[]>();
      for (const line of out.split('\0').filter(Boolean)) {
        const m = line.match(/^\d+ blob ([0-9a-f]+)\t(.*)$/s);
        if (m) byBlob.set(m[1], [...(byBlob.get(m[1]) ?? []), wp(m[2])]);
      }
      return byBlob;
    })
    .catch(() => new Map<string, string[]>());
  if (treeCache.size > 8) treeCache.clear();
  treeCache.set(key, blobs);
  return blobs;
}

const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** Renames read out of the history, which git follows commit by commit. */
const historyCache = new Map<string, { at: number; name: Promise<string | null> }>();

/**
 * The name a file had in `rev`, from the history. Comparing the two versions directly only finds
 * a rename while the file still looks like what it was; the history saw each step as it happened,
 * so it still knows the old name after the file has been rewritten since.
 */
function renameInHistory(dir: string, path: string, rev: string): Promise<string | null> {
  const key = `${dir}\u0000${rev}\u0000${path}`;
  const hit = historyCache.get(key);
  if (hit && Date.now() - hit.at < 2000) return hit.name;
  const name = (async () => {
    // Moves in a workspace that has its own history are kept on the snapshot ref, not the branch.
    const tips = (await refExists(dir, SNAPSHOT_REF)) ? ['HEAD', SNAPSHOT_REF] : ['HEAD'];
    const after = await git(dir, ['rev-list', ...tips, `^${rev}`]).catch(() => '');
    const since = new Set(after.split('\n').filter(Boolean));
    if (!since.size) return null;
    for (const tip of tips) {
      const out = await git(dir, ['-c', 'core.quotepath=off', 'log', '--follow', '--name-status', '--format=%H', tip, '--', gp(path)]).catch(() => '');
      let now = gp(path);
      let counts = false;
      for (const line of out.split('\n')) {
        const l = line.replace(/\r$/, '');
        if (/^[0-9a-f]{40}$/.test(l)) {
          counts = since.has(l); // only renames made after the version being read
          continue;
        }
        const m = /^R\d*\t(.+)\t(.+)$/.exec(l);
        if (counts && m && m[2] === now) now = m[1];
      }
      if (now !== gp(path)) return wp(now);
    }
    return null;
  })().catch(() => null);
  if (historyCache.size > 32) historyCache.clear();
  historyCache.set(key, { at: Date.now(), name });
  return name;
}

/** The name a file now at `path` went by in `rev`, when it has been renamed or moved since. */
async function renamedFrom(dir: string, path: string, rev: string): Promise<string | null> {
  const renamed = (await renamesSince(dir, rev)).get(path);
  if (renamed) return renamed;
  // Renamed in one version and rewritten in a later one: the two versions no longer look alike,
  // but the history watched it happen.
  const known = await renameInHistory(dir, path, rev);
  if (known) return known;
  // Moved but not saved as a version yet: a rename git cannot see, so go by the content itself.
  const hash = await exec(['hash-object', '--', gp(path)], dir);
  if (hash.exitCode !== 0) return null;
  const blob = hash.stdout.trim();
  if (blob === EMPTY_BLOB) return null; // every empty file has these bytes: no evidence of anything
  const same = (await blobsIn(dir, rev)).get(blob);
  if (!same?.length) return null;
  const name = path.slice(path.lastIndexOf('/'));
  return same.find((p) => p.endsWith(name)) ?? same[0];
}

/**
 * What `path` was called in `rev`: itself when it was already there under that name, the name it
 * has since been renamed from, or null when the file was not in that version at all. A link keeps
 * up with a file that moves, so the path it carries is the name now, not the name back then.
 */
export async function pathAt(dir: string, path: string, rev: string): Promise<string | null> {
  if (await gitOk(dir, ['cat-file', '-e', `${rev}:${gp(path)}`])) return path;
  return renamedFrom(dir, path, rev);
}

export async function readBlob(dir: string, path: string, rev: string): Promise<Buffer> {
  const read = (p: string) => exec(['cat-file', 'blob', `${rev}:${gp(p)}`], dir, { encoding: 'buffer', maxBuffer: MAX_BUFFER });
  let r = await read(path);
  if (r.exitCode !== 0) {
    const was = await renamedFrom(dir, path, rev);
    if (was) r = await read(was);
  }
  if (r.exitCode !== 0) throw new GitError(`No such file in that version: ${path}`);
  return r.stdout;
}

/**
 * Reads many files of a version, handing each on as it comes, a batch to a command: starting git
 * once for every file takes minutes over a few hundred. Names are the ones they had in `rev`; a
 * file that isn't there is handed on as null.
 */
export async function readBlobs(dir: string, rev: string, paths: string[], got: (path: string, data: Buffer | null) => Promise<void>): Promise<void> {
  const sizes = new Map<string, { id: string; size: number }>();
  for (const line of (await git(dir, ['ls-tree', '-r', '-l', '-z', rev])).split('\0')) {
    const m = line.match(/^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.*)$/s);
    if (m) sizes.set(wp(m[3]), { id: m[1], size: Number(m[2]) });
  }
  const batches: string[][] = [];
  let room = 0;
  for (const p of paths) {
    const size = sizes.get(p)?.size;
    if (size === undefined) {
      await got(p, null);
      continue;
    }
    // At most 200 files or 64 MB in memory at a time (or one file, if it is larger).
    if (!batches.length || batches[batches.length - 1].length >= 200 || size > room) {
      batches.push([]);
      room = 64 * 1024 * 1024;
    }
    batches[batches.length - 1].push(p);
    room -= size;
  }
  for (const batch of batches) {
    const r = await exec(['cat-file', '--batch'], dir, { encoding: 'buffer', maxBuffer: MAX_BUFFER, stdin: batch.map((p) => sizes.get(p)!.id + '\n').join('') });
    if (r.exitCode !== 0) throw new GitError(`git cat-file failed: ${r.stderr.toString('utf8').trim()}`);
    let at = 0;
    const files: [string, Buffer][] = [];
    for (const p of batch) {
      const { size } = sizes.get(p)!;
      const start = r.stdout.indexOf(10, at) + 1; // "<id> blob <size>", then the bytes and a line break
      files.push([p, r.stdout.subarray(start, start + size)]);
      at = start + size + 1;
    }
    await Promise.all(files.map(([p, data]) => got(p, data)));
  }
}

export async function blobExists(dir: string, path: string, rev: string): Promise<boolean> {
  return (await pathAt(dir, path, rev)) !== null;
}

/** Whether the working file differs from the file in a version (true if either is missing). */
export async function changedSince(dir: string, path: string, rev: string): Promise<boolean> {
  const was = (await pathAt(dir, path, rev)) ?? path;
  const [then, now] = await Promise.all([
    exec(['rev-parse', '--verify', '--quiet', `${rev}:${gp(was)}`], dir),
    exec(['hash-object', '--', gp(path)], dir),
  ]);
  if (then.exitCode !== 0 || now.exitCode !== 0) return true;
  return then.stdout.trim() !== now.stdout.trim();
}

export async function listTree(dir: string, rev: string): Promise<string[]> {
  const out = await git(dir, ['-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', rev]);
  return out.split('\n').filter(Boolean).map(wp);
}

export async function listWorking(dir: string): Promise<string[]> {
  const out = await git(dir, ['-c', 'core.quotepath=off', 'ls-files', '-co', '--exclude-standard']);
  const files = [...new Set(out.split('\n').filter(Boolean))];
  const present = await Promise.all(files.map((f) => fs.access(join(dir, f)).then(() => true, () => false)));
  return files.filter((_, i) => present[i]).map(wp);
}

export async function log(dir: string, path?: string): Promise<Version[]> {
  if (!(await head(dir))) return [];
  const refs = ['HEAD'];
  if (await refExists(dir, SNAPSHOT_REF)) refs.push(SNAPSHOT_REF);
  const args = ['log', '--date-order', '--format=%H%x1f%aI%x1f%s%x1f%P%x1e', ...refs];
  if (path) args.push('--follow', '--', gp(path));
  const out = await git(dir, args);
  return out
    .split('\x1e')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((rec) => {
      const [sha, date, message, parents] = rec.split('\x1f');
      return { sha, date, message, auto: message.startsWith(AUTO_PREFIX), parent: parents?.split(' ')[0] || undefined };
    });
}

function parseNameStatus(out: string): FileChange[] {
  const changes: FileChange[] = [];
  const parts = out.split('\0').filter((p) => p !== '');
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (code.startsWith('R') || code.startsWith('C')) {
      const from = parts[i++];
      const to = parts[i++];
      changes.push({ path: wp(to), from: wp(from), kind: 'renamed' });
    } else {
      const path = parts[i++];
      const kind = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
      changes.push({ path: wp(path), kind });
    }
  }
  return changes;
}

async function untracked(dir: string): Promise<FileChange[]> {
  const out = await git(dir, ['-c', 'core.quotepath=off', 'ls-files', '-o', '--exclude-standard', '-z']);
  return out.split('\0').filter(Boolean).map((p) => ({ path: wp(p), kind: 'untracked' as const }));
}

/** Changes from a version to the working folder, including new untracked files. */
export async function changesSince(dir: string, rev: string): Promise<FileChange[]> {
  const out = await git(dir, ['diff', '--name-status', '-M', '-z', rev, '--']);
  const tracked = parseNameStatus(out);
  const fresh = await untracked(dir);
  // A file deleted in one version and made again since is not tracked, so it comes up twice, as
  // gone and as new: it was there then and is there now.
  const again = new Set(fresh.map((c) => c.path));
  const both = new Set<string>();
  const changes: FileChange[] = [];
  for (const c of tracked) {
    // Moved away, with a file under the old name again: that one is the one it had, the other is new.
    if (c.kind === 'renamed' && c.from && again.has(c.from)) {
      both.add(c.from);
      changes.push({ path: c.from, kind: 'deleted' }, { path: c.path, kind: 'added' });
      continue;
    }
    if (c.kind === 'deleted' && again.has(c.path)) both.add(c.path);
    changes.push(c);
  }
  const differ = new Set<string>();
  for (const p of both) if (await changedSince(dir, p, rev)) differ.add(p);
  return [
    ...changes.filter((c) => !both.has(c.path) || differ.has(c.path)).map((c) => (both.has(c.path) ? { path: c.path, kind: 'modified' as const } : c)),
    ...fresh.filter((c) => !both.has(c.path)),
  ];
}

/** Files that can carry a permanent identity: notes, flowcharts and map items. */
export const carriesId = (path: string) => /\.(md|markdown)$/i.test(path) || isCanvas(path) || isMapItem(path);

/** The identity a note, flowchart or map item carried in a version (or carries now). */
export async function idIn(dir: string, path: string, rev?: string): Promise<string | undefined> {
  if (!carriesId(path)) return undefined;
  return (rev ? readBlob(dir, path, rev) : fs.readFile(join(dir, gp(path)))).then((b) => readNoteId(path, b.toString('utf8')), () => undefined);
}

/** The same for many at once: starting git for each takes seconds over a few dozen. */
async function idsIn(dir: string, paths: string[], rev?: string): Promise<Map<string, string | undefined>> {
  const ids = new Map<string, string | undefined>();
  const carry = paths.filter(carriesId);
  if (!carry.length) return ids;
  if (rev) await readBlobs(dir, rev, carry, async (path, data) => void ids.set(path, data ? readNoteId(path, data.toString('utf8')) : undefined));
  else await Promise.all(carry.map(async (path) => ids.set(path, await idIn(dir, path))));
  return ids;
}

/**
 * Changes from one version to another, or to the files as they are now. Git takes a deleted file
 * and a new one that look alike for a rename, and map items all look alike: where both carry an
 * identity, that decides.
 */
export async function changesBetween(dir: string, from: string, to?: string): Promise<FileChange[]> {
  const changes = to ? parseNameStatus(await git(dir, ['diff', '--name-status', '-M', '-z', from, to, '--'])) : await changesSince(dir, from);
  const out: FileChange[] = [];
  const moved = changes.filter((c) => c.kind === 'renamed' && c.from && (carriesId(c.from) || carriesId(c.path)));
  const [before, after] = await Promise.all([idsIn(dir, moved.map((c) => c.from!), from), idsIn(dir, moved.map((c) => c.path), to)]);
  for (const c of changes) {
    if (c.kind === 'renamed' && c.from && (carriesId(c.from) || carriesId(c.path))) {
      const [was, is] = [before.get(c.from), after.get(c.path)];
      if (was !== is || (!was && (isMapItem(c.path) || isCanvas(c.path)))) {
        out.push({ path: c.from, kind: 'deleted' }, { path: c.path, kind: 'added' });
        continue;
      }
    }
    out.push(c);
  }
  return out;
}

export async function uncommitted(dir: string): Promise<FileChange[]> {
  if (!(await head(dir))) return untracked(dir);
  return changesSince(dir, 'HEAD');
}

/**
 * Reads every byte of these files. A file OneDrive keeps online only is a placeholder that git
 * can't map ("mmap failed"); reading it through makes OneDrive bring it down to this computer.
 */
async function bringDown(dir: string, files: string[]): Promise<void> {
  for (const f of files) {
    await new Promise<void>((resolve) => {
      const s = createReadStream(join(dir, f), { highWaterMark: 1 << 20 });
      s.on('data', () => undefined);
      s.on('error', () => resolve());
      s.on('end', () => resolve());
    });
  }
}

/** Stages these files (null: everything that changed), bringing down online-only files if git can't read them. */
async function add(dir: string, files: string[] | null, env?: Record<string, string>): Promise<void> {
  const args = files ? ['add', '--', ...files] : ['add', '-A'];
  try {
    await git(dir, args, env);
  } catch (e) {
    if (!/mmap failed/i.test(String((e as Error).message))) throw e;
    const changed = files ?? (await git(dir, ['-c', 'core.quotepath=off', 'ls-files', '-z', '--others', '--modified', '--exclude-standard'])).split('\0').filter(Boolean);
    await bringDown(dir, changed);
    try {
      await git(dir, args, env);
    } catch (again) {
      if (!/mmap failed/i.test(String((again as Error).message))) throw again;
      throw new GitError('A file in this folder couldn’t be read, so nothing was saved. If OneDrive keeps some of its files online only, right-click the folder in File Explorer, choose “Always keep on this device”, and try again once they have downloaded.');
    }
  }
}

export async function commitAll(dir: string, message: string): Promise<string | null> {
  await add(dir, null);
  const staged = await exec(['diff', '--cached', '--quiet'], dir);
  if (staged.exitCode === 0 && (await head(dir))) return null;
  await git(dir, ['commit', '--allow-empty', '-m', message]);
  return head(dir);
}

async function isDirty(dir: string, path: string): Promise<boolean> {
  const out = await git(dir, ['status', '--porcelain', '--', gp(path)]);
  return out.trim() !== '';
}

/**
 * Returns a version containing the file's current content. In app-managed workspaces this
 * is an ordinary commit of just that file; in repos with their own history it's a commit on
 * SNAPSHOT_REF so the developer's branches stay clean (link-format spec §5).
 */
export async function ensureVersion(dir: string, path: string, managed: boolean): Promise<string | null> {
  const current = await head(dir);
  if (current && !(await isDirty(dir, path))) return current;
  return autoVersion(dir, [path], managed, `${AUTO_PREFIX} (cited ${gp(path)})`);
}

/** Saves everything as it is now as an automatic version; the latest version when nothing changed. */
export async function saveEverything(dir: string, managed: boolean, message: string): Promise<string | null> {
  const current = await head(dir);
  if (current && !(await uncommitted(dir)).length) return current;
  if (managed) return (await commitAll(dir, message)) ?? current;
  return autoVersion(dir, null, managed, message);
}

/** Saves an automatic version of just these files (see ensureVersion for where it goes); null: of everything. */
export async function autoVersion(dir: string, paths: string[] | null, managed: boolean, message: string): Promise<string | null> {
  const current = await head(dir);
  const files = paths && paths.map(gp);
  if (managed) {
    if (!files) return (await commitAll(dir, message)) ?? current;
    await add(dir, files);
    const staged = await exec(['diff', '--cached', '--quiet', '--', ...files], dir);
    if (staged.exitCode === 0 && current) return current;
    await git(dir, ['commit', '-m', message, '--', ...files]);
    return head(dir);
  }
  const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim();
  const env = { GIT_INDEX_FILE: join(gitDir, 'locus-index') };
  await fs.rm(env.GIT_INDEX_FILE, { force: true });
  if (current) await git(dir, ['read-tree', 'HEAD'], env);
  await add(dir, files, env);
  const tree = (await git(dir, ['write-tree'], env)).trim();
  await fs.rm(env.GIT_INDEX_FILE, { force: true });
  const parents: string[] = [];
  if (current) parents.push('-p', current);
  if (await refExists(dir, SNAPSHOT_REF)) parents.push('-p', SNAPSHOT_REF);
  const sha = (await git(dir, ['commit-tree', tree, ...parents, '-m', message])).trim();
  await git(dir, ['update-ref', SNAPSHOT_REF, sha]);
  return sha;
}

export async function diffHunks(dir: string, path: string, from: string) {
  // A file that moved is diffed against the name it had in that version, or every line reads as new.
  const was = await renamedFrom(dir, path, from);
  const out = was ? await diffMoved(dir, path, was, from) : await git(dir, ['diff', '-U0', '--no-color', from, '--', gp(path)]);
  const hunks: { oldStart: number; oldLines: number; newStart: number; newLines: number }[] = [];
  for (const m of out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    hunks.push({
      oldStart: +m[1],
      oldLines: m[2] === undefined ? 1 : +m[2],
      newStart: +m[3],
      newLines: m[4] === undefined ? 1 : +m[4],
    });
  }
  return hunks;
}

/** The diff of a file against the version it was cited from, under the name it had back then. */
async function diffMoved(dir: string, path: string, was: string, from: string): Promise<string> {
  if (!(await changedSince(dir, path, from))) return ''; // moved, not edited: nothing to map
  if (await gitOk(dir, ['ls-files', '--error-unmatch', '--', gp(path)]))
    return git(dir, ['diff', '-U0', '--no-color', '-M', from, '--', gp(was), gp(path)]);
  // Moved but not saved as a version yet: git cannot pair the old name with a file it does not
  // track, so the old version goes in a file of its own and the two files are compared.
  const temp = join(await fs.mkdtemp(join(tmpdir(), 'locus-diff-')), path.slice(path.lastIndexOf('/') + 1));
  try {
    await fs.writeFile(temp, await readBlob(dir, was, from));
    const r = await exec(['diff', '-U0', '--no-color', '--no-index', '--', temp, join(dir, path.slice(1))], dir, { maxBuffer: MAX_BUFFER });
    return r.stdout;
  } finally {
    await fs.rm(join(temp, '..'), { recursive: true, force: true });
  }
}

export async function resolveRev(dir: string, rev: string): Promise<string> {
  return (await git(dir, ['rev-parse', '--verify', `${rev}^{commit}`])).trim();
}

/** Finds where a file that existed at `at` lives now: git rename detection, then identical content. */
export async function findMoved(dir: string, path: string, at: string, working: string[]): Promise<string | null> {
  const present = new Set(working);
  const renames = parseNameStatus(await git(dir, ['diff', '--name-status', '-M', '-z', at, '--']));
  const hit = renames.find((c) => c.kind === 'renamed' && c.from === path && present.has(c.path));
  if (hit) return hit.path;
  const r = await exec(['rev-parse', `${at}:${gp(path)}`], dir);
  if (r.exitCode !== 0) return null;
  const blob = r.stdout.trim();
  const ext = path.slice(path.lastIndexOf('.'));
  const candidates = working.filter((p) => p !== path && p.endsWith(ext));
  if (candidates.length) {
    const hashes = (await git(dir, ['hash-object', '--', ...candidates.map(gp)])).trim().split(/\r?\n/);
    const i = hashes.indexOf(blob);
    if (i >= 0) return candidates[i];
  }
  const name = path.slice(path.lastIndexOf('/') + 1);
  const same = candidates.filter((p) => p.endsWith('/' + name));
  return same.length === 1 ? same[0] : null;
}

/** Files a version added, changed, renamed or deleted compared with the version before it. */
export async function versionChanges(dir: string, sha: string): Promise<FileChange[]> {
  // Compared with the version it followed; a version that joined two people's changes has two.
  if (await refExists(dir, `${sha}^1`)) return changesBetween(dir, `${sha}^1`, sha);
  const out = await git(dir, ['-c', 'core.quotepath=off', 'diff-tree', '--no-commit-id', '--name-status', '-r', '-M', '-z', '--root', sha]);
  return parseNameStatus(out);
}
