import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { EditorView } from '@codemirror/view';
import { basename, dirname, formatReference, slugify, stem } from '../../core/link';
import { api, DELETED, ON_WEB, OUTSIDE, READ_ONLY } from '../api';
import { picked } from '../files';
import { decodeText } from '../files';
import { withEol } from '../../core/text';
import { Icon, type IconName } from '../icons';
import { newId, type NoteTab } from '../model';
import {
  createNoteEditor,
  docText,
  editorRedo,
  editorUndo,
  allLinks,
  flashLine,
  flashRange,
  formatState,
  insertLink,
  insertRule,
  refreshEffect,
  setAttention,
  setHeading,
  toggleCodeBlock,
  toggleLinePrefix,
  toggleWrap,
  NO_FORMAT,
  type FormatState,
  type NoteEditorOptions,
} from './editor';
import { cellEditor, insertTable } from './tables';
import { replaceText } from './replaceText';
import { isMapItem } from '../../core/mapitem';
import { MapEditor } from '../maps/MapEditor';
import { MAP_TAB, editItem, entryOf, flushMap, loadMap, mapState, mapUnsaved, setMap } from '../maps/store';
import { setEditorZoom, ZoomControl } from '../zoom';
import { isCanvas, newCanvas, parseCanvas, serializeCanvas } from '../../core/canvas';
import { addNoteId, joinNoteId, readNoteId, splitNoteId } from '../../core/noteid';
import { merge3 } from '../../core/merge';
import { FlowEditor, type FlowHandle } from '../flow/FlowEditor';
import { ConfirmDialog, ContextMenu, PathDialog, type ConfirmRequest, type MenuItem, type MenuState, type PathRequest } from '../menus';

export interface NotesHandle {
  activeView(): EditorView | null;
  /** The flowchart in the active tab, if it is one. */
  activeFlow(): FlowHandle | null;
  /** Zooms the active flowchart's view; false when the active tab isn't a flowchart. */
  zoomFlow(dir: 1 | -1 | 0): boolean;
  activePath(): string | null;
  /** The editor of a note that is open (in any tab), without switching to it. */
  viewOf(path: string): EditorView | null;
  /** The notes and flowcharts open in tabs. */
  openPaths(): string[];
  /** The active note as it is on screen, unsaved changes included. */
  activeText(): string;
  open(path: string): Promise<EditorView | null>;
  newNote(): Promise<EditorView | null>;
  newFlowchart(): Promise<void>;
  /** Opens the map item editor (its list, or the item being edited). */
  openMapEditor(): void;
  /** Whether anything typed is not in its file yet. */
  unsaved(): boolean;
  /** The note or flowchart last in front, for citing while the map items are. */
  lastNote(): string | null;
  /** Saves every open note; false when one changed outside Locus and waits for the user to choose. */
  saveAll(): Promise<boolean>;
  /** Re-render references (after link checks or version changes). */
  refresh(): void;
  revealHeading(path: string, slug: string): void;
  reloadFromDisk(): Promise<void>;
  /** Closes the tabs of files that were taken out of the workspace, without writing them back. */
  closeGone(paths: string[]): Promise<void>;
  /** Follows a file or folder move for open notes. */
  handleMove(from: string, to: string): void;
  /** Opens a note and flashes a line ("Cited in" jumps). */
  revealLine(path: string, line: number): Promise<void>;
  /**
   * Marks the links with these destinations in one note, and clears the marks everywhere else:
   * what a notice is about stays marked for as long as the notice is up. `null` clears them all.
   */
  markLinks(path: string | null, dests: string[]): void;
  /** Brings one of a note's links into view (opening the note if need be) and flashes it. */
  showLink(path: string, dest: string): Promise<void>;
}

type EditorCallbacks = Pick<NoteEditorOptions, 'onFollow' | 'refStatus' | 'imageUrl' | 'renderHoverCard' | 'embedContent' | 'onEmbed'>;

interface Props {
  initialPaths: string[];
  initialActive: string | null;
  autosave: boolean;
  /** Most tabs open at once (0 = no limit). */
  tabLimit: number;
  /** Editor callbacks for a note; `notePath` returns its current path (it can be moved). */
  callbacks(notePath: () => string): EditorCallbacks;
  onSessionChange(paths: string[], active: string | null): void;
  onActiveChange(path: string | null): void;
  toast(msg: string): void;
  onTour(): void;
  touring: boolean;
  /** Opens the section-link dialog (the bookmark button, Ctrl+Alt+L). */
  onLinkSection(): void;
  /** Opens the file browser for notes and flowcharts. */
  onOpen(): void;
  /** Shows the map on the right. */
  onOpenMap(): void;
  /** Zoom of the notes editor, separate from the documents'. */
  zoom: number;
  onZoom(z: number): void;
  /** Called after a note is written to disk. */
  onSaved(path: string): void;
  /** Moves a file and rewrites the links to it. */
  onRename(from: string, to: string): Promise<void>;
  /** Called after a note or flowchart was deleted. */
  onDeleted(path: string): void;
  /** How many links in other notes point at this file. */
  linksTo(path: string): number;
  /** Exports a note as a web page or a PDF; `text` is what the tab shows now. */
  onExport(path: string, text: string, kind: 'html' | 'pdf' | 'folder' | 'phone'): void;
  /** Opens a note's file as it is on disk in the viewer (to compare with unsaved changes). */
  onShowFile(path: string): void;
}

/** An open flowchart (.canvas file); its editor reports changes as file text. */
interface Flow {
  path: string;
  initialText: string;
  savedText: string;
  text: string;
  handle: FlowHandle | null;
  timer?: number;
  /** A save in progress (saves of one file go one at a time). */
  saving?: Promise<boolean>;
  /** The file's text, when it was changed outside Locus while the flowchart had unsaved changes. */
  conflict?: string;
}

