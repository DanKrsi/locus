// What this browser has changed and the shared copy doesn't have yet. A draft is kept in the
// browser's own storage from the moment it is written, so closing the lid loses nothing, and
// remembers the file it was made from. Sending puts drafts on top of the newest version: where
// someone else changed the same file since, the two are put together when they touch different
// parts, and otherwise the draft waits until the person says whose to keep.
import { isCanvas } from '../core/canvas';
import { isMapItem, parseItem, serializeItem } from '../core/mapitem';
import { merge3 } from '../core/merge';
import type { FileChange } from '../shared/api';
import { bytesAt, changesFollowed, find, lookAgain, made, Moved, newest, post, remember, setNewest, shaOf, textOf, treeAt, versionsOf, type FileEntry, type Me, type Tree } from './workspace';

interface Draft {
  path: string;
  /** What the file is to be; null when it is to go. */
  sha: string | null;
  size: number;
  /** Its content, unless the shared copy has that already (a file that only moved). */
  bytes: Uint8Array | null;
  /** The shared file it was made from; null when there was none. */
  base: string | null;
  /** The shared file it clashes with (null: deleted there), while the person hasn't chosen. */
  clash?: { theirs: string | null };
  /** Put back from an older version: never mixed with someone else's change, but asked about. */
  whole?: boolean;
}

export type SaveState = { state: 'saved' | 'waiting' | 'saving' } | { state: 'stuck'; why: string } | { state: 'clash'; files: number };

/** Sent this long after the last change, or this long after the first when they keep coming. */
const QUIET = 20_000;
const LONGEST = 120_000;
/** Text up to this goes along with the version; anything bigger is sent ahead by itself. */
const INLINE = 200_000;
/** GitHub takes no more than about this in one piece this way. */
export const BIGGEST = 30 * 1024 * 1024;

const drafts = new Map<string, Draft>();
let who: Me;
let timer: number | undefined;
let firstWaiting = 0;
let sending = false;
let problem: string | null = null;
/** What the version that holds files put back is called, whenever it goes. */
let says: string | null = null;
/** Tries in a row that failed: each waits longer than the last, up to five minutes. */
let failed = 0;
let clashed: (paths: string[]) => void = () => undefined;
let filesChanged: () => void = () => undefined;
const listeners = new Set<(s: SaveState) => void>();

// ---------- Kept in the browser ----------

let tab = '';
let db: IDBDatabase | null = null;
const place = (t = tab) => `${who.id}|${who.name}|${t}|`;

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((ok) => {
    try {
      const r = indexedDB.open('locus-drafts', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('drafts');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ok(null);
    } catch {
      ok(null);
    }
  });
}

function store<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return new Promise((ok, no) => {
    if (!db) return ok(undefined);
    const t = db.transaction('drafts', mode);
    const r = work(t.objectStore('drafts'));
    t.oncomplete = () => ok(r.result);
    t.onerror = t.onabort = () => no(new Error("This browser couldn't keep the change. Its storage may be full."));
  });
}

async function keep(d: Draft): Promise<void> {
  drafts.set(d.path, d);
  await store('readwrite', (s) => s.put(d, place() + d.path));
}
async function drop(path: string): Promise<void> {
  drafts.delete(path);
  await store('readwrite', (s) => s.delete(place() + path));
}

/** Takes over what a closed or crashed tab hadn't sent. An open tab holds a lock on its own. */
async function adopt(): Promise<void> {
  if (!db || !navigator.locks) return void (tab ||= crypto.randomUUID());
  // A reloaded page goes on as the same tab, once the page it replaces has let go; a duplicated
  // tab finds that taken and starts its own.
  const take = (id: string, wait: number) =>
    new Promise<boolean>((ok) => {
      navigator.locks.request(`locus-tab-${id}`, { signal: AbortSignal.timeout(wait) }, () => (ok(true), new Promise(() => undefined))).catch(() => ok(false));
    });
  const was = sessionStorage.getItem('locus-tab');
  tab = was && (await take(was, 2000)) ? was : crypto.randomUUID();
  if (tab !== was) void take(tab, 2000);
  sessionStorage.setItem('locus-tab', tab);
  await navigator.locks.request('locus-adopt', async () => {
    const open = new Set((await navigator.locks.query()).held?.map((l) => l.name));
    const mine = `${who.id}|${who.name}|`;
    for (const key of ((await store('readonly', (s) => s.getAllKeys())) ?? []) as string[]) {
      if (!key.startsWith(mine)) continue;
      const t = key.slice(mine.length).split('|')[0];
      if (t !== tab && open.has(`locus-tab-${t}`)) continue;
      const d = (await store('readonly', (s) => s.get(key))) as Draft | undefined;
      // Two closed tabs with the same file: the second waits its turn, for the next visit.
      if (!d || drafts.has(d.path)) continue;
      if (d.sha && d.bytes) remember(d.sha, d.bytes);
      await keep(d);
      if (t !== tab) await store('readwrite', (s) => s.delete(key));
    }
  });
}

