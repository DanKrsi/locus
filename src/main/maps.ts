// The workspace's map: reading and writing item files (core/mapitem.ts).
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { formatReference } from '../core/link';
import {
  MAP_DIR,
  isLabels,
  isMapItem,
  itemFileName,
  parseItem,
  relabel,
  rewriteItem,
  rewriteMapLinks,
  serializeItem,
  type MapEntry,
  type MapItem,
  type MapTarget,
} from '../core/mapitem';
import { isCanvas, rewriteCanvas } from '../core/canvas';
import { merge3 } from '../core/merge';
import { newNoteId } from '../core/noteid';
import type { MapItems } from '../shared/api';

export interface MapFiles {
  root(): string;
  /** A workspace path as one on this computer. */
  abs(path: string): string;
  list(): Promise<string[]>;
  /** Tells the watch a write is Locus's own. */
  ours(path: string, data: string | Uint8Array): void;
  moved(...paths: string[]): void;
  /** Saves an automatic version of these files. */
  version(paths: string[], what: string): Promise<unknown>;
}

const cache = new Map<string, { stamp: string; entry: MapEntry | null }>();

async function readEntry(f: MapFiles, path: string): Promise<MapEntry | null> {
  const full = f.abs(path);
  const st = await fs.stat(full).catch(() => null);
  if (!st) return null;
  const stamp = `${st.size}:${st.mtimeMs}`;
  const had = cache.get(full);
  if (had?.stamp === stamp) return had.entry;
  let entry: MapEntry | null = null;
  try {
    const item = parseItem(await fs.readFile(full, 'utf8'));
    entry = { path, id: item.locusId ?? `file:${path}`, item };
  } catch {
    /* not readable as an item: reported by its name */
  }
  cache.set(full, { stamp, entry });
  return entry;
}

export async function mapItems(f: MapFiles): Promise<MapItems> {
  const paths = (await f.list()).filter(isMapItem);
  const read = await Promise.all(paths.map((p) => readEntry(f, p)));
  const seen = new Set<string>();
  const entries: MapEntry[] = [];
  for (const e of read) {
    if (!e) continue;
    // A file copied outside Locus carries the same identity: the copy goes by its path.
    entries.push(seen.has(e.id) ? { ...e, id: `file:${e.path}` } : e);
    seen.add(e.id);
  }
  return { entries, unreadable: paths.filter((_, i) => !read[i]) };
}

async function write(f: MapFiles, path: string, text: string) {
  f.ours(path, text);
  await fs.mkdir(dirname(f.abs(path)), { recursive: true });
  await fs.writeFile(f.abs(path), text, 'utf8');
}

async function freePath(f: MapFiles, dir: string, name: string, ext: string, not?: string): Promise<string> {
  for (let n = 1; ; n++) {
    const path = `${dir === '/' ? '' : dir}/${name}${n > 1 ? ` ${n}` : ''}${ext}`;
    // Windows sees "tokyo" and "Tokyo" as one file, which is the one being renamed.
    if (not && path.toLowerCase() === not.toLowerCase()) return path;
    if (!(await fs.access(f.abs(path)).then(() => true, () => false))) return path;
  }
}

/** Where renamed items went. The page learns of it once the links are updated too, and may write before that. */
const went = new Map<string, string>();
async function placeNow(f: MapFiles, path: string): Promise<string> {
  const to = went.get(f.abs(path));
  if (!to || (await fs.access(f.abs(path)).then(() => true, () => false))) return path;
  return placeNow(f, to);
}

/** Changes to one file go one after another. */
const queues = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  queues.set(key, next);
  void next.finally(() => queues.get(key) === next && queues.delete(key)).catch(() => undefined);
  return next;
}

export function createMapItem(f: MapFiles, item: MapItem): Promise<MapEntry> {
  return inTurn('new', async () => {
    const id = newNoteId();
    const path = await freePath(f, MAP_DIR, itemFileName(item.name), '.mapitem');
    const full = { ...item, locusId: id };
    await write(f, path, serializeItem(full));
    return { path, id, item: full };
  });
}

/**
 * Writes some fields of an item into its file, leaving the rest as the file has it now, so a
 * change made to another field meanwhile (by Claude, say) stays. `baseNotes` is what the notes
 * were before the user's edits: notes changed on both sides are merged, or both kept.
 */
