// What the app's screens ask of the computer, answered by the website instead (src/shared/api.ts).
// Changes are made in this browser first and sent soon after (drafts.ts). Programs, folders and updates of this computer don't exist
// for a website, and the buttons for them are hidden (ON_WEB in renderer/api.ts).
import { citationsOf } from '../core/citations';
import { fileKind, parseDestination } from '../core/link';
import * as maps from '../core/mapfiles';
import { fetchWith, findRoad, mapServices, placeBorder, searchPlaces } from '../core/mapservices';
import { matchLines } from '../core/merge';
import { addNoteId, newNoteId, readNoteId } from '../core/noteid';
import { mapLines, type Hunk } from '../core/remap';
import { planFrom } from '../core/restore';
import { followMoves, movedPath } from '../core/rewrite';
import { updateLinks as linksUpdated } from '../core/upkeep';
import { copyName } from '../core/copyname';
import { DEFAULT_SETTINGS, type Api, type Citation, type RestorePlan, type Settings, type SyncResult } from '../shared/api';
import { badName, change, choose, clashes, putBack, readNow, send, sides, sinceNamed, undoPutBack, unsent, working, type Change, type PutBack } from './drafts';
import { bytesAt, changesFollowed, find, findThen, sameNote, textAt, treeAt, versionsOf, type Me, type Tree } from './workspace';

const notHere = async (): Promise<never> => {
  throw new Error('That needs the Locus app on a computer.');
};

const SETTINGS = 'locus-settings';
function settings(): Settings {
  let mine: Partial<Settings> = {};
  try {
    mine = JSON.parse(localStorage.getItem(SETTINGS) ?? '{}');
  } catch {
    /* start from the defaults */
  }
  // "Opening the last workspace" is how the app starts; here there is always the one.
  return { ...DEFAULT_SETTINGS, ...mine, recentWorkspaces: ['shared'], claudePanel: false, claudeOffered: 'skip' };
}

const isNote = (p: string) => /\.(md|canvas|mapitem)$/i.test(p) && !p.startsWith('/.locus/');
/** Git's and Locus's own files are not the reader's. */
const isShown = (p: string) => !p.startsWith('/.locus/') && !/\/\.git(ignore|attributes)$/.test(p);
/** What restoring leaves alone: the website takes no changes to these. */
const notRestored = (p: string) => p.startsWith('/.locus/') || /\/\.git/i.test(p);
const treeOf = (rev?: string) => (rev ? treeAt(rev) : working());
const list = async (rev?: string) => [...(await treeOf(rev)).files.keys()].filter(isShown).sort((a, b) => a.localeCompare(b));

async function fileAt(path: string, rev?: string) {
  const e = rev ? await findThen(await treeAt(rev), await working(), path) : find(await working(), path);
  if (!e) throw new Error(rev ? `${path.slice(1)} isn't in that version.` : `${path.slice(1)} isn't in the shared files.`);
  return e;
}
const textIn = async (path: string, rev?: string, later = false) => textAt((await fileAt(path, rev)).sha, later);
const bytes = (text: string) => new TextEncoder().encode(text);
/** Text as it is in the file, a mark at its start included. */
const textNow = async (path: string, reader: string) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readNow(path, reader));

/** The map's files here. It reads and writes in one go, apart from what a note on screen last saw. */
const mapFiles: maps.MapFiles = {
  root: () => 'web',
  list: async () => (await list()).filter((p) => /\.(md|canvas|mapitem)$/i.test(p)),
  exists: async (path) => !!find(await working(), path),
  stamp: async (path) => find(await working(), path)?.sha ?? null,
  read: (path) => textNow(path, 'map'),
  write: (path, text) => change([{ path, bytes: bytes(text) }], 'map'),
  move: async (from, to) => {
    const e = await fileAt(from);
    await change([{ path: from, bytes: null }, { path: to, bytes: null, same: e }]);
  },
  version: async () => undefined,
};

// The map's lookups go to the same free services as the app's. A browser says what it is by itself.
fetchWith((url, init) => fetch(url, { signal: init.signal, credentials: 'omit', referrerPolicy: 'origin' }));
const SERVICES = mapServices();

interface LinkUndo {
  note: string;
  before: string;
  after: string;
}
let lastLinks: LinkUndo[] = [];

/** The lines that differ, as `git diff -U0` gives them. */
function hunksOf(before: string, after: string): Hunk[] {
  const split = (s: string) => {
    const l = s.split(/\r?\n/);
    if (l.at(-1) === '') l.pop();
    return l;
  };
  const a = split(before);
  const b = split(after);
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of [...matchLines(a, b), [a.length, b.length]]) {
    const oldLines = x - i;
    const newLines = y - j;
    // An empty side is placed after the line before it, as git writes it.
    if (oldLines || newLines) out.push({ oldStart: oldLines ? i + 1 : i, oldLines, newStart: newLines ? j + 1 : j, newLines });
    i = x + 1;
    j = y + 1;
  }
  return out;
}

