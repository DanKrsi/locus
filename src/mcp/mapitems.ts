// Places, areas and routes for Claude: the same item files the app writes (core/mapitem.ts),
// with positions found by the same OpenStreetMap search.
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { formatReference } from '../core/link';
import { findRoad, mapServices, placeBorder, searchPlaces } from '../core/mapservices';
import {
  MAP_DIR, isMapItem, itemFileName, mapReference, newItem, parseItem, planLegs, routeText, serializeItem, stopName, whenText, googleMapsUrl,
  type LngLat, type MapEntry, type MapItem, type Stop, type TravelMode,
} from '../core/mapitem';
import { newNoteId } from '../core/noteid';
import { git, listFiles, absPath, wsPath, type Workspace } from './workspace';

declare const __LOCUS_VERSION__: string | undefined;
const version = typeof __LOCUS_VERSION__ === 'string' ? __LOCUS_VERSION__ : '0.0.0';

export interface ItemRequest {
  name: string;
  type?: 'place' | 'area' | 'route';
  find?: string;
  lat?: number;
  lon?: number;
  box?: number[];
  icon?: string;
  color?: string;
  labels?: string[];
  date?: string;
  time?: string;
  notes?: string;
  pictures?: string[];
  files?: string[];
  stops?: { item?: string; name?: string; lat?: number; lon?: number }[];
  travel?: { mode: TravelMode; minutes?: number }[];
}

/** Every readable map item of the workspace. */
export async function readMapItems(ws: Workspace): Promise<MapEntry[]> {
  const out: MapEntry[] = [];
  for (const path of (await listFiles(ws)).filter(isMapItem)) {
    try {
      const item = parseItem(await fs.readFile(absPath(ws, path), 'utf8'));
      out.push({ path, id: item.locusId ?? `file:${path}`, item });
    } catch {
      /* damaged: the app names it */
    }
  }
  return out;
}

const point = (a: { lat?: number; lon?: number }, what: string): LngLat | undefined => {
  if (a.lat === undefined && a.lon === undefined) return undefined;
  if (a.lat === undefined || a.lon === undefined || Math.abs(a.lat) > 90 || Math.abs(a.lon) > 180) throw new Error(`${what}: give both lat (-90 to 90) and lon (-180 to 180)`);
  return [a.lon, a.lat];
};

