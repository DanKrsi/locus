// What the map on the right and the map item editor on the left share: the workspace's items, what
// the map shows, and what is being edited. Changes are written to the items' files a moment later,
// a field at a time (see updateMapItem in src/core/mapfiles.ts).
import { useSyncExternalStore } from 'react';
import {
  allLabels,
  isLabels,
  mapTarget,
  matchLabels,
  newItem,
  planLegs,
  stopAt,
  targetItems,
  type ItemType,
  type LabelMode,
  type LngLat,
  type MapEntry,
  type MapItem,
  type MapTarget,
  type Stop,
} from '../../core/mapitem';
import { parseDestination } from '../../core/link';
import type { Citation, MapPlace } from '../../shared/api';
import { api, READ_ONLY } from '../api';

/** The path the map's tabs go by, on both sides. It is a folder, so no file's tab can have it. */
export const MAP_TAB = '/maps';

/** Which items show besides the ones the link followed points at. */
export type Scope = 'this' | 'note' | 'all';
/** What a click on the map does: put an item somewhere, or add a stop to a route. */
export type Placing = { kind: 'place' | 'stop'; id: string } | null;

export interface MapState {
  entries: MapEntry[];
  unreadable: string[];
  loaded: boolean;
  target: MapTarget | null;
  scope: Scope;
  labels: string[];
  mode: LabelMode;
  /** Escape put everything back to normal: the item open in the editor doesn't stand out either. */
  cleared: boolean;
  /** Pins, areas and routes are switched off, leaving the bare map. */
  hidden: boolean;
  /** Pins picked out with Ctrl or Shift, to cite or label together. */
  selected: string[];
  placing: Placing;
  /** The item in the editor on the left, and whether that editor is in front. */
  editing: string | null;
  editorOpen: boolean;
  /** A move of the map: frame these items (or this box). Each has its own number. */
  view: { n: number; ids?: string[]; box?: [number, number, number, number]; at?: LngLat; card?: string } | null;
  citations: Citation[];
  /** The note last in front on the left. */
  note: string | null;
  /** Routes whose roads are being looked up. */
  working: string[];
  error: string | null;
  asking: LabelQuestion | null;
}

const blank = (): MapState => ({
  entries: [], unreadable: [], loaded: false, target: null, scope: 'this', labels: [], mode: 'any', cleared: false, hidden: false, selected: [], placing: null,
  editing: null, editorOpen: false, view: null, citations: [], note: null, working: [], error: null, asking: null,
});

let state = blank();
const listeners = new Set<() => void>();
const set = (patch: Partial<MapState>) => {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
};