async function diffHunks(path: string, from: string): Promise<Hunk[]> {
  const [was, is] = await Promise.all([fileAt(path, from), fileAt(path)]);
  return was.sha === is.sha ? [] : hunksOf(await textAt(was.sha), await textAt(is.sha));
}

/** What a restore would do, and the files it was worked out from: the ones the person says yes to. */
interface Planned {
  key: string;
  plan: RestorePlan;
  then: Tree;
  now: Tree;
}
let planned: Planned | null = null;

async function planIt(rev: string, paths: string[] | null): Promise<Planned> {
  const [then, now] = await Promise.all([treeAt(rev), working()]);
  const plan = await planFrom(await changesFollowed(then, now), paths, (was, is) => sameNote(then, was, now, is), notRestored);
  // Only renamed since: under the name it has now, nothing is different.
  plan.changed = plan.changed.filter((c) => then.files.get(c.from)!.sha !== now.files.get(c.path)?.sha);
  return { key: JSON.stringify([rev, paths]), plan, then, now };
}

/** The server takes this many files in one version. */
const MOST = 2000;
let lastRestored = '';

async function restoreFiles(rev: string, paths: string[] | null, takeOutExtra: boolean) {
  const key = JSON.stringify([rev, paths]);
  const p = planned?.key === key ? planned : await planIt(rev, paths);
  planned = null;
  const failed: { path: string; why: string }[] = [];
  const fits = (path: string) => {
    const why = badName(path, 400);
    if (why) failed.push({ path, why });
    return !why;
  };
  const removed = takeOutExtra ? p.plan.extra.filter(fits) : [];
  const going = new Set(removed);
  const files = new Map<string, PutBack>();
  for (const path of removed) files.set(path, { path, to: null, from: p.now.files.get(path)! });
  const at: string[] = [];
  for (const w of [...p.plan.changed, ...p.plan.back]) {
    // The same name in other capitals is the same file on most computers.
    const there = find(p.now, w.path);
    const path = there && !going.has(there.path) ? there.path : w.path;
    if (fits(path)) {
      files.set(path, { path, to: p.then.files.get(w.from)!, from: p.now.files.get(path) ?? null });
      at.push(path);
    }
  }
  const result = { written: at.length, removed, failed, at };
  if (!files.size) return result;
  if (files.size > MOST) throw new Error(`This would change ${files.size} files, and the website can do ${MOST} at a time. Restore a few folders at a time.`);
  const v = (await versionsOf()).find((x) => x.sha.startsWith(rev));
  const when = v ? new Date(v.date).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }) : rev.slice(0, 7);
  lastRestored = !paths ? 'the workspace' : files.size === 1 ? [...files.keys()][0].slice(1) : `${files.size} files`;
  return { ...result, ...(await putBack([...files.values()], `Automatic version (restored ${lastRestored} from ${when})`)) };
}

