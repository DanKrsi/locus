import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { basename, isLegacyOffice, parseDestination, type FileKind, type Location } from '../../core/link';
import type { Citation, Terminology, Version } from '../../shared/api';
import { api, ON_WEB, READ_ONLY } from '../api';
import { decodeText, loadBytes } from '../files';
import { Icon, kindIcon } from '../icons';
import { LATEST, type DocTab } from '../model';
import { term, versionBadge, longDate } from '../terms';
import { CodeViewer } from '../viewers/CodeViewer';
import { DiffViewer } from '../viewers/DiffViewer';
import { ImageViewer, MediaViewer, UnsupportedViewer } from '../viewers/OtherViewers';
import { PdfViewer } from '../viewers/PdfViewer';
import { SheetViewer } from '../viewers/SheetViewer';
import { SlidesViewer } from '../viewers/SlidesViewer';
import { WordViewer } from '../viewers/WordViewer';
import { CiteModeContext, type CiteMode } from '../viewers/CiteButton';
import { ZoomControl } from '../zoom';
import { FlowViewer, NoteViewer, type NoteCallbacks } from '../viewers/NoteViewer';
import { isCanvas } from '../../core/canvas';
import { describeItem, isMapItem, parseItem, stopName } from '../../core/mapitem';
import { ContextMenu, type MenuItem, type MenuState } from '../menus';
import type { CiteMark, RevealRequest, ViewerHandle } from '../viewers/types';
import { Loading } from '../Loading';
import { MAP_TAB, mapState } from '../maps/store';

/** The map is a large library, so it is loaded when a map is first shown. */
const MapView = lazy(() => import('../maps/MapView'));

interface Props {
  tabs: DocTab[];
  activeId: string | null;
  terminology: Terminology;
  /** Bumped whenever versions change so strips reload. */
  versionsKey: number;
  /** SHAs cited by the active note, per path, for gold dots on the strip. */
  citedRevs: Map<string, Set<string>>;
  /** Every reference in the workspace's notes. */
  citations: Citation[];
  onActivate(id: string): void;
  onClose(id: string): void;
  /** Opens the file browser for any file, as it is now or from a past version. */
  onOpen(): void;
  /** Moves a tab to sit before another one. */
  onReorder(id: string, beforeId: string): void;
  /** Inserts a link to what is picked out in the tab; with `embed`, a picture or table of it. */
  onCite(tab: DocTab, embed?: boolean): void;
  /** Kind of link the Cite buttons insert when viewing the latest version. */
  citeMode: CiteMode;
  onCiteMode(mode: CiteMode): void;
  /** Link behaviour for notes and flowcharts viewed here. */
  noteCallbacks(path: string): NoteCallbacks;
  /** Opens a note or flowchart for editing on the left. */
  onEditInNotes(path: string): void;
  /** Zoom of the document viewers (PDFs keep their own). */
  docZoom: number;
  onDocZoom(z: number): void;
  /** Bumped when files change on disk: the latest version of a file is read again. */
  diskKey: number;
  onChangeRev(tab: DocTab, rev: string | undefined): void;
  onRestore(tab: DocTab, rev: string): void;
  /** Starts or changes a comparison (left side = `rev`); undefined ends it. */
  onCompare(tab: DocTab, rev: string | undefined): void;
  onOpenCitation(c: { note: string; line: number }): void;
  registerHandle(id: string, h: ViewerHandle | null): void;
  /** Date of a version, from a full or short SHA. */
  versionDate(sha: string): string | undefined;
}

const sameRev = (a?: string, b?: string) => (!a && !b) || (!!a && !!b && (a.startsWith(b) || b.startsWith(a)));

/** Moving to another version of the document already in view (another tab or the strip). */
interface VersionHop {
  id: string;
  from?: string;
  to?: string;
  /** Whether the move is to a later version (latest counts as the newest). */
  later: boolean;
  key: number;
}