/** Creates items, or changes the ones that already have that name. Nothing is written unless all are right. */
export async function writeMapItems(ws: Workspace, reqs: ItemRequest[]): Promise<string> {
  const entries = await readMapItems(ws);
  const services = mapServices();
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const done: { entry: MapEntry; isNew: boolean; said: string[] }[] = [];
  const taken = new Set((await listFiles(ws)).map((p) => p.toLowerCase()));

  // Routes last: their stops can be places of the same call.
  for (const r of [...reqs].sort((a, b) => +(a.type === 'route') - +(b.type === 'route'))) {
    const fail = (why: string): never => {
      throw new Error(`"${r.name}": ${why}. Nothing was saved.`);
    };
    if (!r.name?.trim()) throw new Error('Every item needs a name. Nothing was saved.');
    const hits = entries.filter((e) => same(e.item.name, r.name) && (!r.type || e.item.type === r.type));
    if (hits.length > 1) fail(`${hits.length} items on the map have this name; rename one in Locus first`);
    const old = hits[0];
    const type = old?.item.type ?? r.type ?? (r.stops ? 'route' : r.box ? 'area' : 'place');
    const said: string[] = [];
    const item: MapItem = old ? structuredClone(old.item) : newItem(type, { name: r.name.trim() });
    for (const k of ['icon', 'color', 'labels', 'date', 'time', 'notes'] as const) if (r[k] !== undefined) (item as Record<string, unknown>)[k] = r[k];
    for (const k of ['pictures', 'files'] as const) {
      if (!r[k]) continue;
      item[k] = r[k]!.map((p) => wsPath(ws, p));
      for (const p of item[k]) if (!(await fs.access(absPath(ws, p)).then(() => true, () => false))) fail(`${p} doesn't exist`);
    }
    if (type !== 'route') {
      const at = point(r, `"${r.name}"`);
      if (type === 'place' && at) item.at = at;
      if (type === 'area' && r.box) {
        const [w, s, e, n] = r.box;
        if (r.box.length !== 4 || !(w < e && s < n) || Math.abs(s) > 90 || Math.abs(n) > 90) fail('box must be [west, south, east, north]');
        item.box = [w, s, e, n];
        delete item.shape;
      }
      const placed = type === 'place' ? at : r.box;
      if (!placed && (r.find || (type === 'place' ? !item.at : !item.box))) {
        const q = r.find ?? r.name;
        const found = await searchPlaces(services, version, q).catch((e: Error) => fail(`couldn't search for it (${e.message}); give its position instead`));
        const best = type === 'area' ? (found!.find((f) => f.border) ?? found!.find((f) => f.box)) : found![0];
        if (!best) fail(`nothing on OpenStreetMap matches "${q}"; try find with other words, or give its position`);
        if (type === 'place') item.at = best!.at;
        else {
          const border = best!.border ? await placeBorder(services, version, best!.border).catch(() => null) : null;
          item.box = border?.box ?? best!.box;
          if (border) item.shape = border.shape;
          else delete item.shape;
          if (!item.box) fail(`"${best!.name}" has no extent on OpenStreetMap; give box`);
        }
        said.push(`found as ${[best!.name, best!.detail, best!.kind].filter(Boolean).join(', ')}`);
      }
    } else if (r.stops || r.travel) {
      const stops: Stop[] = r.stops
        ? r.stops.map((s) => {
            const at = point(s, `"${r.name}", stop "${s.name ?? ''}"`);
            if (at) return { name: s.name, at };
            const want = s.item ?? s.name ?? '';
            const e = entries.find((x) => x.item.type === 'place' && same(x.item.name, want));
            return e ? { item: e.id } : fail(`there is no place called "${want}" on the map; add it in the same call, or give the stop lat and lon`);
          })
        : (item.stops ?? []);
      if (stops.length < 2) fail('a route needs at least two stops');
      if (r.travel && r.travel.length !== stops.length - 1) fail(`${stops.length} stops need ${stops.length - 1} travel entries, one per leg`);
      item.stops = stops;
      const legs = r.travel ? r.travel.map((t, i) => (item.legs?.[i]?.mode === t.mode ? item.legs[i] : { mode: t.mode })) : (item.legs ?? []);
      const plan = planLegs(entries, stops, legs);
      for (const l of plan.lookUp) {
        const road = await findRoad(services, version, l.mode, l.from, l.to).catch(() => undefined);
        const leg = plan.legs[l.index];
        const name = `${stopName(entries, stops[l.index])} to ${stopName(entries, stops[l.index + 1])}`;
        if (road) plan.legs[l.index] = { mode: l.mode, key: l.key, ...road };
        else if (road === null) plan.legs[l.index] = { ...leg, key: l.key, failed: true };
        if (!road) said.push(road === null ? `no road from ${name}, so that leg is a straight line` : `the road from ${name} couldn't be looked up; the app does it when the route is opened there`);
      }
      r.travel?.forEach((t, i) => t.minutes !== undefined && (plan.legs[i] = { ...plan.legs[i], minutes: t.minutes }));
      item.legs = plan.legs;
    }
    let path = old?.path;
    for (let n = 1; !path; n++) {
      const p = `${MAP_DIR}/${itemFileName(item.name)}${n > 1 ? ` ${n}` : ''}.mapitem`;
      if (!taken.has(p.toLowerCase())) path = p;
    }
    taken.add(path.toLowerCase());
    item.locusId ??= newNoteId();
    // Checked as the app will read it: a wrong colour or date must not make an item nobody can open.
    const clean = parseItem(serializeItem(item));
    const entry = { path, id: item.locusId, item: clean };
    if (old) entries[entries.indexOf(old)] = entry;
    else entries.push(entry);
    done.push({ entry, isNew: !old, said });
  }

  for (const { entry } of done) {
    const full = absPath(ws, entry.path);
    await fs.mkdir(dirname(full), { recursive: true });
    await fs.writeFile(full, serializeItem(entry.item), 'utf8');
  }
  const labels = [...new Set(done.flatMap((d) => d.entry.item.labels))];
  return [
    `Saved ${done.length} item${done.length === 1 ? '' : 's'} on the map. Links for notes:`,
    ...done.map(({ entry, isNew, said }) => `- ${formatReference(entry.item.name, mapReference({ path: entry.path, id: entry.id }))}  (${[isNew ? 'new' : 'changed', entry.item.type, position(entry), routeText(entry.item), ...said].filter(Boolean).join('; ')})`),
    ...(labels.length ? ['Links that show everything carrying a label:', ...labels.map((l) => `- ${formatReference(l, mapReference({ labels: [l], mode: 'any' }))}`)] : []),
    ...(done.some((d) => d.said.some((s) => s.startsWith('found as'))) ? ['Check that each "found as" is the place you meant; if not, call again with other words in find, or with lat and lon.'] : []),
  ].join('\n');
}

const position = ({ item }: MapEntry) => (item.at ? `at ${item.at[1].toFixed(5)}, ${item.at[0].toFixed(5)}` : '');

/** An item as text for Claude. */
export function describeItem(entries: MapEntry[], e: MapEntry): string {
  const { item } = e;
  return [
    `Map ${item.type} "${item.name}"${item.labels.length ? `; labels: ${item.labels.join(', ')}` : ''}`,
    [whenText(item), position(e), item.box ? `box ${item.box.join(', ')}` : '', routeText(item)].filter(Boolean).join('; '),
    ...(item.stops ?? []).map((s, i) => `${i + 1}. ${stopName(entries, s)}${item.legs?.[i] ? ` → ${item.legs[i].mode}` : ''}`),
    item.pictures.length ? `Pictures: ${item.pictures.join(', ')}` : '',
    item.files.length ? `Files: ${item.files.join(', ')}` : '',
    googleMapsUrl(entries, item) ?? '',
    item.notes ? `\nNotes:\n${item.notes}` : '',
    `\nLink: ${formatReference(item.name, mapReference({ path: e.path, id: item.locusId }))}`,
  ].filter(Boolean).join('\n');
}
