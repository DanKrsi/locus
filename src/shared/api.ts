// The contract between the renderer and the main process. All paths are workspace
// root-relative with a leading "/" unless stated otherwise.

import type { LngLat, MapEntry, MapItem, Shape } from '../core/mapitem';

export interface WorkspaceInfo {
  root: string;
  name: string;
  /** True when the app created the history; false for a repo with its own history (developer mode). */
  managed: boolean;
}

export interface Version {
  sha: string;
  date: string;
  message: string;
  auto: boolean;
  /** Who saved it (the website, where several people do). */
  author?: string;
  /** The version it followed (none: the first). */
  parent?: string;
}

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface FileChange {
  path: string;
  kind: ChangeKind;
  /** Previous path for renames. */
  from?: string;
}

/** What putting files back as they were in a version would do. `from` is the name a file had then. */
export interface RestorePlan {
  /** Files that are there now and differ. */
  changed: { path: string; from: string }[];
  /** Files deleted since (or under another name now) that come back. */
  back: { path: string; from: string }[];
  /** Files there now that the version doesn't have. */
  extra: string[];
}

export interface RestoreResult {
  written: number;
  /** Files taken out (to the Recycle Bin), because the version didn't have them. */
  removed: string[];
  failed: { path: string; why: string }[];
  /** Where the files taken out are, when Windows would not put them in the Recycle Bin. */
  keptIn?: string;
  /** Where the files put back are now: a renamed note keeps its newer name (the website). */
  at?: string[];
  /** Files someone else changed at the same moment, waiting for a choice (the website). */
  asks?: string[];
  /** Put back in this browser, and not sent to the others yet (the website). */
  waiting?: boolean;
}

/** One reference found in a workspace note. */
/** A link to rewrite in one note or flowchart. */
export interface NoteLinkUpdate {
  note: string;
  dest: string;
  label?: string;
  newDest: string;
  newLabel?: string;
  newTitle?: string | null;
}

/** What an export would carry, to show before it is written. */
export interface ExportSummary {
  notes: number;
  files: number;
  /** Files a link cites at an older version. */
  versions: number;
  outside: number;
  /** Links whose file could not be found. */
  missing: number;
  /** Places, areas and routes on the map in the folder, with their pictures and attached files. */
  mapItems: number;
  pictures: number;
  attached: number;
  bytes: number;
  tooBig: boolean;
  /** The notes it carries, so the app can draw the views each one shows. */
  notePaths: string[];
}

export interface ExportDone {
  folder: string;
  files: number;
  notes: number;
  failed: string[];
}

export interface Citation {
  note: string;
  line: number;
  label: string;
  /** Resolved workspace path of the cited file. */
  path: string;
  dest: string;
  quote?: string;
  /** For live code links: the cited lines mapped to where they are now. */
  lines?: { start: number; end: number };
  /** For links to the map: the heading the link is under and the words on its line. */
  heading?: string;
  text?: string;
}

export interface GitHubAccount {
  login: string;
  name: string;
}

export interface SharingInfo {
  /** The online copy's address, if this workspace has one. */
  remote: string | null;
  github: { owner: string; repo: string } | null;
  /** Versions here that the online copy doesn't have yet ("changes to share"). */
  ahead: number;
  /** Versions online that aren't here yet ("updates available"). */
  behind: number;
  conflicts: string[];
  error?: string;
  account: GitHubAccount | null;
  /** False when this build has no GitHub OAuth client ID. */
  canSignIn: boolean;
}

export interface SyncResult {
  conflicts: string[];
  pulled: number;
  pushed: number;
}

export interface Person {
  login: string;
  status: 'owner' | 'member' | 'invited';
}

export interface RepoSummary {
  fullName: string;
  private: boolean;
  updated: string;
  description: string;
}

export interface Invitation {
  id: number;
  fullName: string;
  inviter: string;
}

