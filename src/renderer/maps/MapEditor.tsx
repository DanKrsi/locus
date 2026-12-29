// The map item editor on the left (docs/spec/ui.md, Maps): the list of everything on the map, and
// the form for one item. Every change shows on the map at once and is saved as it is made.
import type { EditorView } from '@codemirror/view';
import { useEffect, useRef, useState } from 'react';
import { basename } from '../../core/link';
import {
  MAP_COLORS, MAP_ICONS, TRAVEL_MODES, allLabels, byTime, kmText, minutesText, parseMinutes, routeText, stopName, whenText,
  type Leg, type MapEntry, type TravelMode,
} from '../../core/mapitem';
import { api } from '../api';
import { Icon } from '../icons';
import { ConfirmDialog, ContextMenu, type ConfirmRequest, type MenuState } from '../menus';
import { createNoteEditor, docText, type NoteEditorOptions } from '../notes/editor';
import { setEditorZoom } from '../zoom';
import { replaceText } from '../notes/replaceText';
import { Badge, CitedIn, MODE_NAMES, Picture, TYPE_NAMES } from './parts';
import {
  addLabel, askLabel, bridge, citedIn, deleteLabel, dropItem, editItem, entryOf, flushMap, frame, labelLinks, mapView, refreshLegs, removeLabel, renameItem, renameLabel, setMap,
  setStops, startItem, targetOf, updateItem, useMap,
} from './store';

export interface MapEditorProps {
  /** The formatting buttons, for the item's notes. */
  toolbar: React.ReactNode;
  callbacks(notePath: () => string): Pick<NoteEditorOptions, 'onFollow' | 'refStatus' | 'imageUrl' | 'renderHoverCard' | 'embedContent' | 'onEmbed'>;
  saveImage(notePath: string, file: File): Promise<string | null>;
  /** The editor of the open item's notes, for the toolbar and for citing into it. */
  onView(view: EditorView | null): void;
  onCursor(): void;
  zoom: number;
}

export function MapEditor(p: MapEditorProps) {
  const s = useMap();
  const entry = entryOf(s.editing);
  return entry ? <ItemForm key={entry.id} entry={entry} {...p} /> : <ItemList />;
}

const NewButtons = () => (
  <>
    <button className="outline" title="A pin: click the map or search for where it goes" onClick={() => void startItem('place')}><Icon name="pin" size={14} /> Place</button>
    <button className="outline" title="A region: search for one to use its border, or frame it on the map" onClick={() => void startItem('area')}><Icon name="area" size={14} /> Area</button>
    <button className="outline" title="Stops joined by drives, walks, flights, trains or buses" onClick={() => void startItem('route')}><Icon name="route" size={14} /> Route</button>
  </>
);

// ---------- The list ----------