export const useMap = (): MapState =>
  useSyncExternalStore(
    (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    () => state,
  );
/** One simple value of it, for a component that needn't draw again for anything else. */
export const useMapValue = <T extends string | number | boolean>(pick: (s: MapState) => T): T =>
  useSyncExternalStore(
    (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    () => pick(state),
  );
export const mapState = () => state;
export const entryOf = (id: string | null | undefined) => (id ? state.entries.find((e) => e.id === id) : undefined);

let views = 0;
let generation = 0;

// ---------- Reading and writing ----------

interface Pending {
  /** How often writing it has failed. */
  tries?: number;
  patch: Record<string, unknown>;
  baseNotes?: string;
  timer: number;
}
const pending = new Map<string, Pending>();
const writing = new Set<Promise<unknown>>();
/** An item's notes as its file last had them. */
const savedNotes = new Map<string, string>();
/** Counts writes, so items read during one are read again. */
let writes = 0;

/** Reads the items again (they changed on disk). Edits not written yet stay on top. */
/** Unreadable files the user has been told about: said once, until the file is mended. */
const told = new Set<string>();
export function hideUnreadable() {
  for (const p of state.unreadable) told.add(p);
  set({ unreadable: [] });
}

export async function loadMap(): Promise<void> {
  const mine = generation;
  const before = writes;
  const r = await api.mapItems().catch(() => null);
  if (!r || mine !== generation) return;
  // Something was written while the files were read: what was read may be older than it.
  if (before !== writes) return loadMap();
  for (const e of r.entries) savedNotes.set(e.id, e.item.notes);
  const entries = r.entries.map((e) => {
    const p = pending.get(e.id);
    return p ? { ...e, item: merged(e.item, p.patch) } : e;
  });
  for (const p of told) if (!r.unreadable.includes(p)) told.delete(p);
  set({ entries, unreadable: r.unreadable.filter((p) => !told.has(p)), loaded: true, editing: state.editing && entries.some((e) => e.id === state.editing) ? state.editing : null });
}

const merged = (item: MapItem, patch: Record<string, unknown>): MapItem => {
  const next = { ...item, ...patch } as MapItem;
  for (const k of Object.keys(patch)) if (patch[k] === null) delete next[k];
  return next;
};

/** Another workspace: forget everything about the last one (its changes were saved before the move). */
export async function resetMap(): Promise<void> {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  told.clear();
  generation++;
  savedNotes.clear();
  set({ ...blank(), editorOpen: state.editorOpen, note: state.note, citations: state.citations });
  await loadMap();
}

const writeNow = (id: string): Promise<unknown> => {
  const p = pending.get(id);
  const e = entryOf(id);
  if (!p) return Promise.resolve();
  clearTimeout(p.timer);
  pending.delete(id);
  if (!e) return Promise.resolve();
  const mine = generation;
  writes++;
  // Typing on while this is written builds on what is being written.
  if ('notes' in p.patch) savedNotes.set(id, String(p.patch.notes));
  const work = api
    .updateMapItem(e.path, p.patch, 'notes' in p.patch ? p.baseNotes : undefined)
    .then((saved) => {
      writes++;
      if (mine !== generation) return;
      savedNotes.set(id, saved.item.notes);
      // The file had other changes in it: show them too.
      set({ entries: state.entries.map((x) => (x.id === id ? { ...x, item: merged(saved.item, pending.get(id)?.patch ?? {}) } : x)), error: null });
    })
    .catch(() => {
      // Kept, and tried again soon: another program may have the file for a moment. Said if that fails too.
      if (mine !== generation) return;
      const tries = (p.tries ?? 0) + 1;
      clearTimeout(pending.get(id)?.timer);
      if (p.baseNotes !== undefined) savedNotes.set(id, p.baseNotes);
      pending.set(id, { ...p, patch: { ...p.patch, ...pending.get(id)?.patch }, tries, timer: window.setTimeout(() => void writeNow(id), tries === 1 ? 700 : 4000) });
      if (tries === 2) set({ error: `${e.item.name} couldn't be saved. Its file may be open in another program, or was moved.` });
    });
  writing.add(work);
  void work.finally(() => writing.delete(work));
  return work;
};

/** Changes an item: at once on screen, in its file a moment later. */
export function updateItem(id: string, patch: Record<string, unknown>): void {
  const e = entryOf(id);
  if (!e) return;
  const p = pending.get(id);
  if (p) clearTimeout(p.timer);
  pending.set(id, {
    tries: p?.tries,
    patch: { ...p?.patch, ...patch },
    baseNotes: p?.baseNotes ?? savedNotes.get(id) ?? e.item.notes,
    timer: window.setTimeout(() => void writeNow(id), 500),
  });
  set({ entries: state.entries.map((x) => (x.id === id ? { ...x, item: merged(x.item, patch) } : x)) });
}

/** Writes everything that waits; false when something couldn't be written. */
export const mapUnsaved = () => pending.size > 0 || writing.size > 0;

export async function flushMap(): Promise<boolean> {
  await Promise.all([...pending.keys()].map(writeNow));
  await Promise.all([...writing]);
  return pending.size === 0;
}

export async function createItem(type: ItemType, more: Partial<MapItem> = {}): Promise<MapEntry | null> {
  const e = await api.createMapItem(newItem(type, more)).catch(() => null);
  if (!e) {
    set({ error: "The new item couldn't be saved in the workspace's maps folder." });
    return null;
  }
  savedNotes.set(e.id, e.item.notes);
  set({ entries: [...state.entries.filter((x) => x.id !== e.id), e] });
  return e;
}

/** An item's own identity, written into its file if it has none (one made by hand or copied). */
export async function realId(e: MapEntry): Promise<MapEntry> {
  if (!e.id.startsWith('file:')) return e;
  await writeNow(e.id);
  const id = await api.ensureNoteId(e.path);
  const taken = state.entries.some((x) => x.id === id);
  if (taken) return e;
  const next = { ...e, id, item: { ...e.item, locusId: id } };
  savedNotes.set(id, e.item.notes);
  set({ entries: state.entries.map((x) => (x.id === e.id ? next : x)), editing: state.editing === e.id ? id : state.editing });
  return next;
}

export function dropItem(id: string): void {
  const p = pending.get(id);
  if (p) clearTimeout(p.timer);
  pending.delete(id);
  set({
    entries: state.entries.filter((e) => e.id !== id),
    editing: state.editing === id ? null : state.editing,
    selected: state.selected.filter((x) => x !== id),
    target: state.target && !isLabels(state.target) && state.target.id === id ? null : state.target,
    placing: state.placing?.id === id ? null : state.placing,
  });
}

export const setMap = set;

// ---------- What the map shows ----------

export const targetOf = (e: MapEntry): MapTarget => ({ path: e.path, id: e.id.startsWith('file:') ? undefined : e.id });

/** Flies the map to what a link (or a card's label) points at. */
export function showTarget(t: MapTarget | null, card?: string): void {
  set({ target: t, labels: [], cleared: false, hidden: false, view: { n: ++views, ids: targetItems(state.entries, t).map((e) => e.id), card } });
}

export const frame = (v: Omit<NonNullable<MapState['view']>, 'n'>) => set({ view: { n: ++views, ...v } });

/** The map links of the note in front. */
export const noteTargets = (s: MapState): MapTarget[] =>
  s.citations.filter((c) => c.note === s.note).map((c) => mapTarget(parseDestination(c.dest), c.note)).filter((t): t is MapTarget => !!t);

/** What the note in front cites, itself or through a label. */
const noteItems = (s: MapState): MapEntry[] => noteTargets(s).flatMap((t) => targetItems(s.entries, t));

/**
 * The labels to choose from: those the note in front links to (and any already chosen), or if it links
 * to none, those of its places. `more` has the others: in This note, the ones its places carry, which may
 * belong to other notes; in Only this, the rest of the workspace. Workspace offers every label, and so does
 * Only this when the note has none.
 */
export function offeredLabels(s: MapState): { labels: string[]; more: string[] } {
  const every = allLabels(s.entries);
  if (s.scope === 'all') return { labels: every, more: [] };
  const linked = noteTargets(s).flatMap((t) => (isLabels(t) ? t.labels : []));
  const carried = allLabels(noteItems(s));
  const own = every.some((l) => linked.includes(l)) ? linked : carried;
  if (s.scope === 'this' && !every.some((l) => own.includes(l))) return { labels: every, more: [] };
  const labels = every.filter((l) => own.includes(l) || s.labels.includes(l));
  return { labels, more: (s.scope === 'this' ? every : carried).filter((l) => !labels.includes(l)) };
}

/** What is on the map: `main` in full, the rest fainter. A route brings its stops along. */
export function shown(s: MapState): { main: Set<string>; all: Set<string> } {
  const main = new Set(targetItems(s.entries, s.target).map((e) => e.id));
  let more: MapEntry[] = s.scope === 'all' ? s.entries : s.scope === 'note' ? noteItems(s) : [];
  if (s.labels.length) {
    const has = (e: MapEntry) => matchLabels(e.item, s.labels, s.mode);
    if (s.scope === 'this') more = s.entries.filter(has);
    else more = more.filter(has);
  }
  if (s.editorOpen && s.editing && !s.cleared) main.add(s.editing);
  // Nothing chosen: everything shows, all of it in full.
  if (s.scope === 'this' && !main.size && !s.labels.length) more = s.entries;
  // Adding stops: every place can be picked.
  if (s.placing?.kind === 'stop') more = [...more, ...s.entries.filter((e) => e.item.type === 'place')];
  const stops = (ids: Iterable<string>) => [...ids].flatMap((id) => s.entries.find((e) => e.id === id)?.item.stops?.flatMap((x) => (x.item ? [x.item] : [])) ?? []);
  for (const id of stops(main)) main.add(id);
  const all = new Set([...main, ...more.map((e) => e.id)]);
  for (const id of stops(all)) all.add(id);
  for (const id of s.selected) all.add(id);
  return { main, all };
}

export interface CitedAt {
  cite: Citation;
  /** The labels it is cited through, when it isn't cited itself. */
  through?: string;
}
/** Where an item is cited, itself or through a label. */
export function citedIn(s: MapState, e: MapEntry): CitedAt[] {
  const out: CitedAt[] = [];
  for (const c of s.citations) {
    const t = mapTarget(parseDestination(c.dest), c.note);
    if (!t || !targetItems(s.entries, t).includes(e)) continue;
    out.push({ cite: c, through: isLabels(t) ? t.labels.join(t.mode === 'all' ? ' + ' : ' or ') : undefined });
  }
  return out;
}

// ---------- Labels ----------

export function addLabel(ids: string[], label: string): void {
  for (const id of ids) {
    const e = entryOf(id);
    if (e && !e.item.labels.includes(label)) updateItem(id, { labels: [...e.item.labels, label] });
  }
}

export function removeLabel(ids: string[], label: string): void {
  for (const id of ids) {
    const e = entryOf(id);
    if (e?.item.labels.includes(label)) updateItem(id, { labels: e.item.labels.filter((l) => l !== label) });
  }
}

/** Takes a label off everything, and out of what the map is showing. */
export function deleteLabel(label: string): void {
  removeLabel(state.entries.map((e) => e.id), label);
  const t = state.target;
  const rest = isLabels(t) ? t.labels.filter((l) => l !== label) : [];
  set({
    labels: state.labels.filter((l) => l !== label),
    target: !isLabels(t) ? t : rest.length ? { ...t, labels: rest } : null,
  });
}

/** How many links in the notes point at a label. */
export const labelLinks = (s: MapState, label: string): number =>
  s.citations.filter((c) => {
    const t = mapTarget(parseDestination(c.dest), c.note);
    return isLabels(t) && t.labels.includes(label);
  }).length;

// ---------- Routes ----------

/** A number per route, so an answer for stops that have changed since is dropped. */
const asked = new Map<string, number>();

/** Brings a route's lines, distances and times up to date with its stops, looking up its roads. */
export async function refreshLegs(id: string): Promise<void> {
  const e = entryOf(id);
  if (!e || e.item.type !== 'route') return;
  const turn = (asked.get(id) ?? 0) + 1;
  asked.set(id, turn);
  const plan = planLegs(state.entries, e.item.stops ?? [], e.item.legs ?? []);
  if (JSON.stringify(plan.legs) !== JSON.stringify(e.item.legs)) updateItem(id, { legs: plan.legs });
  if (!plan.lookUp.length) return set({ working: state.working.filter((x) => x !== id) });
  set({ working: [...new Set([...state.working, id])] });
  const mine = generation;
  for (const l of plan.lookUp) {
    let road: Awaited<ReturnType<typeof api.mapRoad>> = null;
    let reached = true;
    try {
      road = await api.mapRoad(l.mode, l.from, l.to);
    } catch {
      reached = false;
    }
    if (asked.get(id) !== turn || mine !== generation) return;
    const legs = [...(entryOf(id)?.item.legs ?? [])];
    if (!legs[l.index]) break;
    // Not reached: no key is kept, so it is asked again next time.
    legs[l.index] = road
      ? { mode: l.mode, key: l.key, ...road }
      : { ...legs[l.index], key: reached ? l.key : undefined, failed: true, minutes: undefined };
    updateItem(id, { legs });
  }
  set({ working: state.working.filter((x) => x !== id) });
}

/** Routes that stop at a place follow it when it moves. */
export function refreshRoutesThrough(id: string): void {
  for (const e of state.entries) if (e.item.stops?.some((s) => s.item === id)) void refreshLegs(e.id);
}

export function setStops(id: string, stops: Stop[], legs = entryOf(id)?.item.legs ?? []): void {
  updateItem(id, { stops, legs: stops.slice(1).map((_, i) => legs[i] ?? { mode: legs[legs.length - 1]?.mode ?? 'drive' }) });
  void refreshLegs(id);
}

export async function addStop(id: string, stop: { entry: MapEntry } | { at: LngLat }): Promise<void> {
  let s: Stop;
  if ('entry' in stop) s = { item: (await realId(stop.entry)).id };
  else {
    const n = (entryOf(id)?.item.stops ?? []).filter((x) => !x.item).length + 1;
    s = { at: stop.at, name: `Point ${n}` };
  }
  const e = entryOf(id);
  if (!e) return;
  setStops(id, [...(e.item.stops ?? []), s]);
}

/** Puts a place where the map was clicked, or at a place found by search. */
export function placeAt(id: string, at: LngLat, found?: MapPlace): void {
  updateItem(id, { at });
  set({ placing: null });
  refreshRoutesThrough(id);
  if (found) frame({ ids: [id] });
}

/** The map on the right, for the editor: what it shows, as a box a little inside its edges. */
export const mapView: { current: { box(): [number, number, number, number] | null; center(): LngLat | null } | null } = { current: null };

// ---------- Renames ----------

/** What the map asks of the rest of the app, which fills these in. */
export interface MapBridge {
  /** Saves the open notes before their links are rewritten; false when one can't be saved now. */
  before(): Promise<boolean>;
  /** Shows the notes again after. */
  after(): Promise<void>;
  /** Brings the map item editor (left) or the map (right) to the front. */
  openEditor(): void;
  openMap(): void;
  /** Puts a link into the note last worked in. */
  cite(t: MapTarget): void;
  openCitation(c: Citation): void;
  /** Opens an attached file in the viewer. */
  openFile(path: string): void;
  /** Asks for a file of the workspace; null when none was chosen. */
  pickFile(accept: (path: string) => boolean): Promise<string | null>;
  toast(text: string): void;
  /** Set in an exported folder: the map is only looked at, and its pictures and notes come from the folder. */
  reading?: {
    picture(path: string): Uint8Array | null;
    /** An item's notes as HTML, by its path. */
    notes: Record<string, string>;
  };
}
const nothing = () => undefined;
export const bridge: MapBridge = {
  before: async () => true, after: async () => undefined, openEditor: nothing, openMap: nothing, cite: nothing,
  openCitation: nothing, openFile: nothing, pickFile: async () => null, toast: nothing,
};

/** The map is only looked at: in an exported folder, or a website that only shows the workspace. */
export const lookOnly = () => READ_ONLY || !!bridge.reading;

/** Opens an item in the editor on the left, with the map showing it on the right. */
export function editItem(id: string): void {
  const e = entryOf(id);
  if (!e) return;
  if (lookOnly()) return void (bridge.openMap(), showTarget(targetOf(e), id));
  set({ editing: id, placing: null, target: targetOf(e), cleared: false, hidden: false });
  bridge.openEditor();
  bridge.openMap();
  frame({ ids: [id] });
}

/** Makes an item and opens it: a place waits for a click on the map, a route for its stops. */
export async function startItem(type: ItemType, more: Partial<MapItem> = {}): Promise<void> {
  const e = await createItem(type, more);
  if (!e) return bridge.toast("The new item couldn't be saved in the workspace's maps folder");
  editItem(e.id);
  if (type === 'place' && !e.item.at) set({ placing: { kind: 'place', id: e.id } });
  if (type === 'route') {
    set({ placing: { kind: 'stop', id: e.id } });
    // Its stops are picked among your places, so all of them come into view.
    frame({ ids: state.entries.filter((x) => x.item.at).map((x) => x.id) });
  }
}

// ---------- Asking for a label ----------

export interface LabelQuestion {
  title: string;
  help: string;
  value: string;
  action: string;
  answer(label: string | null): void;
}
/** Asks for a label's name in a dialog; null when cancelled. */
export const askLabel = (title: string, help: string, value = '', action = 'OK') =>
  new Promise<string | null>((resolve) => {
    set({ asking: { title, help, value, action, answer: (l) => (set({ asking: null }), resolve(l)) } });
  });

/** Gives an item a name: its file, the links to it and their words follow. Returns how many links, or null. */
export async function renameItem(id: string, name: string, oldName: string): Promise<number | null> {
  name = name.trim();
  if (!name) {
    updateItem(id, { name: oldName });
    return 0;
  }
  if (!(await flushMap()) || !(await bridge.before())) return null;
  const e = entryOf(id);
  if (!e) return null;
  writes++;
  const r = await api.renameMapItem(e.path, name, oldName).catch(() => null);
  writes++;
  if (!r) return null;
  set({ entries: state.entries.map((x) => (x.id === id ? { ...r.entry, item: merged(r.entry.item, pending.get(id)?.patch ?? {}) } : x)) });
  await bridge.after();
  return r.links;
}

export async function renameLabel(from: string, to: string): Promise<{ items: number; links: number } | null> {
  if (!(await flushMap()) || !(await bridge.before())) return null;
  writes++;
  const r = await api.renameMapLabel(from, to).catch(() => null);
  writes++;
  const swap = (ls: string[]) => [...new Set(ls.map((l) => (l === from ? to : l)))];
  set({ labels: swap(state.labels), target: isLabels(state.target) ? { ...state.target, labels: swap(state.target.labels) } : state.target });
  await loadMap();
  await bridge.after();
  return r;
}

export { stopAt };