async function save(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function webApi(who: Me): Api {
  return {
    // ---------- The workspace ----------
    openWorkspace: async () => ({ root: `web:${who.id}`, name: who.workspace, managed: true }),
    createWorkspace: notHere,
    listFiles: list,
    readFile: async (path, rev) => (rev ? bytesAt((await fileAt(path, rev)).sha) : readNow(path, 'screen')),
    readText: (path, rev) => textIn(path, rev),
    exists: async (path, rev) => !!(rev ? await findThen(await treeAt(rev), await working(), path) : find(await working(), path)),
    fileStamp: async (path) => find(await working(), path)?.sha ?? null,
    fileToken: async () => '',
    fileChangedSince: async (path, rev) => (await findThen(await treeAt(rev), await working(), path))?.sha !== find(await working(), path)?.sha,
    readExternal: async () => {
      throw new Error("This is outside the shared workspace, on the computer of whoever linked to it, so it can't be opened here.");
    },
    pickExternalFiles: async () => [],
    /** The nearest thing a website has to opening a file in its own program. */
    openExternally: async (path) => save(path.split('/').pop()!, await bytesAt((await fileAt(path)).sha)),
    copyText: (text) => navigator.clipboard.writeText(text),
    showInFolder: async () => undefined,
    leave: async () => undefined,
    setTitleBarColors: async () => undefined,
    getSettings: async () => settings(),
    setSettings: async (patch) => {
      const next = { ...settings(), ...patch };
      localStorage.setItem(SETTINGS, JSON.stringify(next));
      return next;
    },

    // ---------- Versions ----------
    head: async () => (await treeAt()).commit,
    versions: versionsOf,
    uncommitted: async () => (await sinceNamed()).filter((c) => isShown(c.path)),
    /** A version with a name, even when everything in it was sent by itself already. */
    saveVersion: async (message) => ((await sinceNamed()).length ? send(message || 'Saved version') : null),
    ensureVersion: async (path) => {
      const e = find(await working(), path);
      if (!e) return null;
      if (unsent() && find(await treeAt(), path)?.sha !== e.sha) await send();
      const t = await treeAt();
      // Still waiting for a choice: no version has it as it is here.
      return find(t, path)?.sha === e.sha ? t.commit : null;
    },
    changesSince: async (rev) => (await changesFollowed(await treeAt(rev), await working())).filter((c) => isShown(c.path)),
    changesBetween: async (from, to) => (await changesFollowed(await treeAt(from), await treeOf(to))).filter((c) => isShown(c.path)),
    versionChanges: async (sha) => {
      const v = (await versionsOf()).find((x) => x.sha.startsWith(sha));
      const before = v?.parent ? await treeAt(v.parent) : { commit: '', files: new Map() };
      return (await changesFollowed(before, await treeAt(sha))).filter((c) => isShown(c.path));
    },
    diffHunks,
    findMoved: async (path, at) => {
      const [then, now] = await Promise.all([treeAt(at).catch(() => null), working()]);
      const was = then && find(then, path);
      const files = now.files;
      if (was) {
        for (const [p, e] of files) if (e.sha === was.sha && p !== path) return p;
        const moved = (await changesFollowed(then, now)).find((c) => c.from === was.path);
        if (moved) return moved.path;
      }
      const name = path.slice(path.lastIndexOf('/'));
      const same = [...files.keys()].filter((p) => p !== path && p.endsWith(name));
      return same.length === 1 ? same[0] : null;
    },

    // ---------- Notes and the map ----------
    ensureNoteId: async (path) => {
      const text = await textNow(path, 'id');
      const has = readNoteId(path, text);
      if (has) return has;
      const id = newNoteId();
      const next = addNoteId(path, text, id);
      if (next === text) throw new Error(`${path.slice(1)} can't carry an identity`);
      await change([{ path, bytes: bytes(next) }], 'id');
      return id;
    },
    findNoteById: async (id) => {
      for (const path of (await list()).filter(isNote)) if (readNoteId(path, await textIn(path, undefined, true)) === id) return path;
      return null;
    },
    citations: async () => {
      const notes = (await list()).filter(isNote);
      // A note that can't be read now leaves out its own citations, not everyone's.
      const all = (await Promise.all(notes.map((n) => textIn(n, undefined, true).then((md) => citationsOf(n, md), () => [] as Citation[])))).flat();
      const hunks = new Map<string, Promise<Hunk[] | null>>();
      return Promise.all(
        all.map(async (c) => {
          const ref = parseDestination(c.dest);
          if (!ref?.loc.lines || ref.rev || !ref.at || fileKind(c.path) !== 'code') return c;
          const key = `${c.path}@${ref.at}`;
          if (!hunks.has(key)) hunks.set(key, diffHunks(c.path, ref.at).catch(() => null));
          const h = await hunks.get(key);
          if (!h) return c;
          const m = mapLines(h, ref.loc.lines.start, ref.loc.lines.end);
          return { ...c, lines: { start: m.start, end: m.end } };
        }),
      );
    },
    mapItems: async () => {
      // Read ahead together, so the map doesn't wait for one after another.
      const items = (await list()).filter((p) => /\.mapitem$/i.test(p));
      await Promise.all(items.map((p) => textIn(p, undefined, true).catch(() => '')));
      return maps.mapItems({ ...mapFiles, read: (p) => textIn(p) });
    },
    createMapItem: (item) => maps.createMapItem(mapFiles, item),
    updateMapItem: (path, patch, baseNotes) => maps.updateMapItem(mapFiles, path, patch, baseNotes),
    renameMapItem: (path, name, oldName) => maps.renameMapItem(mapFiles, path, name, oldName),
    renameMapLabel: (from, to) => maps.renameMapLabel(mapFiles, from, to),
    mapSearch: (q, near) => searchPlaces(SERVICES, '', q, near),
    mapBorder: (id) => placeBorder(SERVICES, '', id),
    mapRoad: (mode, from, to) => findRoad(SERVICES, '', mode, from, to),

    // ---------- Changing files ----------
    writeText: (path, text) => change([{ path, bytes: bytes(text) }], 'screen'),
    writeNewFile: (path, data) => change([{ path, bytes: data }], undefined, true),
    renameFile: async (from, to) => {
      const t = await working();
      const moving = [...t.files].filter(([p]) => p === from || p.startsWith(from + '/'));
      if (!moving.length) throw new Error(`${from.slice(1)} isn't in the shared files.`);
      const taken = find(t, to) ?? [...t.files.keys()].find((p) => p.toLowerCase().startsWith(to.toLowerCase() + '/'));
      if (taken && from.toLowerCase() !== to.toLowerCase()) throw new Error(`${to.slice(1)} already exists`);
      const moves = [{ from, to }];
      const files: Change[] = [];
      const updatedNotes: string[] = [];
      let links = 0;
      for (const [p, e] of moving) files.push({ path: p, bytes: null }, { path: movedPath(p, moves)!, bytes: null, same: e });
      for (const old of [...t.files.keys()].filter(isNote)) {
        const path = movedPath(old, moves) ?? old;
        const r = followMoves(await textNow(old, 'move'), old, path, moves);
        if (!r.count) continue;
        const at = files.find((f) => f.path === path && f.same);
        if (at) Object.assign(at, { bytes: bytes(r.text), same: undefined });
        else files.push({ path, bytes: bytes(r.text) });
        updatedNotes.push(path);
        links += r.count;
      }
      // Only the capitals change: the old name is taken out as the new one goes in.
      await change(files, 'move');
      return { updatedNotes, links };
    },
    trashFile: async (path) => change([{ path: (await fileAt(path)).path, bytes: null }]),
    updateLinks: async (changes, message) => {
      const undo: LinkUndo[] = [];
      let links = 0;
      for (const note of new Set(changes.map((c) => c.note))) {
        const before = await textNow(note, 'links').catch(() => null);
        if (before === null) continue;
        const r = linksUpdated(note, before, changes.filter((c) => c.note === note));
        if (!r.count) continue;
        undo.push({ note, before, after: r.text });
        links += r.count;
      }
      if (undo.length) {
        await change(undo.map((u) => ({ path: u.note, bytes: bytes(u.after) })), 'links');
        await send(`Automatic version (${message})`).catch(() => null);
        lastLinks = undo;
      }
      return links;
    },
    undoLinkUpdate: async () => {
      const undo = lastLinks;
      lastLinks = [];
      const back: LinkUndo[] = [];
      // A note edited since keeps its edits.
      for (const u of undo) if ((await textNow(u.note, 'links').catch(() => null)) === u.after) back.push(u);
      await change(back.map((u) => ({ path: u.note, bytes: bytes(u.before) })), 'links');
      return { restored: back.length, skipped: undo.length - back.length };
    },
    // One file is restored like several (App.tsx), so the other person's changes are minded there too.
    restoreVersion: notHere,
    undoRestore: notHere,
    planRestore: async (rev, paths) => (planned = await planIt(rev, paths)).plan,
    restoreFiles: who.edit ? restoreFiles : notHere,
    undoRestoreFiles: () => undoPutBack(`Automatic version (undid restoring ${lastRestored})`),

    // ---------- Sharing: the website is the shared copy ----------
    sharingStatus: async () => ({ remote: null, github: null, ahead: 0, behind: 0, conflicts: clashes(), account: null, canSignIn: false }),
    sync: async (): Promise<SyncResult> => {
      await send();
      return { conflicts: clashes(), pulled: 0, pushed: 0 };
    },
    conflictSides: sides,
    resolveConflict: (path, choice) => choose(path, choice, (author) => copyName(path, author)),
    finishSync: async () => {
      await send();
      return { conflicts: clashes(), pulled: 0, pushed: 1 };
    },
    abortSync: async () => undefined,
    githubSignInStart: notHere,
    githubSignInWait: notHere,
    githubSignOut: notHere,
    githubShare: notHere,
    githubInvite: notHere,
    githubPeople: async () => [],
    githubRepos: async () => ({ repos: [], invitations: [] }),
    githubAcceptInvitation: notHere,
    githubClone: notHere,

    // ---------- The desktop app's own ----------
    exportNotePage: notHere,
    exportPhone: notHere,
    planExport: notHere,
    writeExport: notHere,
    exportPackage: notHere,
    importPackage: notHere,
    openDemo: notHere,
    createDemo: notHere,
    appVersion: async () => '',
    updateStatus: async () => ({ state: 'off', current: '' }),
    checkForUpdates: async () => ({ state: 'off', current: '' }),
    installUpdate: notHere,
    claudeStatus: async () => ({ code: { found: false, current: '' }, desktop: { found: false, current: '' } }),
    connectClaude: async () => ({ ok: false, message: 'That needs the Locus app on a computer.' }),
    restartClaudeDesktop: async () => ({ ok: false, message: 'That needs the Locus app on a computer.' }),
    terminalStart: notHere,
    terminalWrite: async () => undefined,
    terminalResize: async () => undefined,
    terminalStop: async () => undefined,
    terminalState: async () => null,
    chatState: notHere,
    chatSend: notHere,
    chatAnswer: async () => undefined,
    chatInterrupt: async () => undefined,
    chatNew: async () => undefined,
  };
}
