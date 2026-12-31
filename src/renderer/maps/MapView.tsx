// The map (docs/spec/ui.md, Maps): the one tab every map link opens in, moving to what the link
// shows. The map itself is drawn by MapLibre from OpenFreeMap's OpenStreetMap tiles.
import type GeoJSON from 'geojson';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { allLabels, googleMapsUrl, itemPoints, matchLabels, routeText, whenText, type LngLat, type MapEntry } from '../../core/mapitem';
import type { MapPlace } from '../../shared/api';
import { api } from '../api';
import { Icon, iconSvg } from '../icons';
import { Badge, CitedIn, Picture, itemIcon } from './parts';
import {
  addLabel, addStop, askLabel, bridge, createItem, editItem, entryOf, frame, hideUnreadable, mapState, mapView, offeredLabels, placeAt, renameItem, setMap, showTarget,
  shown, startItem, targetOf, updateItem, useMap, type Scope,
} from './store';

const STYLE = 'https://tiles.openfreemap.org/styles/liberty';
/** Without a connection: nothing behind the pins, areas and routes. (A map with no style at all can't move.) */
const PLAIN: maplibregl.StyleSpecification = { version: 8, name: 'plain', sources: {}, layers: [{ id: 'plain', type: 'background', paint: { 'background-color': '#eef1ec' } }] };
const still = () => document.documentElement.dataset.motion === 'reduced';
const SCOPES: [Scope, string][] = [['this', 'Only this'], ['note', 'This note'], ['all', 'Workspace']];

type Card = { id: string; at?: LngLat } | null;

