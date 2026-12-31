// Things on the workspace's map: places, areas and routes, each a small JSON file (.mapitem,
// normally in /maps). Items carry labels, and a link can point at one item or at labels, which
// stand for every item carrying them (docs/spec/link-format.md §8).
import { basename, parseDestination, resolvePath, stem, type Reference } from './link.ts';
import { extractLinks, type MdLink } from './mdlinks.ts';

/** Longitude, latitude (GeoJSON order). */
export type LngLat = [number, number];
export type ItemType = 'place' | 'area' | 'route';
export type TravelMode = 'drive' | 'walk' | 'flight' | 'train';
export const TRAVEL_MODES: TravelMode[] = ['drive', 'walk', 'flight', 'train'];

/** A stop on a route: a place (by its identity), or a bare point on the map. */
export interface Stop {
  item?: string;
  name?: string;
  at?: LngLat;
}

/** The way from one stop to the next. Roads are looked up once and kept here. */
export interface Leg {
  mode: TravelMode;
  /** What the line was worked out for (mode and both ends), to tell when it is out of date. */
  key?: string;
  line?: LngLat[];
  km?: number;
  minutes?: number;
  /** No road was found, so the line is straight. */
  failed?: boolean;
}

export interface Shape {
  type: 'Polygon' | 'MultiPolygon';
  coordinates: number[][][] | number[][][][];
}

export interface MapItem {
  type: ItemType;
  name: string;
  icon: string;
  color: string;
  labels: string[];
  /** YYYY-MM-DD and HH:MM. */
  date?: string;
  time?: string;
  /** Markdown. */
  notes: string;
  /** Workspace paths. */
  pictures: string[];
  files: string[];
  /** A place's position. */
  at?: LngLat;
  /** An area's frame [west, south, east, north], and its border when it has a real one. */
  box?: [number, number, number, number];
  shape?: Shape;
  stops?: Stop[];
  legs?: Leg[];
  locusId?: string;
  [extra: string]: unknown;
}

/** An item and the file it is in. */
export interface MapEntry {
  path: string;
  id: string;
  item: MapItem;
}

export const MAP_DIR = '/maps';
export const MAP_ICONS = ['pin', 'city', 'bed', 'food', 'coffee', 'landmark', 'trees', 'mountain', 'plane', 'train', 'car', 'camera', 'shopping', 'star', 'heart', 'ticket'] as const;
export const MAP_COLORS = ['#1f5c45', '#1d4f91', '#c2410c', '#a21caf', '#b4530a', '#c92a2a', '#0e7490', '#4b5563'];

export const isMapItem = (path: string) => /\.mapitem$/i.test(path);

export function newItem(type: ItemType, more: Partial<MapItem> = {}): MapItem {
  const base: MapItem = {
    type,
    name: { place: 'New place', area: 'New area', route: 'New route' }[type],
    icon: 'pin',
    color: MAP_COLORS[{ place: 0, area: 6, route: 1 }[type]],
    labels: [],
    notes: '',
    pictures: [],
    files: [],
  };
  if (type === 'route') Object.assign(base, { stops: [], legs: [] });
  return { ...base, ...more };
}

// ---------- Files ----------

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : []);

/** A position that can be on a map, or undefined. */
export function lngLat(v: unknown): LngLat | undefined {
  if (!Array.isArray(v) || !num(v[0]) || !num(v[1]) || Math.abs(v[1]) > 90 || Math.abs(v[0]) > 540) return undefined;
  return [v[0], v[1]];
}