export function updateMapItem(f: MapFiles, path: string, patch: Record<string, unknown>, baseNotes?: string): Promise<MapEntry> {
  return inTurn(path, async () => {
    path = await placeNow(f, path);
    const item = parseItem(await fs.readFile(f.abs(path), 'utf8'));
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'notes' && baseNotes !== undefined && item.notes !== baseNotes && item.notes !== v) {
        const nl = (s: string) => (s.endsWith('\n') ? s : s + '\n');
        const m = merge3(nl(baseNotes), nl(String(v)), nl(item.notes));
        item.notes = m.clean ? m.text.replace(/\n$/, '') : `${String(v)}\n\n${item.notes}`;
      } else if (v === null || v === undefined) delete item[k];
      else item[k] = v;
    }
    item.locusId ??= newNoteId();
    const text = serializeItem(item);
    await write(f, path, text);
    return { path, id: item.locusId, item: parseItem(text) };
  });
}

/** Applies a change to the map links of every note, flowchart and item. Returns the files changed and how many links. */
async function rewriteEverywhere(f: MapFiles, change: (t: MapTarget, label: string) => { to: MapTarget; label?: string } | null): Promise<{ files: string[]; links: number }> {
  const files: string[] = [];
  let links = 0;
  for (const note of (await f.list()).filter((p) => /\.(md|canvas|mapitem)$/i.test(p) && !p.startsWith('/.locus/'))) {
    const text = await fs.readFile(f.abs(note), 'utf8').catch(() => null);
    if (text === null) continue;
    const md = (t: string) => rewriteMapLinks(t, note, change, (label, ref, title) => formatReference(label, ref, title));
    const r = isCanvas(note) ? rewriteCanvas(text, md) : isMapItem(note) ? rewriteItem(text, md) : md(text);
    if (!r?.count) continue;
    await write(f, note, r.text);
    files.push(note);
    links += r.count;
  }
  return { files, links };
}

/** Gives an item another name: its file follows, and so do its links (and their words, where they were the old name). */
export function renameMapItem(f: MapFiles, path: string, name: string, oldName: string): Promise<{ entry: MapEntry; links: number }> {
  return inTurn(path, async () => {
    const item = parseItem(await fs.readFile(f.abs(path), 'utf8'));
    item.name = name;
    item.locusId ??= newNoteId();
    const id = item.locusId;
    const to = await freePath(f, dirname(path).replace(/\\/g, '/'), itemFileName(name), '.mapitem', path);
    await write(f, path, serializeItem(item));
    if (to !== path) {
      f.moved(path, to);
      await fs.rename(f.abs(path), f.abs(to));
      went.delete(f.abs(to));
      went.set(f.abs(path), to);
    }
    const r = await rewriteEverywhere(f, (t, label) =>
      !isLabels(t) && (t.id ? t.id === id : t.path === path) ? { to: { path: to, id }, label: label === oldName ? name : undefined } : null,
    );
    if (r.links) await f.version([path, to, ...r.files], `renamed ${oldName} to ${name}`).catch(() => null);
    return { entry: { path: to, id, item: parseItem(serializeItem(item)) }, links: r.links };
  });
}

/** Renames a label on every item carrying it and in every link to it. */
export async function renameMapLabel(f: MapFiles, from: string, to: string): Promise<{ items: number; links: number }> {
  const changed: string[] = [];
  for (const e of (await mapItems(f)).entries) {
    if (!e.item.labels.includes(from)) continue;
    await inTurn(e.path, async () => {
      const item = parseItem(await fs.readFile(f.abs(e.path), 'utf8'));
      item.labels = relabel(item.labels, from, to);
      await write(f, e.path, serializeItem(item));
    });
    changed.push(e.path);
  }
  const r = await rewriteEverywhere(f, (t, label) => {
    if (!isLabels(t) || !t.labels.includes(from)) return null;
    const next = { labels: relabel(t.labels, from, to), mode: t.mode };
    return { to: next, label: label === t.labels.join(t.mode === 'all' ? ' + ' : ' or ') ? next.labels.join(t.mode === 'all' ? ' + ' : ' or ') : undefined };
  });
  if (changed.length + r.files.length) await f.version([...new Set([...changed, ...r.files])], `renamed the label ${from} to ${to}`).catch(() => null);
  return { items: changed.length, links: r.links };
}
