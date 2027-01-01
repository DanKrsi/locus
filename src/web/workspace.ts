// The workspace as the website sees it: files by path in one version of the shared repository,
// each named by its git SHA. A SHA always means the same bytes, so whatever has been read once is
// kept (here for text, by the browser for everything), and only "which version is newest" is ever
// asked again.
import { readNoteId } from '../core/noteid';
import { carriesId, pairById } from '../core/restore';
import type { FileChange, Version } from '../shared/api';

export interface Me {
  name: string;
  workspace: string;
  /** Tells this workspace's saved tabs from another's in this browser. */
  id: string;
  /** Whether changes are taken; the server decides, and refuses them otherwise. */
  edit: boolean;
}
export interface FileEntry {
  sha: string;
  size: number;
}
export interface Tree {
  commit: string;
  files: Map<string, FileEntry>;
}

export class SignedOut extends Error {}
/** Someone else saved a version first. */
export class Moved extends Error {}

/** Called when the server no longer knows this browser. */
let onSignedOut = () => undefined as void;
export const whenSignedOut = (fn: () => void) => void (onSignedOut = fn);

/**
 * Most requests at once: a workspace with hundreds of notes is read a few at a time. What someone
 * is waiting to see goes ahead of reading every note for the map and "Cited in".
 */
const AT_ONCE = 12;
let running = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>, later: boolean): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => (later ? waiting.push(go) : waiting.unshift(go)));
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

async function ask(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`/api/${path}`, { credentials: 'same-origin', ...init });
  } catch {
    throw new Error("The shared files can't be reached. Check your internet connection.");
  }
  if (res.ok) return res;
  const why = await res.json().then((r: { error?: string }) => r.error, () => undefined);
  if (res.status === 401) {
    if (path !== 'login') onSignedOut();
    throw new SignedOut(why ?? 'Sign in first');
  }
  if (res.status === 409) throw new Moved(why);
  throw new Error(why ?? `The website answered ${res.status}. Try again in a moment.`);
}
const get = (path: string, later = false) => inTurn(() => ask(path), later);

export const post = (path: string, body: string) => inTurn(() => ask(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body }), false);

export const me = async () => (await ask('me')).json() as Promise<Me>;
export async function signIn(code: string): Promise<void> {
  await ask('login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
}
export async function signOut(): Promise<void> {
  await ask('logout', { method: 'POST' });
}

// ---------- Versions of the files ----------

const trees = new Map<string, Promise<Tree>>();
let now: Tree | null = null;
/** Versions already shown. GitHub can answer with the one before for a moment after a save. */
const passed = new Set<string>();
export const newest = () => now;

function treeOf(commit: string): Promise<Tree> {
  let t = trees.get(commit);
  if (!t) {
    t = (async () => {
      const r = (await (await get(`tree/${commit}`)).json()) as { truncated?: boolean; tree: { path: string; type: string; sha: string; size?: number }[] };
      if (r.truncated) throw new Error('This workspace has too many files to open in a browser.');
      const files = new Map<string, FileEntry>();
      for (const f of r.tree) if (f.type === 'blob') files.set('/' + f.path, { sha: f.sha, size: f.size ?? 0 });
      return { commit, files };
    })();
    trees.set(commit, t);
    t.catch(() => trees.delete(commit));
  }
  return t;
}

const fullShas = new Map<string, Promise<string>>();
/** The files in a version; links carry its SHA shortened. */
export async function treeAt(rev?: string): Promise<Tree> {
  if (!rev) return now ?? (await lookAgain(), now!);
  if (now?.commit.startsWith(rev)) return now;
  if (/^[0-9a-f]{40}$/.test(rev)) return treeOf(rev);
  let full = fullShas.get(rev);
  if (!full) {
    full = get(`version/${rev}`).then(async (r) => ((await r.json()) as { sha: string }).sha);
    fullShas.set(rev, full);
    full.catch(() => fullShas.delete(rev));
  }
  return treeOf(await full);
}

/** Asks which version is newest; true when it isn't the one being shown. */
export async function lookAgain(): Promise<boolean> {
  const { sha } = (await (await get('head')).json()) as { sha: string };
  if (now?.commit === sha || passed.has(sha)) return false;
  const first = !now;
  await setNewest(sha);
  return !first;
}

export async function setNewest(sha: string): Promise<void> {
  now = await treeOf(sha);
  passed.add(sha);
}

/** A file by its path, or by the same name in other capitals, as Windows and macOS see it. */
export function find(t: Tree, path: string): (FileEntry & { path: string }) | undefined {
  const e = t.files.get(path);
  if (e) return { ...e, path };
  const low = path.toLowerCase();
  for (const [p, x] of t.files) if (p.toLowerCase() === low) return { ...x, path: p };
}

// ---------- What a SHA names ----------

/** Files made in this browser, which the server may not have yet. */
const own = new Map<string, Uint8Array>();
export const remember = (sha: string, bytes: Uint8Array) => void own.set(sha, bytes);
export const made = (sha: string) => own.get(sha) ?? null;

/** The name git gives these bytes. */
export async function shaOf(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-1', all))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A file streamed, saying its size and what it is so a long wait can show how far it is. */
export async function responseFor(e: FileEntry): Promise<Response> {
  const mine = own.get(e.sha);
  const body = mine ? (mine as BodyInit) : (await get(`file/${e.sha}`)).body;
  return new Response(body, { headers: { 'content-length': String(e.size), 'x-stamp': e.sha } });
}

export async function bytesAt(sha: string): Promise<Uint8Array> {
  return own.get(sha) ?? new Uint8Array(await (await get(`file/${sha}`)).arrayBuffer());
}

export const textOf = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

const texts = new Map<string, Promise<string>>();
/** `later`: one of many being read, which can wait for what is on screen. */
export function textAt(sha: string, later = false): Promise<string> {
  const mine = own.get(sha);
  if (mine) return Promise.resolve(new TextDecoder().decode(mine));
  let t = texts.get(sha);
  if (!t) {
    t = get(`file/${sha}`, later).then((r) => r.text());
    texts.set(sha, t);
    t.catch(() => texts.delete(sha));
  }
  return t;
}

// ---------- History ----------

interface GitHubCommit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } };
  parents: { sha: string }[];
}