export function DocsPane(p: Props) {
  const active = p.tabs.find((t) => t.id === p.activeId);
  const was = useRef<{ path: string; rev?: string } | null>(null);
  const [hop, setHop] = useState<VersionHop | null>(null);
  const time = (rev?: string) => (rev ? Date.parse(p.versionDate(rev) ?? '') || 0 : Infinity);
  const isLater = (from?: string, to?: string) => time(to) >= time(from);
  useEffect(() => {
    const prev = was.current;
    if (active && prev && !active.external && !active.compare && active.path === prev.path && !sameRev(active.rev, prev.rev))
      setHop({ id: active.id, from: prev.rev, to: active.rev, later: isLater(prev.rev, active.rev), key: Date.now() });
    was.current = active ? { path: active.path, rev: active.rev } : null;
  }, [p.activeId, active?.rev, active?.path]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const dragged = useRef<string | null>(null);
  const [dropBefore, setDropBefore] = useState<string | null>(null);
  return (
    <div className="pane" style={{ flex: 1 }}>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      <div className="tabs">
        {p.tabs.map((t) => (
          <div
            key={t.id}
            className={'tab' + (t.id === p.activeId ? ' active' : '') + (dropBefore === t.id ? ' drop-before' : '')}
            draggable
            onDragStart={(e) => {
              dragged.current = t.id;
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragOver={(e) => {
              if (!dragged.current) return;
              e.preventDefault();
              setDropBefore(t.id);
            }}
            onDragLeave={() => setDropBefore((d) => (d === t.id ? null : d))}
            onDrop={() => dragged.current && p.onReorder(dragged.current, t.id)}
            onDragEnd={() => {
              dragged.current = null;
              setDropBefore(null);
            }}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                p.onClose(t.id);
              } else if (e.button === 0) p.onActivate(t.id);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({
                x: e.clientX,
                y: e.clientY,
                items: [
                  ...(t.path === MAP_TAB ? [] : ([
                  { label: 'Copy path', run: () => void api.copyText(t.external ? t.path : t.path.slice(1)) },
                  ON_WEB
                    ? { label: 'Download', disabled: !!t.rev || t.external, run: () => void api.openExternally(t.path) }
                    : { label: 'Show in folder', disabled: !!t.rev, run: () => void api.showInFolder(t.path) },
                  'sep',
                  ] as MenuItem[])),
                  { label: 'Close', run: () => p.onClose(t.id) },
                  { label: 'Close others', disabled: p.tabs.length < 2, run: () => {
                    p.tabs.forEach((o) => o.id !== t.id && p.onClose(o.id));
                    p.onActivate(t.id);
                  } },
                  { label: 'Close all', run: () => p.tabs.forEach((o) => p.onClose(o.id)) },
                ],
              });
            }}
            title={t.path === MAP_TAB ? 'Your map: places, areas and routes' : t.path}
          >
            <Icon name={t.compare ? 'compare' : t.path === MAP_TAB ? 'map' : kindIcon(t.kind)} size={14} />
            <span className="title">{t.path === MAP_TAB ? 'Map' : basename(t.path)}</span>
            {t.rev && <span className="badge mark">{versionBadge(p.terminology, t.rev, p.versionDate(t.rev))}</span>}
            {t.external && <span className="badge muted">external</span>}
            <span className="close" onMouseDown={(e) => { e.stopPropagation(); p.onClose(t.id); }}><Icon name="x" size={12} /></span>
          </div>
        ))}
        <button className="tab-add" title="Open any file in the viewer, as it is now or from a past version (Ctrl+P)" onClick={p.onOpen}>
          <Icon name="folderOpen" size={14} /> Open
        </button>
      </div>
      {p.tabs.length === 0 && (
        <div className="empty">
          <h3>No document open</h3>
          <div>Open PDFs, Word documents, code, spreadsheets, slides, images or recordings to cite them in your notes.</div>
          <button className="primary" onClick={p.onOpen}><Icon name="folderOpen" /> Open</button>
          <div className="muted" style={{ fontSize: 12 }}>Ctrl+P to find a file by name</div>
        </div>
      )}
      {p.tabs.map((t) => t.path === MAP_TAB ? (
        <div key={t.id} className={'viewer map-viewer' + (t.id === p.activeId ? '' : ' hidden')}>
          <Suspense fallback={<div className="empty"><div>Opening the map…</div></div>}>
            <MapView visible={t.id === p.activeId} />
          </Suspense>
        </div>
      ) : (
        <DocView key={t.id} tab={t} visible={t.id === p.activeId} hop={hop?.id === t.id ? hop : undefined} {...p} />
      ))}
    </div>
  );
}