// ---------- One thing at a time ----------

let line: Promise<unknown> = Promise.resolve();
function inLine<T>(work: () => Promise<T>): Promise<T> {
  const next = line.catch(() => undefined).then(work);
  line = next;
  return next;
}

// ---------- The files as this browser has them ----------

/** The newest version with this browser's drafts on top. */
export async function working(): Promise<Tree> {
  const t = await treeAt();
  if (!drafts.size) return t;
  const files = new Map(t.files);
  for (const d of drafts.values()) {
    if (d.sha) files.set(d.path, { sha: d.sha, size: d.size });
    else files.delete(d.path);
  }
  return { commit: t.commit, files };
}

/**
 * What each reader last saw of a file: its content, and the shared file that came from. Something
 * may arrive between reading and writing back, and the draft must then say what it was made from.
 */
const seen = new Map<string, { sha: string | null; base: string | null }>();

const baseOf = (path: string) => drafts.get(path)?.base ?? (drafts.has(path) ? null : (newest()?.files.get(path)?.sha ?? null));

export async function readNow(path: string, reader: string): Promise<Uint8Array> {
  const e = find(await working(), path);
  if (!e) throw new Error(`${path.slice(1)} isn't in the shared files.`);
  const base = baseOf(e.path);
  const bytes = await bytesAt(e.sha);
  seen.set(`${reader}|${e.path}`, { sha: e.sha, base });
  return bytes;
}

/** Names Windows, macOS and git all take, since the files go to every computer. */
export function badName(path: string, longest = 200): string | null {
  for (const s of path.split('/').slice(1)) {
    if (!s || /^\.{1,2}$/.test(s) || /^\.git/i.test(s)) return 'needs another name';
    if (/[<>:"\\|?*\u0000-\u001f]/.test(s)) return 'has a character in its name that Windows doesn\'t allow (< > : " \\ | ? *)';
    if (/[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) return "has a name Windows doesn't allow";
  }
  return path.length > longest ? 'has too long a name' : null;
}

export interface Change {
  path: string;
  /** null: the file goes. */
  bytes: Uint8Array | null;
  /** The content is that of a file already here, which is being moved or copied. */
  same?: { sha: string; size: number };
}

/** Changes files in this browser, all or none; they are sent soon after. `reader` read them first. */
export function change(files: Change[], reader?: string, fresh = false): Promise<void> {
  return inLine(async () => {
    const t = await working();
    const put: (Draft | string)[] = [];
    for (const f of files) {
      const there = find(t, f.path);
      if (fresh && there) throw new Error(`${f.path.slice(1)} already exists`);
      // The same name in other capitals is the same file, unless that name is going just now.
      const path = there && !files.some((x) => !x.bytes && !x.same && x.path === there.path) ? there.path : f.path;
      if (!there && (f.bytes || f.same)) {
        const why = badName(path);
        if (why) throw new Error(`${path.slice(1)} ${why}.`);
      }
      if (f.bytes && f.bytes.length > BIGGEST) throw new Error(`${path.slice(1)} is ${Math.round(f.bytes.length / 1048576)} MB. From the browser a file can be up to ${BIGGEST / 1048576} MB; add bigger ones with the Locus app.`);
      const bytes = f.bytes ?? (f.same ? made(f.same.sha) : null);
      const sha = f.same?.sha ?? (f.bytes && (await shaOf(f.bytes)));
      if ((t.files.get(path)?.sha ?? null) === sha) continue;
      const shared = newest()?.files.get(path)?.sha ?? null;
      const old = drafts.get(path);
      const saw = reader ? seen.get(`${reader}|${path}`) : undefined;
      // Read before something else arrived: it was made from what was read, not from what is here.
      const base = saw && saw.sha !== (there?.sha ?? null) ? saw.base : old ? old.base : shared;
      if (sha && f.bytes) remember(sha, f.bytes);
      if (reader) seen.set(`${reader}|${path}`, { sha, base });
      put.push(sha === shared && base === shared ? path : { path, sha, size: f.same?.size ?? f.bytes?.length ?? 0, bytes, base, clash: old?.clash });
    }
    for (const d of put) await (typeof d === 'string' ? drop(d) : keep(d));
    if (put.length) soon();
  });
}

// ---------- Putting two people's changes together ----------

const lines = (s: string) => (s.endsWith('\n') ? s : s + '\n');

/** Both changes in one text, or null when they touch the same part. */
export function together(path: string, base: string, mine: string, theirs: string): string | null {
  if (isMapItem(path)) {
    try {
      const [b, m, t] = [parseItem(base), parseItem(mine), parseItem(theirs)] as Record<string, unknown>[];
      const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
      const out: Record<string, unknown> = { ...t };
      for (const k of new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])) {
        if (same(m[k], b[k]) || same(m[k], t[k])) continue;
        if (same(t[k], b[k])) out[k] = m[k];
        else if (k === 'notes') {
          const r = merge3(lines(String(b[k] ?? '')), lines(String(m[k] ?? '')), lines(String(t[k] ?? '')));
          if (!r.clean) return null;
          out[k] = r.text.replace(/\n$/, '');
        } else return null;
        if (out[k] === undefined) delete out[k];
      }
      return serializeItem(out as never);
    } catch {
      return null;
    }
  }
  // Lines of a flowchart's file mean nothing by themselves.
  if (isCanvas(path) || !/\.(md|txt|csv)$/i.test(path)) return null;
  const crlf = mine.includes('\r\n');
  const [b, m, t] = [base, mine, theirs].map((s) => lines(s.replace(/\r\n/g, '\n')));
  const r = merge3(b, m, t);
  if (!r.clean) return null;
  const text = mine.endsWith('\n') || theirs.endsWith('\n') ? r.text : r.text.replace(/\n$/, '');
  return crlf ? text.replace(/\n/g, '\r\n') : text;
}