/** Reads an item file. Anything missing or odd gets a safe value, so one bad field never loses an item. */
export function parseItem(text: string): MapItem {
  const raw = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Not a map item');
  const type: ItemType = raw.type === 'area' || raw.type === 'route' ? raw.type : 'place';
  const base = newItem(type);
  const item: MapItem = {
    ...raw,
    type,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : base.name,
    icon: typeof raw.icon === 'string' && (MAP_ICONS as readonly string[]).includes(raw.icon) ? raw.icon : 'pin',
    color: typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : base.color,
    labels: [...new Set(strings(raw.labels).map((l) => l.trim()))],
    date: typeof raw.date === 'string' && /^\d{4}-\d\d-\d\d$/.test(raw.date) ? raw.date : undefined,
    time: typeof raw.time === 'string' && /^\d\d:\d\d$/.test(raw.time) ? raw.time : undefined,
    notes: typeof raw.notes === 'string' ? raw.notes : '',
    pictures: strings(raw.pictures),
    files: strings(raw.files),
  };
  item.at = type === 'place' ? lngLat(raw.at) : undefined;
  const b = raw.box;
  item.box = type === 'area' && Array.isArray(b) && b.length === 4 && b.every(num) ? (b as MapItem['box']) : undefined;
  const s = raw.shape as Shape | undefined;
  item.shape = item.box && s && (s.type === 'Polygon' || s.type === 'MultiPolygon') && Array.isArray(s.coordinates) ? s : undefined;
  if (type === 'route') {
    item.stops = (Array.isArray(raw.stops) ? raw.stops : [])
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => ({
        item: typeof x.item === 'string' ? x.item : undefined,
        name: typeof x.name === 'string' ? x.name : undefined,
        at: lngLat(x.at),
      }))
      .filter((x) => x.item || x.at);
    const legs = Array.isArray(raw.legs) ? (raw.legs as Partial<Leg>[]) : [];
    item.legs = item.stops.slice(1).map((_, i) => {
      const l = legs[i] && typeof legs[i] === 'object' ? legs[i] : {};
      return {
        ...l,
        mode: TRAVEL_MODES.includes(l.mode as TravelMode) ? (l.mode as TravelMode) : 'drive',
        line: Array.isArray(l.line) ? l.line.map(lngLat).filter((p): p is LngLat => !!p) : undefined,
        km: num(l.km) ? l.km : undefined,
        minutes: num(l.minutes) ? l.minutes : undefined,
      };
    });
  } else {
    delete item.stops;
    delete item.legs;
  }
  return item;
}

const ORDER = ['type', 'name', 'icon', 'color', 'labels', 'date', 'time', 'at', 'box', 'notes', 'pictures', 'files', 'stops', 'legs', 'shape'];

/** Writes one field per line (and one stop or leg per line), so a change is one line in a version. */
export function serializeItem(item: MapItem): string {
  const keys = [...ORDER.filter((k) => k in item), ...Object.keys(item).filter((k) => !ORDER.includes(k))];
  const lines: string[] = [];
  for (const k of keys) {
    const v = item[k];
    if (v === undefined) continue;
    const rows = (k === 'stops' || k === 'legs') && Array.isArray(v) && v.length;
    lines.push(`\t${JSON.stringify(k)}: ${rows ? '[\n\t\t' + (v as unknown[]).map((x) => JSON.stringify(x)).join(',\n\t\t') + '\n\t]' : JSON.stringify(v)}`);
  }
  return '{\n' + lines.join(',\n') + '\n}\n';
}

/** Reference links in an item's notes. They all sit on the line of the file that holds the notes. */
export function itemLinks(text: string): (MdLink & { noteLine: number })[] {
  let item: MapItem;
  try {
    item = parseItem(text);
  } catch {
    return [];
  }
  const noteLine = Math.max(1, text.split(/\r?\n/).findIndex((l) => /^\s*"notes"\s*:/.test(l)) + 1);
  return extractLinks(item.notes).map((l) => ({ ...l, noteLine }));
}

