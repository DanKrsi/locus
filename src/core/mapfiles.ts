// The workspace's map: reading and writing item files (mapitem.ts), wherever the files are kept:
// a folder on this computer (main.ts), or the shared copy a browser works on (src/web).
import { formatReference } from './link';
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
} from './mapitem';
import { isCanvas, rewriteCanvas } from './canvas';
import { merge3 } from './merge';
import { newNoteId } from './noteid';
import type { MapItems } from '../shared/api';

export interface MapFiles {
  /** Tells one workspace's files from another's. */
  root(): string;
  list(): Promise<string[]>;
  exists(path: string): Promise<boolean>;
  /** Changes whenever the file does; null when there is none. */
  stamp(path: string): Promise<string | null>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  /** Saves an automatic version of these files. */
  version(paths: string[], what: string): Promise<unknown>;
}

const keyOf = (f: MapFiles, path: string) => `${f.root()}|${path}`;
const cache = new Map<string, { stamp: string; entry: MapEntry | null }>();

async function readEntry(f: MapFiles, path: string): Promise<MapEntry | null> {
  const full = keyOf(f, path);
  const stamp = await f.stamp(path);
  if (stamp === null) return null;
  const had = cache.get(full);
  if (had?.stamp === stamp) return had.entry;
  let entry: MapEntry | null = null;
  try {
    const item = parseItem(await f.read(path));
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

async function freePath(f: MapFiles, dir: string, name: string, ext: string, not?: string): Promise<string> {
  for (let n = 1; ; n++) {
    const path = `${dir === '/' ? '' : dir}/${name}${n > 1 ? ` ${n}` : ''}${ext}`;
    // Windows sees "tokyo" and "Tokyo" as one file, which is the one being renamed.
    if (not && path.toLowerCase() === not.toLowerCase()) return path;
    if (!(await f.exists(path))) return path;
  }
}

/** Where renamed items went. The page learns of it once the links are updated too, and may write before that. */
const went = new Map<string, string>();
async function placeNow(f: MapFiles, path: string): Promise<string> {
  const to = went.get(keyOf(f, path));
  if (!to || (await f.exists(path))) return path;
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
    await f.write(path, serializeItem(full));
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
    const item = parseItem(await f.read(path));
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
    await f.write(path, text);
    return { path, id: item.locusId, item: parseItem(text) };
  });
}

/** Applies a change to the map links of every note, flowchart and item. Returns the files changed and how many links. */
async function rewriteEverywhere(f: MapFiles, change: (t: MapTarget, label: string) => { to: MapTarget; label?: string } | null): Promise<{ files: string[]; links: number }> {
  const files: string[] = [];
  let links = 0;
  for (const note of (await f.list()).filter((p) => /\.(md|canvas|mapitem)$/i.test(p) && !p.startsWith('/.locus/'))) {
    const text = await f.read(note).catch(() => null);
    if (text === null) continue;
    const md = (t: string) => rewriteMapLinks(t, note, change, (label, ref, title) => formatReference(label, ref, title));
    const r = isCanvas(note) ? rewriteCanvas(text, md) : isMapItem(note) ? rewriteItem(text, md) : md(text);
    if (!r?.count) continue;
    await f.write(note, r.text);
    files.push(note);
    links += r.count;
  }
  return { files, links };
}

/** Gives an item another name: its file follows, and so do its links (and their words, where they were the old name). */
export function renameMapItem(f: MapFiles, path: string, name: string, oldName: string): Promise<{ entry: MapEntry; links: number }> {
  return inTurn(path, async () => {
    const item = parseItem(await f.read(path));
    item.name = name;
    item.locusId ??= newNoteId();
    const id = item.locusId;
    const to = await freePath(f, path.slice(0, path.lastIndexOf('/')) || '/', itemFileName(name), '.mapitem', path);
    await f.write(path, serializeItem(item));
    if (to !== path) {
      await f.move(path, to);
      went.delete(keyOf(f, to));
      went.set(keyOf(f, path), to);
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
      const item = parseItem(await f.read(e.path));
      item.labels = relabel(item.labels, from, to);
      await f.write(e.path, serializeItem(item));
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