function ItemList() {
  const s = useMap();
  const [q, setQ] = useState('');
  const [label, setLabel] = useState('');
  const [ticked, setTicked] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const labels = allLabels(s.entries);
  const only = labels.includes(label) ? label : '';
  const words = q.trim().toLowerCase();
  const list = s.entries
    .filter((e) => (!only || e.item.labels.includes(only)) && `${e.item.name} ${e.item.labels.join(' ')} ${e.item.notes}`.toLowerCase().includes(words))
    .sort(byTime);
  const chosen = ticked.filter((id) => list.some((e) => e.id === id));

  const rename = async (from: string) => {
    const to = await askLabel('Rename label', 'Every item and every citation using it changes too.', from, 'Rename');
    if (!to || to === from) return;
    const r = await renameLabel(from, to);
    if (!r) return bridge.toast("The label wasn't renamed: a note or item couldn't be saved first");
    if (from === only) setLabel(to);
    bridge.toast(`Renamed on ${r.items} item${r.items === 1 ? '' : 's'} and in ${r.links} citation${r.links === 1 ? '' : 's'}`);
  };
  const citeLabel = (l: string) => bridge.cite({ labels: [l], mode: 'any' });
  const removeEverywhere = (l: string) => {
    const n = s.entries.filter((e) => e.item.labels.includes(l)).length;
    const links = labelLinks(s, l);
    setConfirm({
      title: `Delete the label “${l}”?`,
      lines: [
        `It comes off ${n} item${n === 1 ? '' : 's'}. The items themselves stay on the map.`,
        ...(links ? [`${links} link${links === 1 ? '' : 's'} in your notes use${links === 1 ? 's' : ''} this label, and will no longer show anything for it.`] : []),
      ],
      action: 'Delete label',
      run: () => {
        deleteLabel(l);
        setLabel((now) => (now === l ? '' : now));
        bridge.toast(`Deleted the label “${l}”`);
      },
    });
  };
  const removeTicked = () => {
    const going = chosen.map((id) => entryOf(id)!);
    const links = going.reduce((n, e) => n + citedIn(s, e).filter((c) => !c.through).length, 0);
    const routes = s.entries.filter((e) => !chosen.includes(e.id) && e.item.stops?.some((x) => x.item && chosen.includes(x.item))).map((e) => e.item.name);
    const names = going.map((e) => e.item.name);
    setConfirm({
      title: going.length === 1 ? `Delete ${names[0]}?` : `Delete ${going.length} items?`,
      lines: [
        ...(names.length > 1 ? [names.slice(0, 8).join(', ') + (names.length > 8 ? ` and ${names.length - 8} more` : '')] : []),
        `${names.length === 1 ? 'It goes' : 'They go'} to the Recycle Bin. Pictures and files stay in the workspace.`,
        ...(links ? [`${links} link${links === 1 ? '' : 's'} in your notes will be left pointing at nothing.`] : []),
        ...(routes.length ? [`${routes.join(', ')} stop${routes.length === 1 ? 's' : ''} there, and will show the stop as removed.`] : []),
      ],
      action: 'Delete',
      run: async () => {
        await flushMap();
        const failed: string[] = [];
        for (const { id, path, item } of going) {
          if (await api.trashFile(entryOf(id)?.path ?? path).then(() => true, () => false)) dropItem(id);
          else failed.push(item.name);
        }
        setTicked((t) => t.filter((id) => entryOf(id)));
        const n = going.length - failed.length;
        bridge.toast(failed.length ? `Couldn't delete ${failed.join(', ')}` : n === 1 ? `${names[0]} is in the Recycle Bin` : `${n} items are in the Recycle Bin`);
      },
    });
  };
  const chosenLabels = allLabels(s.entries.filter((e) => chosen.includes(e.id)));

  return (
    <div className="map-editor">
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      <div className="toolbar map-bar">
        <input type="text" aria-label="Filter map items" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 90 }} />
        <span className="muted small">New</span>
        <NewButtons />
      </div>
      {labels.length > 0 && (
        <div className="chips map-label-row">
          {labels.map((l) => (
            <button key={l} className={'chip' + (l === only ? ' on' : '')} aria-pressed={l === only} onClick={() => setLabel(l === only ? '' : l)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, items: [
                  { label: 'Rename label…', run: () => void rename(l) },
                  { label: 'Cite label', run: () => citeLabel(l) },
                  { label: 'Delete label…', danger: true, run: () => removeEverywhere(l) },
                ] });
              }}
            >{l}</button>
          ))}
          {only && <button className="small" onClick={() => void rename(only)}><Icon name="edit" size={13} /> Rename label</button>}
          {only && <button className="small" title="Put a link to everything with this label into your note" onClick={() => citeLabel(only)}><Icon name="quote" size={13} /> Cite label</button>}
          {only && <button className="small danger-text" title="Take this label off every item" onClick={() => removeEverywhere(only)}><Icon name="trash" size={13} /> Delete label</button>}
        </div>
      )}
      {list.length > 0 && (
        <div className={'map-ticked' + (chosen.length ? ' on' : '')}>
          {chosen.length < list.length && <button onClick={() => setTicked((t) => [...new Set([...t, ...list.map((e) => e.id)])])}>Select all</button>}
          {chosen.length > 0 && <button onClick={() => setTicked([])}>Deselect all</button>}
          {chosen.length > 0 && <b>{chosen.length} selected</b>}
          {chosen.length > 0 && <>
          <button
            className="outline"
            onClick={async () => {
              const l = await askLabel('Add a label', 'It is added to everything selected.', '', 'Add');
              if (!l) return;
              addLabel(chosen, l);
              setTicked([]);
            }}
          >
            <Icon name="tag" size={14} /> Add label
          </button>
          {chosenLabels.length > 0 && (
            <button
              className="outline"
              title="Take a label off the selected items"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ x: r.left, y: r.bottom + 4, items: chosenLabels.map((l) => ({ label: l, run: () => removeLabel(chosen, l) })) });
              }}
            >
              Remove label…
            </button>
          )}
          <button className="outline" onClick={() => { setMap({ selected: chosen, target: null, hidden: false }); bridge.openMap(); frame({ ids: chosen }); }}><Icon name="map" size={14} /> Show on map</button>
          <button className="outline danger-text" onClick={removeTicked}><Icon name="trash" size={14} /> Delete</button>
          </>}
        </div>
      )}
      <div className="map-scroll">
        {list.map((e) => (
          <div key={e.id} className="map-row" tabIndex={0} role="button" aria-label={`Edit ${e.item.name}`} onClick={() => editItem(e.id)} onKeyDown={(k) => k.key === 'Enter' && k.target === k.currentTarget && editItem(e.id)}>
            <input
              type="checkbox"
              aria-label={`Tick ${e.item.name}`}
              checked={ticked.includes(e.id)}
              onClick={(k) => k.stopPropagation()}
              onChange={(k) => setTicked((t) => (k.target.checked ? [...t, e.id] : t.filter((x) => x !== e.id)))}
            />
            <Badge item={e.item} />
            <div className="map-row-text">
              <div className="map-row-name">{e.item.name}</div>
              <div className="muted small">{[TYPE_NAMES[e.item.type], routeText(e.item), whenText(e.item)].filter(Boolean).join(' · ')}</div>
            </div>
            <div className="chips">{e.item.labels.slice(0, 3).map((l) => <span key={l} className="chip">{l}</span>)}{e.item.labels.length > 3 && <span className="muted small">+{e.item.labels.length - 3}</span>}</div>
          </div>
        ))}
        {!list.length && s.loaded && (
          <div className="empty">
            <h3>{s.entries.length ? 'Nothing matches' : 'Nothing on the map yet'}</h3>
            <div>{s.entries.length ? 'Clear the filter, or add something above.' : 'Add places, areas and routes, then cite them in your notes. They are kept in the maps folder of this workspace.'}</div>
            {!s.entries.length && <div style={{ display: 'flex', gap: 8 }}><NewButtons /></div>}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- One item ----------

function ItemForm({ entry, ...p }: { entry: MapEntry } & MapEditorProps) {
  const s = useMap();
  const { id, item } = entry;
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const set = (patch: Record<string, unknown>) => updateItem(id, patch);

  // The name shows on the pin as it is typed; its file and the links to it follow once it is done.
  const was = useRef(item.name);
  const commitName = async () => {
    const now = entryOf(id)?.item.name;
    const old = was.current;
    if (now === undefined || now === old) return;
    was.current = now.trim() || old;
    const links = await renameItem(id, now, old);
    if (links === null) bridge.toast(`${now} was renamed here, but the links to it couldn't be updated yet`);
    else if (links) bridge.toast(`Renamed. Updated ${links} link${links === 1 ? '' : 's'}`);
  };
  const commitRef = useRef(commitName);
  commitRef.current = commitName;
  useEffect(() => () => void commitRef.current(), []);
  const nameBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (/^New (place|area|route)$/.test(item.name)) requestAnimationFrame(() => nameBox.current?.select());
  }, []);
  // Renamed by a search result or by Claude while the box isn't being typed in.
  useEffect(() => {
    if (document.activeElement !== nameBox.current) was.current = item.name;
  }, [item.name]);

  const addFiles = async (kind: 'pictures' | 'files', list: FileList | null) => {
    const added: string[] = [];
    for (const file of list ?? []) {
      const clean = file.name.replace(/[<>:"/\\|?*#%\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || 'file';
      const dot = clean.lastIndexOf('.');
      const [base, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ''];
      try {
        let path = `/maps/${kind}/${clean}`;
        for (let n = 2; await api.exists(path); n++) path = `/maps/${kind}/${base} ${n}${ext}`;
        await api.writeNewFile(path, new Uint8Array(await file.arrayBuffer()));
        added.push(path);
      } catch {
        bridge.toast(`${file.name} couldn't be copied into the workspace`);
      }
    }
    attach(kind, added);
  };
  const attach = (kind: 'pictures' | 'files', paths: string[]) => {
    const now = entryOf(id)?.item[kind] ?? [];
    if (paths.length) set({ [kind]: [...new Set([...now, ...paths])] });
  };
  const inputs = { pictures: useRef<HTMLInputElement>(null), files: useRef<HTMLInputElement>(null) };
  const add = (kind: 'pictures' | 'files') => (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    const picture = (f: string) => /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(f);
    setMenu({
      x: r.left,
      y: r.bottom + 2,
      items: [
        { label: 'From this computer…', run: () => inputs[kind].current?.click() },
        { label: 'From this workspace…', run: async () => { const f = await bridge.pickFile(kind === 'pictures' ? picture : () => true); if (f) attach(kind, [f]); } },
      ],
    });
  };

  const remove = () => {
    const n = citedIn(s, entry).filter((c) => !c.through).length;
    const routes = s.entries.filter((e) => e.item.stops?.some((x) => x.item === id)).map((e) => e.item.name);
    setConfirm({
      title: `Delete ${item.name}?`,
      lines: [
        'It goes to the Recycle Bin. Its pictures and files stay in the workspace.',
        ...(n ? [`${n} link${n === 1 ? '' : 's'} in your notes will be left pointing at nothing.`] : []),
        ...(routes.length ? [`It is a stop on ${routes.join(', ')}, which will show it as removed.`] : []),
      ],
      action: 'Delete',
      run: async () => {
        was.current = entryOf(id)?.item.name ?? was.current;
        const path = entryOf(id)?.path ?? entry.path;
        if (!(await api.trashFile(path).then(() => true, () => false))) return bridge.toast(`Couldn't delete ${item.name}`);
        dropItem(id);
        bridge.toast(`${item.name} is in the Recycle Bin`);
      },
    });
  };

  return (
    <div className="map-editor">
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      <div className="toolbar map-bar">
        <button onClick={() => setMap({ editing: null, placing: null })}><Icon name="chevLeft" size={14} /> All map items</button>
        <div className="spacer" />
        <span className="muted small">Saved as you type</span>
        <button className="cite" title="Put a link to it into your note" onClick={() => void commitName().then(() => bridge.cite(targetOf(entryOf(id) ?? entry)))}><Icon name="quote" /> Cite in note</button>
      </div>
      <div className="map-scroll map-form">
        <label className="fld">
          <span className="lab">Name</span>
          <input ref={nameBox} className="map-name" type="text" value={item.name} onChange={(e) => set({ name: e.target.value })} onBlur={() => void commitName()} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
        </label>
        <div className="fld">
          <span className="lab">{{ place: 'Where', area: 'Frame', route: 'Stops' }[item.type]}</span>
          {item.type === 'route' && <Stops entry={entry} />}
          <Where entry={entry} />
        </div>
        {item.type === 'place' && (
          <div className="fld">
            <span className="lab">Icon</span>
            <div className="map-icons">
              {MAP_ICONS.map((i) => <button key={i} className={'icon' + (i === item.icon ? ' active' : '')} title={i} aria-label={i} aria-pressed={i === item.icon} onClick={() => set({ icon: i })}><Icon name={i} /></button>)}
            </div>
          </div>
        )}
        <div className="fld">
          <span className="lab">Colour</span>
          <div className="map-colors">
            {MAP_COLORS.map((c, i) => <button key={c} className={c === item.color ? 'on' : ''} aria-label={`Colour ${i + 1}`} aria-pressed={c === item.color} style={{ background: c }} onClick={() => set({ color: c })} />)}
          </div>
        </div>
        <Labels entry={entry} />
        <div className="fld">
          <span className="lab">Date and time <span className="muted">(optional)</span></span>
          <div className="row-buttons">
            <input type="date" aria-label="Date" value={item.date ?? ''} onChange={(e) => set(e.target.value ? { date: e.target.value } : { date: null, time: null })} />
            <input type="time" aria-label="Time" value={item.time ?? ''} disabled={!item.date} onChange={(e) => set({ time: e.target.value || null })} />
          </div>
        </div>
        <div className="fld">
          <span className="lab">Notes</span>
          <div className="map-notes">
            {p.toolbar}
            <ItemNotes entry={entry} {...p} />
          </div>
        </div>
        <div className="fld">
          <span className="lab">Pictures</span>
          <div className="map-pics">
            {item.pictures.map((path) => (
              <div key={path} className="map-pic">
                <Picture path={path} />
                <button className="icon" title="Take this picture off (the file stays in the workspace)" aria-label="Remove picture" onClick={() => set({ pictures: item.pictures.filter((x) => x !== path) })}><Icon name="x" size={12} /></button>
              </div>
            ))}
            <button className="map-addpic" onClick={add('pictures')}><Icon name="camera" /> Add</button>
          </div>
        </div>
        <div className="fld">
          <span className="lab">Files</span>
          {item.files.map((path) => (
            <div key={path} className="map-file">
              <button title={`Open ${path.slice(1)} on the right`} onClick={() => bridge.openFile(path)}><Icon name="file" size={14} /> {basename(path)}</button>
              <button className="icon" title="Take this file off (it stays in the workspace)" aria-label={`Remove ${basename(path)}`} onClick={() => set({ files: item.files.filter((x) => x !== path) })}><Icon name="x" size={12} /></button>
            </div>
          ))}
          <div><button className="outline" onClick={add('files')}><Icon name="plus" size={14} /> Attach a file</button></div>
        </div>
        <div className="fld">
          <span className="lab">Cited in</span>
          <CitedIn state={s} entry={entry} />
        </div>
        <div><button className="danger-text" onClick={remove}><Icon name="trash" size={14} /> Delete this {item.type}</button></div>
      </div>
      <input ref={inputs.pictures} type="file" accept="image/*" multiple hidden onChange={(e) => { void addFiles('pictures', e.target.files).then(() => inputs.pictures.current && (inputs.pictures.current.value = '')); }} />
      <input ref={inputs.files} type="file" multiple hidden onChange={(e) => { void addFiles('files', e.target.files).then(() => inputs.files.current && (inputs.files.current.value = '')); }} />
    </div>
  );
}

/** How an item gets its position: a click on the map, a search, or what the map shows. */
function Where({ entry: { id, item } }: { entry: MapEntry }) {
  const s = useMap();
  const placing = s.placing?.id === id;
  const start = (kind: 'place' | 'stop') => {
    bridge.openMap();
    setMap({ placing: { kind, id } });
  };
  if (item.type === 'area')
    return (
      <div>
        <button
          className="outline"
          onClick={() => {
            const box = mapView.current?.box();
            if (!box) return bridge.openMap();
            updateItem(id, { box, shape: null });
          }}
        >
          <Icon name="area" size={14} /> {item.box ? 'Reframe to what the map shows' : 'Use what the map shows now'}
        </button>
        <div className="muted small">
          {item.shape ? 'It has its real border from OpenStreetMap. ' : ''}Search for a region above the map to use its border, or move the map until it frames the area and click the button.
        </div>
      </div>
    );
  if (placing)
    return (
      <div className="map-hint inline">
        <span>{item.type === 'route' ? 'Click pins or anywhere on the map to add stops, or search above the map.' : 'Click the map where it goes, or search for it above the map.'}</span>
        <button className="outline" onClick={() => setMap({ placing: null })}>{item.type === 'route' ? 'Done' : 'Cancel'}</button>
      </div>
    );
  return (
    <div>
      <button className="outline" onClick={() => start(item.type === 'route' ? 'stop' : 'place')}>
        <Icon name={item.type === 'route' ? 'plus' : 'pin'} size={14} /> {item.type === 'route' ? 'Add stops from the map' : item.at ? 'Move it' : 'Put it on the map'}
      </button>
    </div>
  );
}

function Labels({ entry: { id, item } }: { entry: MapEntry }) {
  const s = useMap();
  const [text, setText] = useState('');
  const add = (value: string) => {
    const l = value.trim();
    setText('');
    if (l) addLabel([id], l);
  };
  const free = allLabels(s.entries).filter((l) => !item.labels.includes(l));
  return (
    <div className="fld">
      <span className="lab">Labels</span>
      <div className="chips">
        {item.labels.map((l) => (
          <span key={l} className="chip">
            {l}
            <button aria-label={`Remove ${l}`} title={`Remove ${l}`} onClick={() => updateItem(id, { labels: item.labels.filter((x) => x !== l) })}><Icon name="x" size={10} /></button>
          </span>
        ))}
        <input
          type="text"
          aria-label="Add a label"
          list="map-free-labels"
          placeholder="Add a label, then Enter"
          value={text}
          onChange={(e) => {
            // Picked from the list: no Enter needed.
            const picked = !(e.nativeEvent as InputEvent).inputType || (e.nativeEvent as InputEvent).inputType === 'insertReplacementText';
            if (picked && free.includes(e.target.value)) add(e.target.value);
            else setText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add(text);
            } else if (e.key === 'Backspace' && !text && item.labels.length) updateItem(id, { labels: item.labels.slice(0, -1) });
          }}
          onBlur={() => add(text)}
        />
        <datalist id="map-free-labels">{free.map((l) => <option key={l} value={l} />)}</datalist>
      </div>
    </div>
  );
}

/** A route's stops in order, with how each leg is travelled. */
function Stops({ entry: { id, item } }: { entry: MapEntry }) {
  const s = useMap();
  const stops = item.stops ?? [];
  const legs = item.legs ?? [];
  const from = useRef<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  useEffect(() => void refreshLegs(id), [id]);
  const move = (a: number, b: number) => {
    if (a === b || b < 0 || b >= stops.length) return;
    const next = [...stops];
    const [x] = next.splice(a, 1);
    next.splice(b, 0, x);
    setStops(id, next);
  };
  const setLeg = (i: number, patch: Partial<Leg>) => updateItem(id, { legs: legs.map((l, k) => (k === i ? { ...l, ...patch } : l)) });
  const working = s.working.includes(id);
  return (
    <div className="map-stops">
      {stops.map((st, i) => (
        <div key={i}>
          <div
            className={'map-stop' + (over === i ? ' over' : '')}
            draggable
            onDragStart={(e) => {
              from.current = i;
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => {
              if (from.current === null) return;
              e.preventDefault();
              setOver(i);
            }}
            onDragLeave={() => setOver((o) => (o === i ? null : o))}
            onDrop={(e) => {
              e.preventDefault();
              if (from.current !== null) move(from.current, i);
            }}
            onDragEnd={() => {
              from.current = null;
              setOver(null);
            }}
          >
            <span className="num">{i + 1}</span>
            {st.item ? (
              <button className="map-stop-name" title="Show it on the map" onClick={() => frame({ ids: [st.item!], card: st.item })}>{stopName(s.entries, st)}</button>
            ) : (
              <input type="text" aria-label={`Name of stop ${i + 1}`} value={st.name ?? ''} onChange={(e) => updateItem(id, { stops: stops.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)) })} />
            )}
            <button className="icon" disabled={!i} aria-label="Move up" title="Move up" onClick={() => move(i, i - 1)}>↑</button>
            <button className="icon" disabled={i === stops.length - 1} aria-label="Move down" title="Move down" onClick={() => move(i, i + 1)}>↓</button>
            <button
              className="icon"
              aria-label="Remove stop"
              title="Remove stop"
              onClick={() => setStops(id, stops.filter((_, k) => k !== i), legs.filter((_, k) => k !== Math.min(i, legs.length - 1)))}
            >
              <Icon name="x" size={12} />
            </button>
          </div>
          {i < stops.length - 1 && <LegRow leg={legs[i] ?? { mode: 'drive' }} working={working} onMode={(mode) => { setLeg(i, { mode }); void refreshLegs(id); }} onMinutes={(minutes) => setLeg(i, { minutes })} />}
        </div>
      ))}
      {stops.length > 1 && (
        <div className="map-total">
          <b>{routeText(item)}</b> <span className="muted small">{legs.some((l) => l.minutes === undefined) ? 'total distance' : 'in total'}</span>
          {legs.some((l) => l.failed) && !working && <button className="outline small" onClick={() => void retry(id, legs)}>Look again for roads</button>}
        </div>
      )}
      {legs.some((l) => (l.mode === 'drive' || l.mode === 'walk') && l.key && !l.failed) && (
        <div className="muted small">
          Roads from OpenStreetMap, without live traffic. <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">Report a mistake on the map</a>
        </div>
      )}
    </div>
  );
}

