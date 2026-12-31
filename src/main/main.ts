import { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol, safeStorage, shell } from 'electron';
import { createReadStream, promises as fs } from 'node:fs';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Api, Settings, WorkspaceInfo } from '../shared/api';
import { API_METHODS } from '../shared/api';
import * as git from './git';
import { parseDestination, resolvePath } from '../core/link';
import { extractLinks } from '../core/mdlinks';
import { movedPath, rewriteLinks } from '../core/rewrite';
import { canvasLinks, isCanvas, rewriteCanvas } from '../core/canvas';
import { claudeStatus, connectClaude, refreshClaude, removeClaude, restartClaudeDesktop } from './claude';
import { mapLines } from '../core/remap';
import { updateLinks } from '../core/upkeep';
import { addNoteId, newNoteId, readNoteId } from '../core/noteid';
import { isMapItem, itemLinks, mapTarget, rewriteItem } from '../core/mapitem';
import * as maps from './maps';
import * as geo from '../core/mapservices';
import { phonePage } from '../core/phone';
import { splitNoteId } from '../core/noteid';
import { fileKind } from '../core/link';
import type { Citation, GitHubAccount } from '../shared/api';
import * as share from './share';
import * as restore from './restore';
import { noteToPage } from './export';
import { planExport, writeExport, LIMITS } from './exportFolder';
import * as gh from './github';
import { watchWorkspace, type Watcher } from './watch';
import { checkForUpdates, installUpdate, startUpdates, updateStatus } from './update';
import { onTerminalOutput, resizeTerminal, startTerminal, stopTerminal, terminalRunning, writeTerminal } from './terminal';
import { setLivePage } from './live';
import { chatAnswer, chatInterrupt, chatSend, chatState, chatStop, forgetClaudeTools, onChatEvent } from './chat';

const RENDERER_DIR = join(__dirname, '..', 'renderer');
const WORKSPACE_DIR = '.locus';

// Lets automated tests run with their own settings, away from the user's.
if (process.env.LOCUS_USER_DATA) app.setPath('userData', process.env.LOCUS_USER_DATA);

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'locus-file', privileges: { secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

let win: BrowserWindow | null = null;
/** Whether what the page held up last was a reload, not a close. */
let heldReload = false;
let workspace: WorkspaceInfo | null = null;

/**
 * Documents reach the window through locus-file: URLs, streamed, so the window can show how far a
 * large file has got (one OneDrive keeps online only is downloaded as it is read). A URL needs this
 * run's token, which only the app's own code asks for, so nothing a note shows can read files.
 */
const FILE_TOKEN = randomUUID();
/** Size and time written: whether a file read before is still the same without reading it again. */
const stampOf = (st: { size: number; mtimeMs: number }) => `${st.size}:${st.mtimeMs}`;

async function serveFile(req: Request): Promise<Response> {
  const u = new URL(req.url);
  if (u.searchParams.get('t') !== FILE_TOKEN) return new Response('Not allowed', { status: 403, headers: { 'access-control-allow-origin': '*' } });
  const path = u.searchParams.get('p') ?? '';
  try {
    const full = u.searchParams.get('ext') === '1' ? path : abs(path);
    const st = await fs.stat(full);
    const body = Readable.toWeb(createReadStream(full, { highWaterMark: 1 << 20 })) as unknown as ReadableStream;
    return new Response(body, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(st.size),
        'x-stamp': stampOf(st),
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'content-length, x-stamp',
      },
    });
  } catch (e) {
    return new Response(String((e as Error)?.message ?? e), { status: 404, headers: { 'access-control-allow-origin': '*' } });
  }
}

// ---------- Settings ----------

const DEFAULT_SETTINGS: Settings = {
  terminology: 'simple',
  theme: 'forest',
  dark: 'system',
  recentWorkspaces: [],
  splitRatio: 0.5,
  autosave: true,
  motion: 'system',
  noteZoom: 1,
  docZoom: 1,
  // A week of work otherwise leaves every document ever opened loaded in the background. The
  // tab looked at longest ago is closed, and reopening it is a click; no limit is still a choice.
  editorTabLimit: 12,
  viewerTabLimit: 8,
};

const settingsFile = () => join(app.getPath('userData'), 'settings.json');

/** The watch on the open workspace: a file saved elsewhere should show without a click. */
let watcher: Watcher | null = null;

/** Paths Locus has just written itself, with the time: the watch passes over them. */
const ourWrites = new Map<string, { at: number; data?: Buffer }>();
const OUR_WRITE_MS = 3000;

/** Records a write the app is making, so the watch does not report it back as outside news. */
function ours(...paths: string[]) {
  const now = Date.now();
  for (const p of paths) ourWrites.set(p, { at: now });
  if (ourWrites.size > 500) for (const [p, w] of ourWrites) if (now - w.at > OUR_WRITE_MS) ourWrites.delete(p);
}

const fileActions: restore.FileActions = { ours: (p) => ours(p), trash: (file) => shell.trashItem(file) };

/** Records a file write with what is written: it stays ours only while the file still holds it. */
function oursWith(path: string, data: string | Uint8Array) {
  ours(path);
  ourWrites.set(path, { at: Date.now(), data: typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data) });
}