export default function MapView({ visible }: { visible: boolean }) {
  const s = useMap();
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  /** Whether the map has something to draw on: its style, or the plain one. */
  const styled = useRef(false);
  const [failed, setFailed] = useState<'map' | 'parts' | null>(null);
  const [card, setCard] = useState<Card>(null);
  const [menu, setMenu] = useState<LngLat | null>(null);
  const [viewOpen, setViewOpen] = useState(false);
  /** A picture of the card's item, made as big as the map. */
  const [big, setBig] = useState<string | null>(null);
  useEffect(() => setBig(null), [card?.id]);
  const popups = useRef({ menu, viewOpen, big });
  popups.current = { menu, viewOpen, big };
  const cardRef = useRef(setCard);
  cardRef.current = setCard;

  // ---------- The map ----------

  useEffect(() => {
    const map = new maplibregl.Map({ container: host.current!, style: STYLE, center: [10, 28], zoom: 1.4, attributionControl: { compact: false }, maxPitch: 0, dragRotate: false });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
    map.boxZoom.disable();
    map.touchZoomRotate.disableRotation();
    map.on('style.load', () => {
      styled.current = true;
      addLayers(map);
      if (map.getStyle().name !== PLAIN.name) setFailed(null);
      setReady(true);
    });
    map.on('error', () => {
      const had = styled.current;
      setFailed((was) => (was === 'map' ? was : had ? 'parts' : 'map'));
      if (!had) map.setStyle(PLAIN, { diff: false });
    });
    const cursor = () => (mapState().placing ? 'crosshair' : '');
    for (const l of ['l-hit', 'a-line']) {
      map.on('mouseenter', l, () => (map.getCanvas().style.cursor = mapState().placing ? 'crosshair' : 'pointer'));
      map.on('mouseleave', l, () => (map.getCanvas().style.cursor = cursor()));
    }
    map.on('click', (e) => {
      const at: LngLat = [+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)];
      setMenu(null);
      const p = mapState().placing;
      if (p?.kind === 'stop') return void addStop(p.id, { at });
      if (p) return placeAt(p.id, at);
      const hits = map.getLayer('l-hit') ? map.queryRenderedFeatures(e.point, { layers: ['l-hit', 'a-line', 'a-fill'] }) : [];
      const hit = hits.find((h) => h.layer.id !== 'a-fill') ?? hits.find((h) => h.properties.o === 1);
      cardRef.current(hit ? { id: String(hit.properties.id), at } : null);
    });
    map.on('contextmenu', (e) => {
      if (bridge.reading) return;
      cardRef.current(null);
      setMenu([+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)]);
    });
    mapView.current = {
      box: () => {
        const b = map.getBounds();
        const w = (b.getEast() - b.getWest()) * 0.1;
        const h = (b.getNorth() - b.getSouth()) * 0.1;
        return [b.getWest() + w, b.getSouth() + h, b.getEast() - w, b.getNorth() - h].map((v) => +v.toFixed(5)) as [number, number, number, number];
      },
      center: () => map.getCenter().toArray() as LngLat,
    };
    (host.current as unknown as { map: maplibregl.Map }).map = map;
    return () => {
      mapView.current = null;
      mapRef.current = null;
      map.remove();
    };
  }, []);

  /** The item whose card is open shows in full, whatever stands out around it. */
  const open = card?.id;
  const show = useMemo(() => {
    if (s.hidden) return { main: new Set<string>(), all: new Set<string>() };
    const { main, all } = shown(s);
    return open && main.size && all.has(open) ? { main: new Set([...main, open]), all } : { main, all };
  }, [s, open]);

  // ---------- Items ----------

  const markers = useRef(new Map<string, { marker: maplibregl.Marker; look: string }>());
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const plain = !show.main.size;
    for (const [id, m] of markers.current) {
      const e = entryOf(id);
      if (!e?.item.at || !show.all.has(id)) {
        m.marker.remove();
        markers.current.delete(id);
      }
    }
    for (const e of s.entries) {
      if (!e.item.at || !show.all.has(e.id)) continue;
      const full = plain || show.main.has(e.id);
      const look = JSON.stringify([e.item.name, e.item.icon, e.item.color, full, s.selected.includes(e.id)]);
      let m = markers.current.get(e.id);
      if (!m) {
        const el = document.createElement('div');
        el.tabIndex = 0;
        el.setAttribute('role', 'button');
        const act = (ev: MouseEvent | KeyboardEvent) => {
          ev.stopPropagation();
          setMenu(null);
          const now = mapState();
          const mine = entryOf(e.id);
          if (!mine) return;
          if (now.placing?.kind === 'stop') return void addStop(now.placing.id, { entry: mine });
          if (!bridge.reading && (ev.ctrlKey || ev.shiftKey || ev.metaKey)) {
            cardRef.current(null);
            return setMap({ selected: now.selected.includes(e.id) ? now.selected.filter((x) => x !== e.id) : [...now.selected, e.id] });
          }
          cardRef.current({ id: e.id });
        };
        el.addEventListener('click', act);
        el.addEventListener('keydown', (ev) => ev.key === 'Enter' && act(ev));
        m = { marker: new maplibregl.Marker({ element: el, anchor: 'bottom', offset: [0, -4] }).setLngLat(e.item.at).addTo(map), look: '' };
        markers.current.set(e.id, m);
      }
      m.marker.setLngLat(e.item.at);
      if (m.look === look) continue;
      m.look = look;
      const el = m.marker.getElement();
      el.setAttribute('aria-label', e.item.name);
      el.classList.add('map-pin');
      el.classList.toggle('faint', !full);
      el.classList.toggle('picked', s.selected.includes(e.id));
      el.style.zIndex = full ? '2' : '1';
      const drop = document.createElement('div');
      drop.className = 'drop';
      drop.style.background = e.item.color;
      drop.innerHTML = iconSvg(itemIcon(e.item));
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = e.item.name;
      el.replaceChildren(drop, name);
    }
    if (!ready) return;
    const areas: GeoJSON.Feature[] = [];
    const lines: GeoJSON.Feature[] = [];
    for (const { id, item } of s.entries) {
      if (!show.all.has(id)) continue;
      const base = { id, c: item.color, o: plain || show.main.has(id) ? 1 : 0.4 };
      if (item.box) {
        const [w, so, e, n] = item.box;
        const geometry = (item.shape as GeoJSON.Polygon) ?? { type: 'Polygon', coordinates: [[[w, so], [e, so], [e, n], [w, n], [w, so]]] };
        areas.push({ type: 'Feature', properties: base, geometry });
      }
      for (const l of item.legs ?? []) if (l.line?.length) lines.push({ type: 'Feature', properties: { ...base, m: l.mode }, geometry: { type: 'LineString', coordinates: l.line } });
      for (const st of item.stops ?? []) if (!st.item && st.at) lines.push({ type: 'Feature', properties: base, geometry: { type: 'Point', coordinates: st.at } });
    }
    (map.getSource('areas') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection', features: areas });
    (map.getSource('legs') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection', features: lines });
  }, [s.entries, show, s.selected, ready]);

  useEffect(() => {
    const c = mapRef.current?.getCanvas();
    if (c) c.style.cursor = s.placing ? 'crosshair' : '';
    if (s.placing) {
      setCard(null);
      if (mapState().hidden) setMap({ hidden: false });
    }
  }, [s.placing]);

  // ---------- Moving there ----------

  const applied = useRef(-1);
  const opened = useRef(false);
  useEffect(() => {
    const map = mapRef.current;
    // Behind another tab the map has no size: the move waits until it shows.
    if (!map || !visible || !s.loaded) return;
    map.resize();
    const v = s.view;
    const first = !opened.current;
    opened.current = true;
    if (!v || v.n === applied.current) {
      if (first) go(map, s.entries.filter((e) => shown(mapState()).all.has(e.id)), s.entries, true);
      return;
    }
    applied.current = v.n;
    const card = v.card && entryOf(v.card) ? v.card : null;
    setCard(card ? { id: card } : null);
    setMenu(null);
    if (v.box) return void fitBox(map, v.box, false);
    if (v.at) return void map.flyTo({ center: v.at, zoom: Math.max(map.getZoom(), 13), duration: still() ? 0 : 1900 });
    go(map, (v.ids ?? []).map(entryOf).filter((e): e is MapEntry => !!e), s.entries, false);
  }, [s.view, visible, s.loaded]);

  // ---------- Keys ----------

  useEffect(() => {
    if (!visible) return;
    // Something in front of the map takes Escape for itself, and may be gone by the time it gets here.
    let taken = false;
    const before = (e: KeyboardEvent) => {
      if (e.key === 'Escape') taken = !!document.querySelector('.backdrop, .context-menu, .tour-bar');
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || taken || e.defaultPrevented || mapState().asking) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('.claude-panel')) return;
      const { menu, viewOpen, big } = popups.current;
      if (big) return setBig(null);
      setMenu(null);
      setViewOpen(false);
      if (mapState().placing) return setMap({ placing: null });
      if (menu || viewOpen) return;
      setCard(null);
      // In a box being typed in, Escape is about that box. The note is not one: a link there was just clicked.
      if (t?.closest('input, textarea, select')) return;
      setMap({ target: null, labels: [], selected: [], cleared: true });
    };
    window.addEventListener('keydown', before, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', before, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [visible]);

  const entry = card ? entryOf(card.id) : undefined;
  const offered = offeredLabels(s);
  const chosen = !!s.target || (s.editorOpen && !!s.editing && !s.cleared);
  const [moreLabels, setMoreLabels] = useState(false);
  useEffect(() => setMoreLabels(false), [viewOpen, s.scope, s.note]);
  const picked = s.selected.map(entryOf).filter((e): e is MapEntry => !!e);
  const withLabels = s.entries.filter((e) => s.labels.length && matchLabels(e.item, s.labels, s.mode));

  const citeThis = () => {
    if (withLabels.length) return bridge.cite({ labels: s.labels, mode: s.mode });
    if (entry) return bridge.cite(targetOf(entry));
    if (s.target) return bridge.cite(s.target);
    bridge.toast('Click a pin, or choose labels under the button on the map, to pick what to cite');
  };

  const setView = (patch: Partial<typeof s>) => {
    setMap({ ...patch, cleared: false, hidden: false });
    const now = mapState();
    const { all, main } = shown(now);
    const ids = now.labels.length ? now.entries.filter((e) => all.has(e.id) && matchLabels(e.item, now.labels, now.mode)).map((e) => e.id) : now.scope === 'this' && main.size ? [...main] : [...all];
    frame({ ids });
  };

  return (
    <>
      <div className="toolbar map-bar">
        <SearchBox map={mapRef} />
        {!bridge.reading && <button className="cite" title="Put a link to what is shown into your note" onClick={citeThis}><Icon name="quote" /> Cite this</button>}
      </div>
      {s.placing && (
        <div className="map-hint">
          <Icon name="pin" />
          <span>
            {s.placing.kind === 'stop'
              ? `Adding stops to ${entryOf(s.placing.id)?.item.name ?? 'the route'}: click pins, anywhere on the map, or a search result.`
              : `Click where ${entryOf(s.placing.id)?.item.name ?? 'it'} goes, or search for it above.`}
          </span>
          <button className="outline" onClick={() => setMap({ placing: null })}>{s.placing.kind === 'stop' ? 'Done' : 'Cancel'}</button>
        </div>
      )}
      {failed && (
        <div className="notice map-failed">
          <div className="notice-body">
            <div>{failed === 'map' ? "The map couldn't be loaded." : "Some of the map couldn't be loaded."}</div>
            <div className="notice-help">
              Its streets and names come from the internet (OpenFreeMap), so it needs a connection. {bridge.reading ? 'The places, areas and routes are in this folder, so they still work.' : 'Your places, areas and routes are files in this workspace and nothing is lost.'}
            </div>
          </div>
          <button
            className="outline"
            onClick={() => {
              setFailed(null);
              setReady(false);
              styled.current = false;
              mapRef.current?.setStyle(STYLE, { diff: false });
            }}
          >
            Try again
          </button>
        </div>
      )}
      {s.error && (
        <div className="notice danger map-failed">
          <div className="notice-body"><div>{s.error}</div><div className="notice-help">What you typed is kept here, and Locus keeps trying.</div></div>
          <button className="outline" onClick={() => setMap({ error: null })}>Close</button>
        </div>
      )}
      {s.unreadable.length > 0 && (
        <div className="notice map-failed">
          <div className="notice-body">
            <div>{s.unreadable.length === 1 ? `${s.unreadable[0].slice(1)} isn't shown` : `${s.unreadable.length} map items aren't shown`}: {s.unreadable.length === 1 ? 'its file' : 'their files'} couldn't be read.</div>
            <div className="notice-help">
              {s.unreadable.length > 1 && `${s.unreadable.map((p) => p.slice(1)).join(', ')}. `}
              The text was damaged or half-written by another program. The file's earlier versions are in its history.
            </div>
          </div>
          <button className="outline" onClick={hideUnreadable}>Close</button>
        </div>
      )}
      <div className="map-wrap">
        <div ref={host} className="map-host" />
        <div className="map-corner">
          <div className="map-corner-buttons">
            <button
              className={'outline' + (s.hidden ? ' on' : '')}
              aria-pressed={s.hidden}
              aria-label={s.hidden ? 'Show the pins, areas and routes' : 'Hide the pins, areas and routes'}
              title={s.hidden ? 'Show the pins, areas and routes again' : 'Hide the pins, areas and routes, to see the bare map'}
              onClick={() => {
                setCard(null);
                setMap({ hidden: !s.hidden });
              }}
            >
              <Icon name={s.hidden ? 'eyeOff' : 'eye'} />{s.hidden && ' Hidden'}
            </button>
            <button className="outline map-view-button" aria-expanded={viewOpen} title="Choose what the map shows" onClick={() => setViewOpen(!viewOpen)}>
              <Icon name="layers" /> {viewName(s.scope, chosen || s.labels.length > 0)}
              {s.labels.length > 0 && ` · ${s.labels.length} label${s.labels.length > 1 ? 's' : ''}`}
            </button>
          </div>
          {viewOpen && (
            <div className="popover map-view-menu">
              <div className="lab">Show</div>
              <div className="seg">
                {SCOPES.map(([k, t]) => (
                  <button key={k} className={s.scope === k ? 'on' : ''} aria-pressed={s.scope === k} onClick={() => setView({ scope: k })}>{bridge.reading && k === 'all' ? 'Everything' : t}</button>
                ))}
              </div>
              <div className="muted small">
                {s.scope === 'this' ? (chosen ? 'What the link you followed points at.' : s.labels.length ? 'What has the labels chosen below.' : 'Nothing is picked, so everything shows.') : s.scope === 'note' ? 'Also everything the note on the left cites, fainter.' : `Also everything ${bridge.reading ? 'else on this map' : 'in the workspace'}, fainter.`}
              </div>
              <div className="lab">{offered.more.length > 0 ? 'Labels in this note' : 'Labels'}</div>
              <div className="chips">
                {[...offered.labels, ...(moreLabels ? offered.more : [])].map((l) => (
                  <button key={l} className={'chip' + (s.labels.includes(l) ? ' on' : '')} aria-pressed={s.labels.includes(l)} onClick={() => setView({ labels: s.labels.includes(l) ? s.labels.filter((x) => x !== l) : [...s.labels, l], target: null })}>{l}</button>
                ))}
                {!offered.labels.length && <span className="muted small">{allLabels(s.entries).length ? `Nothing this note cites has a label. ${bridge.reading ? 'Everything' : 'Workspace'} shows them all.` : bridge.reading ? 'Nothing here has a label.' : 'No labels yet. Add them to an item under Edit.'}</span>}
              </div>
              {offered.more.length > 0 && (
                <button className="small" style={{ justifySelf: 'start' }} aria-expanded={moreLabels} title={s.scope === 'this' ? `Labels from the rest of the ${bridge.reading ? 'map' : 'workspace'}` : "Labels this note doesn't link to, on places it does"} onClick={() => setMoreLabels(!moreLabels)}>
                  {moreLabels ? 'Show only this note’s labels' : `${offered.more.length} more ${s.scope === 'this' ? (bridge.reading ? 'on the map' : 'in the workspace') : 'on these places'}`}
                </button>
              )}
              {s.labels.length > 1 && (
                <div className="seg">
                  <button className={s.mode === 'any' ? 'on' : ''} aria-pressed={s.mode === 'any'} onClick={() => setView({ mode: 'any' })}>Any of these</button>
                  <button className={s.mode === 'all' ? 'on' : ''} aria-pressed={s.mode === 'all'} onClick={() => setView({ mode: 'all' })}>All of these</button>
                </div>
              )}
              {s.labels.length > 0 && (
                <div className="row-buttons">
                  {!bridge.reading && <button className="cite" disabled={!withLabels.length} onClick={() => bridge.cite({ labels: s.labels, mode: s.mode })}>
                    <Icon name="quote" /> {withLabels.length === 1 ? 'Cite this 1 item' : `Cite these ${withLabels.length} items`}
                  </button>}
                  <button onClick={() => setView({ labels: [] })}>Clear</button>
                </div>
              )}
            </div>
          )}
        </div>
        {picked.length > 0 && (
          <div className="map-picked">
            <b>{picked.length} selected</b>
            <button
              className="cite"
              onClick={async () => {
                if (picked.length === 1) {
                  setMap({ selected: [] });
                  return bridge.cite(targetOf(picked[0]));
                }
                const l = await askLabel('Cite together', 'These items get a shared label, and the citation shows everything with it. Give the label to more places later and they join in.', '', 'Cite');
                if (!l) return;
                addLabel(picked.map((e) => e.id), l);
                setMap({ selected: [] });
                bridge.cite({ labels: [l], mode: 'any' });
              }}
            >
              <Icon name="quote" /> {picked.length > 1 ? 'Cite together' : 'Cite'}
            </button>
            <button
              className="outline"
              onClick={async () => {
                const l = await askLabel('Add a label', 'It is added to everything selected.', '', 'Add');
                if (!l) return;
                addLabel(picked.map((e) => e.id), l);
                setMap({ selected: [] });
                bridge.toast(`Labelled “${l}”`);
              }}
            >
              <Icon name="tag" /> Add label
            </button>
            <button onClick={() => setMap({ selected: [] })}>Clear</button>
          </div>
        )}
        {entry && <Popup key={entry.id} resizable map={mapRef} at={card!.at ?? anchor(s.entries, entry)} lift={entry.item.type === 'place' && !card!.at} onClose={() => setCard(null)}>{(sized) => <ItemCard entry={entry} sized={sized} onPicture={setBig} onClose={() => setCard(null)} />}</Popup>}
        {entry && big && <BigPicture paths={entry.item.pictures} path={big} onPath={setBig} onClose={() => setBig(null)} />}
        {menu && (
          <Popup map={mapRef} at={menu} onClose={() => setMenu(null)}>
            <button className="menu-item" onClick={() => { setMenu(null); void startItem('place', { at: menu }); }}><Icon name="pin" /> Add a place here</button>
          </Popup>
        )}
      </div>
    </>
  );
}

