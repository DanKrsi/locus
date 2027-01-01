// The workspace window (UI spec §3.2): every file, now or as it was in any version, what differs
// from another version, and putting files, folders or everything back.
import { useEffect, useMemo, useRef, useState } from 'react';
import { isCanvas } from '../core/canvas';
import { basename, fileKind } from '../core/link';
import { isMapItem } from '../core/mapitem';
import type { FileChange, RestorePlan, Terminology, Version } from '../shared/api';
import { api, ON_WEB, READ_ONLY } from './api';
import { Icon, kindIcon } from './icons';
import { longDate, term } from './terms';

/** What the files are compared with: as they are now, the version before, or a version picked. */
const NOW = 'now';
const BEFORE = 'before';

type Mark = 'changed' | 'new' | 'deleted' | 'moved' | 'absent' | 'gone';
interface Row {
  path: string;
  mark?: Mark;
  /** Its name in the other version, when it was moved between them. */
  other?: string;
}

const MARKS: Record<Mark, [string, string]> = {
  changed: ['changed', 'mark'],
  new: ['new', 'accent'],
  deleted: ['deleted later', 'danger'],
  moved: ['moved', 'muted'],
  absent: ['not in this version', 'muted'],
  gone: ['deleted', 'danger'],
};

/** The website saves by itself all the time, so what counts there is the last version someone named. */
const LAST = ON_WEB ? 'the last named version' : 'the last version';
/** Who made it is shown beside it. */
const saidBy = (v: Version) => (ON_WEB && v.author ? v.message.replace(/^(Automatic version) \((.*), in a browser\)$/, '$1') : v.message);

const fileIcon = (path: string) => (isCanvas(path) ? 'flow' : isMapItem(path) ? 'map' : kindIcon(fileKind(path)));
const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const ipcText = (e: unknown) => String((e as Error).message).replace(/^Error invoking remote method 'api': (\w*Error: )?/, '');

/** Where the window was left, so opening a file from it and coming back carries on there. */
interface Left {
  root: string;
  selected: string | null;
  base: string;
  only: boolean;
  auto: boolean;
  open: Set<string>;
}
let left: Left | null = null;

export interface RestoreRequest {
  rev: string;
  /** null: the whole workspace. */
  paths: string[] | null;
  takeOutExtra: boolean;
}

interface Props {
  root: string;
  name: string;
  terminology: Terminology;
  versions: Version[];
  /** Version to start on, when it is opened from somewhere that shows one. */
  initial?: string;
  /** Opens a file: as it is now (no version), or as it was. */
  onOpen(path: string, rev: string | undefined): void;
  /** Two versions of a file side by side; `newer` undefined is the file as it is now. */
  onCompare(path: string, older: string, newer: string | undefined): void;
  onRestore(r: RestoreRequest): void;
  onSaveVersion(): void;
  onShare(): void;
  onClose(): void;
}