interface Doc {
  /** Current path; updated when the note is moved, so callbacks always save to the right file. */
  path: string;
  view: EditorView;
  bom: boolean;
  /** The line ending the file had, so saving keeps it. */
  eol: string;
  savedText: string;
  /** The note's hidden identity (the last line of the file), kept out of the editor. */
  noteId?: string;
  timer?: number;
  /** A save in progress (saves of one file go one at a time). */
  saving?: Promise<boolean>;
  /** The file's text, when it was changed outside Locus while the note had unsaved changes. */
  conflict?: string;
}

/** Text as it matters for "is this still what we last saw?": line endings, a BOM and a final line break don't count. */
const plain = (s: string) => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n$/, '');
const sameText = (a: string, b: string) => plain(a) === plain(b);

/** Flowcharts compared without the identity Locus may add to the file while it is open. */
function sameFlow(a: string, b: string): boolean {
  try {
    const { locusId: _a, ...x } = parseCanvas(a) as Record<string, unknown>;
    const { locusId: _b, ...y } = parseCanvas(b) as Record<string, unknown>;
    return JSON.stringify(x) === JSON.stringify(y);
  } catch {
    return sameText(a, b);
  }
}

/** Merges a note's unsaved changes with the file's, ignoring whether each ends in a line break. */
function mergeNote(base: string, mine: string, theirs: string) {
  const nl = (s: string) => (s.endsWith('\n') ? s : s + '\n');
  const r = merge3(nl(base), nl(mine), nl(theirs));
  return { ...r, text: mine.endsWith('\n') ? r.text : r.text.replace(/\n$/, '') };
}