const viewName = (scope: Scope, chosen: boolean) => (scope === 'this' ? (chosen ? 'Only this' : 'Everything') : scope === 'note' ? 'This note' : bridge.reading ? 'Everything' : 'Whole workspace');

const anchor = (entries: MapEntry[], e: MapEntry): LngLat => {
  if (e.item.at) return e.item.at;
  if (e.item.box) return [(e.item.box[0] + e.item.box[2]) / 2, (e.item.box[1] + e.item.box[3]) / 2];
  const line = e.item.legs?.[Math.floor((e.item.legs.length - 1) / 2)]?.line;
  return line?.[Math.floor(line.length / 2)] ?? itemPoints(entries, e.item)[0] ?? [0, 0];
};

function addLayers(map: maplibregl.Map) {
  const empty = (): maplibregl.GeoJSONSourceSpecification => ({ type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('areas', empty());
  map.addSource('legs', empty());
  const round = { 'line-cap': 'round', 'line-join': 'round' } as const;
  map.addLayer({ id: 'a-fill', type: 'fill', source: 'areas', paint: { 'fill-color': ['get', 'c'], 'fill-opacity': ['*', ['get', 'o'], 0.13] } });
  map.addLayer({ id: 'a-line', type: 'line', source: 'areas', paint: { 'line-color': ['get', 'c'], 'line-width': 2, 'line-opacity': ['get', 'o'] } });
  map.addLayer({ id: 'l-case', type: 'line', source: 'legs', filter: ['==', ['get', 'm'], 'drive'], layout: round, paint: { 'line-color': '#fff', 'line-width': 8, 'line-opacity': ['get', 'o'] } });
  const line = (id: string, mode: string, width: number, dash?: number[]) =>
    map.addLayer({ id, type: 'line', source: 'legs', filter: ['==', ['get', 'm'], mode], layout: round, paint: { 'line-color': ['get', 'c'], 'line-opacity': ['get', 'o'], 'line-width': width, ...(dash ? { 'line-dasharray': dash } : {}) } });
  line('l-drive', 'drive', 5);
  line('l-walk', 'walk', 5, [0.1, 1.8]);
  line('l-fly', 'flight', 3, [2, 2]);
  line('l-train', 'train', 3);
  // Which way it goes. A leg too short for the spacing gets one in its middle.
  if (!map.hasImage('locus-arrow')) map.addImage('locus-arrow', arrowHead(), { sdf: true });
  map.addLayer({
    id: 'l-arrow', type: 'symbol', source: 'legs', filter: ['has', 'm'],
    layout: { 'symbol-placement': 'line', 'symbol-spacing': 90, 'icon-image': 'locus-arrow', 'icon-size': 0.5, 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-padding': 0 },
    paint: { 'icon-color': ['get', 'c'], 'icon-halo-color': '#fff', 'icon-halo-width': 1.5, 'icon-opacity': ['get', 'o'] },
  });
  map.addLayer({
    id: 'l-pt', type: 'circle', source: 'legs', filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 7, 'circle-color': '#fff', 'circle-stroke-color': ['get', 'c'], 'circle-stroke-width': 4, 'circle-opacity': ['get', 'o'], 'circle-stroke-opacity': ['get', 'o'] },
  });
  // Lines are thin: this one is easy to click.
  map.addLayer({ id: 'l-hit', type: 'line', source: 'legs', paint: { 'line-width': 18, 'line-opacity': 0 } });
}

/**
 * An arrowhead pointing right, along its line. Each pixel holds its distance to the edge (MapLibre's
 * own scale: 0.75 on the edge, 1/8 less per pixel outside), so it takes any colour and an outline.
 */
function arrowHead(): { width: number; height: number; data: Uint8ClampedArray } {
  const n = 40;
  const corners = [[32, 20], [10, 31], [10, 9]];
  const data = new Uint8ClampedArray(n * n * 4);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      let inside = true;
      let near = Infinity;
      corners.forEach(([ax, ay], i) => {
        const [bx, by] = corners[(i + 1) % 3];
        const [ex, ey, px, py] = [bx - ax, by - ay, x + 0.5 - ax, y + 0.5 - ay];
        if (ex * py - ey * px < 0) inside = false;
        const t = Math.max(0, Math.min(1, (px * ex + py * ey) / (ex * ex + ey * ey)));
        near = Math.min(near, Math.hypot(px - t * ex, py - t * ey));
      });
      data[(y * n + x) * 4 + 3] = 255 * (0.75 - (inside ? -near : near) / 8);
    }
  return { width: n, height: n, data };
}

function fitBox(map: maplibregl.Map, b: [number, number, number, number], jump: boolean) {
  const { clientWidth: w, clientHeight: h } = map.getContainer();
  // Room for the pins and the corner button, but never more than a small pane has.
  const side = Math.min(70, w * 0.15);
  map.fitBounds(b, { padding: { top: Math.min(90, h * 0.2), bottom: Math.min(60, h * 0.15), left: side, right: side }, maxZoom: 15.5, duration: jump || still() ? 0 : 1900 });
}

/** Flies to items: close in on one place, around all of several. */
function go(map: maplibregl.Map, list: MapEntry[], entries: MapEntry[], jump: boolean) {
  const points = list.flatMap((e) => itemPoints(entries, e.item));
  if (!points.length) return;
  if (points.length === 1) {
    const zoom = list.length === 1 && list[0].item.icon === 'city' ? 11 : 15;
    map.flyTo({ center: points[0], zoom, duration: jump || still() ? 0 : 1900 });
    return;
  }
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  fitBox(map, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], jump);
}