/** The workspace's map: its items, and the files that couldn't be read as one. */
export interface MapItems {
  entries: MapEntry[];
  unreadable: string[];
}
/** A place found by searching the map. */
export interface MapPlace {
  name: string;
  /** Street, city, country. */
  detail: string;
  /** What it is, in OpenStreetMap's words ("temple"). */
  kind: string;
  at: LngLat;
  box?: [number, number, number, number];
  /** Set for a region with a real border, for mapBorder. */
  border?: string;
  city?: boolean;
}
export interface MapRoad {
  line: LngLat[];
  km: number;
  minutes: number;
}
/** Addresses of the map's lookups. */
export interface MapServices {
  search: string;
  border: string;
  drive: string;
  walk: string;
}

export type Terminology = 'simple' | 'git';

export interface Settings {
  terminology: Terminology;
  theme: string;
  dark: 'system' | 'light' | 'dark';
  recentWorkspaces: string[];
  splitRatio: number;
  autosave: boolean;
  /** Animated glides and version slide-ins: always, never, or as Windows is set. */
  motion: 'system' | 'full' | 'reduced';
  /** Zoom of the notes editor and of the document viewers (1 = 100%), set separately. */
  noteZoom: number;
  docZoom: number;
  /** Most tabs open at once on each side (0 = no limit). Opening one more closes the least recently viewed. */
  editorTabLimit: number;
  viewerTabLimit: number;
  /** App version the Claude prompt was last shown for (so it asks once, and again after updates). */
  claudeOffered?: string;
  /** The Claude panel on the right: open or not, and its width in pixels. */
  claudePanel?: boolean;
  claudeWidth?: number;
  /** Other addresses for the map's lookups (edited in settings.json). */
  mapServices?: Partial<MapServices>;
}

