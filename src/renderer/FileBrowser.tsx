import { useEffect, useMemo, useRef, useState } from 'react';
import { isCanvas } from '../core/canvas';
import { basename, fileKind } from '../core/link';
import type { FileChange, Terminology, Version } from '../shared/api';
import { api, ON_WEB, READ_ONLY } from './api';
import { freeName, picked } from './files';
import { Icon, kindIcon } from './icons';
import { longDate, term } from './terms';

type Mark = 'changed' | 'deleted' | 'notYet' | 'new';

interface Entry {
  path: string;
  mark?: Mark;
}

interface Props {
  terminology: Terminology;
  versions: Version[];
  /** Version to browse (undefined = latest). */
  rev?: string;
  onRevChange(rev: string | undefined): void;
  onOpen(path: string, rev: string | undefined): void;
  onOpenExternal(paths: string[]): void;
  onClose(): void;
  /** Moves a file or folder (latest version only); links to it are updated. */
  onRename(from: string, to: string): Promise<void>;
  /** Opens the version history. */
  onHistory?(): void;
  /** Which pane the file is for: notes lists only notes and flowcharts, at their latest version. */
  side?: 'notes' | 'documents';
  /** Picking a document for a link: the dialog's title, and which files can be chosen. */
  title?: string;
  accept?(path: string): boolean;
}

const forNotes = (path: string) => fileKind(path) === 'markdown' || isCanvas(path);