const PAGE = 100;
/** Enough for years of saving; a longer history shows its newest part. */
const MAX_PAGES = 10;
const histories = new Map<string, Promise<WebVersion[]>>();

export type WebVersion = Version & { author: string };

export async function versionsOf(path?: string): Promise<WebVersion[]> {
  const from = (await treeAt()).commit;
  const key = `${from}|${path ?? ''}`;
  let h = histories.get(key);
  if (!h) {
    h = (async () => {
      const all: WebVersion[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const q = new URLSearchParams({ from, page: String(page), ...(path ? { path } : {}) });
        const list = (await (await get(`versions?${q}`)).json()) as GitHubCommit[];
        for (const c of list) {
          const message = c.commit.message.split('\n')[0];
          all.push({ sha: c.sha, date: c.commit.author.date, message, auto: message.startsWith('Automatic version'), parent: c.parents[0]?.sha, author: c.commit.author.name });
        }
        if (list.length < PAGE) break;
      }
      return all;
    })();
    histories.set(key, h);
    h.catch(() => histories.delete(key));
  }
  return h;
}

/** What changed from one version to another, a file that only moved counting as renamed. */
export function changesBetween(a: Tree, b: Tree): FileChange[] {
  const out: FileChange[] = [];
  const gone = new Map<string, string[]>();
  for (const [path, e] of a.files) if (!b.files.has(path)) gone.set(e.sha, [...(gone.get(e.sha) ?? []), path]);
  for (const [path, e] of b.files) {
    const was = a.files.get(path);
    if (was) {
      if (was.sha !== e.sha) out.push({ path, kind: 'modified' });
      continue;
    }
    const from = gone.get(e.sha)?.shift();
    out.push(from ? { path, from, kind: 'renamed' } : { path, kind: 'added' });
  }
  for (const paths of gone.values()) for (const path of paths) out.push({ path, kind: 'deleted' });
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

/** The permanent identity in a note, flowchart or map item, from the file itself. */
const idOf = async (t: Tree, path: string) => (carriesId(path) ? readNoteId(path, await textAt(t.files.get(path)!.sha, true)) : undefined);

export async function sameNote(a: Tree, was: string, b: Tree, is: string): Promise<boolean> {
  const id = await idOf(b, is);
  return !!id && id === (await idOf(a, was));
}

/** The same, with a note that was renamed and then edited still counting as renamed. */
export const changesFollowed = (a: Tree, b: Tree): Promise<FileChange[]> => pairById(changesBetween(a, b), (p) => idOf(a, p), (p) => idOf(b, p));

/** A file in an older version, by the name it has now when it was renamed since. */
export async function findThen(then: Tree, now: Tree, path: string): Promise<(FileEntry & { path: string }) | undefined> {
  const there = find(then, path);
  if (there) return there;
  const is = find(now, path);
  if (!is) return undefined;
  const gone = [...then.files].filter(([p]) => !now.files.has(p));
  // Empty files are all alike, which says nothing.
  const same = is.size ? gone.find(([, e]) => e.sha === is.sha) : undefined;
  if (same) return { ...same[1], path: same[0] };
  const id = gone.length ? await idOf(now, is.path) : undefined;
  if (!id) return undefined;
  const notes = gone.filter(([p]) => carriesId(p));
  const ids = await Promise.all(notes.map(([p]) => idOf(then, p)));
  const i = ids.indexOf(id);
  return i < 0 ? undefined : { ...notes[i][1], path: notes[i][0] };
}
