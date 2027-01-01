// Rewrites reference paths when files or notes move, so links keep working (link-format §6).
import { formatDestination, parseDestination, resolvePath } from './link.ts';
import { extractLinks } from './mdlinks.ts';
import { isCanvas, rewriteCanvas } from './canvas.ts';
import { isLabels, isMapItem, mapTarget, rewriteItem } from './mapitem.ts';

export interface PathChange {
  /** Root-relative path of a file or folder before the move. */
  from: string;
  to: string;
}

/** Applies file/folder moves to a root-relative path. */
export function movedPath(path: string, changes: PathChange[]): string | null {
  for (const c of changes) {
    if (path === c.from) return c.to;
    if (path.startsWith(c.from + '/')) return c.to + path.slice(c.from.length);
  }
  return null;
}

/**
 * Updates the links in a note after moves. `notePath` is where the note was; `newNotePath`
 * is where it is now (the same when only targets moved). Live links follow their target;
 * pinned (rev=) links keep their path, because it names the file as it was in that version.
 * Relative links in a moved note become root-relative so they keep pointing at the same file.
 */
export function rewriteLinks(md: string, notePath: string, newNotePath: string, changes: PathChange[]): { text: string; count: number } {
  const noteMoved = notePath !== newNotePath;
  let out = '';
  let last = 0;
  let count = 0;
  for (const link of extractLinks(md)) {
    const ref = parseDestination(link.dest);
    if (!ref || ref.pathKind === 'web' || ref.pathKind === 'external' || !ref.path) continue;
    // A link to labels names no file.
    if (isLabels(mapTarget(ref, notePath))) continue;
    const resolved = resolvePath(ref, notePath);
    const target = ref.rev ? null : movedPath(resolved, changes);
    if (!target && !(noteMoved && ref.pathKind === 'relative')) continue;
    const dest = formatDestination({ ...ref, path: target ?? resolved, pathKind: 'root' });
    out += md.slice(last, link.destFrom) + dest;
    last = link.destTo;
    count++;
  }
  return { text: out + md.slice(last), count };
}

/** A note, flowchart or map item as it reads once files have moved (it may be one of them). */
export function followMoves(text: string, oldNote: string, newNote: string, changes: PathChange[]): { text: string; count: number } {
  const md = (t: string) => rewriteLinks(t, oldNote, newNote, changes);
  const r = isCanvas(newNote) ? rewriteCanvas(text, md) : isMapItem(newNote) ? rewriteItem(text, md, (p) => movedPath(p, changes)) : md(text);
  return r ?? { text, count: 0 };
}