export const NotesPane = forwardRef<NotesHandle, Props>(function NotesPane(p, ref) {
  const [tabs, setTabs] = useState<NoteTab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const docs = useRef(new Map<string, Doc>());
  const flows = useRef(new Map<string, Flow>());
  const [flowZoom, setFlowZoom] = useState(1);
  const hosts = useRef(new Map<string, HTMLDivElement>());
  const pending = useRef(new Map<string, Promise<EditorView | null>>());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  /** The editor of the map item's notes, while one is open in the Map items tab. */
  const itemView = useRef<EditorView | null>(null);
  const lastNote = useRef<string | null>(null);
  const autosaveRef = useRef(p.autosave);
  autosaveRef.current = p.autosave;

  /** What applies at the cursor of the note in front, for the toolbar. */
  const [fmt, setFmt] = useState<FormatState>(NO_FORMAT);
  const showFormat = (v: EditorView | null | undefined) => {
    // While a table cell is edited, the toolbar is for the text in it.
    const cell = v && cellEditor(v);
    const next = cell ? { ...formatState(cell.state), heading: 0, list: null, quote: false, codeBlock: false, text: true, blocks: false } : v ? formatState(v.state) : NO_FORMAT;
    setFmt((old) => ((Object.keys(next) as (keyof FormatState)[]).every((k) => old[k] === next[k]) ? old : next));
  };

  const setDirty = (path: string, dirty: boolean) =>
    setTabs((ts) => ts.map((t) => (t.path === path && t.dirty !== dirty ? { ...t, dirty } : t)));
  const setConflict = (path: string, conflict: NoteTab['conflict']) =>
    setTabs((ts) => ts.map((t) => (t.path === path && t.conflict !== conflict ? { ...t, conflict } : t)));

  /** The note's text on disk as the editor holds it (without its identity line), or null. */
  const readNote = async (path: string) => {
    const bytes = await api.readFile(path).catch(() => null);
    if (!bytes) return null;
    const { body, id } = splitNoteId(decodeText(bytes).text);
    return { body: body.replace(/\r\n/g, '\n'), id };
  };
  const readFlow = (path: string) => api.readFile(path).then((b) => decodeText(b).text, () => null);

  /** The file changed outside Locus while the tab had unsaved changes: stop saving it and ask. */
  const noteConflict = (d: Doc, disk: string) => {
    d.conflict = disk;
    clearTimeout(d.timer);
    setConflict(d.path, mergeNote(d.savedText, docText(d.view), disk).clean ? 'clean' : 'overlap');
  };
  const flowConflict = (fl: Flow, disk: string) => {
    fl.conflict = disk;
    clearTimeout(fl.timer);
    setConflict(fl.path, 'keep');
  };
  const endConflict = (x: Doc | Flow) => {
    x.conflict = undefined;
    setConflict(x.path, undefined);
  };
  const refused = (path: string, announce: boolean) => {
    if (announce) p.toast(`${basename(path)} was changed ${OUTSIDE}. Choose what to keep in the bar above it.`);
    return false;
  };

  /**
   * Writes a tab to its file. A file changed outside Locus since it was last read or written is
   * never written over: the tab is marked and false returned, and the user chooses in its bar.
   */
  const save = async (path: string, announce = false): Promise<boolean> => {
    const fl = flows.current.get(path);
    if (fl) {
      clearTimeout(fl.timer);
      if (fl.conflict !== undefined) return refused(path, announce);
      while (fl.saving) await fl.saving;
      const text = fl.handle?.text() ?? fl.text;
      if (text !== fl.savedText) {
        fl.saving = (async () => {
          const disk = await readFlow(path);
          if (disk !== null && !sameFlow(disk, fl.savedText) && !sameFlow(disk, text)) {
            flowConflict(fl, disk);
            return false;
          }
          // Keep an identity given to the file while it was open.
          const id = disk !== null ? readNoteId(path, disk) : undefined;
          await api.writeText(path, id ? addNoteId(path, text, id) : text);
          fl.savedText = text;
          p.onSaved(path);
          return true;
        })();
        const ok = await fl.saving.finally(() => (fl.saving = undefined));
        if (!ok) return refused(path, announce);
      }
      setDirty(path, (fl.handle?.text() ?? fl.text) !== fl.savedText);
      if (announce) p.toast(`Saved ${basename(path)}`);
      return true;
    }
    const d = docs.current.get(path);
    if (!d) return true;
    clearTimeout(d.timer);
    if (d.conflict !== undefined) return refused(path, announce);
    while (d.saving) await d.saving;
    const text = docText(d.view);
    if (text !== d.savedText) {
      d.saving = (async () => {
        const disk = await readNote(path);
        if (disk) {
          // Something may have linked to this note since it was opened, giving it an identity.
          if (disk.id) d.noteId = disk.id;
          if (!sameText(disk.body, d.savedText)) {
            if (!sameText(disk.body, text)) {
              noteConflict(d, disk.body);
              return false;
            }
            // Whatever changed the file wrote what is on screen.
            d.savedText = text;
            return true;
          }
        }
        await api.writeText(path, (d.bom ? '\uFEFF' : '') + withEol(joinNoteId(text, d.noteId, '\n'), d.eol));
        d.savedText = text;
        p.onSaved(path);
        return true;
      })();
      const ok = await d.saving.finally(() => (d.saving = undefined));
      if (!ok) return refused(path, announce);
    }
    setDirty(path, docText(d.view) !== d.savedText);
    if (announce) p.toast(`Saved ${basename(path)}`);
    return true;
  };

  /** Settles a file changed outside Locus while its tab had unsaved changes. */
  const resolveConflict = async (path: string, how: 'merge' | 'mine' | 'file') => {
    const fl = flows.current.get(path);
    if (fl) {
      const disk = await readFlow(path);
      if (how === 'file') {
        if (disk === null) return p.toast(`${basename(path)} is no longer on disk`);
        endConflict(fl);
        fl.savedText = fl.text = disk;
        fl.handle?.load(disk);
        setDirty(path, false);
        return;
      }
      endConflict(fl);
      if (disk !== null) fl.savedText = disk;
      await save(path, true);
      return;
    }
    const d = docs.current.get(path);
    if (!d) return;
    // Read the file again: it may have changed more since the bar went up.
    const disk = await readNote(path);
    if (!disk) {
      if (how === 'file') return p.toast(`${basename(path)} is no longer on disk`);
      endConflict(d);
      await save(path, true);
      return;
    }
    if (disk.id) d.noteId = disk.id;
    if (how === 'file') {
      endConflict(d);
      replaceText(d.view, disk.body);
      d.savedText = docText(d.view);
      setDirty(path, false);
      d.view.focus();
      return;
    }
    if (how === 'merge') {
      const m = mergeNote(d.savedText, docText(d.view), disk.body);
      if (!m.clean) {
        noteConflict(d, disk.body);
        return p.toast("Your changes and the file's now change the same lines, so they can't be merged");
      }
      endConflict(d);
      d.savedText = disk.body;
      replaceText(d.view, m.text);
    } else {
      endConflict(d);
      d.savedText = disk.body;
    }
    await save(path, true);
    d.view.focus();
  };

  /** While a note waits for the user to choose, typing may settle it or change whether it merges. */
  const recheckConflict = (d: Doc) => {
    if (d.conflict === undefined) return;
    const text = docText(d.view);
    if (sameText(text, d.conflict)) {
      d.savedText = text;
      endConflict(d);
      setDirty(d.path, false);
    } else setConflict(d.path, mergeNote(d.savedText, text, d.conflict).clean ? 'clean' : 'overlap');
  };

  /** Saves a pasted or dropped picture as a new file under /images/<note name>/. */
  const saveImage = async (notePath: string, file: File): Promise<string | null> => {
    let photo: { name: string; bytes: Uint8Array };
    try {
      photo = await picked(file);
    } catch (e) {
      p.toast((e as Error).message);
      return null;
    }
    const ext = photo.name !== file.name ? 'jpg' : ({ 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg' } as Record<string, string>)[file.type] ?? 'png';
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
    // A screenshot or copied picture arrives as "image.png"; a dropped file keeps its own name.
    const given = file.name && !/^image\.\w+$/i.test(file.name) ? file.name.replace(/[<>:"/\\|?*]/g, '') : '';
    const base = given ? stem(given) : `pasted-${stamp}`;
    const dir = `/images/${stem(notePath)}`;
    try {
      let path = `${dir}/${base}.${ext}`;
      for (let n = 2; await api.exists(path); n++) path = `${dir}/${base}-${n}.${ext}`;
      await api.writeNewFile(path, photo.bytes);
      return path;
    } catch (e) {
      p.toast(ON_WEB ? (e as Error).message : "Couldn't save the picture");
      return null;
    }
  };

  const openFlow = async (path: string) => {
    if (!flows.current.has(path)) {
      let text: string;
      try {
        text = decodeText(await api.readFile(path)).text;
      } catch {
        p.toast(`Couldn't open ${basename(path)}`);
        return;
      }
      flows.current.set(path, { path, initialText: text, savedText: text, text, handle: null });
    }
    setTabs((ts) => (ts.some((t) => t.path === path) ? ts : [...ts, { id: newId(), path, dirty: false }]));
    setActive(path);
    // Wait for the editor to mount, so callers can cite into it straight away.
    for (let i = 0; !flows.current.get(path)?.handle && i < 120; i++) await new Promise((r) => requestAnimationFrame(r));
  };

  const openMapEditor = () => {
    setTabs((ts) => (ts.some((t) => t.path === MAP_TAB) ? ts : [...ts, { id: newId(), path: MAP_TAB, dirty: false }]));
    setActive(MAP_TAB);
  };

  /** Opens a map item in the Map items tab; the list when it can't be found. */
  const openItem = async (path: string) => {
    if (!mapState().entries.some((e) => e.path === path)) await loadMap();
    const e = mapState().entries.find((x) => x.path === path);
    if (e) editItem(e.id);
    else p.toast(`Couldn't open ${basename(path)}`);
  };

  const open = (path: string): Promise<EditorView | null> => {
    if (path === MAP_TAB) return Promise.resolve(openMapEditor()).then(() => null);
    if (isMapItem(path)) return openItem(path).then(() => null);
    if (isCanvas(path)) return openFlow(path).then(() => null);
    const existing = docs.current.get(path);
    if (existing) {
      setActive(path);
      return Promise.resolve(existing.view);
    }
    if (pending.current.has(path)) return pending.current.get(path)!;
    const promise = (async () => {
      let bytes: Uint8Array;
      try {
        bytes = await api.readFile(path);
      } catch {
        p.toast(`Couldn't open ${basename(path)}`);
        return null;
      }
      const { text: fileText, bom, eol } = decodeText(bytes);
      const { body: text, id: noteId } = splitNoteId(fileText);
      setTabs((ts) => (ts.some((t) => t.path === path) ? ts : [...ts, { id: newId(), path, dirty: false }]));
      setActive(path);
      // Wait for React to mount the tab's host div (can take more than one frame).
      let host = hosts.current.get(path);
      for (let i = 0; !host && i < 120; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        host = hosts.current.get(path);
      }
      if (!host) {
        p.toast(`Couldn't open ${basename(path)}`);
        return null;
      }
      const doc = { path, bom, eol, savedText: text, noteId } as Doc;
      const cb = p.callbacks(() => doc.path);
      doc.view = createNoteEditor(host, {
        doc: text,
        readOnly: READ_ONLY,
        zoom: zoomRef.current,
        ...cb,
        onSave: () => void save(doc.path, true),
        saveImage: (file) => saveImage(doc.path, file),
        onCursor: () => doc.path === activeRef.current && showFormat(doc.view),
        onChange: () => {
          setDirty(doc.path, docText(doc.view) !== doc.savedText);
          clearTimeout(doc.timer);
          if (doc.conflict !== undefined) doc.timer = window.setTimeout(() => recheckConflict(doc), 300);
          else if (autosaveRef.current) doc.timer = window.setTimeout(() => void save(doc.path), 900);
        },
      });
      const view = doc.view;
      docs.current.set(path, doc);
      return view;
    })();
    pending.current.set(path, promise);
    promise.finally(() => pending.current.delete(path));
    return promise;
  };

  /** A tab that can't close yet: its file changed outside Locus and the user hasn't chosen. */
  const keptOpen = (path: string) => {
    setActive(path);
    p.toast(`${basename(path)} stays open: it was changed ${OUTSIDE} while you had unsaved changes. Choose what to keep first.`);
    return false;
  };

  /** Closes a tab, saving it first unless `discard` is set; false when it has to stay open. */
  const close = async (path: string, discard = false): Promise<boolean> => {
    if (path === MAP_TAB) await flushMap();
    if (lastNote.current === path) lastNote.current = null;
    const fl = flows.current.get(path);
    if (fl) {
      if (discard) clearTimeout(fl.timer);
      else if (!(await save(path))) return keptOpen(path);
      flows.current.delete(path);
    }
    const d = docs.current.get(path);
    if (d) {
      if (discard) clearTimeout(d.timer);
      else if (docText(d.view) !== d.savedText && !(await save(path))) return keptOpen(path);
      d.view.destroy();
      docs.current.delete(path);
    }
    const remaining = tabsRef.current.filter((t) => t.path !== path);
    setTabs((ts) => ts.filter((t) => t.path !== path));
    if (active === path) setActive(remaining.length ? remaining[remaining.length - 1].path : null);
    return true;
  };

  /** The X on a tab: when its changes can't be written, the tab stays open and says so. */
  const closeFromTab = (path: string) =>
    void close(path).catch(() => p.toast(`${basename(path)} stays open: its changes couldn't be saved. They are still on screen.`));

  // Keep within the tab limit by closing the tabs viewed longest ago (close saves them first).
  const viewed = useRef(new Map<string, number>());
  const closing = useRef(new Set<string>());
  useEffect(() => {
    if (active) viewed.current.set(active, Date.now());
  }, [active]);
  useEffect(() => {
    const open = tabs.filter((t) => !closing.current.has(t.path));
    if (!p.tabLimit || open.length <= p.tabLimit) return;
    const seen = (path: string) => viewed.current.get(path) ?? 0;
    // A tab waiting for the user to choose what to keep stays open.
    const oldest = open.filter((t) => t.path !== active && !t.conflict).sort((a, b) => seen(a.path) - seen(b.path));
    for (const t of oldest.slice(0, open.length - p.tabLimit)) {
      closing.current.add(t.path);
      viewed.current.delete(t.path);
      void close(t.path).finally(() => closing.current.delete(t.path));
    }
  }, [tabs, active, p.tabLimit]);

  // ---------- Tab menu ----------

  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pathRequest, setPathRequest] = useState<PathRequest | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  /** What the tab shows now, unsaved changes included, as file text. */
  const textOnScreen = (path: string): string => {
    const fl = flows.current.get(path);
    if (fl) return fl.handle?.text() ?? fl.text;
    const d = docs.current.get(path);
    return d ? (d.bom ? '\uFEFF' : '') + docText(d.view) : '';
  };

  const askPath = async (request: Omit<PathRequest, 'folders'>) => {
    const folders = new Set<string>(['/']);
    for (const f of await api.listFiles()) for (let dir = dirname(f); dir && dir !== '/'; dir = dirname(dir)) folders.add(dir);
    setPathRequest({ ...request, folders: [...folders].sort() });
  };

  /** Writes what the tab shows into a new file; false (with a message) when the name is taken. */
  const writeCopy = async (path: string, to: string) => {
    if (await api.exists(to)) {
      p.toast(`${to.slice(1)} already exists`);
      return false;
    }
    await api.writeText(to, textOnScreen(path));
    p.onSaved(to);
    return true;
  };

  const closeOthers = async (path: string) => {
    setActive(path);
    for (const other of tabsRef.current) if (other.path !== path) await close(other.path);
  };

  const tabMenu = (t: NoteTab): MenuItem[] => {
    const path = t.path;
    if (path === MAP_TAB)
      return [
        { label: 'Close', run: () => void close(path) },
        { label: 'Close others', disabled: tabs.length < 2, run: () => void closeOthers(path) },
        ...(ON_WEB ? [] : ['sep' as const]),
        ...(ON_WEB ? [] : [{ label: 'Export the map for your phone…', run: () => void flushMap().then(() => p.onExport(MAP_TAB, '', 'phone')) }]),
      ];
    const kind = isCanvas(path) ? 'flowchart' : 'note';
    if (READ_ONLY)
      return [
        { label: 'Close', run: () => void close(path) },
        { label: 'Close others', disabled: tabs.length < 2, run: () => void closeOthers(path) },
      ];
    return [
      { label: 'Save', disabled: !t.dirty, run: () => void save(path, true) },
      { label: 'Rename…', run: () => void askPath({ title: `Rename ${basename(path)}`, action: 'Rename', path, edit: 'name', run: (to) => void p.onRename(path, to) }) },
      { label: 'Move to…', run: () => void askPath({ title: `Move ${basename(path)}`, action: 'Move', path, edit: 'folder', run: (to) => void p.onRename(path, to) }) },
      {
        label: 'Save as…',
        run: () =>
          void askPath({
            title: `Save ${basename(path)} as`,
            action: 'Save',
            path,
            edit: 'both',
            run: async (to) => {
              if (!(await writeCopy(path, to))) return;
              // The tab moves to the new file; the old one keeps what was last saved.
              await close(path, true);
              await open(to);
            },
          }),
      },
      {
        label: 'Save a copy…',
        run: () =>
          void askPath({
            title: `Save a copy of ${basename(path)}`,
            action: 'Save a copy',
            path: `${dirname(path) === '/' ? '' : dirname(path)}/${stem(path)} copy${basename(path).slice(stem(path).length)}`,
            edit: 'both',
            run: async (to) => {
              if (await writeCopy(path, to)) p.toast(`Saved a copy as ${basename(to)}`);
            },
          }),
      },
      {
        label: `Copy link to this ${kind}`,
        run: async () => {
          // The link records the note itself, so it survives a rename or move.
          await save(path);
          const id = await api.ensureNoteId(path).catch(() => null);
          const d = docs.current.get(path);
          if (d && id) d.noteId = id;
          void api.copyText(formatReference(stem(path), { path, pathKind: 'root', loc: {}, extra: id ? [`id=${id}`] : [] }));
          p.toast('Link copied. Paste it into a note');
        },
      },
      'sep',
      // Exports are written, and folders shown, by the app on a computer.
      ...(ON_WEB ? [] : ([
      { label: 'Export as a web page…', disabled: isCanvas(path), run: () => p.onExport(path, textOnScreen(path), 'html') },
      { label: 'Export as PDF…', disabled: isCanvas(path), run: () => p.onExport(path, textOnScreen(path), 'pdf') },
      { label: 'Export for your phone…', disabled: isCanvas(path), run: () => p.onExport(path, textOnScreen(path), 'phone') },
      { label: 'Export for someone without Locus…', disabled: isCanvas(path), run: () => p.onExport(path, textOnScreen(path), 'folder') },
      'sep',
      { label: 'Show in folder', run: () => void save(path).then(() => api.showInFolder(path)) },
      'sep',
      ] as MenuItem[])),
      { label: 'Close', run: () => void close(path) },
      {
        label: 'Close others',
        disabled: tabs.length < 2,
        run: () => void closeOthers(path),
      },
      'sep',
      {
        label: 'Delete…',
        danger: true,
        run: () => {
          const links = p.linksTo(path);
          setConfirm({
            title: `Delete ${basename(path)}?`,
            lines: [
              DELETED.goes(`This ${kind} ${ON_WEB ? 'is' : 'goes'}`),
              ...(links ? [`${links} link${links === 1 ? '' : 's'} in other notes will be left pointing at nothing.`] : []),
              ...(t.dirty ? ['It has changes that were never saved.'] : []),
            ],
            action: 'Delete',
            run: async () => {
              try {
                await api.trashFile(path);
              } catch {
                p.toast(`Couldn't delete ${basename(path)}`);
                return;
              }
              await close(path, true);
              p.onDeleted(path);
              p.toast(DELETED.done(basename(path)));
            },
          });
        },
      },
    ];
  };

  /** Tab being dragged to a new place in the row. */
  const dragged = useRef<string | null>(null);
  const [dropBefore, setDropBefore] = useState<string | null>(null);
  const moveTab = (id: string, beforeId: string) =>
    setTabs((ts) => {
      const moving = ts.find((t) => t.id === id);
      if (!moving || id === beforeId) return ts;
      const rest = ts.filter((t) => t.id !== id);
      const i = rest.findIndex((t) => t.id === beforeId);
      rest.splice(i < 0 ? rest.length : i, 0, moving);
      return rest;
    });

  const newNote = async () => {
    const files = new Set(await api.listFiles());
    let n = 1;
    let path = '/Untitled.md';
    while (files.has(path)) path = `/Untitled ${++n}.md`;
    await api.writeText(path, '# Untitled\n\n');
    return open(path);
  };

  const newFlowchart = async () => {
    const files = new Set(await api.listFiles());
    let n = 1;
    let path = '/Untitled flowchart.canvas';
    while (files.has(path)) path = `/Untitled flowchart ${++n}.canvas`;
    await api.writeText(path, serializeCanvas(newCanvas()));
    await openFlow(path);
  };

  /** The file of the map item whose notes are open, when the Map items tab shows one. */
  const itemPath = () => (itemView.current ? (entryOf(mapState().editing)?.path ?? null) : null);

  /** The + button: what can be started. */
  const plusMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({
      x: r.left,
      y: r.bottom + 2,
      items: [
        { label: 'Note', icon: 'note', hint: ON_WEB ? undefined : 'Ctrl+N', run: () => void newNote() },
        { label: 'Flowchart', icon: 'flow', run: () => void newFlowchart() },
        { label: 'Map item', icon: 'pin', hint: 'place, area or route', run: () => { setMap({ editing: null }); openMapEditor(); p.onOpenMap(); } },
      ],
    });
  };

  const zoomRef = useRef(p.zoom);
  zoomRef.current = p.zoom;
  useEffect(() => {
    for (const d of docs.current.values()) setEditorZoom(d.view, p.zoom);
  }, [p.zoom]);

  useImperativeHandle(ref, () => ({
    activeView: () => (active === MAP_TAB ? itemView.current : active ? docs.current.get(active)?.view ?? null : null),
    activeFlow: () => (active ? flows.current.get(active)?.handle ?? null : null),
    zoomFlow: (dir) => {
      const h = active ? flows.current.get(active)?.handle : null;
      h?.zoom(dir);
      return !!h;
    },
    activePath: () => (active === MAP_TAB ? itemPath() : active),
    viewOf: (path) => (path === itemPath() ? itemView.current : docs.current.get(path)?.view ?? null),
    openPaths: () => [...docs.current.keys(), ...flows.current.keys()],
    activeText: () => (active === MAP_TAB ? (itemView.current ? docText(itemView.current) : '') : active && !isCanvas(active) ? textOnScreen(active) : ''),
    openMapEditor,
    lastNote: () => (tabsRef.current.some((t) => t.path === lastNote.current) ? lastNote.current : (tabsRef.current.filter((t) => t.path !== MAP_TAB).at(-1)?.path ?? null)),
    open,
    newNote,
    newFlowchart,
    unsaved: () => mapUnsaved() || tabsRef.current.some((t) => t.dirty),
    saveAll: async () => {
      let ok = await flushMap();
      for (const path of [...docs.current.keys(), ...flows.current.keys()]) if (!(await save(path))) ok = false;
      return ok;
    },
    refresh: () => {
      for (const d of docs.current.values()) d.view.dispatch({ effects: refreshEffect.of(null) });
      for (const fl of flows.current.values()) fl.handle?.refresh();
      itemView.current?.dispatch({ effects: refreshEffect.of(null) });
    },
    revealHeading: (path, slug) => {
      const view = path === itemPath() ? itemView.current : docs.current.get(path)?.view;
      if (!view) return;
      const doc = view.state.doc;
      for (let l = 1; l <= doc.lines; l++) {
        const line = doc.line(l);
        const m = line.text.match(/^#{1,6}\s+(.*)$/);
        if (m && slugify(m[1]) === slug) {
          flashRange(view, line.from, line.to);
          return;
        }
      }
    },
    closeGone: async (paths) => {
      for (const path of paths) if (tabsRef.current.some((t) => t.path === path)) await close(path, true);
    },
    handleMove: (from, to) => {
      const moved = (p: string) => (p === MAP_TAB ? p : p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p);
      const next = new Map<string, Doc>();
      for (const [p, d] of docs.current) {
        d.path = moved(p);
        next.set(d.path, d);
      }
      docs.current = next;
      const nextFlows = new Map<string, Flow>();
      for (const [p, fl] of flows.current) {
        fl.path = moved(p);
        nextFlows.set(fl.path, fl);
      }
      flows.current = nextFlows;
      const nextHosts = new Map<string, HTMLDivElement>();
      for (const [p, h] of hosts.current) nextHosts.set(moved(p), h);
      hosts.current = nextHosts;
      setTabs((ts) => ts.map((t) => ({ ...t, path: moved(t.path) })));
      setActive((a) => (a ? moved(a) : a));
    },
    markLinks: (path, dests) => {
      for (const [p, d] of docs.current) setAttention(d.view, path !== null && p === path ? dests : null);
    },
    showLink: async (path, dest) => {
      const view = await open(path);
      const link = view && allLinks(view.state).find((l) => l.dest === dest);
      if (view && link) flashRange(view, link.from, link.to);
    },
    revealLine: async (path, line) => {
      if (isCanvas(path)) {
        await openFlow(path);
        flows.current.get(path)?.handle?.revealLine(line);
        return;
      }
      if (isMapItem(path)) return openItem(path);
      const view = await open(path);
      if (view) requestAnimationFrame(() => flashLine(view, line));
    },
    reloadFromDisk: async () => {
      for (const [path, fl] of flows.current) {
        if (fl.saving) continue;
        const disk = await readFlow(path);
        if (disk === null) continue;
        const onScreen = fl.handle?.text() ?? fl.text;
        if (onScreen !== fl.savedText) {
          // Unsaved changes are never replaced; changed outside Locus too, the user chooses.
          if (sameFlow(disk, fl.savedText)) continue;
          if (sameFlow(disk, onScreen)) {
            fl.savedText = onScreen;
            endConflict(fl);
            setDirty(path, false);
          } else flowConflict(fl, disk);
          continue;
        }
        if (disk === fl.savedText) continue;
        fl.savedText = fl.text = disk;
        fl.handle?.load(disk);
        if (fl.conflict !== undefined) endConflict(fl);
      }
      for (const [path, d] of docs.current) {
        if (d.saving) continue;
        const disk = await readNote(path);
        if (!disk) continue;
        if (disk.id) d.noteId = disk.id;
        const onScreen = docText(d.view);
        if (onScreen !== d.savedText) {
          // Unsaved changes are never replaced; changed outside Locus too, the user chooses.
          if (sameText(disk.body, d.savedText)) continue;
          if (sameText(disk.body, onScreen)) {
            d.savedText = onScreen;
            endConflict(d);
            setDirty(path, false);
          } else noteConflict(d, disk.body);
          continue;
        }
        if (sameText(disk.body, d.savedText)) continue;
        if (d.conflict !== undefined) endConflict(d);
        replaceText(d.view, disk.body);
        d.savedText = docText(d.view);
        setDirty(path, false);
      }
    },
  }));

  useEffect(() => {
    (async () => {
      for (const path of p.initialPaths) await open(path);
      if (p.initialActive && (docs.current.has(p.initialActive) || p.initialActive === MAP_TAB)) setActive(p.initialActive);
    })();
    return () => {
      for (const d of docs.current.values()) d.view.destroy();
      docs.current.clear();
    };
  }, []);

  useEffect(() => {
    p.onSessionChange(tabs.map((t) => t.path), active);
  }, [tabs, active]);

  // The map draws the item being edited, and "This note" is the note last in front.
  useEffect(() => {
    if (active && active !== MAP_TAB) lastNote.current = active;
    setMap({ editorOpen: active === MAP_TAB, ...(active === MAP_TAB ? {} : { placing: null, ...(active ? { note: active } : {}) }) });
  }, [active]);

  useEffect(() => {
    const fl = active ? flows.current.get(active) : undefined;
    if (fl?.handle) setFlowZoom(fl.handle.getZoom());
    p.onActiveChange(active);
    showFormat(active === MAP_TAB ? itemView.current : active ? docs.current.get(active)?.view : null);
    if (active) requestAnimationFrame(() => docs.current.get(active)?.view.requestMeasure());
  }, [active]);

  const view = () => (active === MAP_TAB ? itemView.current : active ? docs.current.get(active)?.view ?? null : null);
  const activeIsMap = active === MAP_TAB;
  const conflictTab = tabs.find((t) => t.path === active);
  const activeIsFlow = !!active && isCanvas(active);
  const run = (fn: (v: EditorView) => unknown) => () => {
    const v = view();
    if (v) fn(cellEditor(v) ?? v);
  };

  const tool = (icon: IconName, title: string, fn: (v: EditorView) => unknown, on = false, disabled = false) => (
    <button className={'icon' + (on ? ' active' : '')} aria-pressed={on} disabled={disabled} title={title} onMouseDown={(e) => e.preventDefault()} onClick={run(fn)}>
      <Icon name={icon} />
    </button>
  );

  /**
   * A format's button. One that doesn't apply where the cursor is says so and does nothing. It isn't
   * `disabled`: a click on that would leave the table cell being edited.
   */
  const format = (icon: IconName, title: string, fn: (v: EditorView) => unknown, on: boolean, needs: 'text' | 'blocks' | 'both') => {
    const why = needs !== 'text' && !fmt.blocks ? 'not in a table cell' : needs !== 'blocks' && !fmt.text ? 'not in a code block' : '';
    return (
      <button
        className={'icon' + (on ? ' active' : '')}
        aria-pressed={on}
        aria-disabled={!!why}
        title={why ? `${title} · ${why}` : title}
        onMouseDown={(e) => e.preventDefault()}
        onClick={why ? undefined : run(fn)}
      >
        <Icon name={icon} />
      </button>
    );
  };

  /** The formatting buttons: over a note, or over the notes of a map item. */
  const toolbar = (inItem = false) => (
    <div className="toolbar" style={{ display: activeIsFlow ? 'none' : undefined }}>
      {!READ_ONLY && <><select
        title={fmt.blocks && fmt.text ? 'Paragraph style' : `Paragraph style · not in a ${fmt.blocks ? 'code block' : 'table cell'}`}
        disabled={!fmt.blocks || !fmt.text}
        value={fmt.heading}
        onChange={(e) => {
          const v = view();
          if (v) setHeading(v, Number(e.target.value));
        }}
      >
        <option value="0">Paragraph</option>
        {[1, 2, 3, 4, 5, 6].map((l) => <option key={l} value={l}>Heading {l}</option>)}
      </select>
      <div className="sep" />
      {format('bold', 'Bold (Ctrl+B)', (v) => toggleWrap(v, '**'), fmt.bold, 'text')}
      {format('italic', 'Italic (Ctrl+I)', (v) => toggleWrap(v, '*'), fmt.italic, 'text')}
      {format('strike', 'Strikethrough (Alt+Shift+5)', (v) => toggleWrap(v, '~~'), fmt.strike, 'text')}
      {format('inlineCode', 'Inline code (Ctrl+E)', (v) => toggleWrap(v, '`'), fmt.code, 'text')}
      {format('codeBlock', 'Code block (Ctrl+Shift+K)', (v) => toggleCodeBlock(v), fmt.codeBlock, 'blocks')}
      <div className="sep" />
      {format('list', 'Bulleted list (Ctrl+Shift+]) · Tab nests', (v) => toggleLinePrefix(v, '- '), fmt.list === 'bullet', 'both')}
      {format('numList', 'Numbered list (Ctrl+Shift+[) · Tab nests', (v) => toggleLinePrefix(v, '1. '), fmt.list === 'number', 'both')}
      {format('task', 'Task list (Ctrl+Shift+X)', (v) => toggleLinePrefix(v, '- [ ] '), fmt.list === 'task', 'both')}
      {format('quote', 'Quote (Ctrl+Shift+Q)', (v) => toggleLinePrefix(v, '> '), fmt.quote, 'blocks')}
      {format('table', 'Table (Ctrl+T)', (v) => insertTable(v), false, 'blocks')}
      {format('hr', 'Horizontal rule', insertRule, false, 'blocks')}
      {format('link', 'Web link (Ctrl+K)', insertLink, false, 'text')}
      <div className="sep" />
      <button className="icon" title="Link to a section of a note (Ctrl+Alt+L)" onMouseDown={(e) => e.preventDefault()} onClick={p.onLinkSection}>
        <Icon name="bookmark" />
      </button>
      <div className="sep" />
      {tool('undo', 'Undo (Ctrl+Z)', editorUndo, false, !fmt.canUndo)}
      {tool('redo', 'Redo (Ctrl+Y)', editorRedo, false, !fmt.canRedo)}</>}
      <div className="spacer" />
      {!inItem && (
        <button className={'pill' + (p.touring ? ' active' : '')} title={`Step through this note's references${ON_WEB ? '' : ' (Ctrl+Shift+T)'}`} onClick={p.onTour}>
          <Icon name="presentation" /> Tour
        </button>
      )}
    </div>
  );

  return (
    <div className="pane" style={{ flex: 1 }}>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      {pathRequest && <PathDialog request={pathRequest} onClose={() => setPathRequest(null)} />}
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
      <div className="tabs">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={'tab' + (t.path === active ? ' active' : '') + (dropBefore === t.id ? ' drop-before' : '')}
            title={t.path === MAP_TAB ? 'The places, areas and routes on your map' : t.path}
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
            onDrop={() => dragged.current && moveTab(dragged.current, t.id)}
            onDragEnd={() => {
              dragged.current = null;
              setDropBefore(null);
            }}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void close(t.path);
              } else if (e.button === 0) setActive(t.path);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, items: tabMenu(t) });
            }}
          >
            {t.path === MAP_TAB && <Icon name="map" size={14} />}
            <span className="title">{t.path === MAP_TAB ? 'Map items' : basename(t.path)}</span>
            {t.conflict ? (
              <span className="dot conflict" title={`Changed ${OUTSIDE} while you had unsaved changes: choose what to keep`}>!</span>
            ) : t.dirty ? (
              <span className="dot" title="Unsaved changes">●</span>
            ) : null}
            <span className="close" title={t.dirty && !t.conflict ? 'Save and close' : 'Close'} onMouseDown={(e) => { if (e.button !== 0) return; e.stopPropagation(); closeFromTab(t.path); }}><Icon name="x" size={12} /></span>
          </div>
        ))}
        <button className="tab-add" title={`Open a note or flowchart${READ_ONLY ? '' : ' to edit'} (Ctrl+O)`} onClick={p.onOpen}><Icon name="folderOpen" size={14} /> Open</button>
        {!READ_ONLY && <button className="tab-add" title={`New note, flowchart or map item${ON_WEB ? '' : ' (Ctrl+N makes a note)'}`} aria-haspopup="menu" onClick={plusMenu}><Icon name="plus" size={14} /></button>}
        <div className="spacer" />
        {activeIsFlow ? (
          <ZoomControl zoom={flowZoom} onZoom={(z) => flows.current.get(active!)?.handle?.setZoom(z)} label="Flowchart" />
        ) : (
          <ZoomControl zoom={p.zoom} onZoom={p.onZoom} label="Notes" />
        )}
      </div>
      {!activeIsMap && toolbar()}
      {conflictTab?.conflict && (
        <div className="notice danger conflict-notice">
          <div className="notice-body">
            <div>{basename(conflictTab.path)} was changed {OUTSIDE} while you had unsaved changes.</div>
            <div className="notice-help">
              Saving is paused for this {isCanvas(conflictTab.path) ? 'flowchart' : 'note'}, so neither version is lost.{' '}
              {conflictTab.conflict === 'clean' && 'Merge keeps both sets of changes and saves. '}
              {conflictTab.conflict === 'overlap' && "You both changed the same lines, so they can't be merged. "}
              Keep mine saves what you see over the file. Use the file's drops your unsaved changes
              {isCanvas(conflictTab.path) ? '.' : ' (Ctrl+Z brings them back).'} Show the file's opens the file as it is now on the right.
            </div>
          </div>
          {conflictTab.conflict === 'clean' && (
            <button className="outline" onClick={() => void resolveConflict(conflictTab.path, 'merge')}>Merge</button>
          )}
          <button className="outline" onClick={() => void resolveConflict(conflictTab.path, 'mine')}>Keep mine</button>
          <button className="outline" onClick={() => void resolveConflict(conflictTab.path, 'file')}>Use the file's</button>
          <button className="outline" onClick={() => p.onShowFile(conflictTab.path)}>Show the file's</button>
        </div>
      )}
      {tabs.length === 0 && (
        <div className="empty">
          <h3>No note open</h3>
          <div>{READ_ONLY ? 'Open a note or flowchart to read it.' : 'Open a note or flowchart to edit, or start a new one.'}</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button className="primary" onClick={p.onOpen}><Icon name="folderOpen" /> Open</button>
            {!READ_ONLY && <><button className="outline" onClick={() => void newNote()}><Icon name="plus" /> New note</button>
            <button className="outline" onClick={() => void newFlowchart()}><Icon name="flow" /> New flowchart</button>
            <button className="outline" onClick={() => { openMapEditor(); p.onOpenMap(); }}><Icon name="map" /> Map items</button></>}
            {READ_ONLY && <button className="outline" onClick={p.onOpenMap}><Icon name="map" /> Map</button>}
          </div>
          <div className="muted" style={{ fontSize: 12 }}>Ctrl+O to find a file by name</div>
        </div>
      )}
      {tabs.map((t) => {
        const fl = flows.current.get(t.path);
        if (!fl) return null;
        return (
          <div key={t.id} className="flow-wrap" style={{ display: t.path === active ? 'flex' : 'none' }}>
            <FlowEditor
              initialText={fl.initialText}
              readOnly={READ_ONLY}
              callbacks={p.callbacks(() => fl.path)}
              onChange={(text) => {
                fl.text = text;
                setDirty(fl.path, text !== fl.savedText);
                clearTimeout(fl.timer);
                if (autosaveRef.current) fl.timer = window.setTimeout(() => void save(fl.path), 900);
              }}
              onSave={() => void save(fl.path, true)}
              register={(h) => (fl.handle = h)}
              onZoomChange={(z) => fl.path === activeRef.current && setFlowZoom(z)}
            />
          </div>
        );
      })}
      {tabs.some((t) => t.path === MAP_TAB) && (
        <div className="map-editor-wrap" style={{ display: activeIsMap ? 'flex' : 'none' }}>
          <MapEditor
            toolbar={activeIsMap ? toolbar(true) : null}
            callbacks={p.callbacks}
            saveImage={saveImage}
            zoom={p.zoom}
            onView={(v) => {
              itemView.current = v;
              if (activeRef.current === MAP_TAB) showFormat(v);
            }}
            onCursor={() => activeRef.current === MAP_TAB && showFormat(itemView.current)}
          />
        </div>
      )}
      {tabs.filter((t) => !isCanvas(t.path) && t.path !== MAP_TAB).map((t) => (
        <div
          key={t.id}
          className="editor-wrap"
          style={{ display: t.path === active ? 'flex' : 'none' }}
          ref={(el) => {
            if (el) hosts.current.set(t.path, el);
            else hosts.current.delete(t.path);
          }}
        />
      ))}
    </div>
  );
});