export function WorkspaceDialog(p: Props) {
  const git = p.terminology === 'git';
  const was = left?.root === p.root ? left : null;
  const known = (sha: string | null | undefined) => (sha && p.versions.find((v) => v.sha.startsWith(sha))?.sha) || null;
  const [selected, setSelected] = useState<string | null>(p.initial ? known(p.initial) : known(was?.selected));
  const [base, setBase] = useState(was?.base ?? NOW);
  const [only, setOnly] = useState(was?.only ?? false);
  const [auto, setAuto] = useState(was?.auto ?? ON_WEB);
  const [open, setOpen] = useState<Set<string>>(was?.open ?? new Set());
  const [filter, setFilter] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [unsaved, setUnsaved] = useState<number | null>(null);
  /** The version the files as they are now are measured against. */
  const [head, setHead] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ paths: string[] | null; plan: RestorePlan } | null>(null);
  left = { root: p.root, selected, base, only, auto, open };

  const current = p.versions.find((v) => v.sha === selected);
  const index = selected ? p.versions.findIndex((v) => v.sha === selected) : -1;
  const compared = p.versions.find((v) => v.sha === base);
  // "Now" beside the files as they are now means the last version: what hasn't been saved yet.
  const latest = !selected;
  /** On the website: no version has a name yet, so there is nothing to measure the files against. */
  const nameless = ON_WEB && !p.versions.some((v) => !v.auto);
  /** On the website others save while this is open. */
  const newest = ON_WEB ? p.versions[0]?.sha : undefined;

  useEffect(() => {
    api.uncommitted().then((c) => setUnsaved(c.filter((f) => !f.path.startsWith('/.locus/')).length), () => setUnsaved(null));
    if (ON_WEB) setHead(p.versions.find((v) => !v.auto)?.sha ?? null);
    else api.head().then(setHead, () => setHead(null));
  }, [newest]);

  const pick = (sha: string | null) => {
    setSelected(sha);
    setPicked(new Set());
    if (base === sha) setBase(NOW);
  };

  /** Which way round the two versions being compared are, oldest first; `to` undefined is now. */
  const span = (): { from: string; to?: string; showsNewer: boolean } | null => {
    if (latest) return compared ? { from: compared.sha, showsNewer: true } : null;
    if (base === NOW) return { from: selected!, showsNewer: false };
    if (!compared) return current?.parent ? { from: current.parent, to: selected!, showsNewer: true } : null;
    return p.versions.indexOf(compared) > index ? { from: compared.sha, to: selected!, showsNewer: true } : { from: selected!, to: compared.sha, showsNewer: false };
  };

  const listedFor = useRef('');
  useEffect(() => {
    let cancelled = false;
    if (listedFor.current !== `${selected}|${base}`) setRows(null);
    listedFor.current = `${selected}|${base}`;
    setError(null);
    (async () => {
      const files = await api.listFiles(selected ?? undefined);
      const s = span();
      const changes: FileChange[] = s ? await api.changesBetween(s.from, s.to) : latest ? (nameless ? [] : await api.uncommitted()) : await api.versionChanges(selected!);
      const newer = s ? s.showsNewer : true;
      const byPath = new Map<string, Row>(files.map((path) => [path, { path }]));
      const set = (path: string, mark: Mark, other?: string) => !path.startsWith('/.locus/') && byPath.set(path, { path, mark, other });
      for (const c of changes) {
        if (c.kind === 'renamed') set(newer ? c.path : c.from!, 'moved', newer ? c.from : c.path);
        else if (c.kind === 'modified') set(c.path, 'changed');
        else if (c.kind === 'deleted') set(c.path, newer ? 'gone' : 'deleted');
        else set(c.path, newer ? 'new' : 'absent');
      }
      const list = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
      if (!cancelled) setRows(list);
    })().catch((e) => !cancelled && setError(ipcText(e)));
    return () => {
      cancelled = true;
    };
  }, [selected, base, newest]);

  const box = useRef<HTMLInputElement>(null);
  useEffect(() => box.current?.focus(), []);
  const confirming = useRef(false);
  confirming.current = !!confirm;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (confirming.current) setConfirm(null);
      else p.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const query = filter.trim().toLowerCase();
  const shown = useMemo(() => (rows ?? []).filter((r) => (!only || r.mark) && (!query || r.path.toLowerCase().includes(query))), [rows, only, query]);
  const totals = useMemo(() => {
    const t = new Map<Mark, number>();
    for (const r of rows ?? []) if (r.mark) t.set(r.mark, (t.get(r.mark) ?? 0) + 1);
    return t;
  }, [rows]);

  /** Folders with the files under each, for their counts and checkboxes. */
  const folders = useMemo(() => {
    const m = new Map<string, Row[]>();
    for (const r of shown) {
      const parts = r.path.split('/').slice(1, -1);
      parts.forEach((_, d) => {
        const f = parts.slice(0, d + 1).join('/');
        m.set(f, [...(m.get(f) ?? []), r]);
      });
    }
    return m;
  }, [shown]);
  // A short list needs no folding: a search, or what differs.
  const unfolded = (folder: string) => open.has(folder) || !!query || (only && shown.length <= 60);

  const toggle = (paths: string[]) =>
    setPicked((old) => {
      const next = new Set(old);
      const all = paths.every((x) => next.has(x));
      for (const x of paths) all ? next.delete(x) : next.add(x);
      return next;
    });

  const openRow = (r: Row) => {
    const s = span();
    if (r.mark === 'gone') return p.onOpen(r.path, s?.from ?? head ?? undefined);
    if (r.mark === 'absent') return p.onOpen(r.path, s?.to);
    p.onOpen(r.path, selected ?? undefined);
  };

  /** The two sides to compare for a file, when it is in both. */
  const sides = (r: Row): [string, string, string | undefined] | null => {
    if (r.mark !== 'changed' && r.mark !== 'moved') return null;
    const s = span();
    const older = s?.from ?? (latest ? head : null);
    const newer = s ? s.to : selected ?? undefined;
    // A moved file is found under its old name from where it is now, so only when one side is now.
    if (r.mark === 'moved' && newer) return null;
    return older ? [s && !s.showsNewer && r.other ? r.other : r.path, older, newer] : null;
  };

  const askRestore = async (paths: string[] | null) => {
    try {
      setConfirm({ paths, plan: await api.planRestore(selected!, paths) });
    } catch (e) {
      setError(ipcText(e));
    }
  };

  const badge = (r: Row) => {
    if (!r.mark) return null;
    const [text, tone] = MARKS[r.mark];
    return (
      <span className={`badge ${tone}`} title={r.other ? `${r.other.slice(1)} in the other version` : undefined}>
        {r.mark === 'moved' && r.other ? `moved · ${basename(r.other)}` : text}
      </span>
    );
  };

  const fileRow = (r: Row, indent: number) => {
    const pair = sides(r);
    return (
      <div key={r.path} className={'tree-row' + (r.mark === 'absent' || r.mark === 'gone' ? ' ghost openable' : '')} style={{ paddingLeft: 8 + indent * 18 }} onClick={() => openRow(r)} title={r.path.slice(1)}>
        {!latest && !READ_ONLY && <input type="checkbox" aria-label={`Choose ${basename(r.path)}`} checked={picked.has(r.path)} onClick={(e) => e.stopPropagation()} onChange={() => toggle([r.path])} />}
        <Icon name={fileIcon(r.path)} />
        <span className="name">{basename(r.path)}</span>
        {query && <span className="muted where">{r.path.slice(1, -basename(r.path).length - 1)}</span>}
        <span className="spacer" />
        {pair && (
          <button className="row-btn" title="See the two versions side by side" onClick={(e) => { e.stopPropagation(); p.onCompare(...pair); }}>
            <Icon name="compare" size={12} /> Compare
          </button>
        )}
        {!latest && !READ_ONLY && r.mark !== 'absent' && r.mark !== 'gone' && (
          <button className="row-btn" title="Put this file back as it was in this version" onClick={(e) => { e.stopPropagation(); void askRestore([r.path]); }}>
            <Icon name="undo" size={12} /> Restore
          </button>
        )}
        {badge(r)}
      </div>
    );
  };

  const tree: React.ReactNode[] = [];
  const seen = new Set<string>();
  for (const r of shown) {
    if (query) {
      tree.push(fileRow(r, 0));
      continue;
    }
    const parts = r.path.split('/').slice(1);
    let hidden = false;
    for (let d = 1; d < parts.length && !hidden; d++) {
      const folder = parts.slice(0, d).join('/');
      hidden = !unfolded(folder);
      if (seen.has(folder)) continue;
      seen.add(folder);
      const under = folders.get(folder)!;
      const differ = under.filter((x) => x.mark).length;
      const chosen = under.filter((x) => picked.has(x.path)).length;
      tree.push(
        <div
          key={'d:' + folder}
          className="tree-row folder"
          style={{ paddingLeft: 8 + (d - 1) * 18 }}
          aria-expanded={!hidden}
          onClick={() => setOpen((o) => { const n = new Set(o); if (!n.delete(folder)) n.add(folder); return n; })}
        >
          {!latest && !READ_ONLY && (
            <input
              type="checkbox"
              aria-label={`Choose the folder ${parts[d - 1]}`}
              checked={chosen === under.length}
              ref={(el) => { if (el) el.indeterminate = chosen > 0 && chosen < under.length; }}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggle(under.map((x) => x.path))}
            />
          )}
          <span className={'fold' + (hidden ? '' : ' open')}><Icon name="chevron" size={12} /></span>
          <Icon name={hidden ? 'folder' : 'folderOpen'} />
          <span className="name">{parts[d - 1]}</span>
          <span className="muted count">{count(under.length, 'file')}</span>
          <span className="spacer" />
          {hidden && differ > 0 && <span className="muted count">{differ} different</span>}
        </div>,
      );
    }
    if (!hidden) tree.push(fileRow(r, parts.length - 1));
  }

  const autos = p.versions.filter((v) => v.auto).length;
  const listed = p.versions.filter((v) => auto || !v.auto || v.sha === selected);
  const label = (v: Version) => `${git ? `${v.sha.slice(0, 7)} · ` : ''}${longDate(v.date)} · ${saidBy(v)}${ON_WEB && v.author ? ` (${v.author})` : ''}`;
  const summary = (['changed', 'moved', 'new', 'deleted', 'gone', 'absent'] as Mark[]).filter((m) => totals.get(m)).map((m) => `${totals.get(m)} ${MARKS[m][0]}`).join(' · ');

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="locus-dialog workspace-dialog">
        <div className="dialog-head">
          <h2>{term(p.terminology, 'workspace')}</h2>
          <span className="muted ws-path" title={p.root}>{p.name}</span>
          <div className="spacer" />
          {!ON_WEB && <button className="outline" onClick={p.onShare} title="Send this workspace to someone, or keep a copy online">
            <Icon name="share" /> {term(p.terminology, 'share')}…
          </button>}
          <button className="icon" title="Close (Esc)" aria-label="Close" onClick={p.onClose}><Icon name="x" /></button>
        </div>
        <div className="history-cols">
          <div className="history-list">
            <button className={'history-item' + (latest ? ' selected' : '')} onClick={() => pick(null)}>
              <span className="msg">{git ? term('git', 'latest') : 'As it is now'}</span>
              <span className="when">{unsaved === null ? '' : ON_WEB ? (nameless ? 'No version has a name yet' : unsaved ? `${count(unsaved, 'file')} changed since ${LAST}` : `Nothing new since ${LAST}`) : unsaved ? `${count(unsaved, 'file')} not saved in a version yet` : 'Everything is saved in a version'}</span>
            </button>
            {listed.map((v) => (
              <button key={v.sha} className={'history-item' + (v.sha === selected ? ' selected' : '')} onClick={() => pick(v.sha)}>
                <span className="msg">{git && <span className="mono sha">{v.sha.slice(0, 7)}</span>}{saidBy(v)}</span>
                <span className="when">{longDate(v.date)}{ON_WEB && v.author && ` · ${v.author}`}{v.auto && !ON_WEB && <span className="badge muted">{git ? 'auto-commit' : 'automatic'}</span>}</span>
              </button>
            ))}
            {autos > 0 && (
              <button className="history-more" title={ON_WEB ? 'Locus saves these by itself, shortly after someone changes something' : 'Locus saves these by itself: when you cite a file, move one, or restore an older version'} onClick={() => setAuto(!auto)}>
                {auto ? 'Hide' : 'Show'} {count(autos, 'automatic version')}
              </button>
            )}
          </div>
          <div className="ws-files">
            <div className="ws-tools">
              <input ref={box} placeholder="Find a file by name" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <label className="ws-base">
                <span className="muted">Compared with</span>
                <select aria-label="Compared with" value={!latest && base === NOW ? NOW : compared ? base : latest ? NOW : BEFORE}
                  onChange={(e) => { setBase(e.target.value); if (e.target.value !== NOW) setOnly(true); }}>
                  <option value={NOW}>{latest ? LAST : 'the files now'}</option>
                  {!latest && <option value={BEFORE}>the version before it</option>}
                  {p.versions.filter((v) => v.sha !== selected && (auto || !v.auto || v.sha === base)).map((v) => <option key={v.sha} value={v.sha}>{label(v)}</option>)}
                </select>
              </label>
              <label className="ws-only"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> Only what’s different</label>
            </div>
            <div className="muted ws-summary">
              {error ? '' : rows === null ? 'Loading…' : summary || (latest && !compared ? (nameless ? 'No version has a name yet. Pick one under “Compared with” to see what changed since.' : `Nothing has changed since ${LAST}.`) : 'The two are the same.')}
            </div>
            <div className="tree ws-tree">
              {error ? <div className="ws-error">{error}</div> : rows && !tree.length ? <div className="muted" style={{ padding: 8 }}>{query ? 'No files match.' : only ? 'No files are different. Untick “Only what’s different” to see them all.' : 'No files.'}</div> : tree}
            </div>
          </div>
        </div>
        <div className="dialog-foot">
          <span className="muted ws-hint">
            {latest ? 'Click a file to open it. Pick a version on the left to see the workspace as it was.' : `Click a file to open it as it was${current ? ` on ${longDate(current.date)}` : ''}. ${READ_ONLY ? '' : 'Tick files or folders to restore them.'}`}
          </span>
          <div className="spacer" />
          {latest && !!unsaved && !READ_ONLY && <button className="outline" onClick={p.onSaveVersion}><Icon name="save" /> {term(p.terminology, 'saveVersion')}</button>}
          {!latest && !READ_ONLY && (
            <>
              <button className="outline" onClick={() => void askRestore(null)}><Icon name="history" /> Restore everything…</button>
              <button className="primary" disabled={!picked.size} onClick={() => void askRestore([...picked])}><Icon name="undo" /> Restore selected{picked.size ? ` (${picked.size})` : ''}…</button>
            </>
          )}
        </div>
      </div>
      {confirm && current && (
        <RestoreConfirm
          version={current}
          paths={confirm.paths}
          plan={confirm.plan}
          onCancel={() => setConfirm(null)}
          onRestore={(takeOutExtra) => {
            setConfirm(null);
            p.onRestore({ rev: current.sha, paths: confirm.paths, takeOutExtra });
          }}
        />
      )}
    </div>
  );
}