/** A MapLibre popup holding React content. */
function Popup({ map, at, lift, resizable, onClose, children }: {
  map: React.RefObject<maplibregl.Map | null>;
  at: LngLat;
  lift?: boolean;
  resizable?: boolean;
  onClose(): void;
  children: React.ReactNode | ((sized: boolean) => React.ReactNode);
}) {
  const [el] = useState(() => document.createElement('div'));
  const popup = useRef<maplibregl.Popup | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  /** The size it was dragged to. Kept only while it is open: the next one opens small again. */
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  /**
   * Drags one edge or corner. The popup hangs on its pin, so the map is moved along underneath to
   * keep the opposite edges where they are and the dragged ones under the mouse.
   */
  const resize = (edges: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    const m = map.current;
    const p = popup.current;
    const b = box.current;
    if (e.button !== 0 || !m || !p || !b) return;
    e.preventDefault();
    e.stopPropagation();
    m.stop();
    const from = b.getBoundingClientRect();
    const pane = m.getContainer().getBoundingClientRect();
    // It stays on the side of the pin it opened on.
    const side = [...p.getElement().classList].find((c) => c.startsWith('maplibregl-popup-anchor-'))?.slice(24) as maplibregl.PositionAnchor | undefined;
    if (side) p.options.anchor = side;
    const grip = e.currentTarget;
    grip.setPointerCapture(e.pointerId);
    dragging.current = true;
    const [x0, y0] = [e.clientX, e.clientY];
    const foot = side?.startsWith('bottom') ? 95 : 10; // room for the pin and its name below it, above the map's credits
    const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(Math.max(min, max), v));
    const move = (ev: PointerEvent) => {
      const [dx, dy] = [ev.clientX - x0, ev.clientY - y0];
      const w = edges.includes('e') ? clamp(from.width + dx, 240, pane.right - 10 - from.left) : edges.includes('w') ? clamp(from.width - dx, 240, from.right - pane.left - 10) : from.width;
      const h = edges.includes('s') ? clamp(from.height + dy, 140, pane.bottom - foot - from.top) : edges.includes('n') ? clamp(from.height - dy, 140, from.bottom - pane.top - 10) : from.height;
      flushSync(() => setSize({ w, h }));
      p.setLngLat(p.getLngLat());
      const now = b.getBoundingClientRect();
      const by: [number, number] = [edges.includes('w') ? now.right - from.right : now.left - from.left, edges.includes('n') ? now.bottom - from.bottom : now.top - from.top];
      if (Math.abs(by[0]) >= 1 || Math.abs(by[1]) >= 1) m.panBy(by, { duration: 0 });
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('lostpointercapture', up);
      dragging.current = false;
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', up);
  };
  useEffect(() => {
    if (!map.current) return;
    const p = new maplibregl.Popup({ maxWidth: 'none', closeOnClick: false, closeButton: false, offset: lift ? { bottom: [0, -40], top: [0, 6], left: [18, -20], right: [-18, -20], 'top-left': [0, 6], 'top-right': [0, 6], 'bottom-left': [0, -40], 'bottom-right': [0, -40], center: [0, 0] } : 6 });
    p.setLngLat(at).setDOMContent(el).addTo(map.current);
    popup.current = p;
    return () => {
      popup.current = null;
      p.remove();
    };
  }, []);
  useEffect(() => {
    popup.current?.setLngLat(at);
  }, [at[0], at[1]]);
  // The card's size is known once it is drawn: place it again so it opens where there is room.
  useEffect(() => {
    const m = map.current;
    // The map moves a little when the card would run over its edge.
    const fit = () => {
      if (!popup.current || !m || dragging.current) return;
      popup.current.setLngLat(popup.current.getLngLat());
      if (m.isMoving()) return;
      const c = el.getBoundingClientRect();
      const v = m.getContainer().getBoundingClientRect();
      if (!c.height || !v.height) return;
      const by = (from: number, to: number, min: number, max: number) => (from < min + 10 ? from - min - 10 : to > max - 10 ? Math.min(to - max + 10, from - min - 10) : 0);
      const dx = by(c.left, c.right, v.left, v.right);
      const dy = by(c.top, c.bottom, v.top, v.bottom);
      if (dx || dy) m.panBy([dx, dy], { duration: 250 });
    };
    const o = new ResizeObserver(() => (m?.isMoving() ? void m.once('moveend', fit) : fit()));
    o.observe(el);
    return () => {
      o.disconnect();
      m?.off('moveend', fit);
    };
  }, []);
  const content = typeof children === 'function' ? children(!!size) : children;
  if (!resizable) return createPortal(content, el);
  return createPortal(
    <div ref={box} className={'map-popup-box' + (size ? ' sized' : '')} style={size ? { width: size.w, height: size.h } : undefined}>
      {content}
      {['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'].map((edges) => (
        <div key={edges} className={`map-grip ${edges}`} title={edges === 'se' ? 'Drag to resize' : undefined} onPointerDown={resize(edges)} />
      ))}
    </div>,
    el,
  );
}