export const DEFAULT_SETTINGS: Settings = {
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

/** Claude apps on this computer and the Locus tools installed in them. */
export interface ClaudeStatus {
  code: { found: boolean; current: string; installed?: { version: string; source: 'app' | 'marketplace' } };
  desktop: { found: boolean; current: string; installed?: { version: string }; running?: boolean };
}

/** Where updating Locus from GitHub has got to. */
/** What runs in the Claude panel: Claude Code, or a plain terminal. */
export type TerminalKind = 'claude' | 'shell';
export type TerminalStart = { ok: true; kind: TerminalKind } | { ok: false; reason: 'no-claude' | 'no-workspace' | 'failed'; message?: string };

/** The Claude panel's chat (src/main/chat.ts): what shows in it, item by item. */
export type ChatItem =
  | { t: 'user'; id: string; text: string }
  /** A finished piece of Claude's reply (markdown). */
  | { t: 'text'; id: string; text: string }
  /** Something Claude did with a tool, and how it went once it has. */
  | { t: 'tool'; id: string; name: string; input: unknown; result?: { ok: boolean; text: string } }
  /** Claude asking to do something that changes things; `answer` once the user has. */
  | { t: 'ask'; id: string; tool: string; title: string; description?: string; input: Record<string, unknown>; answer?: ChatAnswer | 'cancelled' }
  | { t: 'note'; id: string; kind: 'error' | 'signin' | 'stopped'; text: string };
export type ChatAnswer = 'allow' | 'always' | 'deny';
/** A change to the chat: `reset` replaces everything, `upsert` adds or updates one item by id. */
export interface ChatEvent {
  reset?: boolean;
  items?: ChatItem[];
  upsert?: ChatItem;
  busy?: boolean;
  /** Claude's reply as it streams in, before it lands as a text item. */
  partial?: string;
  model?: string;
}
export type ChatStart = { ok: true } | { ok: false; reason: 'no-claude' | 'no-workspace' | 'failed'; message?: string };

export interface UpdateStatus {
  /**
   * off: not an installed copy (development and test runs don't update). checking, then current
   * (nothing newer), or downloading and then ready (installs on restart). error: the check failed.
   */
  state: 'idle' | 'off' | 'checking' | 'current' | 'downloading' | 'ready' | 'error';
  /** This copy's version, and the newest one on GitHub once known. */
  current: string;
  latest?: string;
  percent?: number;
  checkedAt?: number;
  error?: string;
}

export interface Api {
  openWorkspace(dir?: string): Promise<WorkspaceInfo | null>;
  createWorkspace(): Promise<WorkspaceInfo | null>;
  listFiles(rev?: string): Promise<string[]>;
  readFile(path: string, rev?: string): Promise<Uint8Array>;
  readText(path: string, rev?: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  /** Writes a new binary file (a pasted picture); refuses to replace an existing one. */
  writeNewFile(path: string, bytes: Uint8Array): Promise<void>;
  exists(path: string, rev?: string): Promise<boolean>;
  /** Whether the file now differs from the file in a version. */
  fileChangedSince(path: string, rev: string): Promise<boolean>;
  claudeStatus(): Promise<ClaudeStatus>;
  connectClaude(target: 'code' | 'desktop'): Promise<{ ok: boolean; message: string }>;
  restartClaudeDesktop(): Promise<{ ok: boolean; message: string }>;
  appVersion(): Promise<string>;
  updateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<UpdateStatus>;
  /** Closes Locus, installs the downloaded update and opens Locus again. */
  installUpdate(): Promise<void>;
  /** Starts (or restarts) the Claude panel's terminal in the workspace folder. */
  terminalStart(kind: TerminalKind, cols: number, rows: number): Promise<TerminalStart>;
  terminalWrite(data: string): Promise<void>;
  terminalResize(cols: number, rows: number): Promise<void>;
  terminalStop(): Promise<void>;
  /** What is running in the panel, if anything. */
  terminalState(): Promise<{ kind: TerminalKind } | null>;
  /** The chat so far (for a page that has just loaded). */
  chatState(): Promise<ChatEvent>;
  /** Sends a message to Claude, starting Claude Code in the background first if need be. */
  chatSend(text: string): Promise<ChatStart>;
  chatAnswer(id: string, answer: ChatAnswer): Promise<void>;
  /** Stops what Claude is doing (the chat goes on). */
  chatInterrupt(): Promise<void>;
  /** Ends the conversation and starts a fresh one. */
  chatNew(): Promise<void>;
  head(): Promise<string | null>;
  versions(path?: string): Promise<Version[]>;
  changesSince(rev: string): Promise<FileChange[]>;
  uncommitted(): Promise<FileChange[]>;
  saveVersion(message: string): Promise<string | null>;
  /** Returns a version that contains the file's current content, saving an automatic one if needed. */
  ensureVersion(path: string): Promise<string | null>;
  /** Lines changed between a version and the working file, as unified-diff hunks. */
  diffHunks(path: string, from: string): Promise<{ oldStart: number; oldLines: number; newStart: number; newLines: number }[]>;
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  pickExternalFiles(): Promise<string[]>;
  readExternal(absPath: string): Promise<Uint8Array>;
  /** The token locus-file: URLs need (documents are streamed to the window through them). */
  fileToken(): Promise<string>;
  /** A file's size and time written, to tell whether it changed since it was read (null: it is gone). */
  fileStamp(path: string, external: boolean): Promise<string | null>;
  openExternally(path: string): Promise<void>;
  /** Goes on with the close or reload that was held up while the last words were saved. */
  leave(): Promise<void>;
  setTitleBarColors(bg: string, fg: string): Promise<void>;
  /** Moves a file or folder and rewrites every link to it. Returns the notes that changed. */
  renameFile(from: string, to: string): Promise<{ updatedNotes: string[]; links: number }>;
  /**
   * Puts a file back as it was in a version, as an unsaved change the user can look at and then
   * save (or undo). A file that was deleted comes back. Returns what it replaced, for the undo.
   */
  restoreVersion(path: string, rev: string): Promise<{ had: number[] | null }>;
  /** Puts back what restoreVersion replaced: the bytes it returned, or nothing to delete again. */
  undoRestore(path: string, had: number[] | null): Promise<void>;
  /** What restoreFiles would do; `paths` null is the whole workspace. */
  planRestore(rev: string, paths: string[] | null): Promise<RestorePlan>;
  /**
   * Puts files back as they were in a version, as unsaved changes, once everything as it is now
   * has been saved as an automatic version. `takeOutExtra` moves files the version doesn't have
   * to the Recycle Bin.
   */
  restoreFiles(rev: string, paths: string[] | null, takeOutExtra: boolean): Promise<RestoreResult>;
  /** Puts back what the last restoreFiles changed, except files edited since. */
  undoRestoreFiles(): Promise<{ restored: number; skipped: number }>;
  /** Changes from one version to another, or to the files as they are now. */
  changesBetween(from: string, to?: string): Promise<FileChange[]>;
  /** Where a file that existed at `at` lives now, if it was moved outside the app. */
  findMoved(path: string, at: string): Promise<string | null>;
  /**
   * Rewrites links in notes and flowcharts (after a version is saved) and saves the result as one
   * automatic version. Returns how many links changed.
   */
  updateLinks(changes: NoteLinkUpdate[], message: string): Promise<number>;
  /** Puts back the notes the last updateLinks rewrote, except any changed since. Returns how many were restored and skipped. */
  undoLinkUpdate(): Promise<{ restored: number; skipped: number }>;
  /** The permanent identity of a note or flowchart, giving it one (written into the file) if it has none. */
  ensureNoteId(path: string): Promise<string>;
  /** Where the note with this identity is now, if it is in the workspace. */
  findNoteById(id: string): Promise<string | null>;
  /** Every reference in every note of the workspace. */
  citations(): Promise<Citation[]>;
  /** Everything on the workspace's map. */
  mapItems(): Promise<MapItems>;
  createMapItem(item: MapItem): Promise<MapEntry>;
  /** Writes these fields of an item (null takes one away), leaving the others as the file has them. */
  updateMapItem(path: string, patch: Record<string, unknown>, baseNotes?: string): Promise<MapEntry>;
  /** Renames an item, its file, the links to it, and their words where they were the old name. */
  renameMapItem(path: string, name: string, oldName: string): Promise<{ entry: MapEntry; links: number }>;
  /** Renames a label on every item and in every link. */
  renameMapLabel(from: string, to: string): Promise<{ items: number; links: number }>;
  /** Finds places by name on OpenStreetMap, the ones near a point first. */
  mapSearch(q: string, near?: LngLat): Promise<MapPlace[]>;
  mapBorder(id: string): Promise<{ shape: Shape; box: [number, number, number, number] } | null>;
  /** The road between two points; null when there is none. */
  mapRoad(mode: 'drive' | 'walk', from: LngLat, to: LngLat): Promise<MapRoad | null>;
  /** What a version changed compared with the one before it. */
  versionChanges(sha: string): Promise<FileChange[]>;

  /**
   * Exports a note as a web page or a PDF: `markdown` is what the tab shows, pictures are put
   * inside the file and links are rewritten to open the files on this computer. Asks where to
   * save unless `file` is given. Returns the file, or null if cancelled.
   */
  /** `embeds`: the HTML for each embedded view (by link address), drawn by the app, since only it can draw them. */
  exportNotePage(notePath: string, markdown: string, kind: 'html' | 'pdf', file?: string, embeds?: Record<string, string>): Promise<string | null>;
  /** What an export for someone without Locus would hold. */
  /**
   * One web page for a phone: the note and a card for everything it cites on the map, or without a
   * note the whole map. `pictures` are shrunken ones by workspace path.
   */
  exportPhone(notePath: string | null, markdown: string, pictures: Record<string, string>, embeds: Record<string, string>, file?: string): Promise<string | null>;
  planExport(notePath: string, markdown: string, scope: 'linked' | 'workspace'): Promise<ExportSummary>;
  /**
   * Writes that export into a new folder, asking where unless `dest` is given. `embeds`: for each
   * note, the HTML of each embedded view (by link address), drawn by the app.
   */
  writeExport(notePath: string, markdown: string, scope: 'linked' | 'workspace', dest?: string, embeds?: Record<string, Record<string, string>>): Promise<ExportDone | null>;
  /** Saves the workspace with its history as one file. Asks where when `file` is omitted. */
  exportPackage(file?: string): Promise<string | null>;
  /** Unpacks a package into a new folder and opens it. Asks for missing paths. */
  importPackage(file?: string, dest?: string): Promise<WorkspaceInfo | null>;
  /** Opens the demo workspace that ships with the app, unpacking it into Documents the first time. */
  openDemo(dest?: string): Promise<WorkspaceInfo>;
  /** Puts a fresh copy of the demo workspace in a folder of the user's choosing, and opens it. */
  createDemo(dest?: string): Promise<WorkspaceInfo | null>;
  sharingStatus(fetch: boolean): Promise<SharingInfo>;
  sync(): Promise<SyncResult>;
  conflictSides(path: string): Promise<{ mine: Uint8Array | null; theirs: Uint8Array | null; theirsAuthor: string }>;
  /** Returns the path of the extra copy when choosing "both". */
  resolveConflict(path: string, choice: 'mine' | 'theirs' | 'both'): Promise<string | null>;
  finishSync(): Promise<SyncResult>;
  abortSync(): Promise<void>;
  githubSignInStart(): Promise<{ userCode: string; verificationUri: string }>;
  githubSignInWait(): Promise<GitHubAccount>;
  githubSignOut(): Promise<void>;
  githubShare(): Promise<{ owner: string; repo: string }>;
  githubInvite(username: string): Promise<'invited' | 'member'>;
  githubPeople(): Promise<Person[]>;
  githubRepos(): Promise<{ repos: RepoSummary[]; invitations: Invitation[] }>;
  githubAcceptInvitation(id: number): Promise<void>;
  /** Downloads a workspace from GitHub into a new folder and opens it. */
  githubClone(fullName: string, dest?: string): Promise<WorkspaceInfo | null>;
  copyText(text: string): Promise<void>;
  /** Opens the file's folder in Explorer with the file selected. */
  showInFolder(path: string): Promise<void>;
  /** Sends a workspace file to the Recycle Bin. */
  trashFile(path: string): Promise<void>;
}

export const API_METHODS: (keyof Api)[] = [
  'openWorkspace', 'createWorkspace', 'listFiles', 'readFile', 'readText', 'writeText', 'writeNewFile', 'exists', 'fileChangedSince', 'claudeStatus', 'connectClaude', 'restartClaudeDesktop', 'appVersion', 'updateStatus', 'checkForUpdates', 'installUpdate',
  'terminalStart', 'terminalWrite', 'terminalResize', 'terminalStop', 'terminalState',
  'chatState', 'chatSend', 'chatAnswer', 'chatInterrupt', 'chatNew',
  'head', 'versions', 'changesSince', 'uncommitted', 'saveVersion', 'ensureVersion', 'diffHunks',
  'getSettings', 'setSettings', 'pickExternalFiles', 'readExternal', 'fileToken', 'fileStamp', 'openExternally', 'setTitleBarColors', 'leave',
  'renameFile', 'restoreVersion', 'undoRestore', 'planRestore', 'restoreFiles', 'undoRestoreFiles', 'changesBetween', 'findMoved', 'citations', 'versionChanges', 'updateLinks', 'undoLinkUpdate', 'ensureNoteId', 'findNoteById',
  'mapItems', 'createMapItem', 'updateMapItem', 'renameMapItem', 'renameMapLabel', 'mapSearch', 'mapBorder', 'mapRoad',
  'exportNotePage', 'exportPhone', 'planExport', 'writeExport', 'exportPackage', 'importPackage', 'openDemo', 'createDemo', 'sharingStatus', 'sync', 'conflictSides', 'resolveConflict', 'finishSync', 'abortSync',
  'githubSignInStart', 'githubSignInWait', 'githubSignOut', 'githubShare', 'githubInvite', 'githubPeople', 'githubRepos',
  'githubAcceptInvitation', 'githubClone', 'copyText', 'showInFolder', 'trashFile',
];