/** Whether two people's changes to this file can be put together at all. */
const mixes = (path: string) => isMapItem(path) || (!isCanvas(path) && /\.(md|txt|csv)$/i.test(path));

/** Settles drafts made from a file that has changed in the shared copy since. */
async function settle(): Promise<void> {
  const t = newest()!;
  const asks: string[] = [];
  let merged = false;
  for (const d of [...drafts.values()]) {
    const theirs = t.files.get(d.path)?.sha ?? null;
    if (theirs === d.base || theirs === d.sha) {
      if (theirs === d.sha) await drop(d.path);
      else if (d.clash) await keep({ ...d, clash: undefined });
      continue;
    }
    if (d.clash && d.clash.theirs === theirs) {
      // Still waiting for the person, who may meanwhile have gone on typing.
    } else if (d.sha && d.base && theirs && !d.whole && mixes(d.path)) {
      const text = together(d.path, textOf(await bytesAt(d.base)), textOf(await bytesAt(d.sha)), textOf(await bytesAt(theirs)));
      if (text !== null) {
        const bytes = new TextEncoder().encode(text);
        const sha = await shaOf(bytes);
        remember(sha, bytes);
        if (sha === theirs) await drop(d.path);
        else await keep({ path: d.path, sha, size: bytes.length, bytes, base: theirs });
        merged = true;
        continue;
      }
    }
    if (!d.clash || d.clash.theirs !== theirs) asks.push(d.path);
    await keep({ ...d, clash: { theirs } });
    // Choosing the older file now replaces theirs, so that is what Undo has to bring back.
    const back = lastPut.get(d.path);
    if (back && (back.after?.sha ?? null) === d.sha) back.before = t.files.get(d.path) ?? null;
  }
  if (merged) filesChanged();
  if (asks.length) clashed(clashes());
}

export const clashes = () => [...drafts.values()].filter((d) => d.clash).map((d) => d.path);

export async function sides(path: string): Promise<{ mine: Uint8Array | null; theirs: Uint8Array | null; theirsAuthor: string }> {
  const d = drafts.get(path);
  if (!d?.clash) throw new Error('This has been settled already.');
  const last = (await versionsOf(path).catch(() => []))[0] as { author?: string } | undefined;
  return { mine: d.sha ? await bytesAt(d.sha) : null, theirs: d.clash.theirs ? await bytesAt(d.clash.theirs) : null, theirsAuthor: last?.author || 'their' };
}