function useBytes(path: string, external: boolean, rev?: string, enabled = true, diskKey = 0) {
  const [data, setData] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A past version never changes; only the file as it is now is read again.
  const key = rev ? 0 : diskKey;
  // Which file the bytes on screen are from. Reading the same file again after a change on disk
  // keeps what is on screen until the new bytes arrive (the viewer is not rebuilt, so it stays
  // where the reader is); only another file or version starts from "Loading".
  const shown = useRef('');
  const which = `${external ? 'ext' : ''}|${path}|${rev ?? ''}`;
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    if (shown.current !== which) {
      shown.current = which;
      setData(null);
      setError(null);
    }
    loadBytes({ path, external, rev })
      .then((d) => !cancelled && setData(d))
      .catch((e) => !cancelled && setError(String(e?.message ?? e)));
    return () => {
      cancelled = true;
    };
  }, [path, rev, external, enabled, key]);
  return { data, error };
}

/** Citations of this file that point at the version being shown. */
function marksFor(citations: Citation[], path: string, rev?: string): CiteMark[] {
  const out: CiteMark[] = [];
  for (const c of citations) {
    if (c.path !== path) continue;
    const ref = parseDestination(c.dest);
    if (!ref || !sameRev(ref.rev, rev)) continue;
    const loc = c.lines && !rev ? { ...ref.loc, lines: c.lines } : ref.loc;
    out.push({ loc, label: c.label, note: c.note, line: c.line });
  }
  return out;
}

interface BodyProps {
  kind: FileKind;
  path: string;
  data: Uint8Array;
  reveal?: RevealRequest;
  marks?: CiteMark[];
  onMark?(m: CiteMark): void;
  onCite(): void;
  handle(h: ViewerHandle | null): void;
  zoom: number;
  onZoom(z: number): void;
  onPlace?(loc: Location): void;
  noteCallbacks: NoteCallbacks;
  onEdit?(): void;
  children?: React.ReactNode;
}

function ViewerBody({ kind, onZoom, noteCallbacks, onEdit, ...props }: BodyProps) {
  // Flowcharts zoom like a map, in their own view.
  if (isCanvas(props.path)) return <FlowViewer {...props} callbacks={noteCallbacks} onEdit={onEdit} />;
  // PDFs have their own zoom in their toolbar; recordings have nothing to zoom.
  if (kind !== 'pdf' && kind !== 'media') props = { ...props, children: <ZoomControl zoom={props.zoom} onZoom={onZoom} label="Document" /> };
  switch (kind) {
    case 'pdf':
      return <PdfViewer {...props} />;
    case 'sheet':
      return <SheetViewer {...props} />;
    case 'image':
      return <ImageViewer {...props} />;
    case 'media':
      return <MediaViewer {...props} />;
    case 'slides':
      if (isLegacyOffice(props.path)) break;
      return <SlidesViewer {...props} />;
    case 'doc':
      if (isLegacyOffice(props.path)) break;
      return <WordViewer {...props} />;
    case 'markdown':
      return <NoteViewer {...props} callbacks={noteCallbacks} onEdit={onEdit} />;
    case 'code':
    case 'map':
      return <CodeViewer {...props} />;
  }
  return <UnsupportedViewer path={props.path} onOpenExternally={() => api.openExternally(props.path)} onCite={props.onCite} handle={props.handle} />;
}

function itemInWords(data: Uint8Array | null): Uint8Array | null {
  if (!data) return null;
  try {
    return new TextEncoder().encode(describeItem(parseItem(decodeText(data).text), (s) => s.name ?? stopName(mapState().entries, s)));
  } catch {
    return data; // not readable as an item: the file as it is
  }
}