/** Rewrites an item's notes, and the paths of its pictures and files; null when nothing changed. */
export function rewriteItem(
  text: string,
  rewrite: (md: string) => { text: string; count: number },
  move?: (path: string) => string | null,
): { text: string; count: number } | null {
  let item: MapItem;
  try {
    item = parseItem(text);
  } catch {
    return null;
  }
  const r = rewrite(item.notes);
  let count = r.count;
  if (r.count) item.notes = r.text;
  if (move) {
    for (const k of ['pictures', 'files'] as const) {
      item[k] = item[k].map((p) => {
        const to = move(p);
        if (to) count++;
        return to ?? p;
      });
    }
  }
  return count ? { text: serializeItem(item), count } : null;
}

/** A file name for an item: its name, without what Windows refuses. */
export function itemFileName(name: string): string {
  const s = name
    .replace(/[<>:"/\\|?*#%\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '');
  return !s || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s) ? `item ${s}`.trim() : s;
}

// ---------- Links to the map ----------

export type LabelMode = 'any' | 'all';
/** What a map link shows: one item, or everything carrying the labels. */
export type MapTarget = { path: string; id?: string } | { labels: string[]; mode: LabelMode };

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** What a link shows on the map, or null when it isn't a map link. A pinned link (rev=) is a file link. */
export function mapTarget(ref: Reference | undefined, notePath = '/'): MapTarget | null {
  if (!ref || !ref.path || ref.rev || (ref.pathKind !== 'root' && ref.pathKind !== 'relative')) return null;
  const path = resolvePath(ref, notePath);
  if (isMapItem(path)) return { path, id: ref.extra.find((p) => /^id=[a-z0-9]{12}$/.test(p))?.slice(3) };
  if (path !== MAP_DIR) return null;
  const labels = [...new Set(ref.extra.filter((p) => p.startsWith('label=')).map((p) => dec(p.slice(6)).trim()).filter(Boolean))];
  if (!labels.length) return null;
  return { labels, mode: ref.extra.includes('match=all') ? 'all' : 'any' };
}

export const isLabels = (t: MapTarget | null | undefined): t is { labels: string[]; mode: LabelMode } => !!t && 'labels' in t;

/** A link's reference for something on the map. */
export function mapReference(t: MapTarget): Reference {
  if (!isLabels(t)) return { path: t.path, pathKind: 'root', loc: {}, extra: t.id ? [`id=${t.id}`] : [] };
  const extra = t.labels.map((l) => `label=${enc(l)}`);
  if (t.mode === 'all' && t.labels.length > 1) extra.push('match=all');
  return { path: MAP_DIR, pathKind: 'root', loc: {}, extra };
}

export const labelsName = (t: { labels: string[]; mode: LabelMode }) => t.labels.join(t.mode === 'all' ? ' + ' : ' or ');

export function matchLabels(item: MapItem, labels: string[], mode: LabelMode): boolean {
  return mode === 'all' ? labels.every((l) => item.labels.includes(l)) : labels.some((l) => item.labels.includes(l));
}

/** The items a map link shows. An item that was renamed is found by its identity. */
export function targetItems(entries: MapEntry[], t: MapTarget | null): MapEntry[] {
  if (!t) return [];
  if (isLabels(t)) return entries.filter((e) => matchLabels(e.item, t.labels, t.mode));
  const hit = (t.id && entries.find((e) => e.id === t.id)) || entries.find((e) => e.path === t.path);
  return hit ? [hit] : [];
}

export const targetName = (entries: MapEntry[], t: MapTarget): string => (isLabels(t) ? labelsName(t) : (targetItems(entries, t)[0]?.item.name ?? stem(basename(t.path))));

const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
export const allLabels = (entries: MapEntry[]): string[] => [...new Set(entries.flatMap((e) => e.item.labels))].sort(natural);

/** Items by date and time (those without come last), then by name. */
export function byTime(a: MapEntry, b: MapEntry): number {
  const k = (e: MapEntry) => (e.item.date ? `${e.item.date}T${e.item.time ?? '24:00'}` : '~');
  return k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : natural(a.item.name, b.item.name);
}

/**
 * Rewrites the map links of a note: `change` gives a link's new target (or null to leave it). A
 * link that was named after its old target takes the new one's name; a name the user typed stays.
 */
export function rewriteMapLinks(md: string, notePath: string, change: (t: MapTarget, label: string) => { to: MapTarget; label?: string } | null, format: (label: string, ref: Reference, title?: string) => string): { text: string; count: number } {
  let out = '';
  let last = 0;
  let count = 0;
  for (const l of extractLinks(md)) {
    if (l.image) continue;
    const ref = parseDestination(l.dest);
    const t = mapTarget(ref, notePath);
    const c = t && change(t, l.label);
    if (!c) continue;
    const next = mapReference(c.to);
    const known = (p: string) => /^(id=|label=|match=)/.test(p);
    next.extra.push(...ref!.extra.filter((p) => !known(p)));
    const text = format(c.label ?? l.label, next, l.title);
    if (text === md.slice(l.from, l.to)) continue;
    out += md.slice(last, l.from) + text;
    last = l.to;
    count++;
  }
  return { text: out + md.slice(last), count };
}

/** Renames a label in a list of labels, without leaving it twice. */
export const relabel = (labels: string[], from: string, to: string) => [...new Set(labels.map((l) => (l === from ? to : l)))];

// ---------- Geometry ----------

export function distanceKm(a: LngLat, b: LngLat): number {
  const r = Math.PI / 180;
  const x = Math.sin(((b[1] - a[1]) * r) / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(((b[0] - a[0]) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(x)));
}

/** `b` moved a whole turn if that is nearer to `a`, so a flight over the Pacific goes the short way. */
const nearer = (a: LngLat, b: LngLat): LngLat => {
  const d = b[0] - a[0];
  return d > 180 ? [b[0] - 360, b[1]] : d < -180 ? [b[0] + 360, b[1]] : b;
};

/** A curved line for a flight. */
export function flightLine(a: LngLat, to: LngLat): LngLat[] {
  const b = nearer(a, to);
  const side = b[0] < a[0] ? -1 : 1;
  const m = [(a[0] + b[0]) / 2 - (b[1] - a[1]) * 0.18 * side, Math.max(-84, Math.min(84, (a[1] + b[1]) / 2 + (b[0] - a[0]) * 0.18 * side))];
  return Array.from({ length: 41 }, (_, i) => {
    const t = i / 40;
    return [0, 1].map((k) => +((1 - t) ** 2 * a[k] + 2 * t * (1 - t) * m[k] + t * t * b[k]).toFixed(5)) as LngLat;
  });
}

const byId = (entries: MapEntry[], id: string | undefined) => (id ? entries.find((e) => e.id === id) : undefined);
export const stopAt = (entries: MapEntry[], s: Stop): LngLat | undefined => (s.item ? byId(entries, s.item)?.item.at : s.at);
export const stopName = (entries: MapEntry[], s: Stop): string => (s.item ? (byId(entries, s.item)?.item.name ?? 'Removed place') : (s.name ?? 'Point on the map'));

export const legKey = (mode: TravelMode, a: LngLat, b: LngLat) => [mode, ...a.map((v) => v.toFixed(5)), ...b.map((v) => v.toFixed(5))].join();

/**
 * A route's legs brought up to date with its stops, as far as that can be done without asking
 * anyone: straight and curved lines are drawn, and legs whose road must be looked up are listed.
 * A time the user typed for a train, bus or flight stays while the leg keeps its mode.
 */
export function planLegs(entries: MapEntry[], stops: Stop[], legs: Leg[]): { legs: Leg[]; lookUp: { index: number; mode: 'drive' | 'walk'; from: LngLat; to: LngLat; key: string }[] } {
  const lookUp: { index: number; mode: 'drive' | 'walk'; from: LngLat; to: LngLat; key: string }[] = [];
  const out = stops.slice(1).map((s, i): Leg => {
    const was = legs[i] ?? { mode: legs[i - 1]?.mode ?? 'drive' };
    const a = stopAt(entries, stops[i]);
    const b = stopAt(entries, s);
    if (!a || !b) return { mode: was.mode };
    const key = legKey(was.mode, a, b);
    if (was.key === key && was.line?.length) return was;
    // Stops were put in another order: a road looked up before is used again.
    const known = legs.find((l) => l.key === key && l.line?.length && !l.failed);
    if (known) return known;
    const road = was.mode === 'drive' || was.mode === 'walk';
    if (road) lookUp.push({ index: i, mode: was.mode as 'drive' | 'walk', from: a, to: b, key });
    const typed = !road && was.key?.startsWith(was.mode + ',') ? was.minutes : undefined;
    return { mode: was.mode, key: road ? undefined : key, line: was.mode === 'flight' ? flightLine(a, b) : [a, nearer(a, b)], km: +distanceKm(a, b).toFixed(3), minutes: typed };
  });
  return { legs: out, lookUp };
}

/** Every position an item takes up, for framing it. */
export function itemPoints(entries: MapEntry[], item: MapItem): LngLat[] {
  if (item.type === 'place') return item.at ? [item.at] : [];
  if (item.type === 'area') return item.box ? [[item.box[0], item.box[1]], [item.box[2], item.box[3]]] : [];
  return [...(item.stops ?? []).map((s) => stopAt(entries, s)).filter((p): p is LngLat => !!p), ...(item.legs ?? []).flatMap((l) => l.line ?? [])];
}

// ---------- Words ----------

export const kmText = (d: number) => (d < 1 ? `${Math.round(d * 1000)} m` : `${d < 20 ? d.toFixed(1) : Math.round(d).toLocaleString('en')} km`);
export function minutesText(m: number): string {
  const n = Math.round(m);
  if (n < 60) return `${n} min`;
  return `${Math.floor(n / 60)} h${n % 60 ? ` ${n % 60} min` : ''}`;
}

/** Minutes from what someone types: "75", "1:15", "1h 15", "2 h", "90 min". */
export function parseMinutes(text: string): number | undefined {
  const t = text.trim().toLowerCase();
  let m = t.match(/^(\d+):([0-5]?\d)$/);
  if (m) return +m[1] * 60 + +m[2];
  m = t.match(/^(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?\.?\s*(?:(\d+)\s*(?:m(?:in(?:ute)?s?)?)?)?$/);
  if (m) return Math.round(+m[1] * 60) + (m[2] ? +m[2] : 0);
  m = t.match(/^(\d+(?:\.\d+)?)\s*(?:m(?:in(?:ute)?s?)?)?$/);
  return m ? Math.round(+m[1]) : undefined;
}

/** "42 km · 1 h 5 min", with the time only when every leg has one. */
export function routeText(item: MapItem): string {
  const legs = item.legs ?? [];
  if (!legs.length) return '';
  const km = legs.reduce((s, l) => s + (l.km ?? 0), 0);
  const all = legs.every((l) => l.minutes !== undefined);
  return kmText(km) + (all ? ` · ${minutesText(legs.reduce((s, l) => s + l.minutes!, 0))}` : '');
}

/** An item in words, for reading or comparing an older version of its file: one thing to a line. */
export function describeItem(item: MapItem, stop: (s: Stop) => string): string {
  const out = [`# ${item.name}`, ''];
  const line = (what: string, value?: string) => value && out.push(`- **${what}:** ${value}`);
  const at = (p: LngLat) => `${p[1].toFixed(5)}, ${p[0].toFixed(5)}`;
  line('Type', { place: 'Place', area: 'Area', route: 'Route' }[item.type]);
  line('Labels', item.labels.join(', '));
  line('When', whenText(item));
  line('Position', item.at && at(item.at));
  line('Corners', item.box && `${at([item.box[0], item.box[1]])} to ${at([item.box[2], item.box[3]])}`);
  line('Icon', item.type === 'place' ? item.icon : undefined);
  line('Colour', item.color);
  for (const f of item.pictures) line('Picture', basename(f));
  for (const f of item.files) line('File', basename(f));
  if (item.stops?.length) {
    out.push('', '## Stops', '');
    item.stops.forEach((s, i) => {
      const leg = i ? item.legs?.[i - 1] : undefined;
      const way = leg && [leg.mode, leg.km !== undefined && kmText(leg.km), leg.minutes !== undefined && minutesText(leg.minutes)].filter(Boolean).join(', ');
      out.push(`${i + 1}. ${stop(s)}${way ? ` (${way})` : ''}`);
    });
  }
  if (item.notes.trim()) out.push('', '## Notes', '', item.notes.trim());
  return out.join('\n') + '\n';
}

export function whenText(item: Pick<MapItem, 'date' | 'time'>): string {
  if (!item.date) return '';
  const d = new Date(`${item.date}T${item.time ?? '00:00'}`);
  if (isNaN(+d)) return '';
  return d.toLocaleString('en', { weekday: 'short', month: 'short', day: 'numeric', ...(item.time ? { hour: 'numeric', minute: '2-digit' } : {}) });
}

/** The item in Google Maps (developers.google.com/maps/documentation/urls), or null when it has no position yet. */
export function googleMapsUrl(entries: MapEntry[], item: MapItem): string | null {
  const ll = (p: LngLat) => `${+p[1].toFixed(6)},${+(((((p[0] + 180) % 360) + 360) % 360) - 180).toFixed(6)}`;
  const base = 'https://www.google.com/maps';
  if (item.type === 'place') return item.at ? `${base}/search/?api=1&query=${encodeURIComponent(ll(item.at))}` : null;
  if (item.type === 'area') {
    if (!item.box) return null;
    const [w, s, e, n] = item.box;
    const zoom = Math.max(2, Math.min(17, Math.round(Math.log2(360 / Math.max(0.002, e - w, (n - s) * 1.4)) + 1)));
    return `${base}/@?api=1&map_action=map&center=${encodeURIComponent(ll([(w + e) / 2, (s + n) / 2]))}&zoom=${zoom}`;
  }
  const at = (item.stops ?? []).map((s) => stopAt(entries, s)).filter((p): p is LngLat => !!p);
  if (at.length < 2) return at.length ? `${base}/search/?api=1&query=${encodeURIComponent(ll(at[0]))}` : null;
  const q = new URLSearchParams({ api: '1', origin: ll(at[0]), destination: ll(at[at.length - 1]) });
  // Google takes up to nine stops in between.
  if (at.length > 2) q.set('waypoints', at.slice(1, -1).slice(0, 9).map(ll).join('|'));
  const modes = new Set((item.legs ?? []).map((l) => l.mode));
  if (modes.size === 1) q.set('travelmode', { drive: 'driving', walk: 'walking', flight: 'driving', train: 'transit' }[[...modes][0]]);
  if (modes.has('flight')) q.delete('travelmode');
  return `${base}/dir/?${q}`;
}

/** The heading a line is under and the words on it, as plain text. */
export function around(note: string, lines: string[], line: number): { heading?: string; text?: string } {
  if (!/\.md$/i.test(note)) return {};
  const words = (s: string) =>
    s
      .replace(/!?\[((?:\\.|[^\]\\])*)\]\((?:<[^>]*>|[^)\s]*)(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/^\s*(?:[-*+>]|\d+[.)]|#{1,6})\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/[*_`~|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
  let h = line - 1;
  while (h >= 0 && !/^#{1,6}\s/.test(lines[h])) h--;
  return { heading: h >= 0 && h !== line - 1 ? words(lines[h]) : undefined, text: words(lines[line - 1] ?? '') };
}