function ItemCard({ entry, sized, onPicture, onClose }: { entry: MapEntry; sized: boolean; onPicture(path: string): void; onClose(): void }) {
  const s = useMap();
  const { item } = entry;
  const url = googleMapsUrl(s.entries, item);
  const facts = [whenText(item), item.type === 'route' ? routeText(item) : ''].filter(Boolean).join(' · ');
  // Made bigger, it has room for all of them.
  const words = plainNotes(item.notes, sized ? Infinity : 320);
  return (
    <div className="map-card" role="dialog" aria-label={item.name}>
      <button className="icon close" title="Close" aria-label="Close" onClick={onClose}><Icon name="x" size={14} /></button>
      <h3>{item.name}</h3>
      {facts && <div className="muted small">{facts}</div>}
      {item.pictures.length > 0 && <div className="map-card-pics">{item.pictures.slice(0, sized ? undefined : 6).map((p) => <button key={p} title="Click to enlarge" aria-label={`Enlarge ${p.split('/').pop()}`} onClick={() => onPicture(p)}><Picture path={p} /></button>)}</div>}
      {bridge.reading ? bridge.reading.notes[entry.path] && <div className="map-words" dangerouslySetInnerHTML={{ __html: bridge.reading.notes[entry.path] }} /> : words && <p>{words}</p>}
      {item.labels.length > 0 && (
        <div className="chips">
          {item.labels.map((l) => (
            <button key={l} className="chip" title={`Show everything labelled ${l}`} onClick={() => showTarget({ labels: [l], mode: 'any' })}>{l}</button>
          ))}
        </div>
      )}
      {item.files.length > 0 && (
        <div className="map-files">{item.files.map((f) => <button key={f} title={f} onClick={() => bridge.openFile(f)}><Icon name="file" size={14} /> {f.split('/').pop()}</button>)}</div>
      )}
      <div className="lab">Cited in</div>
      <CitedIn state={s} entry={entry} />
      <div className="row-buttons">
        {!bridge.reading && <button className="cite" onClick={() => bridge.cite(targetOf(entry))}><Icon name="quote" size={14} /> Cite in note</button>}
        {!bridge.reading && <button className="outline" onClick={() => editItem(entry.id)}><Icon name="edit" size={14} /> Edit</button>}
        {url && <button className="outline" title="Open it in Google Maps, in your browser" onClick={() => window.open(url, '_blank')}><Icon name="external" size={14} /> Google Maps</button>}
      </div>
    </div>
  );
}

