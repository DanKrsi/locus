import { useCallback, useEffect, useRef, useState } from 'react';
import {
  basename,
  defaultLabel,
  embedKind,
  escapeLabel,
  fileKind,
  formatReference,
  isEmbed,
  parseDestination,
  resolvePath,
  splitLinkTarget,
  type Heading,
  type Location,
  type Reference,
} from '../core/link';
import { mapLines } from '../core/remap';
import { extractLinks } from '../core/mdlinks';
import type { Citation, NoteLinkUpdate, RestoreResult, Settings, SharingInfo, SyncResult, UpdateStatus, Version, WorkspaceInfo } from '../shared/api';
import { ConflictDialog, GitHubOpenDialog, ShareDialog } from './ShareDialogs';
import { WorkspaceDialog, type RestoreRequest } from './WorkspaceDialog';
import { movedPath } from '../core/rewrite';
import { api, held, ON_WEB, OUTSIDE, READ_ONLY, shortSha, type SaveState } from './api';
import { DocsPane } from './docs/DocsPane';
import { FileBrowser } from './FileBrowser';
import { invalidateLatest, loadBytes, mimeFor } from './files';
import { locateQuote } from './viewers/pdf';
import { ConfirmDialog, type ConfirmRequest } from './menus';
import { findSlide, readSlides } from '../core/slides';
import { findParagraphs, quoteIn, readWord } from '../core/word';
import { checkLink, checkLinks, forgetAnswers, pinFor, updateFor, type CheckedLink } from './linkcheck';
import { linkNoteId, splitNoteId, withLinkNoteId } from '../core/noteid';
import { ReviewBar, UpkeepSummary, type ReviewChoice, type SummaryChoice } from './LinkUpkeep';
import { CitationEditor, type CitationTarget } from './CitationEditor';
import { SectionLink, Shortcuts } from './SectionLink';
import { ExportDialog } from './ExportDialog';
import type { CiteTarget } from './viewers/types';
import { Icon, Logo } from './icons';
import { newId, revealOf, type DocTab } from './model';
import { allLinks, applyClaudeChange, insertEmbed, insertReference, replaceLink, setActiveLink, showClaudeChange, undoClaudeChange, type LinkInfo, type RefStatus } from './notes/editor';
import { embedContent, embedReady, tableElement, type EmbedRequest } from './notes/embeds';
import type { EditorView } from '@codemirror/view';
import { renderHoverCard } from './notes/hoverCard';
import { NotesPane, type NotesHandle } from './notes/NotesPane';
import { ClaudePanel, type PanelChip } from './ClaudePanel';
import { longDate, term, versionBadge } from './terms';
import type { ViewerHandle } from './viewers/types';
import type { CiteMode } from './viewers/CiteButton';
import { stepZoom } from './zoom';
import { ClaudeDialog, claudeNeedsSetup } from './ClaudeDialog';
import { isCanvas } from '../core/canvas';
import { isLabels, isMapItem, itemPoints, labelsName, mapReference, mapTarget, targetItems, targetName, type MapTarget } from '../core/mapitem';
import { MAP_TAB, bridge, editItem, loadMap, mapState, mapUnsaved, resetMap, setMap, showTarget, useMapValue, type MapBridge } from './maps/store';
import { LabelDialog } from './maps/parts';
import { phonePictures } from '../core/phone';

interface Session {
  notes: string[];
  activeNote: string | null;
  docs: { path: string; external: boolean; rev?: string }[];
  activeDoc: number;
}

/** The note the demo workspace opens on. */
const DEMO_NOTE = '/notes/Start here.md';
const WAITING_NOTE = `A note was changed ${OUTSIDE} while you had unsaved changes. Choose what to keep in the bar above it first.`;

/** One of the links a notice is about: named in the notice, and marked in the note. */
interface NoticeLink {
  dest: string;
  label: string;
  /** What is the matter with this one, shown on hover. */
  hint?: string;
}

interface Notice {
  text: string;
  /** A second line: what the banner means, and what its button will do. */
  help?: string;
  danger?: boolean;
  /** Marks the banner that offers to fix moved links, so a later look can take it back. */
  kind?: 'moved';
  /** The links the notice is about, and the note they are in: named under the text, marked there. */
  links?: NoticeLink[];
  notePath?: string;
  actions?: { label: string; run(): void }[];
}

/** What went wrong in the main process, without Electron's wrapping. */
const ipcError = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '\w+': (\w*Error: )?/, '');

/** What a restore on the website means for the others, and what Undo does. */
function restoredForAll(r: RestoreResult): string {
  const asks = r.asks?.length ?? 0;
  const sent = r.waiting
    ? 'This hasn’t reached the others yet: it goes as soon as the shared files can be reached.'
    : asks
      ? `${r.asks!.slice(0, 3).map((f) => f.slice(1)).join(', ')}${asks > 3 ? ` and ${asks - 3} more` : ''} ${asks === 1 ? 'was' : 'were'} changed by someone else at the same moment, so Locus asks which to keep.${(r.at?.length ?? 0) + r.removed.length > asks ? ' The rest is restored for everyone.' : ''}`
      : 'Everyone has this now.';
  return `${sent} Undo puts back what was there a moment ago, except in files changed since. The files as they were are also in the version history, in the Workspace window.`;
}

/** The links of a note with these destinations, once each, as a notice names them. */
function noticeLinks(found: { dest: string; label: string; hint?: string }[], fallback: (dest: string) => string): NoticeLink[] {
  const seen = new Set<string>();
  const out: NoticeLink[] = [];
  for (const f of found) {
    if (seen.has(f.dest)) continue;
    seen.add(f.dest);
    out.push({ dest: f.dest, label: f.label.trim() || fallback(f.dest), hint: f.hint });
  }
  return out;
}

const THEMES = [
  { id: 'forest', name: 'Forest', colors: ['#1f5c45', '#8db596', '#c9a227'] },
  { id: 'ocean', name: 'Ocean', colors: ['#1d4f91', '#7fa3d1', '#d68c1e'] },
  { id: 'plum', name: 'Plum', colors: ['#5b3a82', '#b39ccf', '#c85a78'] },
  { id: 'terracotta', name: 'Terracotta', colors: ['#9c4221', '#d8a48c', '#1e8c82'] },
  { id: 'slate', name: 'Slate', colors: ['#36414d', '#9aa6b2', '#d4aa00'] },
];