export function choose(path: string, what: 'mine' | 'theirs' | 'both', copy: (author: string) => string): Promise<string | null> {
  return inLine(async () => {
    const d = drafts.get(path);
    if (!d?.clash) return null;
    const { theirs } = d.clash;
    if (what === 'theirs' || (what === 'both' && !d.sha)) {
      await drop(path);
      return null;
    }
    let extra: string | null = null;
    if (what === 'both' && theirs) {
      const size = newest()!.files.get(path)?.size ?? 0;
      const t = await working();
      const name = copy((await sides(path)).theirsAuthor);
      const dot = name.lastIndexOf('.');
      extra = name;
      for (let n = 2; find(t, extra); n++) extra = `${name.slice(0, dot)} ${n}${name.slice(dot)}`;
      await keep({ path: extra, sha: theirs, size, bytes: null, base: null });
    }
    await keep({ ...d, base: theirs, clash: undefined });
    return extra;
  });
}

// ---------- Sending ----------

const base64 = (bytes: Uint8Array) =>
  new Promise<string>((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1] ?? '');
    r.onerror = () => no(r.error);
    r.readAsDataURL(new Blob([bytes as BlobPart]));
  });

/** The bytes as text when nothing is lost by it. */
function asText(bytes: Uint8Array): string | null {
  if (bytes.length > INLINE) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Files GitHub already has from an attempt that didn't finish. */
const uploaded = new Set<string>();

async function sendNow(message: string | null): Promise<string | null> {
  for (let tries = 0; tries < 6; tries++) {
    if (await lookAgain()) filesChanged();
    await settle();
    const go = [...drafts.values()].filter((d) => !d.clash);
    if (!go.length && message === null) {
      says = null;
      return newest()!.commit;
    }
    const parent = newest()!;
    const files: Record<string, unknown>[] = [];
    let inline = 0;
    for (const d of go) {
      const path = d.path.slice(1);
      if (!d.bytes) {
        files.push(d.sha ? { path, sha: d.sha } : { path, gone: true });
        continue;
      }
      const text = asText(d.bytes);
      if (text !== null && inline + d.bytes.length <= INLINE) {
        inline += d.bytes.length;
        files.push({ path, content: text });
        continue;
      }
      if (!uploaded.has(d.sha!)) {
        const r = await post('blob', `{"encoding":"base64","content":"${await base64(d.bytes)}"}`);
        if (((await r.json()) as { sha: string }).sha !== d.sha) throw new Error(`${path} didn't arrive whole. It will be sent again.`);
        uploaded.add(d.sha!);
      }
      files.push({ path, sha: d.sha });
    }
    let sha: string;
    try {
      sha = ((await (await post('save', JSON.stringify({ parent: parent.commit, message: message ?? (go.some((d) => d.whole) ? says : null) ?? `Automatic version (${who.name}, in a browser)`, files }))).json()) as { sha: string }).sha;
    } catch (e) {
      if (e instanceof Moved) continue; // someone else was first: look at theirs, then try again
      throw e;
    }
    says = null;
    await setNewest(sha);
    for (const d of go) {
      const is = drafts.get(d.path);
      if (!is) continue;
      // Changed again while it was on its way: the rest goes next time.
      if (is.sha === d.sha) await drop(d.path);
      else await keep({ ...is, base: d.sha });
    }
    return sha;
  }
  throw new Error('Others are saving at the same time. Trying again shortly.');
}

/** Sends every draft that can go. Returns the version that holds them. */
export const send = (message: string | null = null): Promise<string | null> => inLine(() => sendInLine(message));

async function sendInLine(message: string | null): Promise<string | null> {
  clearTimeout(timer);
  timer = undefined;
  firstWaiting = 0;
  sending = true;
  tell();
  try {
    const sha = await sendNow(message);
    problem = null;
    failed = 0;
    return sha;
  } catch (e) {
    problem = String((e as Error)?.message ?? e);
    failed++;
    throw e;
  } finally {
    sending = false;
    if (unsent() && timer === undefined) soon();
    tell();
  }
}

// ---------- Older versions ----------

export interface PutBack {
  path: string;
  /** The file from the older version; null takes the file out. */
  to: FileEntry | null;
  /** The file it replaces, as the person saw it when they said yes. */
  from: FileEntry | null;
}

/** What the last putBack replaced and left, for Undo. */
let lastPut = new Map<string, { before: FileEntry | null; after: FileEntry | null }>();

/**
 * Puts files of an older version on top of the newest one, as one version of their own. What isn't
 * sent yet goes first, so the files as they are now are in the history; when that fails, nothing
 * is changed. The shared copy has the contents already, so none are sent.
 */
export function putBack(files: PutBack[], message: string): Promise<{ asks: string[]; waiting: boolean }> {
  return inLine(async () => {
    const settled = () => {
      if (clashes().length) throw new Error(`Choose what to keep of ${clashes().map((p) => p.slice(1)).join(', ')} first: someone else changed it too.`);
    };
    settled();
    await sendInLine(null);
    settled();
    const mine = new Set(files.map((f) => f.path));
    try {
      for (const f of files) await keep({ path: f.path, sha: f.to?.sha ?? null, size: f.to?.size ?? 0, bytes: null, base: f.from?.sha ?? null, whole: true });
    } catch (e) {
      for (const p of mine) await drop(p).catch(() => undefined);
      throw e;
    }
    lastPut = new Map(files.map((f) => [f.path, { before: f.from, after: f.to }]));
    says = message;
    const waiting = await sendInLine(null).then(() => false, () => true);
    return { asks: clashes().filter((p) => mine.has(p)), waiting };
  });
}

/** Undoes the last putBack, except for files changed since, by anyone. */
export function undoPutBack(message: string): Promise<{ restored: number; skipped: number }> {
  return inLine(async () => {
    // Someone else may have changed one a moment ago. Out of reach, what is here has to do.
    if (await lookAgain().catch(() => false)) {
      await settle();
      filesChanged();
    }
    const undo = lastPut;
    lastPut = new Map();
    const t = await working();
    const asLeft = (path: string): boolean => {
      const u = undo.get(path);
      const is = find(t, path);
      if (!u || (u.after?.sha ?? null) !== (t.files.get(path)?.sha ?? null)) return false;
      // Another file has the name now, in other capitals: only when that one goes back as well.
      return !is || is.path === path || asLeft(is.path);
    };
    const back = [...undo].filter(([path]) => asLeft(path));
    for (const [path, { before }] of back) {
      const shared = newest()!.files.get(path)?.sha ?? null;
      const d = drafts.get(path);
      if ((before?.sha ?? null) === shared) await drop(path);
      else await keep({ path, sha: before?.sha ?? null, size: before?.size ?? 0, bytes: null, base: d ? d.base : shared, whole: true });
    }
    if (back.length) {
      says = message;
      await sendInLine(null).catch(() => undefined);
    }
    return { restored: back.length, skipped: undo.size - back.length };
  });
}

function soon(): void {
  const now = Date.now();
  firstWaiting ||= now;
  clearTimeout(timer);
  const wait = failed ? Math.min(QUIET * 2 ** (failed - 1), 300_000) : Math.max(1000, Math.min(QUIET, firstWaiting + LONGEST - now));
  timer = window.setTimeout(() => void send().catch(() => undefined), wait);
  tell();
}

export const unsent = () => [...drafts.values()].some((d) => !d.clash);

/** Looks for others' changes, and settles them with this browser's. */
export const look = () =>
  inLine(async () => {
    const news = await lookAgain();
    if (news) {
      await settle();
      filesChanged();
      tell();
    }
  });

export function saveState(): SaveState {
  const files = clashes().length;
  if (sending) return { state: 'saving' };
  if (files) return { state: 'clash', files };
  if (problem && unsent()) return { state: 'stuck', why: problem };
  return { state: unsent() ? 'waiting' : 'saved' };
}
const tell = () => listeners.forEach((l) => l(saveState()));
export function onSaveState(cb: (s: SaveState) => void): () => void {
  listeners.add(cb);
  cb(saveState());
  return () => void listeners.delete(cb);
}

/** What changed since the last version someone named, counting what was sent by itself since. */
export async function sinceNamed(): Promise<FileChange[]> {
  const named = (await versionsOf()).find((v) => !v.auto);
  return changesFollowed(named ? await treeAt(named.sha) : { commit: '', files: new Map() }, await working());
}

/** Who is told when files have changed, and when some need a choice. */
export function listen(on: { files(): void; clash(paths: string[]): void }): void {
  filesChanged = on.files;
  clashed = on.clash;
}

export async function startDrafts(me: Me): Promise<void> {
  who = me;
  db = await openDb();
  await adopt().catch(() => undefined);
  if (drafts.size) void send().catch(() => undefined);
  // Going away: what is waiting goes now. What doesn't make it stays in the browser.
  document.addEventListener('visibilitychange', () => document.hidden && unsent() && void send().catch(() => undefined));
  window.addEventListener('online', () => unsent() && void send().catch(() => undefined));
}