/** One of an item's pictures over the whole map, with a way through the others. */
function BigPicture({ paths, path, onPath, onClose }: { paths: string[]; path: string; onPath(path: string): void; onClose(): void }) {
  const at = paths.indexOf(path);
  const go = (by: number) => onPath(paths[(at + by + paths.length) % paths.length] ?? path);
  const many = paths.length > 1;
  return (
    <div
      className="map-big"
      onKeyDown={(e) => {
        if (!many || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
        e.preventDefault();
        e.stopPropagation();
        go(e.key === 'ArrowRight' ? 1 : -1);
      }}
    >
      <button className="map-big-picture" title="Click to go back to the map" aria-label="Close the picture" autoFocus onClick={onClose}><Picture path={path} /></button>
      {many && (
        <>
          <button className="turn left" title="Previous picture (left arrow key)" aria-label="Previous picture" onClick={() => go(-1)}><Icon name="chevLeft" size={26} /></button>
          <button className="turn right" title="Next picture (right arrow key)" aria-label="Next picture" onClick={() => go(1)}><Icon name="chevRight" size={26} /></button>
          <div className="count" aria-live="polite">{at + 1} of {paths.length}</div>
        </>
      )}
    </div>
  );
}

/** The start of an item's notes as plain words. */
export function plainNotes(md: string, most = 320): string {
  const t = md
    .replace(/!\[[^\]]*\]\((?:<[^>]*>|[^)]*)\)/g, '')
    .replace(/\[((?:\\.|[^\]\\])*)\]\((?:<[^>]*>|[^)\s]*)(?:\s+"[^"]*")?\)/g, '$1')
    .replace(/^\s*(?:#{1,6}|>)\s+/gm, '')
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, '• ')
    .replace(/(\*\*|__|~~|`|\*)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length > most ? t.slice(0, most).replace(/\s+\S*$/, '') + '…' : t;
}

// ---------- Search ----------

function SearchBox({ map }: { map: React.RefObject<maplibregl.Map | null> }) {
  const s = useMap();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ mine: MapEntry[]; web: MapPlace[] | null; failed?: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const turn = useRef(0);
  useEffect(() => {
    if (!found) return;
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setFound(null);
    window.addEventListener('mousedown', down, true);
    return () => window.removeEventListener('mousedown', down, true);
  }, [found]);

  const search = async () => {
    const text = q.trim();
    if (!text) return;
    const mine = s.entries.filter((e) => e.item.name.toLowerCase().includes(text.toLowerCase())).slice(0, bridge.reading ? 50 : 6);
    const n = ++turn.current;
    // In an exported folder, the search is for what is on its map.
    if (bridge.reading) return setFound({ mine, web: [] });
    setFound({ mine, web: null });
    const near = map.current && map.current.getZoom() > 4 ? (map.current.getCenter().toArray() as LngLat) : undefined;
    const web = await api.mapSearch(text, near).catch(() => null);
    if (n === turn.current) setFound({ mine, web: web ?? [], failed: !web });
  };

  const area = s.editorOpen && s.editing ? entryOf(s.editing) : undefined;
  const forArea = area?.item.type === 'area' && !s.placing ? area : undefined;

  const useBorder = async (p: MapPlace, into?: MapEntry) => {
    const real = p.border ? await api.mapBorder(p.border).catch(() => null) : null;
    const box = real?.box ?? p.box;
    if (!box) return bridge.toast(`No border was found for ${p.name}`);
    const patch = { box, shape: real?.shape };
    if (into) {
      updateItem(into.id, { box, shape: real?.shape ?? null });
      if (/^New area\b/.test(into.item.name)) void renameItem(into.id, p.name, into.item.name);
      frame({ ids: [into.id] });
    } else await startItem('area', { name: p.name, ...patch });
    if (!real) bridge.toast(`${p.name} has no border on OpenStreetMap that could be used, so a rectangle stands for it`);
  };

  const choose = async (p: MapPlace) => {
    setFound(null);
    setQ('');
    const placing = mapState().placing;
    const icon = p.city ? 'city' : 'pin';
    if (placing?.kind === 'stop') {
      const e = await createItem('place', { name: p.name, at: p.at, icon });
      if (!e) return bridge.toast("The place couldn't be saved");
      await addStop(placing.id, { entry: e });
      return frame({ at: p.at });
    }
    if (placing) {
      const e = entryOf(placing.id);
      placeAt(placing.id, p.at, p);
      if (e && /^New place\b/.test(e.item.name)) {
        updateItem(e.id, { icon });
        void renameItem(e.id, p.name, e.item.name);
      }
      return;
    }
    if (forArea) return useBorder(p, forArea);
    return startItem('place', { name: p.name, at: p.at, icon });
  };

  const chooseMine = (e: MapEntry) => {
    setFound(null);
    setQ('');
    const placing = mapState().placing;
    if (placing?.kind === 'stop' && e.item.type === 'place') return void addStop(placing.id, { entry: e });
    showTarget(targetOf(e), e.id);
  };

  return (
    <div className="map-search" ref={box}>
      <Icon name="search" size={14} />
      <input
        type="text"
        value={q}
        aria-label="Search for a place"
        placeholder={bridge.reading ? 'Find something on this map, then press Enter' : forArea ? 'Search for a region to use its border, then press Enter' : 'Search for a place, then press Enter'}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void search();
          if (e.key === 'Escape') setFound(null);
        }}
      />
      {found && (
        <div className="popover map-results">
          {found.mine.map((e) => (
            <button key={e.id} className="menu-item" onClick={() => chooseMine(e)}><Badge item={e.item} /> {e.item.name}{!bridge.reading && <span className="sub">yours</span>}</button>
          ))}
          {found.web?.map((p, i) => (
            <div key={i} className="map-result">
              <button className="menu-item" onClick={() => void choose(p)}>
                <Icon name={p.border ? 'city' : 'pin'} />
                <span><span className="result-name">{p.name}</span> <span className="muted small">{[p.kind, p.detail].filter(Boolean).join(' · ')}</span></span>
              </button>
              {p.border && !s.placing && !forArea && (
                <button className="outline small" title="Add it as an area with its real border" onClick={() => { setFound(null); setQ(''); void useBorder(p); }}><Icon name="area" size={13} /> As area</button>
              )}
            </div>
          ))}
          {!found.web && <div className="muted map-result-note">Searching OpenStreetMap…</div>}
          {found.failed && <div className="muted map-result-note">Places couldn't be searched. Check your internet connection, then press Enter again.</div>}
          {found.web && !found.failed && !found.web.length && !found.mine.length && <div className="muted map-result-note">{bridge.reading ? 'Nothing on this map has that name.' : 'No places found. Try a shorter name, or add the city.'}</div>}
        </div>
      )}
    </div>
  );
}