function DocView({ tab, visible, hop, ...p }: Props & { tab: DocTab; visible: boolean; hop?: VersionHop }) {
  const main = useBytes(tab.path, tab.external, tab.rev, true, p.diskKey);
  // A version hop plays once the new version's content is in and laid out: the content slides in
  // from the side of the version strip it came from (older on the left), and a chip shows the two
  // versions on a little timeline with a dot travelling between them.
  const root = useRef<HTMLDivElement>(null);
  const played = useRef(0);
  const [chip, setChip] = useState<VersionHop | null>(null);
  useEffect(() => {
    const el = root.current;
    if (!hop || !main.data || !el || played.current === hop.key) return;
    played.current = hop.key;
    el.classList.remove('version-in');
    el.dataset.dir = hop.later ? 'later' : 'earlier';
    // Hidden for a moment while the viewer lays out and scrolls, so none of that shows.
    el.classList.add('version-wait');
    setChip(hop);
    const timers = [
      setTimeout(() => {
        el.classList.remove('version-wait');
        void el.offsetWidth;
        el.classList.add('version-in');
      }, 140),
      setTimeout(() => el.classList.remove('version-in'), 140 + 900),
      setTimeout(() => setChip(null), 2600),
    ];
    return () => {
      timers.forEach(clearTimeout);
      el.classList.remove('version-wait', 'version-in');
    };
  }, [hop?.key, !!main.data]);
  // The left side of a comparison: a past version, or the current file (LATEST).
  const leftRev = tab.compare === LATEST ? undefined : tab.compare;
  const left = useBytes(tab.path, tab.external, leftRev, !!tab.compare);
  const marks = useMemo(() => marksFor(p.citations, tab.path, tab.rev), [p.citations, tab.path, tab.rev]);
  const allCites = useMemo(() => p.citations.filter((c) => c.path === tab.path), [p.citations, tab.path]);
  const onMark = (m: CiteMark) => p.onOpenCitation(m);
  // An older map item is read, and compared, in words: its file is only coordinates and settings.
  const isItem = isMapItem(tab.path);
  const mainData = useMemo(() => (isItem ? itemInWords(main.data) : main.data), [isItem, main.data]);
  const leftData = useMemo(() => (isItem ? itemInWords(left.data) : left.data), [isItem, left.data]);
  const kind = isItem ? 'markdown' : tab.kind;
  const leftTab: DocTab = { ...tab, id: `${tab.id}:left`, rev: leftRev, compare: undefined, reveal: undefined };

  // Where the reader is in this document (the right side when comparing), kept as they scroll.
  // A comparison opens both sides there, and picking another version for a side keeps the place.
  const place = useRef<Location | null>(null);
  const onPlace = (loc: Location) => (place.current = loc);
  const [sides, setSides] = useState<{ left?: RevealRequest; right?: RevealRequest }>({});
  useEffect(() => {
    if (!tab.compare) return setSides({});
    const loc = place.current ?? tab.reveal?.loc;
    if (!loc) return;
    const r = { loc, nonce: Date.now(), follow: true };
    setSides({ left: tab.revealLeft ?? r, right: tab.revealLeft && tab.reveal ? tab.reveal : r });
  }, [tab.compare, tab.rev]);
  // Following a citation while comparing: the right side shows it, the left goes to the same place.
  const lastReveal = useRef(tab.reveal?.nonce);
  useEffect(() => {
    if (!tab.reveal || tab.reveal.nonce === lastReveal.current) return;
    lastReveal.current = tab.reveal.nonce;
    if (tab.compare) setSides({ left: tab.revealLeft ?? { loc: tab.reveal.loc, nonce: Date.now(), follow: true }, right: tab.reveal });
  }, [tab.reveal?.nonce]);

  const strip = !tab.external && (
    <VersionStrip
      tab={tab}
      terminology={p.terminology}
      versionsKey={p.versionsKey}
      cited={p.citedRevs.get(tab.path)}
      citations={allCites}
      onPick={(rev) => (tab.compare ? p.onCompare(tab, rev ?? tab.compare) : p.onChangeRev(tab, rev))}
      onCompare={(rev) => p.onCompare(tab, rev)}
      onOpenCitation={p.onOpenCitation}
      onRestore={(rev) => p.onRestore(tab, rev)}
      versionDate={p.versionDate}
    />
  );

  const label = (rev?: string) => (rev ? versionBadge(p.terminology, rev, p.versionDate(rev)) : term(p.terminology, 'latest'));
  const error = main.error ?? left.error;
  let body: React.ReactNode;
  if (error) {
    body = (
      <div className="empty">
        <h3>Couldn't open {basename(tab.path)}</h3>
        <div>{error}</div>
      </div>
    );
  } else if (!mainData || (tab.compare && !leftData)) {
    body = <Loading name={basename(tab.path)} source={{ path: tab.path, external: tab.external, rev: tab.rev }} />;
  } else if (tab.compare && leftData) {
    const head = (
      <CompareBar
        tab={tab}
        terminology={p.terminology}
        versionsKey={p.versionsKey}
        versionDate={p.versionDate}
        onLeft={(rev) => p.onCompare(tab, rev ?? LATEST)}
        onRight={(rev) => p.onChangeRev(tab, rev)}
        onSwap={() => {
          p.onCompare(tab, tab.rev ?? LATEST);
          p.onChangeRev(tab, leftRev);
        }}
        onStop={() => p.onCompare(tab, undefined)}
      />
    );
    body =
      !isCanvas(tab.path) && (kind === 'code' || kind === 'markdown') ? (
        <div className="compare-wrap">
          {head}
          <DiffViewer left={leftData} right={mainData} path={tab.path} reveal={sides.right} />
        </div>
      ) : (
        <div className="compare-wrap">
          {head}
          <div className="compare-split">
            <div className="side">
              <CiteModeContext.Provider value={{ mode: p.citeMode, setMode: p.onCiteMode, pinnedOnly: true, hidden: tab.review || READ_ONLY, onEmbed: () => p.onCite(leftTab, true) }}>
              <ViewerBody
                kind={tab.kind}
                path={tab.path}
                data={leftData}
                marks={marksFor(p.citations, tab.path, leftRev)}
                onMark={onMark}
                onCite={() => p.onCite(leftTab)}
                zoom={p.docZoom}
                onZoom={p.onDocZoom}
                reveal={sides.left}
                noteCallbacks={p.noteCallbacks(tab.path)}
                handle={(h) => p.registerHandle(leftTab.id, h)}
              />
              </CiteModeContext.Provider>
            </div>
            <div className="side">
              <ViewerBody
                kind={tab.kind}
                path={tab.path}
                data={mainData}
                marks={marks}
                onMark={onMark}
                reveal={sides.right ?? tab.reveal}
                onPlace={onPlace}
                noteCallbacks={p.noteCallbacks(tab.path)}
                onCite={() => p.onCite(tab)}
                handle={(h) => p.registerHandle(tab.id, h)}
                zoom={p.docZoom}
                onZoom={p.onDocZoom}
              />
            </div>
          </div>
        </div>
      );
  } else {
    body = (
      <ViewerBody
        kind={kind}
        path={tab.path}
        data={mainData}
        reveal={tab.reveal}
        onPlace={onPlace}
        noteCallbacks={p.noteCallbacks(tab.path)}
        onEdit={!READ_ONLY && !tab.rev && !tab.external ? () => p.onEditInNotes(tab.path) : undefined}
        marks={marks}
        onMark={onMark}
        onCite={() => p.onCite(tab)}
        handle={(h) => p.registerHandle(tab.id, h)}
        zoom={p.docZoom}
        onZoom={p.onDocZoom}
      />
    );
  }

  return (
    <div ref={root} className={'viewer' + (visible ? '' : ' hidden')}>
      {chip && (
        <div key={chip.key} className={'version-chip ' + (chip.later ? 'later' : 'earlier')} aria-live="polite">
          <span className={'vc-label' + (chip.later ? '' : ' target')}>{label(chip.later ? chip.from : chip.to)}</span>
          <span className="vc-track" aria-hidden="true">
            <span className="vc-dot" />
          </span>
          <span className={'vc-label' + (chip.later ? ' target' : '')}>{label(chip.later ? chip.to : chip.from)}</span>
          <span className="sr-only">
            {label(chip.from)} to {label(chip.to)}
          </span>
        </div>
      )}
      <CiteModeContext.Provider value={{ mode: p.citeMode, setMode: p.onCiteMode, pinnedOnly: !!tab.rev, hidden: tab.review || isItem || READ_ONLY, onEmbed: () => p.onCite(tab, true) }}>{body}</CiteModeContext.Provider>
      {strip}
    </div>
  );
}