export function FileBrowser(p: Props) {
  const [files, setFiles] = useState<Entry[]>([]);
  const [filter, setFilter] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [reload, setReload] = useState(0);
  /** Files picked from this device, waiting for a folder (the website: a computer's own folder is simply used). */
  const [adding, setAdding] = useState<{ files: File[]; folder: string } | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const addFiles = async () => {
    if (!adding) return;
    const left: string[] = [];
    const last: string[] = [];
    for (const file of adding.files) {
      try {
        const { name, bytes } = await picked(file);
        const path = await freeName(adding.folder, name);
        await api.writeNewFile(path, bytes);
        last.push(path);
      } catch (e) {
        left.push(`${file.name}: ${(e as Error).message}`);
      }
    }
    localStorage.setItem('locus-add-folder', adding.folder);
    setAdding(null);
    setAddError(left.length ? left.join(' ') : null);
    setReload((r) => r + 1);
    if (last.length) setFilter(last.length === 1 ? basename(last[0]) : '');
    if (last.length > 1) setFolded((old) => new Set([...(old ?? [])].filter((f) => !`${adding.folder.slice(1)}/`.startsWith(f + '/'))));
  };
  /** Folders shown folded ("docs", "docs/old"). Every folder starts folded. */
  const [folded, setFolded] = useState<Set<string> | null>(null);
  const notesSide = p.side === 'notes';
  const accept = notesSide ? forNotes : p.accept;

  const commitRename = async () => {
    if (!renaming) return;
    const to = '/' + renaming.value.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const from = renaming.path;
    setRenaming(null);
    if (to !== from && to !== '/') {
      await p.onRename(from, to);
      setReload((r) => r + 1);
    }
  };

  /** Rename/move button, or the inline path editor while renaming. */
  const renameControl = (path: string) => {
    if (p.rev || READ_ONLY) return null;
    if (renaming?.path === path) {
      return (
        <input
          className="rename"
          autoFocus
          value={renaming.value}
          onClick={(e) => e.stopPropagation()}
          onFocus={(e) => {
            const v = e.target.value;
            const dot = v.lastIndexOf('.');
            e.target.setSelectionRange(v.lastIndexOf('/') + 1, dot > v.lastIndexOf('/') ? dot : v.length);
          }}
          onChange={(e) => setRenaming({ path, value: e.target.value })}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') void commitRename();
            if (e.key === 'Escape') setRenaming(null);
          }}
          onBlur={() => setRenaming(null)}
        />
      );
    }
    return (
      <button
        className="icon row-action"
        title="Rename or move (links to it are updated)"
        onClick={(e) => {
          e.stopPropagation();
          setRenaming({ path, value: path.slice(1) });
        }}
      >
        <Icon name="edit" size={14} />
      </button>
    );
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const now = await api.listFiles();
      if (!p.rev) {
        const changes = await api.uncommitted().catch(() => [] as FileChange[]);
        const added = new Set(changes.filter((c) => c.kind === 'untracked' || c.kind === 'added').map((c) => c.path));
        if (!cancelled) setFiles(now.map((path) => ({ path, mark: added.has(path) ? 'new' : undefined })));
        return;
      }
      const then = await api.listFiles(p.rev);
      const changes = await api.changesSince(p.rev);
      const byPath = new Map<string, Mark>();
      for (const c of changes) {
        if (c.kind === 'modified') byPath.set(c.path, 'changed');
        else if (c.kind === 'deleted') byPath.set(c.path, 'deleted');
        else if (c.kind === 'renamed' && c.from) byPath.set(c.from, 'deleted');
      }
      const thenSet = new Set(then);
      const entries: Entry[] = then.map((path) => ({ path, mark: byPath.get(path) }));
      for (const path of now) if (!thenSet.has(path)) entries.push({ path, mark: 'notYet' });
      entries.sort((a, b) => a.path.localeCompare(b.path));
      if (!cancelled) setFiles(entries);
    })();
    return () => {
      cancelled = true;
    };
  }, [p.rev, reload]);

  useEffect(() => inputRef.current?.focus(), []);

  // Esc closes the dialog even when focus has left it (e.g. after a rename).
  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !renamingRef.current) p.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** The files this dialog offers; folders and their counts are made from these alone. */
  const allowed = useMemo(() => (accept ? files.filter((f) => accept(f.path)) : files), [files, accept]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return allowed;
    return allowed.filter((f) => f.path.toLowerCase().includes(q)).sort((a, b) => {
      const an = basename(a.path).toLowerCase().includes(q) ? 0 : 1;
      const bn = basename(b.path).toLowerCase().includes(q) ? 0 : 1;
      return an - bn || a.path.localeCompare(b.path);
    });
  }, [allowed, filter]);

  const folders = useMemo(() => {
    const count = new Map<string, number>();
    for (const f of allowed) {
      const parts = f.path.split('/').slice(1, -1);
      for (let d = 1; d <= parts.length; d++) count.set(parts.slice(0, d).join('/'), (count.get(parts.slice(0, d).join('/')) ?? 0) + 1);
    }
    return count;
  }, [allowed]);
  useEffect(() => {
    if (folded === null && allowed.length) setFolded(new Set(folders.keys()));
  }, [allowed]);
  const allFolders = useMemo(() => {
    const all = new Set<string>();
    for (const f of files) for (let i = f.path.lastIndexOf('/'); i > 0; i = f.path.lastIndexOf('/', i - 1)) all.add(f.path.slice(0, i));
    return [...all].sort((a, b) => a.localeCompare(b));
  }, [files]);
  const isFolded = (folder: string) => !!folded?.has(folder);
  const toggleFold = (folder: string) =>
    setFolded((old) => {
      const next = new Set(old);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });

  const openable = shown.filter((f) => f.mark !== 'notYet');
  const open = (e: Entry) => {
    if (e.mark === 'notYet') return;
    p.onOpen(e.path, p.rev);
  };

  const markBadge = (m?: Mark) => {
    if (m === 'changed') return <span className="badge mark">{term(p.terminology, 'changedSince')}</span>;
    if (m === 'deleted') return <span className="badge danger">{term(p.terminology, 'deletedLater')}</span>;
    if (m === 'notYet') return <span className="muted" style={{ fontSize: 12 }}>· {term(p.terminology, 'notYet')}</span>;
    if (m === 'new') return <span className="badge accent">{term(p.terminology, 'newSince')}</span>;
    return null;
  };

  // Flat list when filtering, folder tree otherwise.
  const rows: React.ReactNode[] = [];
  if (filter.trim()) {
    shown.forEach((f, i) =>
      rows.push(
        <div
          key={f.path}
          className={'tree-row' + (f.mark === 'notYet' ? ' ghost' : '')}
          style={openable[cursor] === f ? { background: 'var(--accent-soft)' } : undefined}
          onClick={() => open(f)}
        >
          <Icon name={isCanvas(f.path) ? 'flow' : kindIcon(fileKind(f.path))} />
          <span className="name">{basename(f.path)}</span>
          <span className="muted" style={{ fontSize: 12 }}>{f.path.slice(1, -basename(f.path).length - 1)}</span>
          <span className="spacer" />
          {markBadge(f.mark)}
          {f.mark !== 'notYet' && renameControl(f.path)}
        </div>,
      ),
    );
  } else {
    const seen = new Set<string>();
    for (const f of shown) {
      const parts = f.path.split('/').slice(1);
      let hidden = false;
      for (let d = 1; d < parts.length && !hidden; d++) {
        const folder = parts.slice(0, d).join('/');
        hidden = isFolded(folder);
        if (seen.has(folder)) continue;
        seen.add(folder);
        const n = folders.get(folder) ?? 0;
        rows.push(
          <div
            key={'d:' + folder}
            className="tree-row folder"
            style={{ paddingLeft: 8 + (d - 1) * 18 }}
            aria-expanded={!hidden}
            onClick={() => renaming?.path !== '/' + folder && toggleFold(folder)}
          >
            <span className={'fold' + (hidden ? '' : ' open')}><Icon name="chevron" size={12} /></span>
            <Icon name={hidden ? 'folder' : 'folderOpen'} />
            {renaming?.path === '/' + folder ? renameControl('/' + folder) : <span className="name">{parts[d - 1]}</span>}
            <span className="muted count">{n} {n === 1 ? 'file' : 'files'}</span>
            <span className="spacer" />
            {renaming?.path !== '/' + folder && renameControl('/' + folder)}
          </div>,
        );
      }
      if (hidden) continue;
      rows.push(
        <div
          key={f.path}
          className={'tree-row' + (f.mark === 'notYet' ? ' ghost' : '')}
          style={{ paddingLeft: 8 + (parts.length - 1) * 18 }}
          onClick={() => open(f)}
        >
          <Icon name={isCanvas(f.path) ? 'flow' : kindIcon(fileKind(f.path))} />
          {renaming?.path === f.path ? renameControl(f.path) : <span className="name">{basename(f.path)}</span>}
          <span className="spacer" />
          {markBadge(f.mark)}
          {f.mark !== 'notYet' && renaming?.path !== f.path && renameControl(f.path)}
        </div>,
      );
    }
  }

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="locus-dialog" onKeyDown={(e) => e.key === 'Escape' && p.onClose()}>
        <div className="dialog-head">
          <h2>{p.title ?? (notesSide ? 'Open a note or flowchart' : 'Open a document')}</h2>
          {!p.title && (
            <span className="muted" style={{ fontSize: 12.5 }}>
              {notesSide ? 'opens on the left to edit' : 'opens in the viewer on the right · notes and flowcharts read-only'}
            </span>
          )}
          <div className="spacer" />
          {!notesSide && (
            <>
              <span className="muted" style={{ fontSize: 12.5 }}>{term(p.terminology, 'showFolderAs')}</span>
              <select value={p.rev ?? ''} onChange={(e) => p.onRevChange(e.target.value || undefined)} style={{ maxWidth: 280 }}>
                <option value="">{term(p.terminology, 'latest')}</option>
                {p.versions.map((v) => (
                  <option key={v.sha} value={v.sha}>
                    {p.terminology === 'git' ? `${v.sha.slice(0, 7)} · ` : ''}
                    {longDate(v.date)} · {v.message}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        <div style={{ padding: '0 16px 10px' }}>
          <input
            ref={inputRef}
            style={{ width: '100%' }}
            placeholder="Find a file by name"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') setCursor((c) => Math.min(c + 1, openable.length - 1));
              else if (e.key === 'ArrowUp') setCursor((c) => Math.max(c - 1, 0));
              else if (e.key === 'Enter' && openable[cursor]) open(openable[cursor]);
            }}
          />
        </div>
        <div className="dialog-body tree" style={{ minHeight: 280 }}>
          {rows.length ? (
            rows
          ) : (
            <div className="muted" style={{ padding: 8 }}>
              {filter.trim() || !notesSide ? 'No files match.' : 'No notes or flowcharts yet. Start one with + or the flowchart button beside the tabs.'}
            </div>
          )}
        </div>
        {addError && <div className="error-text" role="alert" style={{ padding: '0 16px 8px' }}>{addError}</div>}
        {adding && (
          <div className="add-files">
            <span>Put {adding.files.length === 1 ? adding.files[0].name : `${adding.files.length} files`} in</span>
            <select aria-label="Folder" value={adding.folder} onChange={(e) => setAdding({ ...adding, folder: e.target.value })}>
              {[...new Set(['/files', ...allFolders])].map((f) => <option key={f} value={f}>{f.slice(1)}</option>)}
            </select>
            <button className="primary" onClick={() => void addFiles()}>Add</button>
            <button className="outline" onClick={() => setAdding(null)}>Cancel</button>
          </div>
        )}
        <div className="dialog-foot">
          {!filter.trim() && folders.size > 0 && (
            <>
              <button className="outline" title="Fold every folder" onClick={() => setFolded(new Set(folders.keys()))}>Collapse all</button>
              <button className="outline" title="Open every folder" onClick={() => setFolded(new Set())}>Expand all</button>
            </>
          )}
          {p.onHistory && (
            <button className="outline" onClick={p.onHistory} title="See what changed in each version">
              <Icon name="history" /> {term(p.terminology, 'history')}
            </button>
          )}
          {ON_WEB && !READ_ONLY && !notesSide && !p.rev && (
            <>
              <button className="outline" title="Copy photos or documents from this device into the workspace" onClick={() => picker.current?.click()}><Icon name="plus" /> Add files…</button>
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])];
                  e.target.value = '';
                  setAddError(null);
                  const usual = localStorage.getItem('locus-add-folder');
                  if (files.length) setAdding({ files, folder: usual && allFolders.includes(usual) ? usual : '/files' });
                }}
              />
            </>
          )}
          {!accept && !ON_WEB && (
            <button
              className="outline"
              onClick={async () => {
                const paths = await api.pickExternalFiles();
                if (paths.length) p.onOpenExternal(paths);
              }}
            >
              <Icon name="folderOpen" /> Browse this computer…
            </button>
          )}
          <div className="spacer" />
          <button className="outline" onClick={p.onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
