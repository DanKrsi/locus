// Loads file bytes (working copy, a past version, or an external file) with a small cache,
// so viewers and hover-card previews share one read.
import { api } from './api';
import { hasBom, readText } from '../core/text';

export interface FileSource {
  path: string;
  external?: boolean;
  rev?: string;
}

export const sourceKey = (s: FileSource) => `${s.external ? 'ext:' : ''}${s.path}@${s.rev ?? 'latest'}`;

const cache = new Map<string, Promise<Uint8Array>>();
const MAX_ENTRIES = 24;
/** Each working-copy file's size and time written when it was read. */
const stamps = new Map<string, string>();
/** Working-copy reads to look at again before they are used (something changed on disk). */
const stale = new Set<string>();

export type LoadProgress = { key: string; done: number; total: number };
const progressListeners = new Set<(p: LoadProgress) => void>();
/** Hears how far large files being read have got (keyed by sourceKey). Returns a function that stops. */
export function onLoadProgress(fn: (p: LoadProgress) => void): () => void {
  progressListeners.add(fn);
  return () => progressListeners.delete(fn);
}
/** The last progress heard for each file still being read, for a loading screen that appears late. */
const lastProgress = new Map<string, LoadProgress>();
export const loadProgress = (key: string) => lastProgress.get(key);

/** Files this large say how far they have got while they are read. */
const REPORT_FROM = 4 * 1024 * 1024;
let token: Promise<string> | null = null;

/**
 * The file as it is now, streamed from the main process (locus-file: URLs), so a large one reports
 * its progress as it arrives: read from disk (or downloaded by OneDrive) and handed to the window.
 */
async function streamBytes(src: FileSource): Promise<Uint8Array> {
  token ??= api.fileToken();
  const t = await token.catch((e) => {
    token = null;
    throw e;
  });
  const res = await fetch(`locus-file://file/?${new URLSearchParams({ p: src.path, ext: src.external ? '1' : '0', t })}`);
  if (!res.ok) throw new Error(await res.text());
  const key = sourceKey(src);
  const stamp = res.headers.get('x-stamp');
  if (stamp) stamps.set(key, stamp);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || total < REPORT_FROM) return new Uint8Array(await res.arrayBuffer());
  const tell = (done: number) => {
    const p = { key, done, total };
    lastProgress.set(key, p);
    for (const fn of progressListeners) fn(p);
  };
  let out = new Uint8Array(total);
  let done = 0;
  let told = 0;
  tell(0);
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      if (done + value.length > out.length) {
        // The file grew while it was read: make room.
        const bigger = new Uint8Array(Math.max(out.length * 2, done + value.length));
        bigger.set(out.subarray(0, done));
        out = bigger;
      }
      out.set(value, done);
      done += value.length;
      if (performance.now() - told > 80) {
        tell(Math.min(done, total));
        told = performance.now();
      }
    }
    tell(total);
  } finally {
    lastProgress.delete(key);
  }
  return done === out.length ? out : out.slice(0, done);
}

export function loadBytes(src: FileSource): Promise<Uint8Array> {
  const key = sourceKey(src);
  const p = cache.get(key);
  if (p && stale.has(key)) {
    // Something changed on disk, maybe not this file: look before reading it again. A file that is
    // the same keeps the very bytes it had, so its viewer stays as it is (a PDF isn't reopened).
    stale.delete(key);
    const was = stamps.get(key);
    if (!was) return read(src, key);
    const checked = api.fileStamp(src.path, !!src.external).then(
      (now) => (now === was ? p : read(src, key)),
      () => read(src, key),
    );
    cache.set(key, checked);
    return checked;
  }
  return p ?? read(src, key);
}

function read(src: FileSource, key: string): Promise<Uint8Array> {
  stale.delete(key);
  stamps.delete(key);
  const p = src.rev ? api.readFile(src.path, src.rev) : streamBytes(src);
  cache.set(key, p);
  p.catch(() => cache.get(key) === p && cache.delete(key));
  while (cache.size > MAX_ENTRIES) {
    const old = cache.keys().next().value!;
    cache.delete(old);
    stamps.delete(old);
    stale.delete(old);
  }
  return p;
}

const forgetting = new Set<() => void>();

/** Called whenever working-copy reads are forgotten: whatever was drawn from them should look again. */
export function onInvalidate(fn: () => void) {
  forgetting.add(fn);
}

/** Forget cached working-copy reads (after files change on disk). Past versions never change. */
export function invalidateLatest() {
  for (const key of [...cache.keys()]) if (key.endsWith('@latest')) stale.add(key);
  for (const fn of forgetting) fn();
}

export function decodeText(bytes: Uint8Array): { text: string; bom: boolean; eol: string } {
  const bom = hasBom(bytes);
  const raw = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bom ? bytes.subarray(3) : bytes);
  return { ...readText(raw), bom };
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};

export function mimeFor(ext: string): string {
  return MIME[ext] ?? 'application/octet-stream';
}
