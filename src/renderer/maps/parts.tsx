// Small pieces the map and the map item editor both draw.
import { useEffect, useRef, useState } from 'react';
import { basename } from '../../core/link';
import { allLabels, type MapEntry, type MapItem } from '../../core/mapitem';
import { loadBytes, mimeFor } from '../files';
import { Icon, type IconName } from '../icons';
import { bridge, citedIn, useMap, type MapState } from './store';

export const TYPE_NAMES = { place: 'Place', area: 'Area', route: 'Route' } as const;
export const MODE_NAMES = { drive: 'Drive', walk: 'Walk', flight: 'Flight', train: 'Train or bus' } as const;
export const itemIcon = (item: MapItem): IconName => (item.type === 'place' ? (item.icon as IconName) : item.type === 'area' ? 'area' : 'route');

export function Badge({ item }: { item: MapItem }) {
  return (
    <span className={'map-badge' + (item.type === 'place' ? '' : ' square')} style={{ background: item.color }}>
      <Icon name={itemIcon(item)} />
    </span>
  );
}

/** A picture of the workspace, by its path. */
export function Picture({ path, className }: { path: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let made: string | null = null;
    let off = false;
    setMissing(false);
    (bridge.reading ? Promise.resolve(bridge.reading.picture(path) ?? Promise.reject(new Error('left out'))) : loadBytes({ path }))
      .then((b) => {
        if (off) return;
        made = URL.createObjectURL(new Blob([b as BlobPart], { type: mimeFor(path.split('.').pop()!.toLowerCase()) }));
        setUrl(made);
      })
      .catch(() => !off && setMissing(true));
    return () => {
      off = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path]);
  if (missing) return <span className={'map-nopic ' + (className ?? '')} title={path}>{basename(path)} {bridge.reading ? "isn't in this folder" : "isn't there any more"}</span>;
  return url ? <img className={className} src={url} alt={basename(path)} /> : <span className={'map-nopic ' + (className ?? '')} />;
}

/** Where an item is cited, each a way to that spot in its note. */
export function CitedIn({ state, entry }: { state: MapState; entry: MapEntry }) {
  const cited = citedIn(state, entry);
  if (!cited.length) return <div className="muted small">Not cited yet</div>;
  return (
    <div className="map-cited">
      {cited.map(({ cite, through }, i) => (
        <button key={i} title={bridge.reading ? 'Go to where it is cited' : `Go to line ${cite.line} of ${cite.note.slice(1)}`} onClick={() => bridge.openCitation(cite)}>
          <span>
            <b>{basename(cite.note).replace(/\.(md|canvas|mapitem)$/i, '')}</b>
            {cite.heading && <> · {cite.heading}</>}
            {through && <span className="muted"> through {through}</span>}
          </span>
          {cite.text && <span className="muted">{cite.text}</span>}
        </button>
      ))}
    </div>
  );
}

/** The dialog behind askLabel(). */
export function LabelDialog() {
  const s = useMap();
  const q = s.asking;
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  useEffect(() => {
    if (!q) return;
    setValue(q.value);
    requestAnimationFrame(() => input.current?.select());
  }, [q]);
  if (!q) return null;
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && q.answer(null)}>
      <form
        className="locus-dialog"
        style={{ width: 420 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) q.answer(value.trim());
        }}
        onKeyDown={(e) => e.key === 'Escape' && q.answer(null)}
      >
        <div className="dialog-head"><h2>{q.title}</h2></div>
        <div className="dialog-body" style={{ display: 'grid', gap: 10 }}>
          <div className="muted">{q.help}</div>
          <label className="field">
            <span>Label</span>
            <input ref={input} autoFocus aria-label="Label" list="map-label-names" value={value} placeholder="For example: Day 2, food, candidates" onChange={(e) => setValue(e.target.value)} />
            <datalist id="map-label-names">{allLabels(s.entries).map((l) => <option key={l} value={l} />)}</datalist>
          </label>
        </div>
        <div className="dialog-foot">
          <button type="button" className="outline" onClick={() => q.answer(null)}>Cancel</button>
          <button type="submit" className="primary" disabled={!value.trim()}>{q.action}</button>
        </div>
      </form>
    </div>
  );
}
