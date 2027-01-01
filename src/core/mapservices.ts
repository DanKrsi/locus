// The free OpenStreetMap services behind place search, borders and road routes. The app asks
// from its main process and the Claude tools from theirs, never the window: lookups carry
// Locus's name and nothing else about the user, keep to each service's pace, and nothing a note
// shows can reach out to the internet.
import { lngLat, type LngLat, type Shape } from './mapitem';
import type { MapPlace, MapRoad, MapServices } from '../shared/api';

/** Free services run by the OpenStreetMap community. Any can be pointed elsewhere in settings.json ("mapServices"). */
const SERVICES: MapServices = {
  search: 'https://photon.komoot.io/api/',
  border: 'https://nominatim.openstreetmap.org/lookup',
  drive: 'https://routing.openstreetmap.de/routed-car/route/v1/driving/',
  walk: 'https://routing.openstreetmap.de/routed-foot/route/v1/driving/',
};

export function mapServices(custom?: Partial<MapServices>): MapServices {
  let test: Partial<MapServices> = {};
  try {
    test = JSON.parse((typeof process === 'undefined' ? undefined : process.env.LOCUS_MAP_SERVICES) ?? '{}');
  } catch {
    /* ignore */
  }
  return { ...SERVICES, ...custom, ...test };
}

/** When each service may next be asked: they allow about one request a second. */
const nextTurn = new Map<string, number>();

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
let fetcher: Fetch = (url, init) => fetch(url, init);
/** The app asks through Chromium, which knows the computer's proxy. */
export const fetchWith = (f: Fetch) => void (fetcher = f);

async function ask(url: string, version: string): Promise<unknown> {
  const { host, hostname } = new URL(url);
  const now = Date.now();
  const at = Math.max(now, nextTurn.get(host) ?? 0);
  nextTurn.set(host, at + (hostname === '127.0.0.1' ? 0 : 1100));
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
  const res = await fetcher(url, { headers: { 'User-Agent': `Locus/${version} (desktop notes app)`, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok && res.status !== 400) throw new Error(`The service answered ${res.status}`);
  return res.json();
}

interface PhotonFeature {
  properties: Record<string, unknown>;
  geometry?: { coordinates?: unknown };
}

export async function searchPlaces(services: MapServices, version: string, q: string, near?: LngLat): Promise<MapPlace[]> {
  const u = new URL(services.search);
  u.searchParams.set('limit', '8');
  u.searchParams.set('lang', 'en');
  // Roughly where the map is, so nearby places come first.
  if (near) {
    u.searchParams.set('lon', near[0].toFixed(1));
    u.searchParams.set('lat', near[1].toFixed(1));
  }
  u.searchParams.set('q', q);
  const r = (await ask(String(u), version)) as { features?: PhotonFeature[] };
  const out: MapPlace[] = [];
  const seen = new Set<string>();
  for (const f of r.features ?? []) {
    const p = f.properties ?? {};
    const at = lngLat(f.geometry?.coordinates);
    const text = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : '');
    const name = text('name') || [text('housenumber'), text('street')].filter(Boolean).join(' ');
    if (!at || !name) continue;
    const detail = [...new Set([text('street') !== name ? text('street') : '', text('city'), text('state'), text('country')].filter((x) => x && x !== name))].join(', ');
    const key = `${name}|${detail}|${text('osm_value')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const e = p.extent;
    const extent = Array.isArray(e) && e.length === 4 && e.every((x) => typeof x === 'number') ? (e as number[]) : undefined;
    const region = extent && ['city', 'district', 'locality', 'county', 'state', 'country', 'other'].includes(text('type')) && text('osm_type') === 'R';
    out.push({
      name,
      detail,
      kind: text('osm_value').replace(/_/g, ' '),
      at,
      box: extent ? [Math.min(extent[0], extent[2]), Math.min(extent[1], extent[3]), Math.max(extent[0], extent[2]), Math.max(extent[1], extent[3])] : undefined,
      border: region ? `R${p.osm_id}` : undefined,
      city: ['city', 'county', 'state', 'country'].includes(text('type')),
    });
  }
  return out;
}

/** The real border of a region found by search, or null when there is none. */
export async function placeBorder(services: MapServices, version: string, id: string): Promise<{ shape: Shape; box: [number, number, number, number] } | null> {
  if (!/^R\d+$/.test(id)) return null;
  const u = new URL(services.border);
  for (const [k, v] of Object.entries({ osm_ids: id, format: 'geojson', polygon_geojson: '1', polygon_threshold: '0.005' })) u.searchParams.set(k, v);
  const r = (await ask(String(u), version)) as { features?: { bbox?: number[]; geometry?: Shape }[] };
  const g = r.features?.[0]?.geometry;
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return null;
  const round = (c: unknown): unknown => (Array.isArray(c) ? c.map(round) : typeof c === 'number' ? +c.toFixed(4) : c);
  const shape = { type: g.type, coordinates: round(g.coordinates) } as Shape;
  const flat = (shape.coordinates as unknown[]).flat(g.type === 'Polygon' ? 1 : 2) as LngLat[];
  const box: [number, number, number, number] = [180, 90, -180, -90];
  for (const [x, y] of flat) {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  return { shape, box };
}

/** The road between two points, or null when there isn't one. Throws when the service can't be reached. */
export async function findRoad(services: MapServices, version: string, mode: 'drive' | 'walk', from: LngLat, to: LngLat): Promise<MapRoad | null> {
  const lon = (p: LngLat) => `${(((((p[0] + 180) % 360) + 360) % 360) - 180).toFixed(5)},${p[1].toFixed(5)}`;
  const r = (await ask(`${services[mode]}${lon(from)};${lon(to)}?overview=simplified&geometries=geojson`, version)) as {
    code?: string;
    routes?: { distance: number; duration: number; geometry: { coordinates: unknown[] } }[];
    waypoints?: { distance?: number }[];
  };
  const route = r.routes?.[0];
  if (r.code !== 'Ok' || !route) return null;
  // Snapped to a road far away (an island, the sea): that is not a way there.
  if (r.waypoints?.some((w) => (w.distance ?? 0) > 20_000)) return null;
  const line = route.geometry.coordinates.map(lngLat).filter((p): p is LngLat => !!p);
  return line.length < 2 ? null : { line, km: +(route.distance / 1000).toFixed(3), minutes: +(route.duration / 60).toFixed(1) };
}