const sessionKey = (root: string) => `session:${root}`;
const sameRev = (a?: string, b?: string) => (!a && !b) || (!!a && !!b && (a.startsWith(b) || b.startsWith(a)));

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [ws, setWs] = useState<WorkspaceInfo | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [versionsKey, setVersionsKey] = useState(0);
  /** Version the file browser shows; set when browsing from History, reset otherwise. */
  const [browserRev, setBrowserRev] = useState<string | undefined>();
  /** The workspace window, and the version it starts on when opened from one. */
  const [workspaceOpen, setWorkspaceOpen] = useState<{ rev?: string } | null>(null);
  const [docTabs, setDocTabs] = useState<DocTab[]>([]);
  const [activeDoc, setActiveDoc] = useState<string | null>(null);
  const [browser, setBrowser] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [updateLater, setUpdateLater] = useState(false);
  /** A question about something the app cannot take back on its own (restoring a file over itself). */
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  /** Bumped when files change on disk, so open documents read them again. */
  const [diskKey, setDiskKey] = useState(0);
  const [showShortcuts, setShowShortcuts] = useState(false);
  /** The section-link dialog: the note it was opened from, and that note as it is on screen. */
  const [sectionLink, setSectionLink] = useState<{ notePath: string; text: string } | null>(null);
  const [saveName, setSaveName] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; id: number } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef(notice);
  noticeRef.current = notice;
  /** A save running in the background (Record, Save version): shown with a moving bar until it ends. */
  const [busy, setBusy] = useState<{ text: string; count?: string; closing?: boolean } | null>(null);
  const busyRef = useRef(false);
  /** Locus was asked to close during a save: it closes once the save is done. */
  const closeAfter = useRef(false);
  /** Kind of link Cite inserts while viewing the latest version (older versions are always pinned). */
  const [citeMode, setCiteMode] = useState<CiteMode>(() => {
    try {
      return localStorage.getItem('citeMode') === 'pinned' ? 'pinned' : 'live';
    } catch {
      return 'live';
    }
  });
  const [activeNote, setActiveNote] = useState<string | null>(null);
  const [citedRevs, setCitedRevs] = useState(new Map<string, Set<string>>());
  const [dragging, setDragging] = useState(false);
  const [split, setSplit] = useState(0.5);
  /** The Claude panel: shown or not, ever shown (it stays mounted so its session goes on), its width, and dragging its edge. */
  const [claudeOpen, setClaudeOpen] = useState(false);
  const [claudeMounted, setClaudeMounted] = useState(false);
  const [claudeWidth, setClaudeWidth] = useState(440);
  const [claudeDrag, setClaudeDrag] = useState(false);
  const openNotes = useRef<string[]>([]);
  const [isDark, setIsDark] = useState(false);
  const [citations, setCitations] = useState<Citation[]>([]);
  const [tour, setTour] = useState<{ index: number; count: number; label: string } | null>(null);
  const [sharing, setSharing] = useState<SharingInfo | null>(null);
  const [unsharedEdits, setUnsharedEdits] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [lastSynced, setLastSynced] = useState<number | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [conflicts, setConflicts] = useState<string[] | null>(null);
  const [ghOpen, setGhOpen] = useState<{ repo?: string } | null>(null);
  const notes = useRef<NotesHandle>(null);
  const handles = useRef(new Map<string, ViewerHandle>());
  const statusCache = useRef(new Map<string, RefStatus>());
  /**
   * Bumped whenever what is known about the links is thrown away. A check that was already
   * running belongs to the world as it was, so its answer is dropped rather than written over
   * the answer to the same question asked since.
   */
  const statusGeneration = useRef(0);
  const forgetStatuses = () => {
    statusCache.current.clear();
    statusGeneration.current++;
    forgetAnswers(); // what git was asked a moment ago may no longer be true
  };
  const live = useRef({ settings, versions, docTabs, activeDoc, ws, tour, citeMode });
  live.current = { settings, versions, docTabs, activeDoc, ws, tour, citeMode };
  const terminology = settings?.terminology ?? 'simple';

  const showToast = useCallback((text: string) => setToast({ text, id: Date.now() }), []);

  /** Runs a save with the working banner up; one at a time. Undefined when another was running. */
  const runBusy = async <T,>(text: string, work: (count: (c: string) => void) => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current) {
      showToast('Another save is still running: wait for it to finish.');
      return undefined;
    }
    busyRef.current = true;
    setBusy({ text });
    try {
      return await work((count) => setBusy({ text, count }));
    } finally {
      busyRef.current = false;
      setBusy(null);
      // Asked to close meanwhile: the notes are saved first, with what the save just wrote in.
      if (closeAfter.current) void Promise.resolve(notes.current?.saveAll()).finally(() => void api.leave());
    }
  };

  // Closing during a save would cut it short (and leave git's lock behind): wait for it, then close.
  // The last words typed are saved first too; a note that can't be saved says why, once.
  const closeAnyway = useRef(false);
  useEffect(() => {
    const onClose = (e: BeforeUnloadEvent) => {
      if (!busyRef.current) {
        if (closeAnyway.current || !notes.current?.unsaved()) return;
        e.preventDefault();
        e.returnValue = false;
        void notes.current.saveAll().catch(() => false).then((ok) => {
          closeAnyway.current = true;
          if (ok) return void api.leave();
          showToast(`${mapUnsaved() ? "Something on the map couldn't be saved: its file may be open in another program." : WAITING_NOTE} Close again to leave without it.`);
          setTimeout(() => (closeAnyway.current = false), 15_000);
        });
        return;
      }
      closeAfter.current = true;
      setBusy((b) => b && { ...b, closing: true });
      e.preventDefault();
      e.returnValue = false;
    };
    window.addEventListener('beforeunload', onClose);
    return () => window.removeEventListener('beforeunload', onClose);
  }, []);
  /** The Claude setup dialog: 'first' when offered on its own, 'settings' when opened from Settings. */
  const [claudeDialog, setClaudeDialog] = useState<'first' | 'settings' | null>(null);

  // ---------- Settings and theme ----------

  useEffect(() => {
    api.getSettings().then(async (s) => {
      setSettings(s);
      setSplit(s.splitRatio);
      if (s.claudeWidth) setClaudeWidth(s.claudeWidth);
      if (s.claudePanel) {
        setClaudeOpen(true);
        setClaudeMounted(true);
      }
      const last = s.recentWorkspaces[0];
      if (last) await openWorkspace(last).catch(() => undefined);
      void offerClaude(s);
    });
  }, []);

  // Offers Claude setup once per app version, and only when Claude is here and its tools are missing or old.
  const offerClaude = async (s: Settings) => {
    const version = await api.appVersion().catch(() => '');
    if (!version || s.claudeOffered === version || s.claudeOffered === 'skip') return;
    const status = await api.claudeStatus().catch(() => null);
    if (!status || !claudeNeedsSetup(status)) return;
    await api.setSettings({ claudeOffered: version });
    setClaudeDialog('first');
  };

  useEffect(() => {
    if (!settings) return;
    const root = document.documentElement;
    const apply = () => {
      const dark = settings.dark === 'dark' || (settings.dark === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
      root.dataset.theme = settings.theme;
      root.dataset.mode = dark ? 'dark' : 'light';
      setIsDark(dark);
      const css = getComputedStyle(root);
      api.setTitleBarColors(css.getPropertyValue('--page').trim(), css.getPropertyValue('--text').trim()).catch(() => undefined);
    };
    apply();
    const mq = matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings?.theme, settings?.dark]);

  useEffect(() => {
    if (!settings) return;
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    const apply = () => {
      const motion = settings.motion ?? 'system';
      document.documentElement.dataset.motion = motion === 'reduced' || (motion === 'system' && mq.matches) ? 'reduced' : 'full';
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings?.motion]);

  const updateSettings = async (patch: Partial<Settings>) => setSettings(await api.setSettings(patch));

  // ---------- Zoom (notes and documents separately) ----------

  /** The pane last clicked or typed in, so the zoom keys know which pane to zoom. */
  const lastPane = useRef<'notes' | 'docs'>('notes');
  const paneOf = (el: EventTarget | Element | null): 'notes' | 'docs' | null =>
    ((el instanceof Element ? el : null)?.closest('[data-pane]')?.getAttribute('data-pane') as 'notes' | 'docs' | null) ?? null;

  const setZoom = (key: 'noteZoom' | 'docZoom', z: number) => {
    setSettings((s) => (s ? { ...s, [key]: z } : s));
    void api.setSettings({ [key]: z }).catch(() => undefined);
  };

  const zoomPane = (pane: 'notes' | 'docs', dir: 1 | -1 | 0) => {
    const s = live.current.settings;
    if (!s) return;
    if (pane === 'notes') {
      // A flowchart zooms its own view.
      if (notes.current?.zoomFlow(dir)) return;
      return setZoom('noteZoom', stepZoom(s.noteZoom ?? 1, dir));
    }
    // A PDF zooms itself; every other viewer follows the documents zoom.
    const own = handles.current.get(live.current.activeDoc ?? '')?.zoom;
    if (own) own(dir);
    else setZoom('docZoom', stepZoom(s.docZoom ?? 1, dir));
  };

  useEffect(() => {
    const mark = (e: Event) => {
      const pane = paneOf(e.target);
      if (pane) lastPane.current = pane;
    };
    // Ctrl+wheel (and touchpad pinch) zooms the pane under the pointer, never the whole window.
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      // Flowcharts handle Ctrl+wheel (and pinch) themselves.
      if (!e.ctrlKey || (e.target instanceof Element && e.target.closest('.react-flow'))) return;
      e.preventDefault();
      const pane = paneOf(e.target);
      if (!pane) return;
      acc += e.deltaY;
      if (Math.abs(acc) < 40) return;
      zoomPane(pane, acc < 0 ? 1 : -1);
      acc = 0;
    };
    window.addEventListener('pointerdown', mark, true);
    window.addEventListener('focusin', mark, true);
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('pointerdown', mark, true);
      window.removeEventListener('focusin', mark, true);
      window.removeEventListener('wheel', onWheel);
    };
  }, []);

  // ---------- Workspace ----------

  const refreshVersions = useCallback(async () => {
    const v = await api.versions().catch(() => [] as Version[]);
    setVersions(v);
    setVersionsKey((k) => k + 1);
    forgetStatuses();
    notes.current?.refresh();
  }, []);

  // ---------- Sharing ----------

  const refreshSharing = useCallback(async (doFetch: boolean) => {
    if (!live.current.ws) return;
    const info = await api.sharingStatus(doFetch).catch(() => null);
    setSharing(info);
    setUnsharedEdits((await api.uncommitted().catch(() => [])).length);
    if (info?.conflicts.length) setConflicts(info.conflicts);
  }, []);

  const afterSync = async (r: SyncResult) => {
    setConflicts(null);
    setLastSynced(Date.now());
    invalidateLatest();
    forgetStatuses();
    await notes.current?.reloadFromDisk();
    notes.current?.refresh();
    void refreshVersions();
    void loadCitations();
    void refreshSharing(false);
    const mode = live.current.settings?.terminology ?? 'simple';
    if (r.pulled && r.pushed) showToast(mode === 'git' ? `Pulled ${r.pulled}, pushed ${r.pushed}` : 'Synced: brought in updates and shared your changes');
    else if (r.pulled) showToast(mode === 'git' ? `Pulled ${r.pulled} commit${r.pulled === 1 ? '' : 's'}` : 'Synced: brought in updates');
    else if (r.pushed) showToast(mode === 'git' ? `Pushed ${r.pushed} commit${r.pushed === 1 ? '' : 's'}` : 'Synced: your changes are shared');
    else showToast('Already up to date');
  };

  // On the website, changes are sent by themselves: the header says how far they are.
  const [saved, setSaved] = useState<SaveState | null>(null);
  useEffect(() => {
    if (READ_ONLY || !window.locusWeb) return;
    window.locusWeb.onClash((paths) => setConflicts(paths));
    let was = '';
    return window.locusWeb.onSaveState((s) => {
      setSaved(s);
      if (was === 'saving' && s.state !== 'saving') void refreshVersions();
      was = s.state;
    });
  }, []);
  const sendNow = async () => {
    await notes.current?.saveAll();
    try {
      const r = await api.sync();
      if (r.conflicts.length) setConflicts(r.conflicts);
    } catch (e) {
      showToast(ipcError(e));
    }
  };

  const doSync = async () => {
    if (syncing) return;
    await notes.current?.saveAll();
    setSyncing(true);
    try {
      const r = await api.sync();
      if (r.conflicts.length) setConflicts(r.conflicts);
      else await afterSync(r);
    } catch (e) {
      showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
      void refreshSharing(false);
    } finally {
      setSyncing(false);
    }
  };

  // Check the online copy every few minutes so "updates available" shows up on its own.
  useEffect(() => {
    if (!ws) return;
    const t = setInterval(() => void refreshSharing(true), 3 * 60 * 1000);
    return () => clearInterval(t);
  }, [ws]);

  // Double-clicked .locus files and locus://open?repo=owner/name links.
  useEffect(() => {
    const events = (window as unknown as { locusEvents?: { onOpenRequest(cb: (req: string) => void): void } }).locusEvents;
    events?.onOpenRequest(async (req) => {
      if (/^locus:/i.test(req)) {
        const repo = new URL(req).searchParams.get('repo') ?? undefined;
        setGhOpen({ repo });
      } else {
        const info = await api.importPackage(req).catch((e) => {
          showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
          return null;
        });
        if (info) await openWorkspace(undefined, false, info);
      }
    });
  }, []);

  /**
   * Opens the demo workspace: 'here' goes to the copy in Documents (making it the first time),
   * 'somewhere' puts a fresh copy in a folder the user picks.
   */
  async function openDemo(where: 'here' | 'somewhere') {
    try {
      const info = where === 'here' ? await api.openDemo() : await api.createDemo();
      if (!info) return;
      // The first time, start on the note that walks through everything.
      if (!localStorage.getItem(sessionKey(info.root))) localStorage.setItem(sessionKey(info.root), JSON.stringify({ notes: [DEMO_NOTE], activeNote: DEMO_NOTE }));
      await openWorkspace(undefined, false, info);
    } catch (e) {
      showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
    }
  }

  const loadCitations = useCallback(async () => {
    setCitations(await api.citations().catch(() => [] as Citation[]));
  }, []);

  async function openWorkspace(dir?: string, create = false, opened?: WorkspaceInfo) {
    // Save before Locus moves to the other folder; a note waiting for the user to choose what to
    // keep stops the move (unless the other workspace is already open).
    if ((await notes.current?.saveAll()) === false && !opened) return showToast(WAITING_NOTE);
    const info = opened ?? (create ? await api.createWorkspace() : await api.openWorkspace(dir));
    if (!info) return;
    let s: Session = { notes: [], activeNote: null, docs: [], activeDoc: 0 };
    try {
      s = { ...s, ...JSON.parse(localStorage.getItem(sessionKey(info.root)) ?? '{}') };
    } catch {
      /* ignore */
    }
    // Drop tabs that can no longer open, e.g. a different repository now sits in this folder.
    const openable = await Promise.all(s.docs.map((d) => (d.external || d.path === MAP_TAB ? true : api.exists(d.path, d.rev).catch(() => false))));
    const restored = s.docs.filter((_, i) => openable[i]);
    const noteOk = await Promise.all(s.notes.map((n) => api.exists(n).catch(() => false)));
    s.notes = s.notes.filter((n, i) => n === MAP_TAB || noteOk[i]);
    if (s.activeNote && !s.notes.includes(s.activeNote)) s.activeNote = s.notes[0] ?? null;
    const activeDoc = restored.indexOf(s.docs[s.activeDoc]);
    const tabs: DocTab[] = restored.map((d) => ({ id: newId(), ...d, kind: d.path === MAP_TAB ? 'map' : fileKind(d.path) }));
    void resetMap();
    forgetStatuses();
    invalidateLatest();
    setBrowserRev(undefined);
    setNotice(null);
    setDocTabs(tabs);
    setActiveDoc(tabs[activeDoc]?.id ?? tabs[0]?.id ?? null);
    setSession(s);
    setWs(info);
    setSettings(await api.getSettings());
    const v = await api.versions().catch(() => [] as Version[]);
    setVersions(v);
    void loadCitations();
    setSharing(null);
    setLastSynced(null);
    void refreshSharing(true);
  }

  const persistSession = (patch: Partial<Session>) => {
    const w = live.current.ws;
    if (!w) return;
    let s: Session = { notes: [], activeNote: null, docs: [], activeDoc: 0 };
    try {
      s = { ...s, ...JSON.parse(localStorage.getItem(sessionKey(w.root)) ?? '{}') };
    } catch {
      /* ignore */
    }
    localStorage.setItem(sessionKey(w.root), JSON.stringify({ ...s, ...patch }));
  };

  useEffect(() => {
    if (!ws) return;
    persistSession({
      docs: docTabs.map((t) => ({ path: t.path, external: t.external, rev: t.rev })),
      activeDoc: Math.max(0, docTabs.findIndex((t) => t.id === activeDoc)),
    });
  }, [docTabs, activeDoc, ws]);

  /** One refresh at a time; changes that land during one are taken up by the next. */
  const refreshing = useRef(false);
  const refreshAgain = useRef(false);

  /**
   * Files have changed on disk: show them as they now are. The viewers are told by bumping the
   * key they read their bytes with, so a document someone else just saved redraws where it is.
   */
  const filesChanged = async () => {
    if (!live.current.ws) return;
    if (refreshing.current) {
      refreshAgain.current = true;
      return;
    }
    refreshing.current = true;
    try {
      invalidateLatest();
      forgetStatuses();
      setDiskKey((k) => k + 1);
      await notes.current?.reloadFromDisk();
      notes.current?.refresh();
      await loadMap();
      await loadCitations();
      await checkMovedLinksRef.current();
    } catch {
      // A file caught half-written, a folder that went away: the next look sorts it out.
    } finally {
      refreshing.current = false;
      if (refreshAgain.current) {
        refreshAgain.current = false;
        void filesChangedRef.current();
      }
    }
  };
  const filesChangedRef = useRef(filesChanged);
  filesChangedRef.current = filesChanged;

  // Files may change outside the app: the workspace is watched, and a window that comes back to
  // the front catches anything the watch could not see (a folder it cannot watch, a sleep).
  useEffect(() => {
    const onFocus = () => filesChangedRef.current();
    window.addEventListener('focus', onFocus);
    const events = (window as unknown as { locusEvents?: { onFilesChanged?(cb: (paths: string[]) => void): void } }).locusEvents;
    events?.onFilesChanged?.(() => {
      filesChangedRef.current();
      if (ON_WEB) void refreshVersions();
    });
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Updates from GitHub: main checks when Locus starts and downloads a newer release in the
  // background; a banner offers to restart once it is ready.
  useEffect(() => {
    void api.updateStatus().then(setUpdate);
    const events = (window as unknown as { locusEvents?: { onUpdateStatus?(cb: (s: UpdateStatus) => void): void } }).locusEvents;
    events?.onUpdateStatus?.((s) => setUpdate(s));
  }, []);

  const restartToUpdate = async () => {
    if ((await notes.current?.saveAll()) === false) return showToast(WAITING_NOTE);
    void api.installUpdate();
  };

  // ---------- Documents ----------

  /** Opens a document at a place; with `draw`, ready to draw a new box or pick other cells there. */
  const openDoc = (path: string, external: boolean, rev?: string, loc?: Location, draw = false) => {
    // A map item shows on the map; only a past version of its file opens as a file.
    if (!external && !rev && isMapItem(path)) return void showOnMap({ path }, true);
    const tabs = live.current.docTabs;
    const existing = tabs.find((t) => t.path === path && t.external === external && sameRev(t.rev, rev));
    const reveal = loc ? { ...revealOf(loc), draw } : undefined;
    if (existing) {
      if (reveal) setDocTabs((ts) => ts.map((t) => (t.id === existing.id ? { ...t, reveal } : t)));
      setActiveDoc(existing.id);
      return;
    }
    const tab: DocTab = { id: newId(), path, external, rev, kind: fileKind(path), reveal };
    setDocTabs((ts) => [...ts, tab]);
    setActiveDoc(tab.id);
  };

  /** Brings the one map tab to the front (it goes where it was told once it shows). */
  const openMap = () => {
    const open = live.current.docTabs.find((t) => t.path === MAP_TAB);
    if (open) return setActiveDoc(open.id);
    const tab: DocTab = { id: newId(), path: MAP_TAB, external: false, kind: 'map' };
    setDocTabs((ts) => (ts.some((t) => t.path === MAP_TAB) ? ts : [...ts, tab]));
    setActiveDoc(tab.id);
  };

  /** Moves the map to what a link points at. False when there is nothing to show. */
  const showOnMap = async (t: MapTarget, card = false): Promise<boolean> => {
    if (!mapState().entries.length || !targetItems(mapState().entries, t).length) await loadMap();
    const found = targetItems(mapState().entries, t);
    openMap();
    if (found.length || isLabels(t)) showTarget(t, card ? found[0]?.id : undefined);
    if (found.length) {
      const nowhere = found.filter((e) => !itemPoints(mapState().entries, e.item).length);
      if (nowhere.length === found.length) showToast(`${found.length === 1 ? `${found[0].item.name} isn't` : "These aren't"} on the map yet: press Edit on the left and give ${found.length === 1 ? 'it' : 'them'} a position`);
      return true;
    }
    if (isLabels(t)) showToast(`Nothing on the map carries ${labelsName(t)} yet`);
    return false;
  };

  /** Puts a link to something on the map into the note last worked in, and shows it. */
  const citeMap = async (t: MapTarget) => {
    // An item with no identity of its own yet (its file was made by hand) gets one, to be found by.
    if (!isLabels(t) && !t.id) {
      const id = await api.ensureNoteId(t.path).catch(() => null);
      if (id) t = { path: t.path, id };
    }
    const label = targetName(mapState().entries, t);
    const path = notes.current?.lastNote() ?? null;
    let view: EditorView | null = null;
    if (path && isCanvas(path)) {
      await notes.current?.open(path);
      notes.current?.activeFlow()?.insertCitation((l) => formatReference(l, mapReference(t)), label);
    } else {
      view = (path ? await notes.current?.open(path) : await notes.current?.newNote()) ?? null;
      if (!view) return;
      insertReference(view, (l) => formatReference(l, mapReference(t)), label);
    }
    void showOnMap(t);
  };

  Object.assign(bridge, {
    before: async () => (await notes.current?.saveAll()) !== false,
    after: async () => {
      forgetStatuses();
      await notes.current?.reloadFromDisk();
      notes.current?.refresh();
      await loadCitations();
    },
    openEditor: () => notes.current?.openMapEditor(),
    openMap,
    cite: (t) => void citeMap(t),
    openCitation: (c) => openCitation(c),
    openFile: (path) => void (fileKind(path) === 'markdown' || isCanvas(path) ? notes.current?.open(path) : openDoc(path, false)),
    pickFile: async (accept) => (await changeDocument({ path: '/', loc: {} }, accept))?.path ?? null,
    toast: showToast,
  } satisfies MapBridge);

  // The map lists where its items are cited, and links to it are checked against its items.
  useEffect(() => setMap({ citations }), [citations]);
  const mapNames = useMapValue((m) => JSON.stringify(m.entries.map((e) => [e.id, e.path, e.item.labels])));
  useEffect(() => {
    forgetStatuses();
    notes.current?.refresh();
  }, [mapNames]);

  // Keep the viewer within its tab limit by closing the tabs viewed longest ago.
  const docViewed = useRef(new Map<string, number>());
  useEffect(() => {
    if (activeDoc) docViewed.current.set(activeDoc, Date.now());
  }, [activeDoc]);
  const viewerLimit = settings?.viewerTabLimit ?? 0;
  useEffect(() => {
    if (!viewerLimit || docTabs.length <= viewerLimit) return;
    const seen = (id: string) => docViewed.current.get(id) ?? 0;
    const oldest = docTabs.filter((t) => t.id !== activeDoc && t.path !== MAP_TAB).sort((a, b) => seen(a.id) - seen(b.id));
    for (const t of oldest.slice(0, docTabs.length - viewerLimit)) closeDoc(t.id);
  }, [docTabs, activeDoc, viewerLimit]);

  const closeDoc = (id: string) => {
    const tabs = live.current.docTabs;
    const i = tabs.findIndex((t) => t.id === id);
    const rest = tabs.filter((t) => t.id !== id);
    setDocTabs((ts) => ts.filter((t) => t.id !== id));
    if (live.current.activeDoc === id) setActiveDoc(rest[Math.min(i, rest.length - 1)]?.id ?? null);
    handles.current.delete(id);
    docViewed.current.delete(id);
  };

  /** Each pane has its own Open: the notes one offers notes and flowcharts to edit, the documents one everything. */
  const [browserSide, setBrowserSide] = useState<'notes' | 'documents'>('documents');
  const openBrowser = (rev?: string, side: 'notes' | 'documents' = 'documents') => {
    setBrowserRev(side === 'notes' ? undefined : rev);
    setBrowserSide(side);
    setBrowser(true);
  };

  const openFromBrowser = (path: string, rev: string | undefined) => {
    setBrowser(false);
    // The notes Open edits on the left; the documents Open shows anything (notes and flowcharts
    // read-only) in the viewer on the right.
    if (browserSide === 'notes') void notes.current?.open(path);
    else openDoc(path, false, rev);
  };

  // ---------- References ----------

  const versionDate = (sha: string) => live.current.versions.find((v) => v.sha.startsWith(sha))?.date;

  const checkRef = async (info: LinkInfo, notePath: string): Promise<RefStatus> => {
    const ref = info.ref;
    const mode = live.current.settings?.terminology ?? 'simple';
    if (ref.pathKind === 'web' || (!ref.path && ref.pathKind === 'relative')) return { state: 'ok' };
    if (ref.pathKind === 'external') {
      const ok = await api.readExternal(ref.path).then(() => true, () => false);
      return ok ? { state: 'ok', badge: 'external' } : { state: 'broken', reason: `External file not found: ${ref.path}` };
    }
    const map = mapTarget(ref, notePath);
    if (map) {
      if (!mapState().loaded) await loadMap();
      if (targetItems(mapState().entries, map).length) return { state: 'ok' };
      return { state: 'broken', reason: isLabels(map) ? `Nothing on the map carries ${labelsName(map)} yet` : 'This was removed from the map' };
    }
    const path = resolvePath(ref, notePath);
    if (ref.rev) {
      const badge = versionBadge(mode, ref.rev, versionDate(ref.rev));
      const ok = await api.exists(path, ref.rev).catch(() => false);
      return ok ? { state: 'ok', badge } : { state: 'broken', reason: `${basename(path)} isn't in that version`, badge };
    }
    if (await api.exists(path).catch(() => false)) return ref.at ? changeSinceCited(path, ref, info.title) : { state: 'ok' };
    const noteId = linkNoteId(ref.extra);
    if (noteId && (await api.findNoteById(noteId).catch(() => null))) return { state: 'ok' };
    // The file has left the workspace. While the version it was cited from can still be read, the
    // link opens that and is not broken: it is a link into the past, and says so when hovered.
    const existed = ref.at ? await api.exists(path, ref.at).catch(() => false) : false;
    if (existed) return { state: 'gone', reason: `${basename(path)} is no longer in the workspace; this shows the version it was cited from` };
    return { state: 'broken', reason: `File not found: ${path.slice(1)}` };
  };

  /**
   * Whether what a live link points at changed since it was cited: cited code lines edited or
   * deleted, a quoted PDF passage moved or gone, or (other files) any change to the file.
   */
  const changeSinceCited = async (path: string, ref: Reference, quote?: string): Promise<RefStatus> => {
    const at = ref.at!;
    if (!(await api.fileChangedSince(path, at).catch(() => false))) return { state: 'ok' };
    const kind = fileKind(path);
    if ((kind === 'code' || kind === 'markdown') && ref.loc.lines) {
      const m = mapLines(await api.diffHunks(path, at).catch(() => []), ref.loc.lines.start, ref.loc.lines.end);
      if (m.status === 'same' || m.status === 'moved') return { state: 'ok' };
      return { state: 'ok', changed: true, reason: m.status === 'gone' ? 'The cited lines were deleted since' : 'The cited lines were edited since' };
    }
    if (kind === 'pdf' && quote && ref.loc.page) {
      const found = await loadBytes({ path, external: false })
        .then((data) => locateQuote(data, quote, ref.loc.page!))
        .catch(() => null);
      if (found?.page === ref.loc.page) return { state: 'ok' };
      return { state: 'ok', changed: true, reason: found ? `The quoted text moved to page ${found.page}` : 'The quoted text is no longer in the file' };
    }
    if (kind === 'slides' && quote && ref.loc.slide) {
      const on = await loadBytes({ path, external: false })
        .then((data) => readSlides(data))
        .then((slides) => findSlide(slides, quote, ref.loc.slide!))
        .catch(() => null);
      if (on === ref.loc.slide) return { state: 'ok' };
      return { state: 'ok', changed: true, reason: on ? `The quoted text moved to slide ${on}` : 'The quoted text is no longer in the deck' };
    }
    if (kind === 'doc' && quote && ref.loc.para) {
      const para = ref.loc.para;
      const paras = await loadBytes({ path, external: false })
        .then((data) => readWord(data))
        .then((d) => d.paragraphs)
        .catch(() => null);
      if (paras && quoteIn(paras, para, quote)) return { state: 'ok' };
      const now = paras ? findParagraphs(paras, quote, para.start) : null;
      return { state: 'ok', changed: true, reason: now ? `The quoted text moved to paragraph ${now.start}` : 'The quoted text is no longer in the document' };
    }
    return { state: 'ok', changed: true, reason: `${basename(path)} changed since it was cited` };
  };

  /** Checks still running, by link, so a card opened while one is in flight can wait for it. */
  const pendingStatus = useRef(new Map<string, Promise<RefStatus>>());
  /** Counts links followed, so a slow one overtaken by a newer one gives way (see followRef). */
  const followSeq = useRef(0);

  const refStatus = (info: LinkInfo, notePath: string): RefStatus => {
    const key = `${notePath}|${info.dest}`;
    const cached = statusCache.current.get(key);
    if (cached) return cached;
    const asked = statusGeneration.current;
    statusCache.current.set(key, { state: 'unknown' });
    const looking = checkRef(info, notePath);
    pendingStatus.current.set(key, looking);
    void looking.then((s) => {
      if (pendingStatus.current.get(key) === looking) pendingStatus.current.delete(key);
      if (asked !== statusGeneration.current) return; // the files changed while this was looking
      statusCache.current.set(key, s);
      if (s.state !== 'ok' || s.badge || s.changed) notes.current?.refresh();
    });
    return { state: 'unknown' };
  };

  /**
   * Opens what a link cites. On a tour the note being toured stays in front at the link, so a link
   * to another note, a flowchart or a section of this note opens on the right, read-only, as the
   * tour's other stops do.
   */
  const followRef = async (info: LinkInfo, notePath: string, touring = false) => {
    // Only the link followed last opens anything: an earlier one still looking (at the history, say)
    // must not take the viewer back when it finishes, as it would on a tour stepped through quickly.
    const seq = ++followSeq.current;
    const stale = () => seq !== followSeq.current;
    const say = (n: Notice | null) => {
      if (!stale()) setNotice(n);
    };
    const tell = (text: string) => {
      if (!stale()) showToast(text);
    };
    const ref = info.ref;
    // A notice about particular links stays while one of them is followed to see what it is.
    if (!noticeRef.current?.links?.length) say(null);
    if (ref.pathKind === 'web') return;
    if (!ref.path) {
      // On a tour the note stays at the link; the section it points to opens on the right.
      if (touring) {
        if (ref.loc.heading) openDoc(notePath, false, undefined, ref.loc);
      } else if (ref.loc.heading) notes.current?.revealHeading(notePath, ref.loc.heading);
      return;
    }
    // Anything on the map moves the one map tab; the note stays where it is.
    const map = mapTarget(ref, notePath);
    if (map) {
      if (!(await showOnMap(map)) && !isLabels(map))
        say({
          text: `${info.label || basename(map.path)} is no longer on the map.`,
          danger: true,
          help: READ_ONLY
            ? 'It was deleted. Someone who can change the files can bring it back from an older version.'
            : `Its file was deleted from the maps folder. ${ON_WEB ? 'Open Workspace, pick an older version and restore it' : 'Restore it from the Recycle Bin'} and the link works again, or remove the link.`,
        });
      return;
    }
    const external = ref.pathKind === 'external';
    let path = external ? ref.path : resolvePath(ref, notePath);
    const kind = fileKind(path);
    if ((kind === 'markdown' || isCanvas(path)) && !ref.rev && !external) {
      // Renamed or moved outside the app: the link still knows which note it meant.
      const id = linkNoteId(ref.extra);
      if (id && !(await api.exists(path).catch(() => true))) path = (await api.findNoteById(id).catch(() => null)) ?? path;
      if (touring) {
        if (!stale()) openDoc(path, false, undefined, ref.loc);
        return;
      }
      if (stale()) return;
      await notes.current?.open(path);
      if (ref.loc.heading) setTimeout(() => notes.current?.revealHeading(path, ref.loc.heading!), 50);
      return;
    }
    let loc = ref.loc;
    let rev = ref.rev;
    if (!external && !rev) {
      if (!(await api.exists(path).catch(() => false))) {
        if (ref.at && (await api.exists(path, ref.at).catch(() => false))) {
          rev = ref.at;
          say({
            text: `${basename(path)} is no longer in the workspace. Showing the version it was cited from.`,
            help: 'It was deleted, or moved by something other than Locus. Put the file back and the link follows it again; the version it cites can always be read.',
          });
        } else {
          say({
            text: `${path.slice(1)} wasn't found.`,
            danger: true,
            help: 'Nothing is at that path now, and no version of it is in this workspace. Hover the link and press Edit to point it somewhere else.',
          });
          return;
        }
      } else if (ref.at) {
        const at = ref.at;
        const date = versionDate(at);
        const since = date ? ` (cited ${longDate(date)})` : '';
        const actions = [
          { label: 'Compare', run: () => openCompare(path, at) },
          { label: 'Show the cited version', run: () => openDoc(path, false, at, ref.loc) },
        ];
        if (loc.lines && kind === 'code') {
          const hunks = await api.diffHunks(path, at).catch(() => []);
          const m = mapLines(hunks, loc.lines.start, loc.lines.end);
          loc = { ...loc, lines: { start: m.start, end: m.end } };
          if (m.status === 'changed')
            say({
              text: `Some of these lines were edited since they were cited${since}.`,
              help: 'This shows the lines as they are now, found by following the edits. Compare puts them beside the version cited.',
              actions,
            });
          else if (m.status === 'gone')
            say({
              text: `The cited lines were deleted since${since}.`,
              danger: true,
              help: 'The link still opens the version it was cited from, where the lines are. Compare shows what replaced them.',
              actions,
            });
          else if (m.status === 'moved') tell(m.start === m.end ? `Moved to line ${m.start} since this was cited` : `Lines moved to ${m.start}–${m.end} since this was cited`);
        } else if (await api.fileChangedSince(path, at).catch(() => false)) {
          const name = basename(path);
          if (kind === 'slides' && info.title && loc.slide) {
            // The deck changed: the quoted words say which slide this is now, whatever its number.
            const on = await loadBytes({ path, external: false })
              .then((data) => readSlides(data))
              .then((slides) => findSlide(slides, info.title!, loc.slide!))
              .catch(() => null);
            if (!on)
              say({
                text: `The quoted text is no longer in ${name}. It changed since you cited it${since}.`,
                danger: true,
                help: 'The deck still has the slide number cited, but not those words. The version it was cited from is still there to open.',
                actions,
              });
            else if (on !== loc.slide) {
              loc = { ...loc, slide: on };
              say({
                text: `${name} changed since you cited it${since}. The quoted text is now on slide ${on}.`,
                help: 'Slides were added or removed; Locus followed the quoted words to where they are now.',
                actions,
              });
            }
          } else if (kind === 'doc' && info.title && loc.para) {
            // The quoted words say which paragraphs these are now, whatever their numbers.
            const para = loc.para;
            const paras = await loadBytes({ path, external: false })
              .then((data) => readWord(data))
              .then((d) => d.paragraphs)
              .catch(() => null);
            const now = paras && !quoteIn(paras, para, info.title) ? findParagraphs(paras, info.title, para.start) : null;
            if (paras && !quoteIn(paras, para, info.title) && !now)
              say({
                text: `The quoted text is no longer in ${name}. It changed since you cited it${since}.`,
                danger: true,
                help: 'The words were edited or deleted, so this shows the paragraph number cited. The version it was cited from is still there to open.',
                actions,
              });
            else if (now) {
              loc = { ...loc, para: now };
              say({
                text: `${name} changed since you cited it${since}. The quoted text is now in paragraph ${now.start}.`,
                help: 'Paragraphs were added or removed above it; Locus followed the quoted words to where they are now.',
                actions,
              });
            }
          } else if (kind === 'pdf' && info.title && loc.page) {
            // The quote says what was cited: find it in the latest file, even on another page.
            const found = await loadBytes({ path, external: false })
              .then((data) => locateQuote(data, info.title!, loc.page!))
              .catch(() => null);
            if (!found)
              say({
                text: `The quoted text is no longer in ${name}. It changed since you cited it${since}.`,
                danger: true,
                help: 'The passage was edited away or the page was replaced. The version it was cited from is still there to open.',
                actions,
              });
            else if (found.page !== loc.page) {
              loc = { ...loc, page: found.page, viewrect: loc.viewrect ? found.rect : undefined };
              say({
                text: `${name} changed since you cited it${since}. The quoted text is now on page ${found.page}.`,
                help: 'Pages were added or removed; Locus followed the quoted words to where they are now.',
                actions,
              });
            }
          } else {
            say({
              text: `${name} changed since you cited it${since}. This shows the latest version.`,
              help: 'The link has no quote to follow, so Locus cannot tell whether the spot it cites moved. Compare puts the two versions side by side.',
              actions,
            });
          }
        }
      }
    }
    if (!stale()) openDoc(path, external, rev, loc);
  };

  const editorCallbacks = (notePath: () => string) => ({
    onFollow: (info: LinkInfo) => void followRef(info, notePath()),
    refStatus: (info: LinkInfo) => refStatus(info, notePath()),
    imageUrl: (info: LinkInfo) => imageUrl(info, notePath()),
    embedContent: (info: LinkInfo, redraw: () => void) => embedContent(embedRequest(info, notePath()), redraw),
    onEmbed: (info: LinkInfo, action: 'reselect' | 'link', view: EditorView) => {
      if (action === 'link') replaceLink(view, info, formatReference(info.label, info.ref, info.title));
      else void reselectEmbed(info, notePath(), view);
    },
    renderHoverCard:(info: LinkInfo, view: import('@codemirror/view').EditorView) =>
      renderHoverCard(info, view, {
        notePath: notePath(),
        terminology: live.current.settings?.terminology ?? 'simple',
        status: refStatus(info, notePath()),
        whenKnown: pendingStatus.current.get(`${notePath()}|${info.dest}`),
        versionDate,
        follow: (i) => void followRef(i, notePath()),
        compare: (i) => {
          const left = i.ref.rev ?? i.ref.at;
          if (left) openCompare(resolvePath(i.ref, notePath()), left);
        },
        update: (i) => void updateOneLink(i, notePath()),
        redraw: (i) => void updateOneLink(i, notePath(), true),
        editItem: READ_ONLY ? undefined : (id) => editItem(id),
        edit: (i, view) => setEditing({ info: i, notePath: notePath(), view, initial: { path: resolvePath(i.ref, notePath()), rev: i.ref.rev, loc: i.ref.loc, quote: i.title } }),
      }),
  });

  // ---------- Images in notes ----------

  /** Object URLs for images shown in notes, loaded on first use (null while loading or missing). */
  const imageCache = useRef(new Map<string, string | null>());

  const imageUrl = (info: LinkInfo, notePath: string): string | null => {
    const ref = info.ref;
    if (ref.pathKind === 'web') return /^https:/i.test(info.dest) ? info.dest : null;
    const external = ref.pathKind === 'external';
    const path = external ? ref.path : resolvePath(ref, notePath);
    const key = `${path}@${ref.rev ?? ''}`;
    if (imageCache.current.has(key)) return imageCache.current.get(key)!;
    imageCache.current.set(key, null);
    loadBytes({ path, external, rev: ref.rev })
      .then((bytes) => {
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeFor(path.split('.').pop()!.toLowerCase()) }));
        imageCache.current.set(key, url);
        notes.current?.refresh();
      })
      .catch(() => undefined);
    return null;
  };

  // ---------- Embedded views ----------

  /** What an embedded view draws: the file at its pinned version, or as it is now. */
  const embedRequest = ({ ref }: { ref: Reference }, notePath: string): EmbedRequest => {
    const external = ref.pathKind === 'external';
    return { path: external ? ref.path : resolvePath(ref, notePath), external, rev: ref.rev, fallbackRev: ref.rev ? undefined : ref.at, loc: ref.loc };
  };

  /**
   * Change area / Change cells: the file opens on the right at what the view shows (the version it
   * is pinned to, or the latest), ready for a new box or other cells, and the notice's button
   * writes the new place into the view. Its name, size, and live or pinned, stay as they are.
   */
  const reselectEmbed = async (info: LinkInfo, notePath: string, view: EditorView) => {
    const ref = info.ref;
    const external = ref.pathKind === 'external';
    const path = external ? ref.path : resolvePath(ref, notePath);
    const name = basename(path);
    if (!ref.rev && !(await api.exists(path).catch(() => false)) && !(external && (await api.readExternal(path).then(() => true).catch(() => false))))
      return showToast(`${name} isn't there any more, so there is nothing to pick from. Edit in the … menu can point the view at another file.`);
    const table = embedKind(path) === 'table';
    // A picture of Word paragraphs is changed by selecting other text, not by drawing a box.
    const words = fileKind(path) === 'doc';
    openDoc(path, external, ref.rev, ref.loc, true);
    const dest = info.dest;
    const use = async () => {
      const tab = live.current.docTabs.find((t) => t.path === path && t.external === external && sameRev(t.rev, ref.rev));
      const target = tab ? handles.current.get(tab.id)?.citeTarget() : null;
      if (!target) return showToast(table ? 'Select the cells on the right first' : 'Open the file on the right first');
      if (table && !target.loc.sheet) return showToast('Select the cells on the right first');
      if (words && !target.loc.para) return showToast('Select the text on the right first');
      if (!view.dom.isConnected) {
        setNotice(null);
        return showToast('The note was closed, so the view was left as it was');
      }
      const link = allLinks(view.state).find((l) => l.image && l.dest === dest);
      if (!link) {
        setNotice(null);
        return showToast('The view was changed or removed in the note meanwhile, so nothing was written');
      }
      let at = ref.at;
      if (!external && !ref.rev) {
        // Picked from the file as it is now: the view now cites that version.
        const sha = await api.ensureVersion(path).catch(() => null);
        if (sha) at = shortSha(sha);
      }
      const next: Reference = { ...ref, loc: target.loc, at: ref.rev ? undefined : at };
      // The same place picked again keeps its quote when the viewer has none to give.
      const same = JSON.stringify(target.loc) === JSON.stringify(ref.loc);
      // A name Locus suggested names the old place, so it follows; one the user typed stays.
      const suggested = link.label.trim() === defaultLabel(path, ref.loc).trim();
      const label = suggested ? defaultLabel(path, target.loc, target.pageLabel) : link.label;
      replaceLink(view, link, formatReference(label, next, target.quote ?? (same ? link.title : undefined), true));
      setNotice(null);
      forgetStatuses();
      notes.current?.refresh();
      if (!external && !ref.rev) void refreshVersions();
      showToast(table ? 'The table shows the new cells' : words ? 'The picture shows the new paragraphs' : 'The picture shows the new area');
    };
    setNotice({
      text: table
        ? `Select the cells this table should show in ${name}, then press Use these cells.`
        : words
          ? `Select the text this picture should show in ${name}, then press Use these paragraphs.`
          : `Draw a box over what this picture should show in ${name}, then press Use this box.`,
      help: table
        ? 'Drag across the cells on the right; the table in the note will show their values. It stays live or pinned as it is, and keeps a name you gave it.'
        : words
          ? 'The paragraphs it shows now are selected on the right: select other text, or scroll to a paragraph and select nothing to show that one. The picture stays live or pinned as it is, and keeps a name you gave it.'
          : `The box it shows now is drawn on the right: drag a new one over it. Clear the box (×) to show the whole ${fileKind(path) === 'slides' ? 'slide' : 'page'}. The picture stays live or pinned as it is, and keeps a name you gave it.`,
      notePath,
      links: [{ dest, label: info.label.trim() || name }],
      actions: [
        { label: table ? 'Use these cells' : words ? 'Use these paragraphs' : 'Use this box', run: () => void use() },
        { label: 'Cancel', run: () => setNotice(null) },
      ],
    });
  };

  // ---------- Compare, citations, moved files ----------

  const openCompare = (path: string, left: string, right?: string) => {
    const tab: DocTab = { id: newId(), path, external: false, rev: right, kind: fileKind(path), compare: left };
    setDocTabs((ts) => [...ts, tab]);
    setActiveDoc(tab.id);
  };

  const openCitation = (c: { note: string; line: number }) => void notes.current?.revealLine(c.note, c.line);

  /**
   * Puts a file back as it was in a version. It lands as an unsaved change, so nothing is lost
   * until the user saves a version, and the notice offers to put it back the way it was.
   */
  const restoreVersion = async (tab: DocTab, rev: string) => {
    const name = basename(tab.path);
    const when = versionDate(rev);
    const done = await api.restoreVersion(tab.path, rev).catch((e: Error) => {
      showToast(String(e.message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
      return null;
    });
    if (!done) return;
    forgetStatuses();
    invalidateLatest();
    setDocTabs((ts) => ts.map((t) => (t.id === tab.id ? { ...t, rev: undefined, compare: undefined } : t)));
    notes.current?.reloadFromDisk();
    notes.current?.refresh();
    void loadCitations();
    void refreshSharing(false);
    setNotice({
      text: `${name} is back as it was${when ? ` on ${when}` : ''}. Save a version to keep it.`,
      actions: [
        {
          label: 'Undo',
          run: async () => {
            await api.undoRestore(tab.path, done.had).catch(() => undefined);
            forgetStatuses();
            invalidateLatest();
            notes.current?.reloadFromDisk();
            notes.current?.refresh();
            void loadCitations();
            showToast(`${name} left as it was`);
          },
        },
      ],
    });
  };

  /** The same on the website, where it goes to everyone at once: worked out first, then asked. */
  const askRestoreShared = async (tab: DocTab, rev: string) => {
    if ((await notes.current?.saveAll()) === false) return showToast(WAITING_NOTE);
    const plan = await api.planRestore(rev, [tab.path]).catch((e) => showToast(ipcError(e)));
    if (!plan) return;
    const to = plan.changed[0] ?? plan.back[0];
    if (!to) return showToast(`${basename(tab.path)} is already the same as in that version`);
    setConfirm({
      title: `Put ${basename(to.path)} back as it was?`,
      lines: [
        `The file becomes what it was in the version of ${versionDate(rev) ? longDate(versionDate(rev)!) : 'that day'}, for everyone straight away.`,
        'The file as it is now stays in the version history, and Undo is offered straight after.',
      ],
      action: 'Restore',
      run: async () => {
        const r = await restoreFiles({ rev, paths: [tab.path], takeOutExtra: false });
        const at = r?.at?.[0];
        if (!at) return;
        // A map item as it is now shows on the map, not as a file.
        if (isMapItem(at)) {
          closeDoc(tab.id);
          openDoc(at, false);
        } else setDocTabs((ts) => ts.map((t) => (t.id === tab.id ? { ...t, path: at, rev: undefined, compare: undefined } : t)));
      },
    });
  };

  /** The workspace window. Notes are saved first, so what it says about them is true. */
  const openWorkspaceWindow = async (rev?: string) => {
    await notes.current?.saveAll();
    setWorkspaceOpen({ rev });
    // Saved outside Locus since? Otherwise there is nothing to check the links again for.
    const head = (await api.versions().catch(() => []))[0]?.sha;
    if (head !== live.current.versions[0]?.sha) void refreshVersions();
  };

  /** Shows the workspace as it is after files were put back (or taken out). */
  const afterRestore = async (gone: string[]) => {
    await notes.current?.closeGone(gone);
    for (const t of live.current.docTabs) if (!t.rev && !t.external && gone.includes(t.path)) closeDoc(t.id);
    await filesChangedRef.current();
    await refreshVersions();
    void refreshSharing(false);
  };

  /** Puts files, or the whole workspace, back as they were in a version (src/main/restore.ts). */
  const restoreFiles = async ({ rev, paths, takeOutExtra }: RestoreRequest) => {
    if ((await notes.current?.saveAll()) === false) return void showToast(WAITING_NOTE);
    setWorkspaceOpen(null);
    const when = versionDate(rev);
    let r;
    try {
      r = await runBusy('Saving a version of everything as it is now, then restoring…', () => api.restoreFiles(rev, paths, takeOutExtra));
    } catch (e) {
      return void setNotice({ text: 'Nothing was restored.', help: ipcError(e), danger: true });
    }
    if (!r) return;
    await afterRestore(r.removed);
    const what = !paths ? 'The workspace is' : paths.length === 1 ? `${basename(r.at?.[0] ?? paths[0])} is` : `${r.written + r.removed.length} files are`;
    const failed = r.failed.slice(0, 3).map((f) => `${f.path.slice(1)} (${f.why})`).join(', ');
    const onlyAsks = !!r.asks?.length && r.asks.length === r.written + r.removed.length;
    setNotice({
      text: onlyAsks ? 'Nothing is restored for the others yet: it needs your choice.' : r.failed.length ? `Restored, except ${r.failed.length} file${r.failed.length === 1 ? '' : 's'}: ${failed}${r.failed.length > 3 ? '…' : ''}` : r.asks?.length ? `Restored, except ${r.asks.length === 1 ? `${basename(r.asks[0])}, which needs` : `${r.asks.length} files, which need`} your choice.` : `${what} back as in the version of ${when ? longDate(when) : 'that day'}${r.waiting ? ', only in this browser so far' : ''}.`,
      help: ON_WEB ? restoredForAll(r) : `This is an unsaved change: Save version keeps it. Undo returns everything as it was a moment ago, which is also saved as an automatic version in the ${term(terminology, 'workspace').toLowerCase()} window.${r.keptIn ? ` The Recycle Bin didn’t take the removed files, so they are in ${r.keptIn}.` : ''}`,
      danger: r.failed.length > 0,
      actions: [
        {
          label: 'Undo',
          run: async () => {
            await notes.current?.saveAll();
            const before = await api.listFiles().catch(() => [] as string[]);
            const u = await api.undoRestoreFiles().catch((e) => {
              if (ON_WEB) showToast(ipcError(e));
              return ON_WEB ? null : { restored: 0, skipped: 0 };
            });
            if (!u) return;
            const after = new Set(await api.listFiles().catch(() => before));
            await afterRestore(before.filter((f) => !after.has(f)));
            showToast(u.skipped ? `Undone; ${u.skipped} file${u.skipped === 1 ? '' : 's'} changed since and ${u.skipped === 1 ? 'was' : 'were'} left alone` : 'Undone: everything is as it was');
          },
        },
      ],
    });
    return r;
  };

  /** Finds live links in the active note whose file was moved outside the app, and offers to fix them. */
  const checkMovedLinks = async () => {
    if (READ_ONLY) return; // it offers to rewrite them
    const view = notes.current?.activeView();
    const notePath = notes.current?.activePath();
    if (!view || !notePath) return;
    // Each link that has lost its file costs a few git calls to chase, so they are chased at the
    // same time: the offer to fix them should come up while the user is still wondering.
    const fixes = new Map<string, string>();
    const looking = allLinks(view.state).map(async (l) => {
      const ref = l.ref;
      if (ref.rev || !ref.path || (ref.pathKind !== 'root' && ref.pathKind !== 'relative')) return;
      const noteId = linkNoteId(ref.extra);
      if (!ref.at && !noteId) return;
      const path = resolvePath(ref, notePath);
      if (await api.exists(path).catch(() => true)) return;
      const to = noteId ? await api.findNoteById(noteId).catch(() => null) : await api.findMoved(path, ref.at!).catch(() => null);
      if (to) fixes.set(l.dest, to);
    });
    await Promise.all(looking);
    if (notes.current?.activePath() !== notePath) return; // the user moved on while we looked
    if (!fixes.size) {
      // Nothing is lost any more: an offer still on screen from an earlier look is stale.
      if (noticeRef.current?.kind === 'moved') setNotice(null);
      return void checkUnrecorded();
    }
    const affected = allLinks(view.state).filter((l) => fixes.has(l.dest));
    const n = affected.length;
    setNotice({
      text: `${n} link${n === 1 ? ' points' : 's point'} to ${fixes.size === 1 ? 'a file that was' : 'files that were'} moved.`,
      help: `Locus found ${fixes.size === 1 ? 'it' : 'them'} again by version history. Fix links writes the new place into ${n === 1 ? 'the link' : 'each link'}; what ${n === 1 ? 'it cites' : 'they cite'} does not change.`,
      kind: 'moved',
      notePath,
      links: noticeLinks(
        affected.map((l) => ({ dest: l.dest, label: l.label, hint: `now at ${fixes.get(l.dest)!.slice(1)}` })),
        (dest) => basename(fixes.get(dest) ?? dest),
      ),
      actions: [{ label: 'Fix links', run: () => applyMovedFixes(fixes) }],
    });
  };
  /** Notes whose Record banner was closed or used; it isn't offered twice in a session. */
  const recordSeen = useRef(new Set<string>());

  /** Links in the active note that record no version (or, for a link to a note, no identity). */
  const unrecorded = async (view: import('@codemirror/view').EditorView, notePath: string) => {
    const out: { link: LinkInfo; path: string; kind: 'version' | 'note' }[] = [];
    for (const l of allLinks(view.state)) {
      const ref = l.ref;
      // A picture shows the file as it is on purpose; an embedded view is a reference like any other.
      if ((l.image && !isEmbed(ref, true)) || ref.rev || !ref.path || (ref.pathKind !== 'root' && ref.pathKind !== 'relative')) continue;
      const path = resolvePath(ref, notePath);
      // Map links are found by their item's identity or their labels: there is no version to record.
      if (path === MAP_TAB || isMapItem(path)) continue;
      // A link to a heading of the note it is written in resolves and loses nothing: leave it be.
      if (path === notePath) continue;
      const isNote = fileKind(path) === 'markdown' || isCanvas(path);
      if (isNote ? !!linkNoteId(ref.extra) : !!ref.at) continue;
      if (!(await api.exists(path).catch(() => false))) continue;
      out.push({ link: l, path, kind: isNote ? 'note' : 'version' });
    }
    return out;
  };

  const checkUnrecorded = async () => {
    const view = notes.current?.activeView();
    const notePath = notes.current?.activePath();
    if (!view || !notePath || recordSeen.current.has(notePath) || noticeRef.current || busyRef.current) return;
    const found = await unrecorded(view, notePath);
    if (!found.length || notes.current?.activePath() !== notePath) return;
    recordSeen.current.add(notePath);
    const n = found.length;
    const one = n === 1;
    const kinds = new Set(found.map((f) => f.kind));
    setNotice({
      text: recordText(kinds, n),
      help: recordHelp(kinds, one),
      notePath,
      links: noticeLinks(
        found.map((f) => ({
          dest: f.link.dest,
          label: f.link.label,
          hint: `${f.path.slice(1)}: ${f.kind === 'version' ? 'no saved version' : 'could stop working if renamed or moved'}`,
        })),
        (dest) => basename(found.find((f) => f.link.dest === dest)?.path ?? dest),
      ),
      actions: [{ label: 'Record', run: () => void recordLinks(notePath) }],
    });
  };

  /** What is the matter, in plain words: what could go wrong for these links, not how they are stored. */
  const recordText = (kinds: Set<'version' | 'note'>, n: number): string => {
    const one = n === 1;
    if (kinds.has('version') && kinds.has('note'))
      return `${n} links in this note aren't fully tracked: some have no saved version, and some could stop working if their note is renamed or moved.`;
    if (kinds.has('version')) return `${n} link${one ? ' has' : 's have'} no saved version, so Locus can't tell when what ${one ? 'it points' : 'they point'} at changes.`;
    return `${n} link${one ? '' : 's'} in this note could stop working if ${one ? 'the note it points' : 'the notes they point'} at ${one ? 'is' : 'are'} renamed or moved.`;
  };

  /** What Record will do about it, and how to take it back. */
  const recordHelp = (kinds: Set<'version' | 'note'>, one: boolean): string => {
    const link = one ? 'the link' : 'each link';
    const what =
      kinds.has('version') && kinds.has('note')
        ? 'Record saves the current version in each link, and a hidden id in each linked note and its link, so Locus can follow them through changes.'
        : kinds.has('version')
          ? `Record saves the file's current version in ${link}, so Locus can follow ${one ? 'it' : 'them'} through later changes.`
          : `Record saves a hidden id in ${link} and in ${one ? 'that note' : 'those notes'}, so Locus can still find ${one ? 'it' : 'them'}.`;
    return `${what} Ctrl+Z undoes it in this note.`;
  };

  /** Writes the latest version into links that have none, and the note's identity into links to notes. */
  const recordLinks = async (notePath: string) => {
    const view = notes.current?.activeView();
    if (!view || notes.current?.activePath() !== notePath) return;
    const found = await unrecorded(view, notePath);
    const files = [...new Set(found.map((f) => `${f.kind}\u0000${f.path}`))].map((k) => {
      const [kind, path] = k.split('\u0000');
      return { kind, path };
    });
    // Each file is saved once, however many links point into it; a large one takes a while.
    const got = new Map<string, string>();
    let failed: unknown = null;
    await runBusy(`Recording ${found.length} link${found.length === 1 ? '' : 's'}…`, async (count) => {
      for (const [i, { kind, path }] of files.entries()) {
        count(`${i + 1} of ${files.length} file${files.length === 1 ? '' : 's'}: ${basename(path)}`);
        const done =
          kind === 'note'
            ? await api.ensureNoteId(path).catch(() => null)
            : await api.ensureVersion(path).catch((e) => {
                failed = e;
                return null;
              });
        // Every file waits on the same history: when one can't be saved, the rest can't either.
        if (failed) break;
        if (done) got.set(`${kind}\u0000${path}`, done);
      }
      if (failed) setNotice({ text: 'Some links weren’t recorded: their files’ versions couldn’t be saved.', help: ipcError(failed), danger: true });
      // The note may have been edited, or left, while the files were saved: find the links again.
      if (notes.current?.activePath() !== notePath || notes.current?.activeView() !== view) {
        if (got.size) showToast('The versions are saved. Open the note and press Record again to write them into its links.');
        return;
      }
      const changes: { from: number; to: number; insert: string }[] = [];
      for (const { link, path, kind } of await unrecorded(view, notePath)) {
        const value = got.get(`${kind}\u0000${path}`);
        if (!value) continue;
        const ref = kind === 'note' ? { ...link.ref, extra: withLinkNoteId(link.ref.extra, value) } : { ...link.ref, at: shortSha(value) };
        changes.push({ from: link.from, to: link.to, insert: formatReference(link.label, ref, link.title, link.image) });
      }
      if (!changes.length) return;
      view.dispatch({ changes });
      forgetStatuses();
      notes.current?.refresh();
      void refreshVersions();
      showToast(`Recorded ${changes.length} link${changes.length === 1 ? '' : 's'}`);
    });
  };

  const checkMovedLinksRef = useRef(checkMovedLinks);
  checkMovedLinksRef.current = checkMovedLinks;
  const checkUnrecordedRef = useRef(checkUnrecorded);
  checkUnrecordedRef.current = checkUnrecorded;

  useEffect(() => {
    const links = notice?.links?.map((l) => l.dest) ?? [];
    notes.current?.markLinks(notice?.notePath && links.length ? notice.notePath : null, links);
  }, [notice]);

  // The Record banner waits its turn: another notice has something more pressing to say.
  useEffect(() => {
    if (!notice && ws) void checkUnrecordedRef.current();
  }, [notice, ws]);

  const applyMovedFixes = (fixes: Map<string, string>) => {
    const view = notes.current?.activeView();
    if (!view) return;
    const changes = allLinks(view.state)
      .filter((l) => fixes.has(l.dest))
      .map((l) => ({
        from: l.from,
        to: l.to,
        insert: formatReference(l.label, { ...l.ref, path: fixes.get(l.dest)!, pathKind: 'root' }, l.title, l.image),
      }));
    view.dispatch({ changes });
    forgetStatuses();
    notes.current?.refresh();
    showToast(`Fixed ${changes.length} link${changes.length === 1 ? '' : 's'}`);
  };

  const renameFile = async (from: string, to: string) => {
    await notes.current?.saveAll();
    try {
      const r = await api.renameFile(from, to);
      notes.current?.handleMove(from, to);
      setDocTabs((ts) =>
        ts.map((t) => {
          const moved = !t.external && !t.rev ? movedPath(t.path, [{ from, to }]) : null;
          return moved ? { ...t, path: moved, kind: fileKind(moved) } : t;
        }),
      );
      invalidateLatest();
      forgetStatuses();
      await notes.current?.reloadFromDisk();
      notes.current?.refresh();
      void loadCitations();
      const n = r.updatedNotes.length;
      showToast(r.links ? `Moved. Updated ${r.links} link${r.links === 1 ? '' : 's'} in ${n} note${n === 1 ? '' : 's'}` : 'Moved');
    } catch (e) {
      showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': Error: /, ''));
    }
  };

  // ---------- Tour mode ----------

  const tourLinks = () => {
    const view = notes.current?.activeView();
    return view ? allLinks(view.state).filter((l) => (!l.image || isEmbed(l.ref, true)) && l.ref.pathKind !== 'web') : [];
  };

  const tourGo = (i: number) => {
    const view = notes.current?.activeView();
    const notePath = notes.current?.activePath();
    if (!view || !notePath) return;
    const links = tourLinks();
    if (!links.length) {
      showToast('This note has no references to tour');
      return;
    }
    const idx = Math.max(0, Math.min(i, links.length - 1));
    const l = links[idx];
    setActiveLink(view, l.from);
    setTour({ index: idx, count: links.length, label: l.label });
    void followRef(l, notePath, true);
  };

  const tourStop = () => {
    const view = notes.current?.activeView();
    if (view) setActiveLink(view, null);
    setTour(null);
  };

  const toggleTour = () => {
    if (live.current.tour) return tourStop();
    (document.activeElement as HTMLElement | null)?.blur?.();
    tourGo(0);
  };

  const recomputeCited = () => {
    const view = notes.current?.activeView();
    const notePath = notes.current?.activePath();
    const map = new Map<string, Set<string>>();
    if (view && notePath) {
      for (const l of allLinks(view.state)) {
        if (l.ref.pathKind !== 'root' && l.ref.pathKind !== 'relative') continue;
        const sha = l.ref.rev ?? l.ref.at;
        if (!sha) continue;
        const p = resolvePath(l.ref, notePath);
        if (!map.has(p)) map.set(p, new Set());
        map.get(p)!.add(sha);
      }
    }
    setCitedRevs(map);
  };

  /**
   * Inserts a link to what is picked out in the document on the right. With `embed`, it goes in as
   * an embedded view instead: a picture of the page, slide or box, or a table of the cells.
   */
  const cite = async (tab?: DocTab, embed = false) => {
    if ((tab ?? live.current.docTabs.find((t) => t.id === live.current.activeDoc))?.path === MAP_TAB) {
      const t = mapState().target;
      return t ? citeMap(t) : showToast('Click a pin on the map first, then Cite in note');
    }
    const parts = await citeParts(tab, embed);
    if (typeof parts === 'string') return showToast(parts);
    // A flowchart takes the citation into a box; otherwise it goes into the active note.
    const flow = notes.current?.activeFlow() ?? null;
    let view = flow ? null : (notes.current?.activeView() ?? null);
    // From the list of map items there is nothing to cite into: the note last in front takes it.
    const last = notes.current?.lastNote();
    if (!flow && !view && last && !isCanvas(last)) view = (await notes.current?.open(last)) ?? null;
    if (!flow && !view) view = (await notes.current?.newNote()) ?? null;
    if (!flow && !view) return;
    const { build, label } = parts;
    if (flow) {
      flow.insertCitation((l) => build(l, false), label);
      // A flowchart box holds words and links, not pictures: it gets the link.
      if (embed) showToast('Flowchart boxes show links, not pictures or tables, so a link went in');
    } else if (embed) insertEmbed(view!, (l) => build(l, true), label);
    else insertReference(view!, (l) => build(l, false), label);
    citedNow(parts.tab);
  };

  /** After a citation goes in: the versions list and what is cited where catch up. */
  const citedNow = (tab: DocTab) => {
    if (!tab.external && !tab.rev) void refreshVersions();
    setTimeout(recomputeCited, 0);
  };

  /**
   * The link Cite makes for what is picked out in a document (the version recorded as Cite records
   * it), or why there is nothing to cite. Shared by the Cite button and Claude's cite_selection.
   */
  const citeParts = async (tab?: DocTab, embed = false): Promise<{ tab: DocTab; label: string; build(label: string, embed: boolean): string } | string> => {
    tab ??= live.current.docTabs.find((t) => t.id === live.current.activeDoc);
    if (!tab) return 'Open a document on the right first';
    const target = handles.current.get(tab.id)?.citeTarget();
    if (!target) return 'Nothing to cite yet';
    if (embed && !embedKind(tab.path)) return 'Only PDFs, Word documents, slide decks and spreadsheets can be shown in a note as a picture or table';
    if (embed && embedKind(tab.path) === 'table' && !target.loc.sheet) return 'Select the cells to show first';
    let ref: Reference;
    if (tab.external) {
      ref = { path: tab.path, pathKind: 'external', loc: target.loc, extra: [] };
    } else {
      let rev: string | undefined;
      let at: string | undefined;
      // A link to a note records the note itself, so it survives the note being renamed or moved.
      const noteId = !tab.rev && (tab.kind === 'markdown' || isCanvas(tab.path)) ? await api.ensureNoteId(tab.path).catch(() => null) : null;
      if (tab.rev) rev = shortSha(tab.rev);
      else {
        // Citing the latest version: a live link remembers it, a pinned link points at it.
        const sha = await api.ensureVersion(tab.path).catch(() => null);
        if (sha && live.current.citeMode === 'pinned') rev = shortSha(sha);
        else if (sha) at = shortSha(sha);
      }
      ref = { path: tab.path, pathKind: 'root', loc: target.loc, rev, at, extra: noteId ? withLinkNoteId([], noteId) : [] };
    }
    const label = defaultLabel(tab.path, target.loc, target.pageLabel);
    return { tab, label, build: (l, asEmbed) => formatReference(l, ref, target.quote, asEmbed) };
  };

  // ---------- Versions ----------

  const offerUpkeepRef = useRef<(links: CheckedLink[]) => void>(() => undefined);

  const openSaveVersion = async () => {
    await notes.current?.saveAll();
    const changes = await api.uncommitted().catch(() => []);
    if (!changes.length) {
      // Nothing new to save, but links may still be waiting from an earlier "Not now".
      const head = await api.head().catch(() => null);
      const links = head ? await checkLinks(head).catch(() => []) : [];
      if (links.length) return offerUpkeepRef.current(links);
      return showToast(term(terminology, 'nothingToSave'));
    }
    const name = `${longDate(new Date().toISOString())} · ${changes.length} file${changes.length === 1 ? '' : 's'} changed`;
    setSaveName(name);
  };

  const doSaveVersion = async (name: string) => {
    setSaveName(null);
    let sha: string | null | undefined;
    try {
      sha = await runBusy('Saving a version of this workspace…', () => api.saveVersion(name));
    } catch (e) {
      return setNotice({ text: 'The version wasn’t saved.', help: ipcError(e), danger: true });
    }
    if (sha === undefined) return;
    if (!sha) return showToast(term(terminology, 'nothingToSave'));
    await refreshVersions();
    void refreshSharing(false);
    showToast(terminology === 'git' ? `Committed ${sha.slice(0, 7)}` : 'Version saved');
    // Live links to files this version changed: follow the ones that only moved, ask about the rest.
    const links = await checkLinks(sha).catch(() => []);
    offerUpkeepRef.current(links);
  };

  const openSectionLink = () => {
    const notePath = notes.current?.activePath();
    if (!notePath || !notes.current?.activeView()) return showToast('Open a note on the left first');
    setSectionLink({ notePath, text: notes.current.activeText() });
  };

  const insertSectionLink = async (path: string | null, h: Heading) => {
    setSectionLink(null);
    const view = notes.current?.activeView();
    if (!view) return;
    if (!path) {
      // A heading of this note: a plain #heading link, which can never break.
      insertReference(view, (l) => `[${escapeLabel(l)}](#${h.slug})`, h.text);
      return;
    }
    const id = await api.ensureNoteId(path).catch(() => null);
    const ref: Reference = { path, pathKind: 'root', loc: { heading: h.slug }, extra: id ? [`id=${id}`] : [] };
    insertReference(view, (l) => formatReference(l, ref), h.text);
  };

  /** The note being exported for someone without Locus, with what its tab shows. */
  const [exporting, setExporting] = useState<{ notePath: string; markdown: string } | null>(null);

  const exportFolder = async (scope: 'linked' | 'workspace') => {
    const e = exporting;
    setExporting(null);
    if (!e) return;
    try {
      const done = await runBusy('Putting the folder together…', async (count) => {
        // The highlighted areas, slides and cells the notes show: only the app can draw them.
        const { notePaths } = await api.planExport(e.notePath, e.markdown, scope);
        const embeds: Record<string, Record<string, string>> = {};
        for (const [i, path] of notePaths.entries()) {
          count(`Drawing the views in note ${i + 1} of ${notePaths.length}: ${basename(path)}`);
          const text = path === e.notePath ? e.markdown : await api.readText(path).catch(() => '');
          if (text) embeds[path] = await embedsFor(path, text);
        }
        count('Choose where the folder goes; Locus then copies the files the notes cite into it');
        return api.writeExport(e.notePath, e.markdown, scope, undefined, embeds);
      });
      if (!done) return;
      const failed = done.failed.length ? ` ${done.failed.length} file${done.failed.length === 1 ? '' : 's'} could not be copied.` : '';
      setNotice({
        text: `Exported ${basename(done.folder)}: ${done.notes} note${done.notes === 1 ? '' : 's'} and ${done.files} file${done.files === 1 ? '' : 's'}.${failed}`,
        actions: [{ label: 'Show in folder', run: () => void api.showInFolder(done.folder) }],
      });
    } catch (err) {
      showToast(String((err as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
    }
  };

  /** Export a note as a web page or a PDF: what is on screen, with its pictures inside it. */
  /**
   * The embedded views of a note, drawn for an export: a picture as a data address, a table as its
   * cells. Only the app can draw them; one it can't draw goes out as a link instead.
   */
  const embedsFor = async (notePath: string, text: string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
    for (const l of extractLinks(text)) {
      const ref = l.image ? parseDestination(l.dest) : undefined;
      if (!ref || !isEmbed(ref, true) || l.dest in out) continue;
      const content = await embedReady(embedRequest({ ref }, notePath)).catch(() => null);
      const w = /[#&]w=(\d+)(?:&|$)/.exec(l.dest)?.[1];
      const caption = `<span class="embed-caption">${esc(l.label || basename(ref.path))}</span>`;
      if (content?.kind === 'picture') {
        const data = await new Promise<string>((resolve) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result));
          fr.onerror = () => resolve('');
          fr.readAsDataURL(content.blob);
        });
        if (data) out[l.dest] = `<span class="embed"><img src="${data}" alt="${esc(l.label)}" width="${w ?? Math.round(content.width)}">${caption}</span>`;
      } else if (content?.kind === 'table') {
        const table = tableElement(content.table, !!w);
        if (w) table.style.width = `${w}px`;
        out[l.dest] = `<span class="embed">${table.outerHTML}${caption}</span>`;
      }
    }
    return out;
  };

  /** Pictures small enough for a phone, the right way up, as data addresses by path. */
  const smallPictures = async (paths: string[]): Promise<{ pictures: Record<string, string>; failed: string[] }> => {
    const pictures: Record<string, string> = {};
    const failed: string[] = [];
    for (const path of paths) {
      try {
        const bytes = await loadBytes({ path });
        const blob = new Blob([bytes as BlobPart], { type: mimeFor(path.split('.').pop()!.toLowerCase()) });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.src = url;
        await img.decode().finally(() => URL.revokeObjectURL(url));
        const w = img.naturalWidth || 800;
        const h = img.naturalHeight || 600;
        const by = Math.min(1, 1200 / Math.max(w, h));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * by));
        c.height = Math.max(1, Math.round(h * by));
        const g = c.getContext('2d')!;
        g.fillStyle = '#fff';
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        pictures[path] = c.toDataURL('image/jpeg', 0.8);
      } catch {
        failed.push(basename(path));
      }
    }
    return { pictures, failed };
  };

  const exportPhone = async (notePath: string, text: string) => {
    showToast('Making the page for your phone…');
    try {
      await loadMap();
      const note = notePath === MAP_TAB ? undefined : { path: notePath, markdown: text };
      const { pictures, failed } = await smallPictures(phonePictures(mapState().entries, note).filter((x) => /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(x)));
      const file = await api.exportPhone(note ? notePath : null, text, pictures, note ? await embedsFor(notePath, text) : {});
      if (!file) return;
      setNotice({
        text: `Exported ${basename(file)}.${failed.length ? ` Left out, because they couldn't be opened: ${failed.join(', ')}.` : ''}`,
        help: 'Send the file to your phone (email it to yourself, or put it in OneDrive) and open it in the browser. The words and pictures work without a connection; the Google Maps buttons need one.',
        actions: [{ label: 'Show in folder', run: () => void api.showInFolder(file) }],
      });
    } catch (e) {
      showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
    }
  };

  const exportNote = async (notePath: string, text: string, kind: 'html' | 'pdf' | 'folder' | 'phone') => {
    if (kind === 'phone') return exportPhone(notePath, text);
    if (kind === 'folder') return setExporting({ notePath, markdown: text });
    showToast(kind === 'pdf' ? 'Making the PDF…' : 'Making the web page…');
    try {
      const file = await api.exportNotePage(notePath, text, kind, undefined, await embedsFor(notePath, text));
      if (!file) return;
      setNotice({ text: `Exported ${basename(file)}.`, actions: [{ label: 'Show in folder', run: () => void api.showInFolder(file) }] });
    } catch (e) {
      showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
    }
  };

  // ---------- The citation editor ----------

  const [editing, setEditing] = useState<{ info: LinkInfo; notePath: string; view: EditorView; initial: CitationTarget } | null>(null);
  /** Choosing the place in the viewer, or the document in the browser, for the editor. */
  const [picking, setPicking] = useState(false);
  const pickResolve = useRef<((t: CiteTarget | null) => void) | null>(null);
  const [pickFile, setPickFile] = useState<{ accept(path: string): boolean; rev?: string } | null>(null);
  const fileResolve = useRef<((f: { path: string; rev?: string } | null) => void) | null>(null);

  const pickInDocument = (target: CitationTarget) =>
    new Promise<CiteTarget | null>((resolve) => {
      pickResolve.current = resolve;
      openDoc(target.path, false, target.rev, target.loc);
      setPicking(true);
    });

  const finishPick = (use: boolean) => {
    if (use) {
      const got = handles.current.get(live.current.activeDoc ?? '')?.citeTarget();
      if (!got) return showToast('Choose the place in the document on the right first');
      pickResolve.current?.(got);
    } else pickResolve.current?.(null);
    pickResolve.current = null;
    setPicking(false);
  };

  const changeDocument = (current: CitationTarget, accept: (path: string) => boolean) =>
    new Promise<{ path: string; rev?: string } | null>((resolve) => {
      fileResolve.current = resolve;
      setBrowserRev(current.rev);
      setPickFile({ accept, rev: current.rev });
    });

  const finishPickFile = (chosen: { path: string; rev?: string } | null) => {
    fileResolve.current?.(chosen);
    fileResolve.current = null;
    setPickFile(null);
    setBrowserRev(undefined);
  };

  /** Writes the edited link back into its note. */
  const saveCitation = async (target: CitationTarget) => {
    const e = editing;
    setEditing(null);
    if (!e) return;
    const samePath = target.path === resolvePath(e.info.ref, e.notePath);
    let rev: string | undefined;
    let at: string | undefined;
    if (target.rev) rev = shortSha(target.rev);
    else {
      const sha = await api.ensureVersion(target.path).catch(() => null);
      // A link that was pinned stays pinned, now to the latest version.
      if (sha && e.info.ref.rev) rev = shortSha(sha);
      else if (sha) at = shortSha(sha);
    }
    const isNote = fileKind(target.path) === 'markdown' || isCanvas(target.path);
    const noteId = isNote && !rev ? await api.ensureNoteId(target.path).catch(() => null) : null;
    const extra = samePath ? e.info.ref.extra.filter((x) => !x.startsWith('id=')) : [];
    const ref: Reference = { path: target.path, pathKind: 'root', loc: target.loc, rev, at, extra: noteId ? withLinkNoteId(extra, noteId) : extra };
    // An embedded view stays one, if what it now points at can be shown (a picture stays a picture).
    const keepEmbed = e.info.image && (!isEmbed(e.info.ref, true) || !!embedKind(target.path));
    replaceLink(e.view, e.info, formatReference(e.info.label, ref, target.quote, keepEmbed));
    forgetStatuses();
    notes.current?.refresh();
    void refreshVersions();
  };

  // ---------- Keeping links up to date ----------

  /** Links the last saved version left behind, waiting for the summary's answer. */
  const [upkeep, setUpkeep] = useState<CheckedLink[] | null>(null);
  /** Going through links one by one: the links, where we are, what was decided so far. */
  const [review, setReview] = useState<{ items: CheckedLink[]; index: number; decided: NoteLinkUpdate[]; tab?: string } | null>(null);
  const reviewRef = useRef(review);
  reviewRef.current = review;

  const afterLinkWrite = async () => {
    invalidateLatest();
    forgetStatuses();
    await notes.current?.reloadFromDisk();
    notes.current?.refresh();
    void loadCitations();
    await refreshVersions();
    void refreshSharing(false);
  };

  const applyLinkUpdates = async (updates: NoteLinkUpdate[]) => {
    if (!updates.length) return;
    await notes.current?.saveAll();
    const n = await api.updateLinks(updates, `updated ${updates.length} link${updates.length === 1 ? '' : 's'}`).catch(() => 0);
    await afterLinkWrite();
    if (!n) return showToast("The links couldn't be updated");
    setNotice({
      text: `Updated ${n} link${n === 1 ? '' : 's'}.`,
      actions: [
        {
          label: 'Undo',
          run: async () => {
            const r = await api.undoLinkUpdate().catch(() => ({ restored: 0, skipped: 0 }));
            await afterLinkWrite();
            showToast(r.skipped ? `Put back ${r.restored} note${r.restored === 1 ? '' : 's'}; ${r.skipped} changed since and ${r.skipped === 1 ? 'was' : 'were'} left alone` : 'Links put back as they were');
          },
        },
      ],
    });
  };

  /**
   * What the link check found. When every link can follow its file by itself there is nothing to
   * decide, so they are updated then and there (with Undo) instead of stopping the user with a
   * summary; anything that needs a look, or points at a deleted file, still asks.
   */
  const offerUpkeep = (links: CheckedLink[]) => {
    if (!links.length) return;
    if (links.every((l) => l.verdict === 'follow')) return void applyLinkUpdates(links.map((l) => updateFor(l)));
    setUpkeep(links);
  };
  offerUpkeepRef.current = offerUpkeep;

  /** Shows one link for review: its note on the left, cited and latest versions side by side on the right. */
  const showReviewItem = (items: CheckedLink[], index: number, decided: NoteLinkUpdate[], oldTab?: string) => {
    if (oldTab) closeDoc(oldTab);
    const link = items[index];
    void notes.current?.revealLine(link.cite.note, link.cite.line);
    const moved = link.next.path !== link.cite.path;
    const tab: DocTab = {
      id: newId(),
      path: link.next.path,
      external: false,
      kind: fileKind(link.next.path),
      // A file that moved has no earlier version under its new name to put beside it.
      compare: moved || link.next.at === link.ref.at ? undefined : link.ref.at,
      reveal: revealOf(link.next.loc),
      // Both sides marked: what was cited on the left, the proposed place on the right.
      revealLeft: moved || link.next.at === link.ref.at ? undefined : revealOf(link.ref.loc),
      review: true,
    };
    setDocTabs((ts) => [...ts, tab]);
    setActiveDoc(tab.id);
    setReview({ items, index, decided, tab: tab.id });
  };

  const startReview = (items: CheckedLink[], decided: NoteLinkUpdate[]) => {
    if (!items.length) return void applyLinkUpdates(decided);
    showReviewItem(items, 0, decided);
  };

  const onSummary = (choice: SummaryChoice) => {
    const links = upkeep ?? [];
    setUpkeep(null);
    if (choice === 'later') return;
    const pins = links.filter((l) => l.verdict === 'deleted').map((l) => pinFor(l));
    if (choice === 'update') startReview(links.filter((l) => l.verdict === 'review'), [...links.filter((l) => l.verdict === 'follow').map((l) => updateFor(l)), ...pins]);
    else startReview(links.filter((l) => l.verdict !== 'deleted'), pins);
  };

  const onReview = (choice: ReviewChoice) => {
    const r = reviewRef.current;
    if (!r) return;
    const link = r.items[r.index];
    const decided = [...r.decided];
    if (choice.kind === 'update') decided.push(updateFor(link, choice.loc ? { ...link.next, loc: choice.loc } : link.next));
    else if (choice.kind === 'keep') decided.push(pinFor(link));
    else if (choice.kind === 'selection') {
      const target = r.tab ? handles.current.get(r.tab)?.citeTarget() : null;
      if (!target) return showToast('Select the new place in the document on the right first');
      // A new place has its own quote (or none): the old one no longer applies.
      decided.push({ ...updateFor(link, { ...link.next, loc: target.loc }), newTitle: target.quote ?? null });
    }
    if (choice.kind === 'stop' || r.index + 1 >= r.items.length) {
      if (r.tab) closeDoc(r.tab);
      setReview(null);
      void applyLinkUpdates(decided);
    } else showReviewItem(r.items, r.index + 1, decided, r.tab);
  };

  /** "Update link to latest" on one link's hover card. */
  const updateOneLink = async (info: LinkInfo, notePath: string, redraw = false) => {
    await notes.current?.saveAll();
    const path = resolvePath(info.ref, notePath);
    // The latest content may not be in a version yet: the link needs one to point at.
    const sha = (await api.exists(path).catch(() => false)) ? await api.ensureVersion(path).catch(() => null) : await api.head().catch(() => null);
    const cites = await api.citations().catch(() => [] as Citation[]);
    const cite = cites.find((c) => c.note === notePath && c.dest === info.dest) ?? { note: notePath, line: 1, label: info.label, path, dest: info.dest, quote: info.title };
    let link = sha ? await checkLink(cite, sha).catch(() => null) : null;
    if (redraw && sha) {
      // Redraw area: review the link whether or not the file changed, to draw a new box.
      const ref = link?.ref ?? info.ref;
      link = { cite, ref, verdict: 'review', next: link?.next ?? { ...ref, at: sha.slice(0, 10) }, reason: 'draw the new area on the right, then use what is selected' };
    }
    if (!link) return showToast('This link is already up to date');
    if (link.verdict === 'review') startReview([link], []);
    else await applyLinkUpdates([link.verdict === 'deleted' ? pinFor(link) : updateFor(link)]);
  };

  // ---------- Claude panel ----------

  const showClaude = (open: boolean) => {
    setClaudeOpen(open);
    if (open) setClaudeMounted(true);
    void updateSettings({ claudePanel: open });
  };

  /** The selection in the active note, as a reference to its lines with the text quoted. */
  const noteSelection = (): { path: string; lines: { start: number; end: number }; text: string; link: string; label: string } | null => {
    const view = notes.current?.activeView();
    const path = notes.current?.activePath();
    // A map item's notes are one field of its file, so their lines are not the file's lines.
    if (!view || !path || isMapItem(path)) return null;
    const sel = view.state.selection.main;
    if (sel.empty) return null;
    const text = view.state.sliceDoc(sel.from, sel.to);
    if (!text.trim()) return null;
    const lines = { start: view.state.doc.lineAt(sel.from).number, end: view.state.doc.lineAt(sel.to).number };
    const ref: Reference = { path, pathKind: 'root', loc: { lines }, extra: [] };
    const label = defaultLabel(path, ref.loc);
    const span = lines.start === lines.end ? `line ${lines.start}` : `lines ${lines.start}-${lines.end}`;
    return { path, lines, text, link: formatReference(label, ref, text), label: `${label} ${span}` };
  };

  /**
   * The place picked out (or in view) in the active document, as a reference. Nothing is recorded
   * to make it: a link to the latest version stays a link to the file as it is.
   */
  const docPlace = (): { tab: DocTab; kind: 'selected' | 'view'; link: string; label: string; quote?: string } | null => {
    const tab = live.current.docTabs.find((t) => t.id === live.current.activeDoc);
    if (!tab) return null;
    if (tab.path === MAP_TAB) {
      const t = mapState().target;
      if (!t) return null;
      const name = targetName(mapState().entries, t);
      return { tab, kind: 'view', link: formatReference(name, mapReference(t)), label: name };
    }
    const target = handles.current.get(tab.id)?.citeTarget();
    if (!target) return null;
    const ref: Reference = tab.external
      ? { path: tab.path, pathKind: 'external', loc: target.loc, extra: [] }
      : { path: tab.path, pathKind: 'root', loc: target.loc, rev: tab.rev ? shortSha(tab.rev) : undefined, extra: [] };
    const label = defaultLabel(tab.path, target.loc, target.pageLabel);
    const l = target.loc;
    const picked = !!(target.quote || l.viewrect || l.rect || l.sheet);
    const span = l.lines ? (l.lines.start === l.lines.end ? ` line ${l.lines.start}` : ` lines ${l.lines.start}-${l.lines.end}`) : '';
    return { tab, kind: picked ? 'selected' : 'view', link: formatReference(label, ref, target.quote), label: label + span, quote: target.quote };
  };

  /** The chip above the panel's terminal: what was picked out in the pane last worked in. */
  const panelChip = (): PanelChip | null => {
    const n = noteSelection();
    const noteChip: PanelChip | null = n ? { kind: 'selected', where: 'note', label: n.label, link: n.link } : null;
    const d = docPlace();
    const docChip: PanelChip | null = d ? { kind: d.kind, where: 'document', label: d.label, link: d.link } : null;
    if (lastPane.current === 'docs') return docChip?.kind === 'selected' ? docChip : (noteChip ?? docChip);
    return noteChip ?? docChip;
  };

  // What the panel's Claude reads of the window and how it opens places (src/main/live.ts asks).
  useEffect(() => {
    const view = () => {
      const w = live.current.ws;
      if (!w) return null;
      const activeNote = notes.current?.activePath() ?? null;
      const editor = notes.current?.activeView() ?? null;
      const sel = noteSelection();
      const d = docPlace();
      const kindOf = (t: DocTab) => (isCanvas(t.path) ? 'flowchart' : t.kind);
      return {
        workspace: { name: w.name, folder: w.root },
        note: activeNote
          ? {
              path: activeNote,
              cursorLine: editor ? editor.state.doc.lineAt(editor.state.selection.main.head).number : undefined,
              selection: sel ? { lines: sel.lines, text: sel.text.slice(0, 4000), link: sel.link } : null,
            }
          : null,
        document: !d
          ? (() => {
              // Open but not ready to name a place yet (still loading): say what it is.
              const t = live.current.docTabs.find((x) => x.id === live.current.activeDoc);
              return t ? { path: t.path, kind: kindOf(t), external: t.external || undefined, version: t.rev ? shortSha(t.rev) : 'latest', loading: true } : null;
            })()
          : {
              path: d.tab.path,
              kind: kindOf(d.tab),
              external: d.tab.external || undefined,
              version: d.tab.rev ? shortSha(d.tab.rev) : 'latest',
              comparingWith: d.tab.compare ? (d.tab.compare === 'LATEST' ? 'latest' : shortSha(d.tab.compare)) : undefined,
              [d.kind === 'selected' ? 'selected' : 'inView']: { link: d.link, quote: d.quote },
            },
        openNotes: openNotes.current,
        openDocuments: live.current.docTabs.map((t) => ({ path: t.path, kind: kindOf(t), version: t.rev ? shortSha(t.rev) : 'latest' })),
        touring: live.current.tour ? true : undefined,
      };
    };
    const show = async (input: string) => {
      if (!live.current.ws) return 'No workspace is open in Locus.';
      const text = String(input).trim();
      const md = text.match(/\]\(([^]*)\)\s*$/);
      const dest = md ? splitLinkTarget(md[1]).dest : text.replace(/^<([^]*)>$/, '$1');
      const ref = parseDestination(dest);
      if (!ref || !dest) return `"${text}" is not a Locus link or destination.`;
      if (ref.pathKind === 'web') return 'That is a web address; show opens places in the workspace.';
      // Claude sees what is shown (screenshot, current_view), so it opens nothing outside the workspace the user hasn't opened.
      if (ref.pathKind === 'external' && !live.current.docTabs.some((t) => t.external && t.path === ref.path))
        return `${ref.path} is outside the workspace. Locus opens only workspace files for Claude; the user can open that one with Open.`;
      const notePath = notes.current?.activePath() ?? '/';
      const path = ref.path ? (ref.pathKind === 'external' ? ref.path : resolvePath(ref, notePath)) : notePath;
      const map = mapTarget(ref, notePath);
      if (map) return (await showOnMap(map)) ? `Showing ${dest} on the map, on the right.` : isLabels(map) ? `Nothing on the map carries ${labelsName(map)}.` : `Nothing on the map is at ${map.path}.`;
      if (ref.path && ref.pathKind !== 'external' && !ref.rev && !(await api.exists(path).catch(() => false)) && !ref.at)
        return `Nothing is at ${path} in this workspace.`;
      // A note at some lines opens in the notes pane with those lines flashed.
      if (ref.path && fileKind(path) === 'markdown' && !ref.rev && ref.loc.lines) {
        await notes.current?.revealLine(path, ref.loc.lines.start);
        return `Showing ${path} at line ${ref.loc.lines.start} in the notes pane.`;
      }
      const info = { from: 0, to: 0, labelFrom: 0, labelTo: 0, label: '', dest, ref, image: false };
      await followRef(info, notePath);
      const where = fileKind(path) === 'markdown' || isCanvas(path) ? 'the notes pane' : 'the viewer on the right';
      return `Showing ${dest} in ${where}.`;
    };
    (window as unknown as { __locusLive?: unknown }).__locusLive = { view, show, call: (name: string, args: unknown) => claudeTool(name, (args ?? {}) as Record<string, unknown>) };
  });

  // ---------- What Claude does in the app (UI spec §6.3; src/main/live.ts) ----------

  /** Changes Claude made, by id, and the note each is in (for Show and Undo in the chat). */
  const claudeChanges = useRef(new Map<string, string>());
  const claudeSeq = useRef(0);
  /** Ids stay unique across reloads (main keeps the chat, with the ids of earlier changes in it). */
  const claudeRun = useRef(Date.now().toString(36));

  /** A note Claude names ("/notes/a.md", "notes/a.md"), or the one open. */
  const noteFor = (given: unknown): string | null => {
    if (typeof given === 'string' && given.trim()) {
      const p = given.trim().replace(/\\/g, '/');
      return p.startsWith('/') ? p : '/' + p;
    }
    return notes.current?.activePath() ?? null;
  };

  /** Why Claude can't change this note in the editor, or null when it can. */
  const notEditable = (path: string | null): string | null => {
    if (!path) return 'No note is open in Locus. Pass the path of the note.';
    if (isMapItem(path)) return `${path} is something on the map; use the Locus write_map_items tool to change it.`;
    if (isCanvas(path)) return `${path} is a flowchart; edit_note and insert_text change notes only. Use the Locus write_flowchart tool for flowcharts.`;
    if (fileKind(path) !== 'markdown') return `${path} is not a note (a .md file).`;
    return null;
  };

  const claudeTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === 'rect') {
      const el = document.querySelector<HTMLElement>(args.part === 'notes' ? '[data-pane="notes"]' : args.part === 'document' ? '[data-pane="docs"]' : 'body');
      if (!el || !el.offsetParent || args.part === 'window') return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
    }
    if (!live.current.ws) return { error: 'No workspace is open in Locus.' };
    if (name === 'openNotes') return notes.current?.openPaths() ?? [];
    if (name === 'readNote') return readNoteFor(args);
    if (name === 'editNote') return editNoteFor(args);
    if (name === 'insertText') return insertTextFor(args);
    if (name === 'citeSelection') return citeSelectionFor(args);
    if (name === 'saveVersion') {
      if (typeof args.name !== 'string' || !args.name.trim()) return { error: 'Give the version a name.' };
      await notes.current?.saveAll();
      const changes = await api.uncommitted().catch(() => []);
      if (!changes.length) return 'Nothing has changed since the last version, so there was nothing to save.';
      await doSaveVersion(args.name.trim());
      return `Saved a version named "${args.name.trim()}" (${changes.length} file${changes.length === 1 ? '' : 's'} changed).`;
    }
    return { error: `Locus has no tool called ${name}.` };
  };

  const readNoteFor = async (args: Record<string, unknown>) => {
    const path = noteFor(args.path);
    if (!path) return { error: 'No note is open in Locus. Pass the path of the note.' };
    if (fileKind(path) !== 'markdown' && !isCanvas(path)) return { error: `${path} is not a note. Look at documents with screenshot, or read them with the Locus read_file tool.` };
    const view = notes.current?.viewOf(path) ?? null;
    let text: string;
    if (view) text = view.state.doc.toString();
    else {
      if (!(await api.exists(path).catch(() => false))) return { error: `Nothing is at ${path} in this workspace.` };
      text = splitNoteId((await api.readText(path)).replace(/\r\n/g, '\n')).body;
    }
    const lines = text.split('\n');
    const from = Math.max(1, Number(args.from_line) || 1);
    const to = Math.min(lines.length, Number(args.to_line) || lines.length, from + 1999);
    const width = String(to).length;
    const body = lines
      .slice(from - 1, to)
      .map((l, i) => `${String(from + i).padStart(width)}| ${l.length > 2000 ? l.slice(0, 2000) + '…' : l}`)
      .join('\n');
    const state = view ? 'open in the editor (as on screen, unsaved typing included)' : 'not open (read from disk)';
    const more = to < lines.length ? `\n… ${lines.length - to} more lines (ask with from_line ${to + 1}).` : '';
    return `${path}: ${state}, ${lines.length} lines.\n${body}${more}`;
  };

  /** Opens a note for Claude to change, as a tab the user is looking at. */
  const openForClaude = async (path: string) => {
    const view = await notes.current?.open(path);
    return view ?? null;
  };

  const changed = (path: string, id: string, ranges: { from: number; to: number }[], view: EditorView, what: string) => {
    claudeChanges.current.set(id, path);
    const linesOf = [...new Set(ranges.map((r) => view.state.doc.lineAt(Math.min(r.from, view.state.doc.length)).number))];
    const at = linesOf.length === 1 ? `line ${linesOf[0]}` : `lines ${linesOf.slice(0, 8).join(', ')}${linesOf.length > 8 ? '…' : ''}`;
    return `${what} in ${path}, at ${at}. It is highlighted for the user, who can undo it with Ctrl+Z.\n(Locus change ${id})`;
  };

  const editNoteFor = async (args: Record<string, unknown>) => {
    const path = noteFor(args.path);
    const why = notEditable(path);
    if (why) return { error: why };
    let raw = args.edits;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return { error: 'edits should be a list of { old_text, new_text }.' };
      }
    }
    const edits = Array.isArray(raw) ? (raw as { old_text?: unknown; new_text?: unknown }[]) : [];
    if (!edits.length) return { error: 'No edits given.' };
    if (!(await api.exists(path!).catch(() => false)) && !notes.current?.viewOf(path!)) return { error: `Nothing is at ${path} in this workspace. To start a note, use insert_text with create: true.` };
    const view = await openForClaude(path!);
    if (!view) return { error: `Couldn't open ${path}.` };
    const doc = view.state.doc.toString();
    const specs: { from: number; to: number; insert: string }[] = [];
    for (const [i, e] of edits.entries()) {
      const oldText = String(e.old_text ?? '').replace(/\r\n/g, '\n');
      const newText = String(e.new_text ?? '').replace(/\r\n/g, '\n');
      const n = i + 1;
      if (!oldText) return { error: `Edit ${n} has no old_text. To add text, use insert_text.` };
      const at = doc.indexOf(oldText);
      if (at < 0) return { error: `Edit ${n}: its old_text isn't in ${path} as it is on screen (the user may have changed it). Read it again with read_note. Nothing was changed.` };
      if (doc.indexOf(oldText, at + 1) >= 0) return { error: `Edit ${n}: its old_text appears more than once in ${path}. Include more of the text around it so it matches one place. Nothing was changed.` };
      specs.push({ from: at, to: at + oldText.length, insert: newText });
    }
    specs.sort((a, b) => a.from - b.from);
    for (let i = 1; i < specs.length; i++) if (specs[i].from < specs[i - 1].to) return { error: 'Two of the edits overlap. Make them one edit. Nothing was changed.' };
    const id = `c${claudeRun.current}x${++claudeSeq.current}`;
    const ranges = applyClaudeChange(view, specs, id);
    return changed(path!, id, ranges, view, `Made ${specs.length} change${specs.length === 1 ? '' : 's'}`);
  };

  /** The text to put before a block that goes at `pos`, so it starts a paragraph of its own. */
  const blockGap = (doc: string, pos: number) => (pos === 0 ? '' : doc.slice(0, pos).endsWith('\n\n') ? '' : doc.slice(0, pos).endsWith('\n') ? '\n' : '\n\n');

  const insertTextFor = async (args: Record<string, unknown>) => {
    const path = noteFor(args.path);
    const why = notEditable(path);
    if (why) return { error: why };
    const text = String(args.text ?? '').replace(/\r\n/g, '\n');
    if (!text) return { error: 'No text given.' };
    if (!notes.current?.viewOf(path!) && !(await api.exists(path!).catch(() => false))) {
      if (args.create !== true) return { error: `Nothing is at ${path} in this workspace. Pass create: true to start it.` };
      await api.writeText(path!, '');
    }
    const view = await openForClaude(path!);
    if (!view) return { error: `Couldn't open ${path}.` };
    const doc = view.state.doc.toString();
    let pos: number;
    let insert: string;
    if (typeof args.after_heading === 'string' && args.after_heading.trim()) {
      const want = args.after_heading.trim().replace(/^#+\s*/, '').toLowerCase();
      const all = view.state.doc;
      let start = 0;
      let level = 0;
      for (let l = 1; l <= all.lines; l++) {
        const m = all.line(l).text.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
        if (m && m[2].toLowerCase() === want) {
          start = l;
          level = m[1].length;
          break;
        }
      }
      if (!start) return { error: `${path} has no heading "${args.after_heading}". Read it with read_note to see its headings.` };
      let end = all.lines;
      for (let l = start + 1; l <= all.lines; l++) {
        const m = all.line(l).text.match(/^(#{1,6})\s/);
        if (m && m[1].length <= level) {
          end = l - 1;
          break;
        }
      }
      while (end > start && !all.line(end).text.trim()) end--;
      pos = all.line(end).to;
      insert = '\n\n' + text.replace(/\n+$/, '');
    } else if (args.after_line !== undefined && args.after_line !== null) {
      const n = Math.max(0, Math.min(Number(args.after_line) || 0, view.state.doc.lines));
      if (n === 0) {
        pos = 0;
        insert = text.endsWith('\n') ? text : text + '\n';
      } else {
        pos = view.state.doc.line(n).to;
        insert = '\n' + text.replace(/\n+$/, '');
      }
    } else if (args.at === 'cursor') {
      pos = view.state.selection.main.head;
      insert = text;
    } else if (args.at === 'start') {
      pos = 0;
      insert = text.replace(/\n+$/, '') + (doc ? '\n\n' : '\n');
    } else {
      pos = doc.length;
      insert = blockGap(doc, pos) + text.replace(/\n+$/, '') + '\n';
    }
    const id = `c${claudeRun.current}x${++claudeSeq.current}`;
    const ranges = applyClaudeChange(view, { from: pos, insert }, id);
    return changed(path!, id, ranges, view, 'Added the text');
  };

  const citeSelectionFor = async (args: Record<string, unknown>) => {
    const embed = args.embed === true;
    const parts = await citeParts(undefined, embed);
    if (typeof parts === 'string') return { error: parts === 'Nothing to cite yet' ? 'Nothing is selected or in view in the document viewer yet.' : parts.replace('on the right', 'in the viewer') + '.' };
    const path = noteFor(args.path);
    const why = notEditable(path);
    if (why) return { error: why };
    const view = await openForClaude(path!);
    if (!view) return { error: `Couldn't open ${path}.` };
    const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : parts.label;
    const link = parts.build(label, embed);
    const doc = view.state.doc.toString();
    let pos: number;
    let insert: string;
    if (args.after_line !== undefined && args.after_line !== null) {
      const n = Math.max(0, Math.min(Number(args.after_line) || 0, view.state.doc.lines));
      pos = n === 0 ? 0 : view.state.doc.line(n).to;
      insert = n === 0 ? link + '\n\n' : (embed ? '\n\n' : '\n') + link;
    } else if (args.at === 'end' || embed) {
      // An embedded view is a paragraph of its own: after the cursor's line, or at the end.
      const line = args.at === 'end' ? null : view.state.doc.lineAt(view.state.selection.main.head);
      pos = line ? line.to : doc.length;
      insert = (line ? (line.text.trim() ? '\n\n' : '') : blockGap(doc, pos)) + link + (line ? '' : '\n');
    } else {
      pos = view.state.selection.main.head;
      const before = doc.slice(Math.max(0, pos - 1), pos);
      insert = (before && !/\s/.test(before) ? ' ' : '') + link;
    }
    const id = `c${claudeRun.current}x${++claudeSeq.current}`;
    const ranges = applyClaudeChange(view, { from: pos, insert }, id);
    citedNow(parts.tab);
    return changed(path!, id, ranges, view, `Cited ${parts.tab.path}${embed ? ' as an embedded view' : ''}: ${link}`) ;
  };

  /** Show and Undo for a change Claude made, from the chat. */
  const claudeChange = async (id: string, action: 'show' | 'undo'): Promise<string | null> => {
    const path = claudeChanges.current.get(id);
    if (!path) return 'That change is no longer known to Locus.';
    const open = notes.current?.viewOf(path);
    if (!open) return action === 'undo' ? `${basename(path)} was closed since, so this change can't be taken back from here. Open the note and use Ctrl+Z.` : 'The note was closed since.';
    const view = await notes.current!.open(path);
    if (!view) return null;
    if (action === 'show') return showClaudeChange(view, id) ? null : 'That change is no longer in the note.';
    const r = undoClaudeChange(view, id);
    if (r === 'changed') return 'That text was edited or undone since, so it was left as it is. Use Ctrl+Z in the note to step back.';
    if (r === 'gone') return 'That change is no longer in the note.';
    claudeChanges.current.delete(id);
    return null;
  };

  // ---------- Keyboard ----------

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!live.current.ws) return;
      const ctrl = held(e);
      // Keys typed in the Claude panel are the terminal's.
      if (e.target instanceof Element && e.target.closest('.claude-panel')) return;
      const k = e.key.toLowerCase();
      const zoomIn = e.key === '=' || e.key === '+' || e.code === 'NumpadAdd';
      const zoomOut = e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract';
      if (ctrl && !e.altKey && (zoomIn || zoomOut)) {
        // Zoom the pane being worked in (Ctrl+0 stays "normal text" in notes; click the % to reset).
        e.preventDefault();
        zoomPane(paneOf(document.activeElement) ?? lastPane.current, zoomIn ? 1 : -1);
      } else if (READ_ONLY && ctrl && ((e.shiftKey && 'les'.includes(k)) || (e.altKey && k === 'l') || (!e.shiftKey && k === 'n'))) {
        // Citing, saving and making notes: not while the workspace is only read.
      } else if (ON_WEB && ctrl && e.shiftKey && k === 'h') {
        // A browser may use these keys itself; the Workspace button opens the window.
      } else if (ctrl && e.shiftKey && k === 'l') {
        e.preventDefault();
        void cite();
      } else if (ctrl && e.shiftKey && k === 'e') {
        e.preventDefault();
        void cite(undefined, true);
      } else if (ctrl && e.altKey && k === 'l') {
        e.preventDefault();
        openSectionLink();
      } else if (e.key === 'F1') {
        e.preventDefault();
        setShowShortcuts((s) => !s);
      } else if (ctrl && !e.shiftKey && k === 'p') {
        e.preventDefault();
        openBrowser();
      } else if (ctrl && !e.shiftKey && k === 'o') {
        e.preventDefault();
        openBrowser(undefined, 'notes');
      } else if (ctrl && !e.shiftKey && k === 'n') {
        e.preventDefault();
        void notes.current?.newNote();
      } else if (ctrl && e.shiftKey && k === 's') {
        e.preventDefault();
        void openSaveVersion();
      } else if (ctrl && e.shiftKey && k === 'h') {
        e.preventDefault();
        void openWorkspaceWindow();
      } else if (ctrl && e.shiftKey && k === 't') {
        e.preventDefault();
        toggleTour();
      } else if (live.current.tour) {
        const t = e.target as HTMLElement;
        const typing = t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT';
        const cur = live.current.tour.index;
        if (e.key === 'PageDown' || (!typing && e.key === 'ArrowRight')) {
          e.preventDefault();
          tourGo(cur + 1);
        } else if (e.key === 'PageUp' || (!typing && e.key === 'ArrowLeft')) {
          e.preventDefault();
          tourGo(cur - 1);
        } else if (e.key === 'Escape' && !typing) {
          tourStop();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [terminology]);

  // Version dates arrive after notes may have drawn their badges; redraw them once known.
  useEffect(() => {
    forgetStatuses();
    notes.current?.refresh();
  }, [versions]);

  // Re-render badges when the terminology changes.
  useEffect(() => {
    forgetStatuses();
    notes.current?.refresh();
  }, [terminology]);

  // ---------- Render ----------

  /** Room the Claude panel and its edge take from the notes and documents. */
  const panelSpace = claudeOpen ? claudeWidth + 5 : 0;

  if (!settings) return null;

  return (
    <div className="app">
      <div className="header">
        <span className="wordmark"><Logo /> Locus</span>
        {ws && (
          <>
            {ON_WEB ? (
              <span className="ws-name">{ws.name}</span>
            ) : (
              <button className="no-drag ws-name" title={ws.root} onClick={() => void openWorkspace()}>
                <Icon name="folder" /> {ws.name}
              </button>
            )}
            {READ_ONLY && <span className="badge muted" title="You can read everything and follow every link. Nothing can be changed from here.">Reading only</span>}
            {ON_WEB && <button className="outline" title="Show the map" onClick={openMap}><Icon name="map" /> Map</button>}
            {!READ_ONLY && <div style={{ position: 'relative' }} className="no-drag">
              <button className="outline" onClick={() => void openSaveVersion()} title={`${term(terminology, 'saveVersionHint')} (Ctrl+Shift+S)`}>
                <Icon name="save" /> {term(terminology, 'saveVersion')}
              </button>
              {saveName !== null && <SaveVersionBox initial={saveName} terminology={terminology} onSave={doSaveVersion} onCancel={() => setSaveName(null)} />}
            </div>}
            {saved && <SavePill s={saved} onClick={() => void sendNow()} />}
            <SyncPill
              sharing={sharing}
              unshared={unsharedEdits}
              syncing={syncing}
              lastSynced={lastSynced}
              terminology={terminology}
              onSync={() => (conflicts ? setConflicts([...conflicts]) : void doSync())}
            />
            <button className="outline" onClick={() => void openWorkspaceWindow()} title={READ_ONLY ? 'See every file and version, and compare them' : `See every file and version, compare them, and restore older ones${ON_WEB ? '' : ' (Ctrl+Shift+H)'}`}>
              <Icon name="layers" /> {term(terminology, 'workspace')}
            </button>
          </>
        )}
        <div className="spacer" />
        {ws && !ON_WEB && (
          <button
            className={'outline claude-toggle' + (claudeOpen ? ' active' : '')}
            title={claudeOpen ? 'Hide the Claude panel (what runs in it keeps going)' : 'Claude Code in a panel on the right: it sees what you have open and selected'}
            onClick={() => showClaude(!claudeOpen)}
          >
            <Icon name="terminal" /> Claude
          </button>
        )}
        <button
          className="icon"
          title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
          onClick={() => void updateSettings({ dark: isDark ? 'light' : 'dark' })}
        >
          <Icon name={isDark ? 'sun' : 'moon'} />
        </button>
        <button className="icon" title="Keyboard shortcuts (F1)" onClick={() => setShowShortcuts(true)}><Icon name="keyboard" /></button>
        <button className="icon" title="Settings" onClick={() => setShowSettings(true)}><Icon name="settings" /></button>
        {ON_WEB && <button className="outline" title={`Signed in as ${window.locusWeb!.name}`} onClick={async () => {
          if ((await notes.current?.saveAll()) === false) return showToast(WAITING_NOTE);
          await window.locusWeb!.signOut().catch((e) => showToast(ipcError(e)));
        }}>Sign out</button>}
      </div>

      {busy && (
        <div className="notice busy" role="status" aria-live="polite">
          <div className="notice-body">
            <div>{busy.closing ? 'Locus will close as soon as this save finishes.' : busy.text}</div>
            <div className="notice-help">
              {busy.count ? `${busy.count}. ` : ''}Large files, like a textbook PDF, can take a minute. You can keep working; closing Locus waits for the save to finish.
            </div>
            <div className="load-bar indeterminate" role="progressbar" aria-label={busy.text}>
              <div className="load-fill" />
            </div>
          </div>
        </div>
      )}

      {notice && (
        <div className={'notice' + (notice.danger ? ' danger' : '')}>
          <div className="notice-body">
            <div>{notice.text}</div>
            {notice.help && <div className="notice-help">{notice.help}</div>}
            {notice.links && notice.notePath && (
              <div className="notice-links">
                <span>Marked in the note:</span>
                {notice.links.slice(0, 6).map((l) => (
                  <button key={l.dest} className="notice-chip" title={l.hint ?? l.dest} onClick={() => void notes.current?.showLink(notice.notePath!, l.dest)}>
                    {l.label}
                  </button>
                ))}
                {notice.links.length > 6 && <span>and {notice.links.length - 6} more</span>}
              </div>
            )}
          </div>
          {notice.actions?.map((a) => (
            <button key={a.label} className="outline" onClick={() => { a.run(); setNotice(null); }}>{a.label}</button>
          ))}
          <div className="spacer" />
          <button className="icon" onClick={() => setNotice(null)}><Icon name="x" /></button>
        </div>
      )}

      {update?.state === 'ready' && !updateLater && (
        <div className="notice update-notice">
          <div className="notice-body">
            <div>Locus {update.latest} is ready to install (you have {update.current}).</div>
            <div className="notice-help">
              It was downloaded from GitHub while you worked. Restart now saves your notes, installs it and opens Locus again; otherwise it installs by itself the next time you close Locus.
            </div>
          </div>
          <button className="outline" onClick={() => void restartToUpdate()}>Restart now</button>
          <button className="outline" onClick={() => setUpdateLater(true)}>Later</button>
          <div className="spacer" />
          <button className="icon" title="Hide until next time" onClick={() => setUpdateLater(true)}><Icon name="x" /></button>
        </div>
      )}

      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
      <LabelDialog />
      {showShortcuts && <Shortcuts onClose={() => setShowShortcuts(false)} />}
      {exporting && (
        <ExportDialog
          notePath={exporting.notePath}
          markdown={exporting.markdown}
          onExport={(scope) => void exportFolder(scope)}
          onClose={() => setExporting(null)}
        />
      )}
      {sectionLink && (
        <SectionLink
          notePath={sectionLink.notePath}
          noteText={sectionLink.text}
          onInsert={(path, h) => void insertSectionLink(path, h)}
          onClose={() => setSectionLink(null)}
        />
      )}
      {editing && (
        <CitationEditor
          initial={editing.initial}
          hidden={picking || !!pickFile}
          terminology={terminology}
          onPickInDocument={pickInDocument}
          onChangeDocument={changeDocument}
          onSave={(t) => void saveCitation(t)}
          onClose={() => setEditing(null)}
        />
      )}
      {picking && (
        <div className="review-bar pick-bar" role="region" aria-label="Pick a place">
          <div className="review-what">
            <Icon name="area" /> <b>Choose the place in the document on the right</b>
            <span className="muted">Draw an area, select cells or lines, or go to the page, slide or time.</span>
          </div>
          <div className="review-actions">
            <button className="primary" onClick={() => finishPick(true)}>Use this place</button>
            <button className="outline" onClick={() => finishPick(false)}>Cancel</button>
          </div>
        </div>
      )}
      {pickFile && (
        <FileBrowser
          title="Choose a document"
          accept={pickFile.accept}
          terminology={terminology}
          versions={versions}
          rev={browserRev}
          onRevChange={setBrowserRev}
          onOpen={(path, rev) => finishPickFile({ path, rev })}
          onOpenExternal={() => undefined}
          onClose={() => finishPickFile(null)}
          onRename={renameFile}
        />
      )}

      {upkeep && <UpkeepSummary links={upkeep} onChoose={onSummary} />}
      {review && (
        <ReviewBar
          link={review.items[review.index]}
          index={review.index}
          count={review.items.length}
          canSelect={!['code', 'markdown'].includes(fileKind(review.items[review.index].next.path))}
          onChoose={onReview}
        />
      )}

      {tour && (
        <div className="tour-bar">
          <Icon name="presentation" /> Tour · stop {tour.index + 1} of {tour.count}
          <span className="label">{tour.label}</span>
          <div className="spacer" />
          <span style={{ opacity: 0.8, fontSize: 12 }}>← → to move · Esc to end</span>
          <button onClick={() => tourGo(tour.index - 1)} disabled={tour.index === 0}><Icon name="chevLeft" /> Previous</button>
          <button onClick={() => tourGo(tour.index + 1)} disabled={tour.index >= tour.count - 1}>Next <Icon name="chevRight" /></button>
          <button onClick={tourStop}><Icon name="x" /> End</button>
        </div>
      )}

      {!ws ? (
        <Welcome
          recent={settings.recentWorkspaces}
          terminology={terminology}
          onOpen={(d) => void openWorkspace(d)}
          onCreate={() => void openWorkspace(undefined, true)}
          onImport={async () => {
            try {
              const info = await api.importPackage();
              if (info) await openWorkspace(undefined, false, info);
            } catch (e) {
              showToast(String((e as Error).message).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
            }
          }}
          onGitHub={() => setGhOpen({})}
          onDemo={(where) => void openDemo(where)}
        />
      ) : (
        <div
          className="panes"
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            if (claudeDrag) return setClaudeWidth(Math.round(Math.min(r.width * 0.6, Math.max(320, r.right - e.clientX))));
            if (!dragging) return;
            setSplit(Math.min(0.8, Math.max(0.2, (e.clientX - r.left) / (r.width - panelSpace))));
          }}
          onMouseUp={() => {
            if (claudeDrag) {
              setClaudeDrag(false);
              void updateSettings({ claudeWidth });
            }
            if (!dragging) return;
            setDragging(false);
            void updateSettings({ splitRatio: split });
          }}
        >
          <div data-pane="notes" style={{ width: `calc((100% - ${panelSpace}px) * ${split})`, display: 'flex', minWidth: 0 }}>
            <NotesPane
              key={ws.root}
              ref={notes}
              initialPaths={session?.notes ?? []}
              initialActive={session?.activeNote ?? null}
              autosave={settings.autosave}
              tabLimit={settings.editorTabLimit ?? 0}
              callbacks={editorCallbacks}
              onSessionChange={(paths, active) => {
                openNotes.current = paths.filter((x) => x !== MAP_TAB);
                persistSession({ notes: paths, activeNote: active });
              }}
              onActiveChange={(p) => {
                setActiveNote(p);
                if (live.current.tour) tourStop();
                setTimeout(recomputeCited, 0);
                setTimeout(() => void checkMovedLinks(), 300);
              }}
              toast={showToast}
              onTour={toggleTour}
              touring={!!tour}
              onLinkSection={openSectionLink}
              onOpen={() => openBrowser(undefined, 'notes')}
              onOpenMap={openMap}
              zoom={settings.noteZoom ?? 1}
              onZoom={(z) => setZoom('noteZoom', z)}
              onSaved={() => {
                void loadCitations();
                void refreshSharing(false);
              }}
              onRename={renameFile}
              onDeleted={() => {
                invalidateLatest();
                forgetStatuses();
                notes.current?.refresh();
                void loadCitations();
                void refreshSharing(false);
              }}
              linksTo={(path) => citations.filter((c) => c.path === path && c.note !== path).length}
              onExport={(path, text, kind) => void exportNote(path, text, kind)}
              onShowFile={(path) => openDoc(path, false)}
            />
          </div>
          <div
            className={'divider' + (dragging ? ' dragging' : '')}
            onMouseDown={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDoubleClick={() => {
              setSplit(0.5);
              void updateSettings({ splitRatio: 0.5 });
            }}
          />
          <div data-pane="docs" style={{ flex: 1, display: 'flex', minWidth: 0 }}>
            <DocsPane
              docZoom={settings.docZoom ?? 1}
              onDocZoom={(z) => setZoom('docZoom', z)}
              tabs={docTabs}
              activeId={activeDoc}
              terminology={terminology}
              versionsKey={versionsKey}
              diskKey={diskKey}
              citedRevs={citedRevs}
              citations={citations}
              onCompare={(tab, rev) => setDocTabs((ts) => ts.map((t) => (t.id === tab.id ? { ...t, compare: rev } : t)))}
              onRestore={(tab, rev) =>
                ON_WEB ? void askRestoreShared(tab, rev) : setConfirm({
                  title: `Put ${basename(tab.path)} back as it was?`,
                  lines: [
                    `The file becomes what it was in the version of ${versionDate(rev) ?? 'that day'}, as an unsaved change.`,
                    'Nothing is saved until you save a version, and Undo puts it straight back.',
                  ],
                  action: 'Restore',
                  run: () => void restoreVersion(tab, rev),
                })
              }
              onOpenCitation={openCitation}
              onActivate={setActiveDoc}
              onClose={closeDoc}
              onOpen={() => openBrowser()}
              onReorder={(id, beforeId) =>
                setDocTabs((ts) => {
                  const moving = ts.find((t) => t.id === id);
                  if (!moving || id === beforeId) return ts;
                  const rest = ts.filter((t) => t.id !== id);
                  const i = rest.findIndex((t) => t.id === beforeId);
                  rest.splice(i < 0 ? rest.length : i, 0, moving);
                  return rest;
                })
              }
              onCite={(t, embed) => void cite(t, embed)}
              noteCallbacks={(path) => editorCallbacks(() => path)}
              onEditInNotes={(path) => void notes.current?.open(path)}
              citeMode={citeMode}
              onCiteMode={(m) => {
                setCiteMode(m);
                try {
                  localStorage.setItem('citeMode', m);
                } catch {
                  /* ignore */
                }
              }}
              onChangeRev={(tab, rev) => {
                if (sameRev(tab.rev, rev)) return;
                setDocTabs((ts) => ts.map((t) => (t.id === tab.id ? { ...t, rev, reveal: undefined } : t)));
              }}
              versionDate={versionDate}
              registerHandle={(id, h) => {
                if (h) handles.current.set(id, h);
                else handles.current.delete(id);
              }}
            />
          </div>
          {claudeOpen && (
            <div
              className={'divider' + (claudeDrag ? ' dragging' : '')}
              title="Drag to resize the Claude panel"
              onMouseDown={(e) => {
                e.preventDefault();
                setClaudeDrag(true);
              }}
            />
          )}
          {claudeMounted && (
            <div style={{ width: claudeWidth, flex: 'none', display: claudeOpen ? 'flex' : 'none', minWidth: 0 }}>
              <ClaudePanel
                visible={claudeOpen}
                dark={isDark}
                workspace={ws.root}
                pick={panelChip}
                onClose={() => showClaude(false)}
                onSetup={() => setClaudeDialog('settings')}
                onLink={(link) => void (window as unknown as { __locusLive?: { show(l: string): Promise<string> } }).__locusLive?.show(link).then((r) => (/^Showing /.test(r) ? undefined : showToast(r)))}
                onChange={claudeChange}
              />
            </div>
          )}
        </div>
      )}

      {browser && ws && (
        <FileBrowser
          key={browserSide}
          side={browserSide}
          terminology={terminology}
          versions={versions}
          rev={browserRev}
          onRevChange={setBrowserRev}
          onOpen={(path, rev) => void openFromBrowser(path, rev)}
          onOpenExternal={(paths) => {
            setBrowser(false);
            for (const p of paths) openDoc(p, true);
          }}
          onClose={() => setBrowser(false)}
          onHistory={
            browserSide === 'documents'
              ? () => {
                  setBrowser(false);
                  void openWorkspaceWindow(browserRev);
                }
              : undefined
          }
          onRename={renameFile}
        />
      )}
      {workspaceOpen && ws && (
        <WorkspaceDialog
          root={ws.root}
          name={ws.name}
          terminology={terminology}
          versions={versions}
          initial={workspaceOpen.rev}
          onOpen={(path, rev) => {
            setWorkspaceOpen(null);
            // What can be edited opens to edit; anything older, and every document, in the viewer.
            if (!rev && (fileKind(path) === 'markdown' || isCanvas(path))) void notes.current?.open(path);
            else openDoc(path, false, rev);
          }}
          onCompare={(path, older, newer) => {
            setWorkspaceOpen(null);
            openCompare(path, older, newer);
          }}
          onRestore={(r) => void restoreFiles(r)}
          onSaveVersion={() => {
            setWorkspaceOpen(null);
            void openSaveVersion();
          }}
          onShare={() => {
            setWorkspaceOpen(null);
            setShareOpen(true);
          }}
          onClose={() => setWorkspaceOpen(null)}
        />
      )}
      {shareOpen && ws && (
        <ShareDialog
          ws={ws}
          terminology={terminology}
          toast={showToast}
          onShared={() => void refreshSharing(false)}
          onClose={() => {
            setShareOpen(false);
            void refreshSharing(false);
          }}
        />
      )}
      {conflicts && conflicts.length > 0 && (
        <ConflictDialog
          files={conflicts}
          terminology={terminology}
          onResolved={(r) => void afterSync(r)}
          onCancel={async () => {
            await api.abortSync().catch(() => undefined);
            setConflicts(null);
            await notes.current?.reloadFromDisk();
            void refreshSharing(false);
          }}
        />
      )}
      {ghOpen && (
        <GitHubOpenDialog
          initialRepo={ghOpen.repo}
          onClose={() => setGhOpen(null)}
          onOpened={(info) => {
            setGhOpen(null);
            void openWorkspace(undefined, false, info);
          }}
        />
      )}
      {showSettings && (
        <SettingsDialog
          settings={settings}
          update={update}
          onCheckUpdates={() => void api.checkForUpdates().then(setUpdate)}
          onRestartToUpdate={() => void restartToUpdate()}
          onChange={updateSettings}
          onClose={() => setShowSettings(false)}
          onClaude={() => {
            setShowSettings(false);
            setClaudeDialog('settings');
          }}
          onDemo={() => {
            setShowSettings(false);
            void openDemo('somewhere');
          }}
        />
      )}
      {claudeDialog && <ClaudeDialog first={claudeDialog === 'first'} onClose={() => setClaudeDialog(null)} />}
      {toast && <div key={toast.id} className="toast">{toast.text}</div>}
    </div>
  );
}

/** The website's word on whether what was changed here has reached everyone. */
function SavePill({ s, onClick }: { s: SaveState; onClick(): void }) {
  const [label, title, icon] =
    s.state === 'saved' ? ['Saved', 'Everything you changed is in the shared workspace', 'check' as const]
    : s.state === 'saving' ? ['Saving…', 'Sending your changes to the shared workspace', 'sync' as const]
    : s.state === 'waiting' ? ['Saving soon', 'Kept in this browser, and sent to the shared workspace in a few seconds. Click to send it now.', 'sync' as const]
    : s.state === 'clash' ? [`${s.files === 1 ? '1 file needs' : `${s.files} files need`} your choice`, 'You and someone else changed the same part. Click to see both and choose; your version stays in this browser until then.', 'sync' as const]
    : ['Not sent yet', `${'why' in s ? s.why : ''} Your changes are kept in this browser and sent when it works. Click to try now.`, 'sync' as const];
  return (
    <button className={`sync-pill save-${s.state}`} title={title} aria-live="polite" disabled={s.state === 'saving'} onClick={onClick}>
      <Icon name={icon} size={14} /> {label}
    </button>
  );
}

function SyncPill({
  sharing,
  unshared,
  syncing,
  lastSynced,
  terminology,
  onSync,
}: {
  sharing: SharingInfo | null;
  unshared: number;
  syncing: boolean;
  lastSynced: number | null;
  terminology: Settings['terminology'];
  onSync(): void;
}) {
  if (!sharing?.remote) return null;
  const git = terminology === 'git';
  const toShare = sharing.ahead + (unshared > 0 ? 1 : 0);
  let cls = 'ok';
  let label: string;
  let icon: 'sync' | 'cloud' = 'cloud';
  if (syncing) {
    label = git ? 'Pulling and pushing…' : 'Syncing…';
    cls = 'pending spinning';
    icon = 'sync';
  } else if (sharing.conflicts.length) {
    label = 'Resolve conflicts';
    cls = 'warn';
  } else if (sharing.error) {
    label = git ? 'Remote unreachable' : 'Offline';
    cls = 'warn';
  } else if (sharing.behind > 0 || toShare > 0) {
    cls = 'pending';
    icon = 'sync';
    if (git) label = `↓${sharing.behind} ↑${sharing.ahead}${unshared ? ` · ${unshared} uncommitted` : ''}`;
    else if (sharing.behind > 0 && toShare > 0) label = 'Updates available · changes to share';
    else if (sharing.behind > 0) label = 'Updates available';
    else label = 'Changes to share';
  } else {
    const ago = lastSynced ? Math.round((Date.now() - lastSynced) / 60000) : null;
    label = git ? 'Up to date' : ago === null ? 'Synced' : ago < 1 ? 'Synced just now' : `Synced ${ago} min ago`;
  }
  return (
    <button className={'sync-pill ' + cls} title={git ? 'Pull and push (Sync)' : 'Sync with the online copy'} onClick={onSync}>
      <Icon name={icon} /> {label}
    </button>
  );
}

function SaveVersionBox({
  initial,
  terminology,
  onSave,
  onCancel,
}: {
  initial: string;
  terminology: Settings['terminology'];
  onSave(name: string): void;
  onCancel(): void;
}) {
  const [name, setName] = useState(initial);
  return (
    <div className="popover" style={{ top: 34, left: 0, width: 360, padding: 12 }}>
      <div className="muted" style={{ fontSize: 12.5, marginBottom: 6 }}>{term(terminology, 'versionName')}</div>
      <input
        autoFocus
        style={{ width: '100%' }}
        value={name}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSave(name.trim() || initial);
          if (e.key === 'Escape') onCancel();
        }}
      />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
        <button className="outline" onClick={onCancel}>Cancel</button>
        <button className="primary" onClick={() => onSave(name.trim() || initial)}>{term(terminology, 'saveVersion')}</button>
      </div>
    </div>
  );
}