async function wasOurs(path: string): Promise<boolean> {
  const w = ourWrites.get(path);
  if (!w) return false;
  if (Date.now() - w.at > OUR_WRITE_MS) {
    ourWrites.delete(path);
    return false;
  }
  if (!w.data) return true;
  // Someone else (Claude in the panel, say) may write the file straight after Locus did.
  const now = await fs.readFile(abs(path)).catch(() => null);
  return !!now && now.equals(w.data);
}

function watchFiles(root: string) {
  watcher?.close();
  watcher = watchWorkspace(root, async (paths) => {
    const outside: string[] = [];
    for (const p of paths) if (!(await wasOurs(p))) outside.push(p);
    if (!outside.length) return;
    if (win && !win.webContents.isLoading()) win.webContents.send('files-changed', outside);
  });
}

/** The settings as last read or written: they stand in when the file can't be read for a moment. */
let lastSettings: Partial<Settings> = {};

async function loadSettings(): Promise<Settings> {
  try {
    lastSettings = JSON.parse(await fs.readFile(settingsFile(), 'utf8'));
  } catch {
    /* none yet, or busy */
  }
  return { ...DEFAULT_SETTINGS, ...lastSettings };
}

let settingsTurn: Promise<unknown> = Promise.resolve();
/** Saves go one after another, each starting from what the one before wrote, and the file is replaced whole: never half-written. */
function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const work = settingsTurn.then(async () => {
    const next = { ...(await loadSettings()), ...patch };
    const text = JSON.stringify(next, null, 2);
    const fresh = settingsFile() + '.new';
    await fs.mkdir(dirname(settingsFile()), { recursive: true });
    await fs.writeFile(fresh, text);
    // Windows won't replace a file while something reads it: that takes a moment.
    for (let n = 0; ; n++) {
      try {
        await fs.rename(fresh, settingsFile());
        break;
      } catch (e) {
        if (n === 20) throw e;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    lastSettings = next;
    return next;
  });
  settingsTurn = work.catch(() => undefined);
  return work;
}

// ---------- Workspace ----------

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

/** Finds the workspace root for a folder: nearest .locus, else the git top level, else the folder. */
async function findRoot(dir: string): Promise<string> {
  for (let d = dir; ; ) {
    if (await exists(join(d, WORKSPACE_DIR))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return (await git.topLevel(dir)) ?? dir;
}

async function openWorkspaceAt(dir: string): Promise<WorkspaceInfo> {
  const root = resolve(await findRoot(dir));
  const metaFile = join(root, WORKSPACE_DIR, 'workspace.json');
  let meta: { format: number; name: string; managed: boolean };
  if (await exists(metaFile)) {
    meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
    if (!(await git.isRepo(root))) await git.init(root);
  } else {
    const hadHistory = await git.isRepo(root);
    meta = { format: 1, name: basename(root), managed: !hadHistory };
    await fs.mkdir(join(root, WORKSPACE_DIR), { recursive: true });
    await fs.writeFile(metaFile, JSON.stringify(meta, null, 2) + '\n');
    await fs.writeFile(join(root, WORKSPACE_DIR, '.gitignore'), 'cache/\n');
    if (!hadHistory) {
      await git.init(root);
      await git.commitAll(root, 'Workspace created');
    }
  }
  await git.ensureIdentity(root);
  // The Claude panel's session runs in the workspace folder, so it ends with the workspace.
  if (workspace?.root !== root) {
    stopTerminal(true);
    chatStop(true);
  }
  workspace = { root, name: meta.name, managed: meta.managed };
  watchFiles(root);
  const settings = await loadSettings();
  await saveSettings({ recentWorkspaces: [root, ...settings.recentWorkspaces.filter((r) => r !== root)].slice(0, 10) });
  return workspace;
}

function ws(): WorkspaceInfo {
  if (!workspace) throw new Error('No workspace is open');
  return workspace;
}

/** Maps a workspace path ("/a/b.txt") to an absolute path, refusing anything outside the workspace. */
function abs(path: string): string {
  const root = ws().root;
  const full = resolve(root, '.' + path.replace(/\\/g, '/'));
  const rel = relative(root, full);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Path is outside the workspace: ${path}`);
  return full;
}

// ---------- Citation index ----------

const citationCache = new Map<string, { mtime: number; cites: Citation[] }>();

async function citationsIn(note: string): Promise<Citation[]> {
  const full = abs(note);
  const st = await fs.stat(full).catch(() => null);
  if (!st) return [];
  const key = `${ws().root}|${note}`;
  const cached = citationCache.get(key);
  if (cached && cached.mtime === st.mtimeMs) return cached.cites;
  const md = await fs.readFile(full, 'utf8');
  const cites: Citation[] = [];
  // In a flowchart, a citation's line is the line of the box that holds it.
  const links = isCanvas(note)
    ? canvasLinks(md).map((l) => ({ ...l, line: l.nodeLine }))
    : isMapItem(note)
      ? itemLinks(md).map((l) => ({ ...l, line: l.noteLine }))
      : extractLinks(md);
  const lines = md.split(/\r?\n/);
  for (const link of links) {
    const ref = parseDestination(link.dest);
    if (!ref || ref.pathKind === 'web' || ref.pathKind === 'external' || !ref.path) continue;
    const cite: Citation = { note, line: link.line, label: link.label, path: resolvePath(ref, note), dest: link.dest, quote: link.title };
    // The map's cards show the words around each citation.
    if (mapTarget(ref, note)) Object.assign(cite, around(note, lines, link.line));
    cites.push(cite);
  }
  citationCache.set(key, { mtime: st.mtimeMs, cites });
  return cites;
}

/** The heading a line is under and the words on it, as plain text. */
function around(note: string, lines: string[], line: number): { heading?: string; text?: string } {
  if (!/\.md$/i.test(note)) return {};
  const words = (s: string) =>
    s
      .replace(/!?\[((?:\\.|[^\]\\])*)\]\((?:<[^>]*>|[^)\s]*)(?:\s+"[^"]*")?\)/g, '$1')
      .replace(/^\s*(?:[-*+>]|\d+[.)]|#{1,6})\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/[*_`~|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
  let h = line - 1;
  while (h >= 0 && !/^#{1,6}\s/.test(lines[h])) h--;
  return { heading: h >= 0 && h !== line - 1 ? words(lines[h]) : undefined, text: words(lines[line - 1] ?? '') };
}

async function workspaceNotes(): Promise<string[]> {
  return (await git.listWorking(ws().root)).filter((p) => /\.(md|canvas|mapitem)$/i.test(p) && !p.startsWith('/.locus/'));
}

// ---------- GitHub account ----------

interface StoredAccount extends GitHubAccount {
  email: string;
  token: string;
}

const accountFile = () => join(app.getPath('userData'), 'github.json');
let account: StoredAccount | null | undefined;
let pendingDevice: gh.DeviceCode | null = null;

async function loadAccount(): Promise<StoredAccount | null> {
  if (account !== undefined) return account;
  try {
    const raw = JSON.parse(await fs.readFile(accountFile(), 'utf8'));
    const token = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(raw.token, 'base64')) : raw.token;
    account = { ...raw, token };
  } catch {
    account = null;
  }
  return account ?? null;
}

async function saveAccount(a: StoredAccount | null): Promise<void> {
  account = a;
  if (!a) {
    await fs.rm(accountFile(), { force: true });
    return;
  }
  // The token is encrypted with Windows' per-user protection (DPAPI) before it touches disk.
  const token = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(a.token).toString('base64') : a.token;
  await fs.writeFile(accountFile(), JSON.stringify({ ...a, token }));
}

async function token(): Promise<string | undefined> {
  return (await loadAccount())?.token;
}

function requireAccount(a: StoredAccount | null): StoredAccount {
  if (!a) throw new Error('Sign in with GitHub first');
  return a;
}

/** Commits made after signing in carry the person's GitHub name instead of the placeholder. */
async function useAccountIdentity(root: string): Promise<void> {
  const a = await loadAccount();
  if (!a) return;
  await git.setIdentityIfPlaceholder(root, a.name, a.email);
}

async function githubRepoOf(root: string) {
  return gh.parseGitHubUrl(await share.remoteUrl(root));
}

/** The demo workspace package that ships with the app. */
function demoPackage(): string {
  return app.isPackaged ? join(process.resourcesPath, 'Locus-demo.locus') : join(app.getAppPath(), 'build', 'Locus-demo.locus');
}

/**
 * Where a copy of the demo goes inside the folder that was picked: that folder itself when it is
 * empty (someone made it for the demo), otherwise a new folder in it, so nothing there is mixed in.
 */
async function demoFolderIn(picked: string): Promise<string> {
  if ((await fs.readdir(picked)).length === 0) return picked;
  let dest = join(picked, 'Locus demo');
  for (let i = 2; await exists(dest); i++) dest = join(picked, `Locus demo (${i})`);
  return dest;
}

async function documentsFolder(name: string): Promise<string> {
  let dest = join(app.getPath('documents'), 'Locus', name.replace(/[<>:"/\\|?*]/g, '').trim() || 'Workspace');
  for (let i = 2; await exists(dest); i++) dest = join(app.getPath('documents'), 'Locus', `${name} (${i})`);
  return dest;
}

const mapFiles: maps.MapFiles = {
  root: () => ws().root,
  abs,
  list: () => git.listWorking(ws().root),
  ours: oursWith,
  moved: ours,
  version: (paths, what) => git.autoVersion(ws().root, paths, ws().managed, `${git.AUTO_PREFIX} (${what})`),
};

const noteIdCache = new Map<string, { mtime: number; id?: string }>();

/** What the last link update rewrote, so it can be undone. */
interface LinkUndo {
  root: string;
  notes: { note: string; before: string; after: string }[];
}
let lastLinkUpdate: LinkUndo | null = null;

/**
 * Prints an exported note to PDF in a window of its own, with no print dialog. The page is
 * written to a temporary file first: it carries its pictures inside it and can be large.
 */
async function printToPdf(html: string, file: string): Promise<void> {
  const temp = join(app.getPath('temp'), `locus-export-${Date.now()}.html`);
  await fs.writeFile(temp, html, 'utf8');
  const w = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, nodeIntegration: false, contextIsolation: true } });
  try {
    await w.loadFile(temp);
    const pdf = await w.webContents.printToPDF({ pageSize: 'Letter', printBackground: true, margins: { top: 0.7, bottom: 0.7, left: 0.7, right: 0.7 } });
    await fs.writeFile(file, pdf);
  } finally {
    w.destroy();
    await fs.rm(temp, { force: true });
  }
}

/** The viewer that ships inside Locus and is copied into every export. */
async function viewerBundle(): Promise<string> {
  return fs.readFile(join(app.getAppPath(), 'dist', 'viewer', 'viewer.js'), 'utf8');
}

// ---------- API ----------

const api: Api = {
  async openWorkspace(dir) {
    if (!dir) {
      const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'], title: 'Open a folder', defaultPath: workspace?.root });
      if (r.canceled || !r.filePaths[0]) return null;
      dir = r.filePaths[0];
    }
    return openWorkspaceAt(dir);
  },
  async createWorkspace() {
    const r = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Choose or create an empty folder for the new workspace',
      // Start next to the current workspace, where a new one usually goes.
      defaultPath: workspace ? dirname(workspace.root) : undefined,
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return openWorkspaceAt(r.filePaths[0]);
  },
  async listFiles(rev) {
    const root = ws().root;
    const files = rev ? await git.listTree(root, rev) : await git.listWorking(root);
    return files.filter((f) => !f.startsWith('/.locus/')).sort();
  },
  async readFile(path, rev) {
    return rev ? git.readBlob(ws().root, path, rev) : fs.readFile(abs(path));
  },
  async readText(path, rev) {
    const buf = await api.readFile(path, rev);
    return new TextDecoder('utf-8').decode(buf);
  },
  async writeText(path, text) {
    const full = abs(path);
    oursWith(path, text);
    await fs.mkdir(dirname(full), { recursive: true });
    await fs.writeFile(full, text, 'utf8');
  },
  async writeNewFile(path, bytes) {
    const full = abs(path);
    oursWith(path, bytes);
    await fs.mkdir(dirname(full), { recursive: true });
    await fs.writeFile(full, bytes, { flag: 'wx' });
  },
  async exists(path, rev) {
    return rev ? git.blobExists(ws().root, path, rev) : exists(abs(path));
  },
  async claudeStatus() {
    return claudeStatus();
  },
  async connectClaude(target) {
    forgetClaudeTools();
    return connectClaude(target);
  },
  async restartClaudeDesktop() {
    return restartClaudeDesktop();
  },
  async updateStatus() {
    return updateStatus();
  },
  async checkForUpdates() {
    return checkForUpdates();
  },
  async installUpdate() {
    stopTerminal();
    chatStop(false, true);
    installUpdate();
  },
  async terminalStart(kind, cols, rows) {
    if (!workspace) return { ok: false, reason: 'no-workspace' };
    return startTerminal(kind === 'shell' ? 'shell' : 'claude', workspace.root, Number(cols) || 80, Number(rows) || 24);
  },
  async terminalWrite(data) {
    if (typeof data === 'string') writeTerminal(data);
  },
  async terminalResize(cols, rows) {
    resizeTerminal(Number(cols), Number(rows));
  },
  async terminalStop() {
    stopTerminal();
  },
  async chatState() {
    return chatState(workspace?.root ?? null);
  },
  async chatSend(text) {
    if (!workspace) return { ok: false, reason: 'no-workspace' };
    return chatSend(workspace.root, String(text ?? ''));
  },
  async chatAnswer(id, answer) {
    chatAnswer(String(id), answer === 'always' ? 'always' : answer === 'allow' ? 'allow' : 'deny');
  },
  async chatInterrupt() {
    chatInterrupt();
  },
  async chatNew() {
    chatStop(true);
  },
  async terminalState() {
    const t = terminalRunning();
    return t && workspace && t.cwd === workspace.root ? { kind: t.kind } : null;
  },
  async appVersion() {
    return app.getVersion();
  },
  async fileChangedSince(path, rev) {
    return git.changedSince(ws().root, path, rev);
  },
  async head() {
    return git.head(ws().root);
  },
  async versions(path) {
    return git.log(ws().root, path);
  },
  async changesSince(rev) {
    return git.changesSince(ws().root, rev);
  },
  async uncommitted() {
    return git.uncommitted(ws().root);
  },
  async saveVersion(message) {
    return git.commitAll(ws().root, message || 'Saved version');
  },
  async ensureVersion(path) {
    const w = ws();
    return git.ensureVersion(w.root, path, w.managed);
  },
  async diffHunks(path, from) {
    return git.diffHunks(ws().root, path, from);
  },
  async getSettings() {
    return loadSettings();
  },
  async setSettings(patch) {
    return saveSettings(patch);
  },
  async pickExternalFiles() {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'], defaultPath: workspace?.root });
    return r.canceled ? [] : r.filePaths;
  },
  async readExternal(absPath) {
    return fs.readFile(absPath);
  },
  async fileToken() {
    return FILE_TOKEN;
  },
  async fileStamp(path, external) {
    return fs.stat(external ? path : abs(path)).then(stampOf, () => null);
  },
  async openExternally(path) {
    const full = /^[A-Za-z]:[\\/]/.test(path) ? path : abs(path);
    await shell.openPath(full);
  },
  async renameFile(from, to) {
    const src = abs(from);
    const dst = abs(to);
    if (await exists(dst)) throw new Error(`${to.slice(1)} already exists`);
    const notesBefore = await workspaceNotes();
    ours(from, to);
    await fs.mkdir(dirname(dst), { recursive: true });
    await fs.rename(src, dst);
    const change = [{ from, to }];
    const updatedNotes: string[] = [];
    let links = 0;
    for (const oldNote of notesBefore) {
      const newNote = movedPath(oldNote, change) ?? oldNote;
      const file = abs(newNote);
      const text = await fs.readFile(file, 'utf8');
      const r = isCanvas(newNote)
        ? (rewriteCanvas(text, (md) => rewriteLinks(md, oldNote, newNote, change)) ?? { text, count: 0 })
        : isMapItem(newNote)
          ? (rewriteItem(text, (md) => rewriteLinks(md, oldNote, newNote, change), (p) => movedPath(p, change)) ?? { text, count: 0 })
        : rewriteLinks(text, oldNote, newNote, change);
      if (!r.count) continue;
      ours(newNote);
      await fs.writeFile(file, r.text, 'utf8');
      updatedNotes.push(newNote);
      links += r.count;
    }
    // A move recorded on its own is a move git can still see later. Left to be saved with a
    // week of other edits, a file that is renamed and then rewritten looks like one file gone
    // and another arrived, and the versions its links cite can no longer be read.
    await git
      .autoVersion(ws().root, [from, to, ...updatedNotes], ws().managed, `${git.AUTO_PREFIX} (moved ${from.slice(1)} to ${to.slice(1)})`)
      .catch(() => null);
    return { updatedNotes, links };
  },
  async restoreVersion(path, rev) {
    const root = ws().root;
    const file = abs(path);
    const want = await git.readBlob(root, path, rev); // follows a rename back to the name it had
    const had = await fs.readFile(file).then((b) => [...b], () => null);
    ours(path);
    await fs.mkdir(dirname(file), { recursive: true });
    await fs.writeFile(file, want);
    return { had };
  },
  async undoRestore(path, had) {
    const file = abs(path);
    ours(path);
    if (had) await fs.writeFile(file, Buffer.from(had));
    else await fs.rm(file, { force: true });
  },
  async planRestore(rev, paths) {
    return restore.planRestore(ws().root, rev, paths);
  },
  async restoreFiles(rev, paths, takeOutExtra) {
    const w = ws();
    if ((await share.conflicts(w.root)).length) throw new Error('A sync is waiting for you to choose between two copies of a file. Finish that first.');
    return restore.restoreFiles(w.root, w.managed, rev, paths, takeOutExtra, `${git.AUTO_PREFIX} (before restoring ${paths ? `${paths.length} file${paths.length === 1 ? '' : 's'}` : 'the workspace'})`, fileActions);
  },
  async undoRestoreFiles() {
    return restore.undoRestoreFiles(ws().root, fileActions);
  },
  async changesBetween(from, to) {
    return (await git.changesBetween(ws().root, from, to)).filter((c) => !c.path.startsWith('/.locus/'));
  },
  async updateLinks(changes, message) {
    const w = ws();
    const byNote = new Map<string, typeof changes>();
    for (const c of changes) byNote.set(c.note, [...(byNote.get(c.note) ?? []), c]);
    const undo: LinkUndo = { root: w.root, notes: [] };
    let links = 0;
    for (const [note, list] of byNote) {
      const before = await fs.readFile(abs(note), 'utf8').catch(() => null);
      if (before === null) continue;
      const r = updateLinks(note, before, list);
      if (!r.count) continue;
      ours(note);
      await fs.writeFile(abs(note), r.text, 'utf8');
      undo.notes.push({ note, before, after: r.text });
      links += r.count;
    }
    if (undo.notes.length) {
      await git.autoVersion(w.root, undo.notes.map((n) => n.note), w.managed, `${git.AUTO_PREFIX} (${message})`);
      lastLinkUpdate = undo;
    }
    return links;
  },
  async undoLinkUpdate() {
    const w = ws();
    const undo = lastLinkUpdate?.root === w.root ? lastLinkUpdate : null;
    lastLinkUpdate = null;
    if (!undo) return { restored: 0, skipped: 0 };
    const restored: string[] = [];
    for (const n of undo.notes) {
      // A note edited since keeps its edits.
      if ((await fs.readFile(abs(n.note), 'utf8').catch(() => null)) !== n.after) continue;
      ours(n.note);
      await fs.writeFile(abs(n.note), n.before, 'utf8');
      restored.push(n.note);
    }
    if (restored.length) await git.autoVersion(w.root, restored, w.managed, `${git.AUTO_PREFIX} (undid a link update)`);
    return { restored: restored.length, skipped: undo.notes.length - restored.length };
  },
  async ensureNoteId(path) {
    const full = abs(path);
    const text = await fs.readFile(full, 'utf8');
    const has = readNoteId(path, text);
    if (has) return has;
    const id = newNoteId();
    const next = addNoteId(path, text, id);
    if (next === text) throw new Error(`${path.slice(1)} can't carry an identity`);
    ours(path);
    await fs.writeFile(full, next, 'utf8');
    return id;
  },
  async findNoteById(id) {
    for (const note of await workspaceNotes()) {
      const full = abs(note);
      const st = await fs.stat(full).catch(() => null);
      if (!st) continue;
      const key = `${ws().root}|${note}`;
      let cached = noteIdCache.get(key);
      if (!cached || cached.mtime !== st.mtimeMs) {
        cached = { mtime: st.mtimeMs, id: readNoteId(note, await fs.readFile(full, 'utf8').catch(() => '')) };
        noteIdCache.set(key, cached);
      }
      if (cached.id === id) return note;
    }
    return null;
  },
  async findMoved(path, at) {
    const root = ws().root;
    return git.findMoved(root, path, at, await git.listWorking(root));
  },
  async versionChanges(sha) {
    return git.versionChanges(ws().root, sha);
  },
  async citations() {
    const all: Citation[] = [];
    for (const note of await workspaceNotes()) all.push(...(await citationsIn(note)));
    // Live code links follow their lines through later edits, like following the link does.
    const root = ws().root;
    const hunks = new Map<string, Awaited<ReturnType<typeof git.diffHunks>> | null>();
    return Promise.all(
      all.map(async (c) => {
        const ref = parseDestination(c.dest);
        if (!ref?.loc.lines || ref.rev || !ref.at || fileKind(c.path) !== 'code') return c;
        const key = c.path + '@' + ref.at;
        if (!hunks.has(key)) hunks.set(key, await git.diffHunks(root, c.path, ref.at).catch(() => null));
        const h = hunks.get(key);
        if (!h) return c;
        const m = mapLines(h, ref.loc.lines.start, ref.loc.lines.end);
        return { ...c, lines: { start: m.start, end: m.end } };
      }),
    );
  },
  async mapItems() {
    return maps.mapItems(mapFiles);
  },
  async createMapItem(item) {
    return maps.createMapItem(mapFiles, item);
  },
  async updateMapItem(path, patch, baseNotes) {
    return maps.updateMapItem(mapFiles, path, patch, baseNotes);
  },
  async renameMapItem(path, name, oldName) {
    return maps.renameMapItem(mapFiles, path, name, oldName);
  },
  async renameMapLabel(from, to) {
    return maps.renameMapLabel(mapFiles, from, to);
  },
  async mapSearch(q, near) {
    return geo.searchPlaces(geo.mapServices((await loadSettings()).mapServices), app.getVersion(), q, near);
  },
  async mapBorder(id) {
    return geo.placeBorder(geo.mapServices((await loadSettings()).mapServices), app.getVersion(), id);
  },
  async mapRoad(mode, from, to) {
    return geo.findRoad(geo.mapServices((await loadSettings()).mapServices), app.getVersion(), mode, from, to);
  },
  async exportNotePage(notePath, markdown, kind, file, embeds) {
    const w = ws();
    const page = await noteToPage(markdown, { root: w.root, notePath, maps: (await maps.mapItems(mapFiles)).entries }, w.name, embeds);
    if (!file) {
      const r = await dialog.showSaveDialog(win!, {
        title: kind === 'pdf' ? 'Export as PDF' : 'Export as a web page',
        defaultPath: join(app.getPath('documents'), `${page.title}.${kind}`),
        filters: [kind === 'pdf' ? { name: 'PDF', extensions: ['pdf'] } : { name: 'Web page', extensions: ['html'] }],
      });
      if (r.canceled || !r.filePath) return null;
      file = r.filePath;
    }
    if (kind === 'html') await fs.writeFile(file, page.html, 'utf8');
    else await printToPdf(page.html, file);
    return file;
  },
  async exportPhone(notePath, markdown, pictures, embeds, file) {
    const w = ws();
    const { entries } = await maps.mapItems(mapFiles);
    const title = notePath ? basename(notePath).replace(/\.md$/i, '') : w.name;
    const when = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    const html = phonePage({ title, note: notePath ? { path: notePath, markdown: splitNoteId(markdown).body } : undefined, entries, pictures, embeds, from: `${w.name} · exported ${when}` });
    if (!file) {
      const r = await dialog.showSaveDialog(win!, {
        title: 'Export for your phone',
        defaultPath: join(app.getPath('documents'), `${title} (phone).html`),
        filters: [{ name: 'Web page', extensions: ['html'] }],
      });
      if (r.canceled || !r.filePath) return null;
      file = r.filePath;
    }
    await fs.writeFile(file, html, 'utf8');
    return file;
  },
  async planExport(notePath, markdown, scope) {
    const w = ws();
    const plan = await planExport({ root: w.root, notePath, markdown, scope, maps: [] });
    return {
      notes: plan.notes.length,
      files: plan.files.filter((f) => !f.missing).length,
      versions: plan.files.filter((f) => f.rev && !f.missing).length,
      outside: plan.files.filter((f) => f.outside && !f.missing).length,
      missing: plan.files.filter((f) => f.missing).length,
      bytes: plan.bytes,
      tooBig: plan.tooBig,
      notePaths: plan.notes.map((n) => n.path),
    };
  },
  async writeExport(notePath, markdown, scope, dest, embeds) {
    const w = ws();
    const name = `${basename(notePath).replace(/\.md$/i, '')} (Locus)`;
    if (!dest) {
      const r = await dialog.showOpenDialog(win!, {
        title: 'Where should the folder go?',
        properties: ['openDirectory', 'createDirectory'],
        buttonLabel: 'Export here',
        defaultPath: app.getPath('documents'),
      });
      if (r.canceled || !r.filePaths[0]) return null;
      dest = join(r.filePaths[0], name);
      for (let i = 2; await exists(dest); i++) dest = join(r.filePaths[0], `${name} (${i})`);
    }
    const ctx = { root: w.root, notePath, markdown, scope, maps: (await maps.mapItems(mapFiles)).entries };
    const plan = await planExport(ctx);
    if (plan.tooBig) throw new Error(`That would come to ${Math.round(plan.bytes / 1e6)} MB; the limit is ${Math.round(LIMITS.bytes / 1e6)} MB.`);
    return writeExport(ctx, plan, dest, await viewerBundle(), w.name, embeds);
  },
  async exportPackage(file) {
    const w = ws();
    if (!file) {
      const r = await dialog.showSaveDialog(win!, {
        title: 'Share as a file',
        defaultPath: join(app.getPath('documents'), `${w.name}.locus`),
        filters: [{ name: 'Locus package', extensions: ['locus'] }],
      });
      if (r.canceled || !r.filePath) return null;
      file = r.filePath;
    }
    await share.exportPackage(w.root, file, w.managed);
    return file;
  },
  async importPackage(file, dest) {
    if (!file) {
      const r = await dialog.showOpenDialog(win!, {
        title: 'Open a shared package',
        filters: [{ name: 'Locus package', extensions: ['locus'] }],
        properties: ['openFile'],
      });
      if (r.canceled || !r.filePaths[0]) return null;
      file = r.filePaths[0];
    }
    dest ??= await documentsFolder(basename(file).replace(/\.locus$/i, ''));
    await share.importPackage(file, dest);
    return openWorkspaceAt(dest);
  },
  async openDemo(dest) {
    dest ??= join(app.getPath('documents'), 'Locus', 'Locus demo');
    // Opened before: go back to it, with whatever was changed there.
    if (!(await exists(join(dest, WORKSPACE_DIR)))) {
      if (await exists(dest)) dest = await documentsFolder('Locus demo');
      await share.importPackage(demoPackage(), dest);
    }
    return openWorkspaceAt(dest);
  },
  async createDemo(dest) {
    if (!dest) {
      const r = await dialog.showOpenDialog(win!, {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Where should the demo workspace go?',
        buttonLabel: 'Put the demo here',
        defaultPath: workspace ? dirname(workspace.root) : app.getPath('documents'),
      });
      if (r.canceled || !r.filePaths[0]) return null;
      dest = await demoFolderIn(r.filePaths[0]);
    }
    await share.importPackage(demoPackage(), dest);
    return openWorkspaceAt(dest);
  },
  async sharingStatus(doFetch) {
    const w = ws();
    const a = await loadAccount();
    const st = await share.status(w.root, a?.token, doFetch);
    return {
      ...st,
      github: gh.parseGitHubUrl(st.remote),
      account: a ? { login: a.login, name: a.name } : null,
      canSignIn: !!gh.GITHUB_CLIENT_ID,
    };
  },
  async sync() {
    const w = ws();
    await useAccountIdentity(w.root);
    return share.sync(w.root, await token(), 'Synced changes', w.managed);
  },
  async conflictSides(path) {
    return share.conflictSides(ws().root, path);
  },
  async resolveConflict(path, choice) {
    return share.resolve(ws().root, path, choice);
  },
  async finishSync() {
    return share.finishSync(ws().root, await token());
  },
  async abortSync() {
    await share.abortSync(ws().root);
  },
  async githubSignInStart() {
    pendingDevice = await gh.startDeviceFlow();
    await shell.openExternal(pendingDevice.verificationUri);
    return { userCode: pendingDevice.userCode, verificationUri: pendingDevice.verificationUri };
  },
  async githubSignInWait() {
    if (!pendingDevice) throw new Error('Start sign-in first');
    const t = await gh.pollDeviceFlow(pendingDevice);
    pendingDevice = null;
    const user = await gh.getUser(t);
    await saveAccount({ ...user, token: t });
    return { login: user.login, name: user.name };
  },
  async githubSignOut() {
    await saveAccount(null);
  },
  async githubShare() {
    const w = ws();
    const a = requireAccount(await loadAccount());
    const existing = await githubRepoOf(w.root);
    if (existing) return existing;
    await useAccountIdentity(w.root);
    const repo = await gh.createRepo(a.token, w.name, `Locus workspace: ${w.name}`);
    await share.setRemote(w.root, repo.cloneUrl);
    await share.sync(w.root, a.token, 'Shared online', w.managed);
    return { owner: repo.owner, repo: repo.repo };
  },
  async githubInvite(username) {
    const a = requireAccount(await loadAccount());
    const r = await githubRepoOf(ws().root);
    if (!r) throw new Error('Share this workspace online first');
    return gh.invite(a.token, r.owner, r.repo, username);
  },
  async githubPeople() {
    const a = requireAccount(await loadAccount());
    const r = await githubRepoOf(ws().root);
    return r ? gh.people(a.token, r.owner, r.repo) : [];
  },
  async githubRepos() {
    const a = requireAccount(await loadAccount());
    const [repos, invitations] = await Promise.all([gh.listRepos(a.token), gh.listInvitations(a.token).catch(() => [])]);
    return { repos, invitations };
  },
  async githubAcceptInvitation(id) {
    await gh.acceptInvitation(requireAccount(await loadAccount()).token, id);
  },
  async githubClone(fullName, dest) {
    const a = requireAccount(await loadAccount());
    dest ??= await documentsFolder(fullName.split('/')[1]);
    await share.cloneRemote(`https://github.com/${fullName}.git`, dest, a.token);
    await git.setIdentityIfPlaceholder(dest, a.name, a.email);
    return openWorkspaceAt(dest);
  },
  async copyText(text) {
    clipboard.writeText(text);
  },
  async showInFolder(path) {
    // A full path (C:\…, C:/…, \\server\…: an exported file) is shown as it is; "/…" is in the workspace.
    shell.showItemInFolder(/^([A-Za-z]:[\\/]|\\\\)/.test(path) ? path : abs(path));
  },
  async trashFile(path) {
    ours(path);
    await shell.trashItem(abs(path));
  },
  async leave() {
    if (heldReload) win?.reload();
    else win?.close();
  },
  async setTitleBarColors(bg, fg) {
    win?.setTitleBarOverlay({ color: bg, symbolColor: fg, height: 40 });
  },
};

ipcMain.handle('api', async (_e, method: keyof Api, args: unknown[]) => {
  if (!API_METHODS.includes(method)) throw new Error(`Unknown method ${method}`);
  return (api[method] as (...a: unknown[]) => Promise<unknown>)(...args);
});

// ---------- Window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Locus',
    backgroundColor: '#f5f6f3',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f5f6f3', symbolColor: '#1f2328', height: 40 },
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  // The page can hold up a close or a reload to save first, and can't tell which it was.
  let closing = false;
  win.on('close', () => (closing = true));
  win.webContents.on('will-prevent-unload', () => {
    heldReload = !closing;
    closing = false;
  });
  win.once('ready-to-show', () => win?.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadURL('app://renderer/index.html');
  win.on('closed', () => {
    stopTerminal();
    chatStop(true, true);
    setLivePage(null);
    win = null;
  });
}

/** Sends to the window once its page is up. */
function tell(channel: string, payload: unknown) {
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) win.webContents.send(channel, payload);
}

// What the panel's Claude reads of the window (current_view) and how it opens a place (show):
// both answered by the page, which knows the open tabs, selections and how links are followed.
async function askPage(script: string): Promise<unknown> {
  if (!win || win.isDestroyed()) return null;
  return win.webContents.executeJavaScript(script, true);
}
setLivePage({
  call: (name, args) => askPage(`window.__locusLive ? window.__locusLive.call(${JSON.stringify(name)}, ${JSON.stringify(args ?? {})}) : { error: 'Locus is still starting.' }`),
  capture: async (rect) => {
    if (!win || win.isDestroyed()) return null;
    const r = rect ? { x: Math.max(0, Math.round(rect.x)), y: Math.max(0, Math.round(rect.y)), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) } : undefined;
    return win.webContents.capturePage(r);
  },
  view: () => askPage('window.__locusLive ? window.__locusLive.view() : null'),
  show: async (dest) => String((await askPage(`window.__locusLive ? window.__locusLive.show(${JSON.stringify(String(dest))}) : 'Locus is still starting.'`)) ?? 'Nothing happened.'),
});
onTerminalOutput(tell);
onChatEvent(tell);

/** A .locus file, a folder, or a locus://open?repo=owner/name link passed on the command line. */
function openRequestFrom(argv: string[]): string | null {
  for (const a of argv.slice(1)) {
    if (/^locus:\/\//i.test(a) || /\.locus$/i.test(a)) return a;
  }
  return null;
}

let pendingOpen = openRequestFrom(process.argv);

function deliverOpen(req: string | null) {
  if (!req) return;
  if (win && !win.webContents.isLoading()) win.webContents.send('open-request', req);
  else pendingOpen = req;
}

// The uninstaller runs Locus with --remove-claude to take out what Locus added to Claude.
const removingClaude = process.argv.includes('--remove-claude');
if (removingClaude) {
  void removeClaude()
    .catch(() => undefined)
    .finally(() => app.exit(0));
} else if (!process.env.LOCUS_USER_DATA && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
    deliverOpen(openRequestFrom(argv));
  });
}

// Only installed builds register as the handler for locus:// links, never dev or test runs.
if (app.isPackaged) app.setAsDefaultProtocolClient('locus');

ipcMain.handle('pending-open', () => {
  const req = pendingOpen;
  pendingOpen = null;
  return req;
});

geo.fetchWith((url, init) => net.fetch(url, init));

app.whenReady().then(() => {
  if (removingClaude) return;
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const file = join(RENDERER_DIR, decodeURIComponent(pathname));
    if (relative(RENDERER_DIR, file).startsWith('..')) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  protocol.handle('locus-file', serveFile);
  createWindow();
  // Look on GitHub for a newer Locus; the renderer hears how it goes.
  startUpdates((s) => {
    if (win && !win.webContents.isLoading()) win.webContents.send('update-status', s);
  });
  // Keep the Claude setup Locus made pointing at this install (installed builds only, so a
  // development run never repoints someone's Claude at it).
  if (app.isPackaged || process.env.LOCUS_CLAUDE_REFRESH) void refreshClaude().catch(() => undefined);
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  stopTerminal();
  chatStop(false, true);
});