function RestoreConfirm({ version, paths, plan, onCancel, onRestore }: { version: Version; paths: string[] | null; plan: RestorePlan; onCancel(): void; onRestore(takeOutExtra: boolean): void }) {
  // An automatic version often holds only part of the work of its day, so what it lacks stays.
  const [takeOut, setTakeOut] = useState(!version.auto && plan.extra.length > 0);
  const nothing = !plan.changed.length && !plan.back.length && !plan.extra.length;
  const idle = nothing || (!plan.changed.length && !plan.back.length && !takeOut);
  const names = (list: string[]) => (
    <ul className="restore-names">
      {list.slice(0, 6).map((f) => <li key={f}>{f.slice(1)}</li>)}
      {list.length > 6 && <li>and {list.length - 6} more</li>}
    </ul>
  );
  const what = !paths ? 'the whole workspace' : paths.length === 1 ? basename(paths[0]) : count(paths.length, 'file');
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className="backdrop inner" onMouseDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onCancel(); }}>
      <div className="locus-dialog restore-confirm" role="alertdialog" aria-label="Restore">
        <div className="dialog-head"><h2>{nothing ? 'Nothing to restore' : `Restore ${what}?`}</h2></div>
        <div className="dialog-body">
          {nothing ? (
            <div>{paths ? 'What you chose is' : 'The workspace is'} already the same as in the version of {longDate(version.date)}.</div>
          ) : (
            <>
              <div>Back to the version of {longDate(version.date)}:</div>
              {plan.changed.length > 0 && <div><b>{count(plan.changed.length, 'file')}</b> {plan.changed.length === 1 ? 'goes' : 'go'} back to the older contents{names(plan.changed.map((c) => c.path))}</div>}
              {plan.back.length > 0 && <div><b>{count(plan.back.length, 'missing file')}</b> {plan.back.length === 1 ? 'comes' : 'come'} back{names(plan.back.map((c) => c.path))}</div>}
              {plan.extra.length > 0 && (
                <div>
                  <label className="ws-only">
                    <input type="checkbox" checked={takeOut} onChange={(e) => setTakeOut(e.target.checked)} />
                    <span>Also remove <b>{count(plan.extra.length, 'file')}</b> that {plan.extra.length === 1 ? 'isn’t' : 'aren’t'} in this version {ON_WEB ? '(the version history keeps a copy)' : '(to the Recycle Bin)'}</span>
                  </label>
                  {names(plan.extra)}
                </div>
              )}
              <div className="muted">{ON_WEB ? 'This changes the files for everyone straight away. The files as they are now stay in the version history, so you can always come back to them. Undo is offered straight after.' : 'Everything as it is now is saved as an automatic version first, so you can always come back to it. Undo is offered straight after.'}</div>
            </>
          )}
        </div>
        <div className="dialog-foot">
          <button ref={cancel} className="outline" onClick={onCancel}>{nothing ? 'Close' : 'Cancel'}</button>
          {!nothing && <button className="primary" disabled={idle} onClick={() => onRestore(takeOut)}>Restore</button>}
        </div>
      </div>
    </div>
  );
}