/** Over a comparison: which version each side shows, each picked from the file's versions. */
function CompareBar({
  tab,
  terminology,
  versionsKey,
  versionDate,
  onLeft,
  onRight,
  onSwap,
  onStop,
}: {
  tab: DocTab;
  terminology: Terminology;
  versionsKey: number;
  versionDate(sha: string): string | undefined;
  onLeft(rev: string | undefined): void;
  onRight(rev: string | undefined): void;
  onSwap(): void;
  onStop(): void;
}) {
  const [versions, setVersions] = useState<Version[]>([]);
  useEffect(() => {
    api.versions(tab.path).then(setVersions, () => setVersions([]));
  }, [tab.path, versionsKey]);
  const git = terminology === 'git';
  const name = (v: Version) => `${git ? v.sha.slice(0, 7) : longDate(v.date)} · ${v.message}`;
  // Links can carry short SHAs; show them as the full version they stand for.
  const full = (rev?: string) => (rev ? (versions.find((v) => v.sha.startsWith(rev))?.sha ?? rev) : '');
  const picker = (side: 'left' | 'right', rev: string | undefined, onPick: (rev: string | undefined) => void) => {
    const value = full(rev);
    return (
      <label className="compare-pick">
        <span className="compare-side">{side === 'left' ? 'Left' : 'Right'}</span>
        <select aria-label={`Version on the ${side}`} value={value} onChange={(e) => onPick(e.target.value || undefined)}>
          <option value="">{term(terminology, 'latest')}</option>
          {value && !versions.some((v) => v.sha === value) && <option value={value}>{!git && versionDate(value) ? longDate(versionDate(value)!) : value.slice(0, 7)}</option>}
          {versions.map((v) => (
            <option key={v.sha} value={v.sha}>{name(v)}</option>
          ))}
        </select>
      </label>
    );
  };
  return (
    <div className="compare-head">
      {picker('left', tab.compare === LATEST ? undefined : tab.compare, onLeft)}
      <button className="icon" title="Swap sides" aria-label="Swap sides" onClick={onSwap}>⇄</button>
      {picker('right', tab.rev, onRight)}
      <button className="outline" onClick={onStop}>Stop comparing</button>
    </div>
  );
}