function retry(id: string, legs: Leg[]) {
  updateItem(id, { legs: legs.map((l) => (l.failed ? { mode: l.mode } : l)) });
  return refreshLegs(id);
}

function LegRow({ leg, working, onMode, onMinutes }: { leg: Leg; working: boolean; onMode(m: TravelMode): void; onMinutes(m: number | undefined): void }) {
  const [text, setText] = useState<string | null>(null);
  const road = leg.mode === 'drive' || leg.mode === 'walk';
  const done = () => {
    if (text === null) return;
    const m = parseMinutes(text);
    if (text.trim() && m === undefined) bridge.toast('Type the time as 75, 1:15 or 1 h 15 min');
    else onMinutes(m);
    setText(null);
  };
  return (
    <div className="map-leg">
      <Icon name={leg.mode === 'drive' ? 'car' : leg.mode === 'flight' ? 'plane' : leg.mode} size={14} />
      <select aria-label="How you travel" value={leg.mode} onChange={(e) => onMode(e.target.value as TravelMode)}>
        {TRAVEL_MODES.map((m) => <option key={m} value={m}>{MODE_NAMES[m]}</option>)}
      </select>
      {leg.km !== undefined && <span>{kmText(leg.km)}</span>}
      {road ? (
        leg.minutes !== undefined ? <span>{minutesText(leg.minutes)}</span>
          : leg.failed ? <span className="danger-text">{leg.key ? 'No road found, so the line is straight' : "The roads couldn't be looked up (no connection?)"}</span>
            : working ? <span className="muted">finding the road…</span> : null
      ) : (
        <input type="text" aria-label="Travel time" placeholder="Time, e.g. 1:15" value={text ?? (leg.minutes !== undefined ? minutesText(leg.minutes) : '')} onChange={(e) => setText(e.target.value)} onBlur={done} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
      )}
    </div>
  );
}

