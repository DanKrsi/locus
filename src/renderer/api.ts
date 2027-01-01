import type { Api } from '../shared/api';

declare global {
  interface Window {
    api: Api;
    /** Set when Locus runs as a website (src/web), before the app loads. */
    locusWeb?: {
      /** The workspace can be looked at but not changed. */
      readOnly: boolean;
      /** Who is signed in. */
      name: string;
      /** A workspace file as it is now, streamed. */
      file(path: string): Promise<Response>;
      /** Sends what is waiting, then signs out; says why when something can't be sent. */
      signOut(): Promise<void>;
      /** How far this browser's changes have got. Returns how to stop listening. */
      onSaveState(cb: (s: SaveState) => void): () => void;
      /** Files someone else changed too, in a way that needs a choice. */
      onClash(cb: (paths: string[]) => void): void;
    };
  }
}

export const api: Api = window.api;

export type SaveState = { state: 'saved' | 'waiting' | 'saving' } | { state: 'stuck'; why: string } | { state: 'clash'; files: number };

/** Running in a browser: there is no folder, no other program and no update to offer. */
export const ON_WEB = !!window.locusWeb;
/** Nothing in the workspace can be changed from here, so nothing offers to. */
export const READ_ONLY = !!window.locusWeb?.readOnly;
/** The key held for a shortcut: on a Mac, ⌘ as well. */
export const held = (e: KeyboardEvent) => e.ctrlKey || (ON_WEB && e.metaKey);
/** Who changes a file that is open here. */
export const OUTSIDE = ON_WEB ? 'by someone else' : 'outside Locus';
/** Where something deleted is afterwards. */
export const DELETED = ON_WEB
  ? { goes: (what: string) => `${what} deleted for everyone. Older versions still have it: the Workspace window can bring it back.`, done: (name: string) => `${name} was deleted` }
  : { goes: (what: string) => `${what} to the Recycle Bin.`, done: (name: string) => `${name} is in the Recycle Bin` };

/** Short version id as written into links. */
export const shortSha = (sha: string) => sha.slice(0, 10);