function VersionStrip({
  tab,
  terminology,
  versionsKey,
  cited,
  citations,
  onPick,
  onCompare,
  onOpenCitation,
  onRestore,
  versionDate,
}: {
  tab: DocTab;
  terminology: Terminology;
  versionsKey: number;
  cited?: Set<string>;
  citations: Citation[];
  onPick(rev: string | undefined): void;
  onCompare(rev: string | undefined): void;
  onOpenCitation(c: Citation): void;
  onRestore(rev: string): void;
  versionDate(sha: string): string | undefined;
}) {
  const [versions, setVersions] = useState<Version[]>([]);
  const [showCites, setShowCites] = useState(false);
  useEffect(() => {
    api.versions(tab.path).then((v) => setVersions(v.slice().reverse()), () => setVersions([]));
  }, [tab.path, versionsKey]);
  useEffect(() => {
    if (!showCites) return;
    const close = (e: MouseEvent) => !(e.target as HTMLElement).closest('.cite-list, .strip-btn') && setShowCites(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [showCites]);
  // A version of the workspace that didn't change this file shows it as the version before had it.
  const placeOf = (rev: string): number => {
    const own = versions.findIndex((v) => v.sha.startsWith(rev));
    const when = own < 0 && versionDate(rev);
    return when ? versions.filter((v) => Date.parse(v.date) <= Date.parse(when)).length - 1 : own;
  };
  const shownAt = tab.rev ? placeOf(tab.rev) : -1;
  const comparedAt = tab.compare && tab.compare !== LATEST ? placeOf(tab.compare) : -1;
  if (versions.length === 0 && citations.length === 0) return null;
  const n = versions.length;
  const pos = (i: number) => (n === 0 ? 100 : (i / n) * 100);
  const isCited = (sha: string) => [...(cited ?? [])].some((c) => sha.startsWith(c));
  // When comparing, the strip edits the left side; otherwise it switches the shown version.
  const startCompare = async () => {
    let current = tab.rev ? shownAt : versions.length;
    // The latest file with no unsaved edits is the same as its last version: start one further back.
    if (!tab.rev && current > 1 && !(await api.fileChangedSince(tab.path, versions[current - 1].sha).catch(() => true))) current--;
    // Nothing older than the oldest version: the other side is the next one (or the latest).
    if (current <= 0) return onCompare(versions[1]?.sha ?? LATEST);
    const before = versions[current - 1];
    if (before) onCompare(before.sha);
  };
  const notes = new Set(citations.map((c) => c.note)).size;
  return (
    <div className="vstrip" style={{ position: 'relative' }}>
      <span>{term(terminology, 'history')}</span>
      <div className="track">
        <div className="line" />
        {versions.map((v, i) => (
          <button
            key={v.sha}
            className={
              'vdot' +
              (isCited(v.sha) ? ' cited' : '') +
              (i === shownAt ? ' current' : '') +
              (i === comparedAt ? ' compare' : '')
            }
            style={{ left: `${pos(i)}%` }}
            title={`${terminology === 'git' ? v.sha.slice(0, 7) + ' · ' : ''}${longDate(v.date)}${v.author ? ` · ${v.author}` : ''}\n${v.message}${tab.compare ? '\nClick to compare against this version' : ''}`}
            onClick={() => onPick(v.sha)}
          />
        ))}
        <button className={'vdot' + (!tab.rev ? ' current' : '')} style={{ left: '100%' }} title={term(terminology, 'latest')} onClick={() => onPick(undefined)} />
      </div>
      <span>{term(terminology, 'latest')}</span>
      {versions.length > 0 && (
        <button
          className={'strip-btn' + (tab.compare ? ' on' : '')}
          title="Compare two versions side by side"
          onClick={() => (tab.compare ? onCompare(undefined) : void startCompare())}
        >
          <Icon name="compare" size={12} /> Compare
        </button>
      )}
      {tab.rev && !tab.compare && !READ_ONLY && (
        <button
          className="strip-btn"
          title={ON_WEB ? 'Put the file back as it was in this version, for everyone' : 'Put the file back as it was in this version, as an unsaved change'}
          onClick={() => onRestore(tab.rev!)}
        >
          <Icon name="undo" size={12} /> Restore this version
        </button>
      )}
      {citations.length > 0 && (
        <button className={'strip-btn' + (showCites ? ' on' : '')} title="Notes that cite this file" onClick={() => setShowCites(!showCites)}>
          <Icon name="bookmark" size={12} /> Cited in {notes} {notes === 1 ? 'note' : 'notes'}
        </button>
      )}
      {showCites && (
        <div className="popover cite-list" style={{ top: 24, right: 8 }}>
          {citations.map((c, i) => {
            const ref = parseDestination(c.dest);
            const pinned = ref?.rev ? ` · ${versionBadge(terminology, ref.rev, versionDate(ref.rev))}` : '';
            return (
              <button
                key={i}
                className="menu-item"
                onClick={() => {
                  setShowCites(false);
                  onOpenCitation(c);
                }}
              >
                <span><Icon name="bookmark" size={12} /> {c.label}</span>
                <span className="where">{basename(c.note)} · line {c.line}{pinned}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