/** The item's notes: the same editor the notes use, saved into the item. */
function ItemNotes({ entry, callbacks, saveImage, onView, onCursor, zoom }: { entry: MapEntry } & MapEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const cursor = useRef(onCursor);
  cursor.current = onCursor;
  const id = entry.id;
  useEffect(() => {
    const path = () => entryOf(id)?.path ?? entry.path;
    const v = createNoteEditor(host.current!, {
      doc: entry.item.notes,
      zoom,
      ...callbacks(path),
      onSave: () => undefined,
      saveImage: (file) => saveImage(path(), file),
      onCursor: () => cursor.current(),
      onChange: () => {
        const text = docText(v);
        if (entryOf(id) && text !== entryOf(id)!.item.notes) updateItem(id, { notes: text });
      },
    });
    view.current = v;
    onView(v);
    return () => {
      onView(null);
      v.destroy();
    };
  }, []);
  // Changed in the file (by Claude, or a link that was updated): show it.
  useEffect(() => {
    if (view.current && docText(view.current) !== entry.item.notes) replaceText(view.current, entry.item.notes);
  }, [entry.item.notes]);
  useEffect(() => {
    if (view.current) setEditorZoom(view.current, zoom);
  }, [zoom]);
  return <div className="editor-wrap" ref={host} />;
}