function Welcome({
  recent,
  terminology,
  onOpen,
  onCreate,
  onImport,
  onGitHub,
  onDemo,
}: {
  recent: string[];
  terminology: Settings['terminology'];
  onOpen(dir?: string): void;
  onCreate(): void;
  onImport(): void;
  onGitHub(): void;
  onDemo(where: 'here' | 'somewhere'): void;
}) {
  return (
    <div className="welcome">
      <div className="welcome-card">
        <div>
          <h1>Welcome</h1>
          <p className="muted" style={{ marginTop: 0 }}>Pick a folder to work in. Your notes and the files they cite live there together.</p>
          <button className="choice demo" onClick={() => onDemo('here')}>
            <span><Icon name="presentation" /> <b>Try the demo</b></span>
            <span className="sub">A small workspace that shows every kind of link. Nothing to download</span>
          </button>
          <div className="choice-extra">
            <button onClick={() => onDemo('somewhere')}>Put a copy in a folder of my own…</button>
          </div>
          <button className="choice" onClick={() => onOpen()}>
            <span><Icon name="folderOpen" /> <b>Open a folder</b></span>
            <span className="sub">Any folder of documents or code</span>
          </button>
          <button className="choice" onClick={onCreate}>
            <span><Icon name="folderPlus" /> <b>Create a new workspace</b></span>
            <span className="sub">Start empty and drop files in</span>
          </button>
          <button className="choice" onClick={onImport}>
            <span><Icon name="package" /> <b>{term(terminology, 'openPackage')}</b></span>
            <span className="sub">A .locus file someone sent you</span>
          </button>
          <button className="choice" onClick={onGitHub}>
            <span><Icon name="github" /> <b>{term(terminology, 'downloadGitHub')}</b></span>
            <span className="sub">A workspace someone shared with you online</span>
          </button>
        </div>
        <div>
          <div className="muted" style={{ fontSize: 12.5, marginBottom: 6 }}>Recent</div>
          {recent.length === 0 && <div className="muted">Nothing yet.</div>}
          {recent.map((r) => (
            <div key={r} className="recent-row" onClick={() => onOpen(r)}>
              <div style={{ fontWeight: 600 }}>{basename(r.replace(/\\/g, '/'))}</div>
              <div className="muted" style={{ fontSize: 12 }}>{r}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** What the Updates section says about the update check. */
function updateLine(u: UpdateStatus | null): string {
  if (!u) return '';
  switch (u.state) {
    case 'off':
      return 'This copy is not installed, so it does not update itself.';
    case 'idle':
    case 'checking':
      return 'Looking on GitHub for a newer version…';
    case 'current':
      return `Up to date${u.checkedAt ? `, checked ${new Date(u.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}.`;
    case 'downloading':
      return `Downloading Locus ${u.latest}… ${u.percent ?? 0}%`;
    case 'ready':
      return `Locus ${u.latest} is downloaded and installs the next time you close Locus.`;
    case 'error':
      return `Couldn't check for updates: ${u.error ?? 'unknown problem'}`;
  }
}

function SettingsDialog({
  settings,
  update,
  onCheckUpdates,
  onRestartToUpdate,
  onChange,
  onClose,
  onClaude,
  onDemo,
}: {
  settings: Settings;
  update: UpdateStatus | null;
  onCheckUpdates(): void;
  onRestartToUpdate(): void;
  onChange(p: Partial<Settings>): void;
  onClose(): void;
  onClaude(): void;
  onDemo(): void;
}) {
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="locus-dialog" style={{ width: 520 }}>
        <div className="dialog-head"><h2>Settings</h2></div>
        <div className="dialog-body" style={{ display: 'grid', gap: 18 }}>
          <section>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Terminology</div>
            <label style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
              <input type="radio" checked={settings.terminology === 'simple'} onChange={() => onChange({ terminology: 'simple' })} />
              <span><b>Simple</b> <span className="muted">· versions, sync, latest</span></span>
            </label>
            <label style={{ display: 'flex', gap: 8 }}>
              <input type="radio" checked={settings.terminology === 'git'} onChange={() => onChange({ terminology: 'git' })} />
              <span><b>Git</b> <span className="muted">· commits, pull and push, SHAs</span></span>
            </label>
          </section>
          <section>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Theme</div>
            <div className="segmented" role="radiogroup" aria-label="Light or dark">
              {(
                [
                  ['light', 'Light', 'sun'],
                  ['dark', 'Dark', 'moon'],
                  ['system', ON_WEB ? 'Match this device' : 'Match Windows', 'monitor'],
                ] as const
              ).map(([value, label, icon]) => (
                <button
                  key={value}
                  role="radio"
                  aria-checked={settings.dark === value}
                  className={settings.dark === value ? 'on' : ''}
                  onClick={() => onChange({ dark: value })}
                >
                  <Icon name={icon} /> {label}
                </button>
              ))}
            </div>
            <div className="muted" style={{ fontSize: 12.5, margin: '10px 0 6px' }}>Colours (each has a light and a dark version)</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {THEMES.map((t) => (
                <button key={t.id} className={'outline' + (settings.theme === t.id ? ' active' : '')} style={settings.theme === t.id ? { borderColor: 'var(--accent)', background: 'var(--accent-soft)' } : undefined} onClick={() => onChange({ theme: t.id })}>
                  <span style={{ display: 'flex' }}>
                    {t.colors.map((c) => <span key={c} style={{ width: 10, height: 14, background: c }} />)}
                  </span>
                  {t.name}
                </button>
              ))}
            </div>
          </section>
          {!ON_WEB && <section>
            <label style={{ display: 'flex', gap: 8 }}>
              <input type="checkbox" checked={settings.autosave} onChange={(e) => onChange({ autosave: e.target.checked })} />
              <span>Autosave notes <span className="muted">· saves a moment after you stop typing</span></span>
            </label>
          </section>}
          <section>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Motion</div>
            <div className="segmented" role="radiogroup" aria-label="Motion">
              {([['system', ON_WEB ? 'Match this device' : 'Match Windows'], ['full', 'Full'], ['reduced', 'Reduced']] as const).map(([value, label]) => (
                <button key={value} role="radio" aria-checked={(settings.motion ?? 'system') === value} className={(settings.motion ?? 'system') === value ? 'on' : ''} onClick={() => onChange({ motion: value })}>
                  {label}
                </button>
              ))}
            </div>
            <div className="muted" style={{ marginTop: 6 }}>Reduced moves straight to a link's place, without the glide or the slide between versions.</div>
          </section>
          <section>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Tabs</div>
            <div className="muted" style={{ marginBottom: 8 }}>When a side is full, opening another file closes the one you looked at longest ago. Documents are kept to a few by default, because each one stays loaded while its tab is open.</div>
            <TabLimit label="Editor (notes and flowcharts)" value={settings.editorTabLimit ?? 0} onChange={(n) => onChange({ editorTabLimit: n })} />
            <TabLimit label="Viewer (documents)" value={settings.viewerTabLimit ?? 0} onChange={(n) => onChange({ viewerTabLimit: n })} />
          </section>
          {!ON_WEB && <><section>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Demo workspace</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="muted" style={{ flex: 1 }}>A small workspace that shows every kind of link, in a folder of your choosing. Yours is untouched.</span>
              <button className="outline" onClick={onDemo}>Create a demo workspace…</button>
            </div>
          </section>
          <section>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Claude</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="muted" style={{ flex: 1 }}>Let Claude Code or Claude Desktop write notes, tours and flowcharts in your workspaces.</span>
              <button className="outline" onClick={onClaude}>Set up Claude…</button>
            </div>
          </section>
          <section className="settings-updates">
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Updates</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{ flex: 1 }}>
                <div className="muted">Version {update?.current ?? ''}. Locus looks for a newer version on GitHub each time it starts and installs it when you close Locus.</div>
                <div className="update-line" style={{ marginTop: 4 }}>{updateLine(update)}</div>
              </div>
              {update?.state === 'ready' ? (
                <button className="outline" onClick={onRestartToUpdate}>Restart now</button>
              ) : (
                <button
                  className="outline"
                  disabled={!update || update.state === 'off' || update.state === 'checking' || update.state === 'downloading'}
                  onClick={onCheckUpdates}
                >
                  Check for updates
                </button>
              )}
            </div>
          </section></>}
        </div>
        <div className="dialog-foot"><button className="primary" onClick={onClose}>Done</button></div>
      </div>
    </div>
  );
}

/** A tab limit: no limit, or a number of tabs. */
function TabLimit({ label, value, onChange }: { label: string; value: number; onChange(n: number): void }) {
  const [draft, setDraft] = useState(String(value || 5));
  useEffect(() => {
    if (value) setDraft(String(value));
  }, [value]);
  const commit = (text: string) => {
    const n = Math.round(Number(text));
    if (n >= 1 && n <= 99) onChange(n);
    else setDraft(String(value || 5));
  };
  return (
    <div className="tab-limit" style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '4px 0' }}>
      <span style={{ flex: 1 }}>{label}</span>
      <select aria-label={`${label} limit`} value={value ? 'limit' : 'none'} onChange={(e) => onChange(e.target.value === 'none' ? 0 : Number(draft) || 5)}>
        <option value="none">No limit</option>
        <option value="limit">At most</option>
      </select>
      <input
        type="number"
        min={1}
        max={99}
        aria-label={`${label} tabs`}
        style={{ width: 56, visibility: value ? 'visible' : 'hidden' }}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          if (Number(e.target.value) >= 1) commit(e.target.value);
        }}
        onBlur={(e) => commit(e.target.value)}
      />
      <span className="muted" style={{ width: 30, visibility: value ? 'visible' : 'hidden' }}>tabs</span>
    </div>
  );
}
