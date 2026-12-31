// "Export for someone without Locus": a folder holding the note, the files it cites, and a
// viewer that opens them at the cited place. It runs from a disk or an email attachment with no
// install and no server, so every file travels inside the folder as a script the page loads.
import { promises as fs } from 'node:fs';
import { basename as pathBase, dirname, join } from 'node:path';
import { basename, extname, fileKind, isEmbed, parseDestination, resolvePath, slugify, stem, type Location } from '../core/link';
import { isCanvas } from '../core/canvas';
import { extractLinks } from '../core/mdlinks';
import { renderMarkdown, escapeHtml } from '../core/render';
import { splitNoteId } from '../core/noteid';
import { around, isLabels, isMapItem, mapTarget, targetItems, type MapEntry } from '../core/mapitem';
import type { Citation } from '../shared/api';
import * as git from './git';

/** How much the whole export may come to, and how many notes it may carry. */
export const LIMITS = { bytes: 1.5e9, notes: 400 };

export interface PlanFile {
  /** Workspace path, or an absolute path for a file outside the workspace. */
  path: string;
  /** The version a link cited, when it isn't the latest. */
  rev?: string;
  revLabel?: string;
  outside: boolean;
  size: number;
  /** A picture of something on the map: shown on its card, with no plain copy of its own. */
  picture?: boolean;
  /** Attached to something on the map. */
  attached?: boolean;
  /** Set when the file could not be read: the viewer says so instead of opening it. */
  missing?: boolean;
}

export interface PlanNote {
  path: string;
  title: string;
  markdown: string;
}

export interface ExportPlan {
  main: string;
  notes: PlanNote[];
  files: PlanFile[];
  /** Flowcharts and other files the viewer can't draw, carried as plain copies only. */
  scope: 'linked' | 'workspace';
  /** Everything the folder will hold, in bytes. */
  bytes: number;
  tooBig: boolean;
  /** What the map in the folder holds: what the notes point at. */
  items: MapEntry[];
}

const key = (path: string, rev?: string) => (rev ? `${path}@${rev}` : path);

/** A date a person can read, for the version badge on a tab. */
function revLabel(date: string | undefined, rev: string): string {
  if (!date) return rev.slice(0, 7);
  return new Date(date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export interface PlanContext {
  root: string;
  notePath: string;
  /** The note as it is on screen, which may differ from the file. */
  markdown: string;
  scope: 'linked' | 'workspace';
  maps: MapEntry[];
}

const readWorkspaceFile = async (root: string, path: string, rev?: string): Promise<Uint8Array> =>
  rev ? git.readBlob(root, path, rev) : fs.readFile(join(root, path.slice(1)));

/** Walks the note and the notes it links to, listing everything the folder must carry. */
export async function planExport(ctx: PlanContext): Promise<ExportPlan> {
  const notes: PlanNote[] = [];
  const files = new Map<string, PlanFile>();
  const seenNotes = new Set<string>();
  const queue: { path: string; markdown?: string }[] = [{ path: ctx.notePath, markdown: ctx.markdown }];
  const items = new Set<MapEntry>();
  const linkedLabels = new Set<string>();
  const itemQueue: MapEntry[] = [];
  const dates = new Map<string, string | undefined>();

  const addFile = async (path: string, more: Pick<PlanFile, 'rev' | 'picture' | 'attached'> & { outside?: boolean } = {}) => {
    const { rev, outside = false } = more;
    const had = files.get(key(path, rev));
    if (had) {
      if (!more.picture) had.picture = undefined;
      return;
    }
    let size = 0;
    let missing = false;
    try {
      size = rev ? (await readWorkspaceFile(ctx.root, path, rev)).length : (await fs.stat(outside ? path : join(ctx.root, path.slice(1)))).size;
    } catch {
      missing = true;
    }
    if (rev && !dates.has(rev)) {
      const v = await git.log(ctx.root).catch(() => []);
      for (const one of v) dates.set(one.sha.slice(0, 10), one.date);
    }
    files.set(key(path, rev), { path, ...more, revLabel: rev ? revLabel(dates.get(rev), rev) : undefined, outside, size, missing });
  };

  /** Everything the links of a note, or of a map item's own notes, need in the folder. */
  const follow = async (body: string, from: string) => {
    for (const link of extractLinks(body)) {
      const ref = parseDestination(link.dest);
      if (!ref || ref.pathKind === 'web' || !ref.path) continue;
      const onMap = mapTarget(ref, from);
      if (onMap) {
        if (isLabels(onMap)) onMap.labels.forEach((l) => linkedLabels.add(l));
        itemQueue.push(...targetItems(ctx.maps, onMap));
        continue;
      }
      const outside = ref.pathKind === 'external';
      const path = outside ? ref.path : resolvePath(ref, from);
      // Another note is read as it is now, and brings its own links with it.
      if (!outside && !ref.rev && fileKind(path) === 'markdown') {
        if (!seenNotes.has(path)) queue.push({ path });
        continue;
      }
      // A picture shown in the note is already inside the page. A view of a page, slide or cells
      // goes out as a link to the file, so the file goes with it.
      if (link.image && !isEmbed(ref, true)) continue;
      await addFile(path, { rev: ref.rev, outside });
    }
  };

  while ((queue.length && notes.length < LIMITS.notes) || itemQueue.length) {
    const next = notes.length < LIMITS.notes ? queue.shift() : undefined;
    if (!next) {
      const e = itemQueue.shift();
      if (!e || items.has(e)) continue;
      items.add(e);
      for (const p of e.item.pictures) await addFile(p, { picture: true });
      for (const p of e.item.files) {
        if (fileKind(p) !== 'markdown') await addFile(p, { attached: true });
        else if (!seenNotes.has(p)) queue.push({ path: p });
      }
      // A route is drawn through its stops, so they come along.
      for (const s of e.item.stops ?? []) if (s.item) itemQueue.push(...ctx.maps.filter((x) => x.id === s.item));
      await follow(e.item.notes, e.path);
      continue;
    }
    if (seenNotes.has(next.path)) continue;
    seenNotes.add(next.path);
    let md = next.markdown;
    if (md === undefined) {
      md = await fs.readFile(join(ctx.root, next.path.slice(1)), 'utf8').catch(() => undefined);
      if (md === undefined) continue;
    }
    const body = splitNoteId(md).body;
    notes.push({ path: next.path, title: stem(next.path), markdown: body });
    await follow(body, next.path);
  }

  // Labels no note here links to mean nothing to the reader, and would name those notes to them.
  const forReader = (e: MapEntry): MapEntry => ({ ...e, item: { ...e.item, labels: e.item.labels.filter((l) => linkedLabels.has(l)) } });

  // Map pictures are only carried once, for the viewer; the rest has a plain copy too.
  let bytes = [...files.values()].reduce((n, f) => n + f.size * (ctx.scope === 'linked' && !f.picture ? 2 : 1), 0);
  if (ctx.scope === 'workspace') {
    for (const p of await git.listWorking(ctx.root).catch(() => [])) {
      if (p.startsWith('/.locus/')) continue;
      bytes += await fs.stat(join(ctx.root, p.slice(1))).then((s) => s.size, () => 0);
    }
  }
  return { main: ctx.notePath, notes, files: [...files.values()], scope: ctx.scope, bytes, tooBig: bytes > LIMITS.bytes, items: ctx.maps.filter((e) => items.has(e)).map(forReader) };
}

/** The note as the viewer shows it: links carry what they point at, pictures travel inside. */
function noteHtml(note: PlanNote, plan: ExportPlan, images: Map<string, string>, embeds: Record<string, string> = {}, headings = ''): string {
  const has = new Set(plan.files.filter((f) => !f.missing).map((f) => key(f.path, f.rev)));
  const noteSet = new Set(plan.notes.map((n) => n.path));
  return renderMarkdown(note.markdown, {
    headingId: (t) => headings + slugify(t),
    img: (dest) => images.get(dest) ?? null,
    embed: (dest) => (Object.prototype.hasOwnProperty.call(embeds, dest) ? embeds[dest] : null),
    href: (dest) => {
      const ref = parseDestination(dest);
      if (!ref) return null;
      if (ref.pathKind === 'web') return dest;
      if (!ref.path) return ref.loc.heading ? `#${headings}${ref.loc.heading}` : null;
      const map = mapTarget(ref, note.path);
      // Something no longer on the map is just its words.
      return map && !targetItems(plan.items, map).length ? null : '#';
    },
    linkAttrs: (dest) => {
      const ref = parseDestination(dest);
      if (!ref || ref.pathKind === 'web' || !ref.path) return '';
      const map = mapTarget(ref, note.path);
      if (map) return `data-map="${escapeHtml(JSON.stringify(map))}" data-dest="${escapeHtml(dest)}" title="${isLabels(map) ? 'Show these on the map' : 'Show it on the map'}"`;
      const path = ref.pathKind === 'external' ? ref.path : resolvePath(ref, note.path);
      const isNote = !ref.rev && noteSet.has(path);
      const loc: Location = ref.loc;
      const attrs = [`data-path="${escapeHtml(path)}"`, `data-loc="${escapeHtml(JSON.stringify(loc))}"`];
      if (ref.rev) attrs.push(`data-rev="${escapeHtml(ref.rev)}"`);
      if (!isNote && !has.has(key(path, ref.rev))) attrs.push('data-missing="1"');
      return attrs.join(' ');
    },
  });
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
};

/** Pictures shown in a note, as data URIs. */
async function imagesOf(note: PlanNote, root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const link of extractLinks(note.markdown)) {
    if (!link.image || out.has(link.dest)) continue;
    const ref = parseDestination(link.dest);
    if (!ref) continue;
    if (ref.pathKind === 'web') {
      out.set(link.dest, link.dest);
      continue;
    }
    const path = ref.pathKind === 'external' ? ref.path : resolvePath(ref, note.path);
    const type = MIME[extname(path)];
    if (!type) continue;
    try {
      const bytes = ref.pathKind === 'external' ? await fs.readFile(path) : await readWorkspaceFile(root, path, ref.rev);
      out.set(link.dest, `data:${type};base64,${Buffer.from(bytes).toString('base64')}`);
    } catch {
      /* left out */
    }
  }
  return out;
}

/** Every link to the map in the notes carried, so a card can say where its item is cited. */
function mapCitations(plan: ExportPlan): Citation[] {
  const sources = [...plan.notes, ...plan.items.map((e) => ({ path: e.path, markdown: e.item.notes }))];
  return sources.flatMap(({ path, markdown }) => {
    const lines = markdown.split(/\r?\n/);
    return extractLinks(markdown).flatMap((l) => {
      const ref = parseDestination(l.dest);
      if (!ref || !mapTarget(ref, path)) return [];
      return [{ note: path, line: l.line, label: l.label, path: resolvePath(ref, path), dest: l.dest, ...around(path, lines, l.line) }];
    });
  });
}

const VIEWER_DIR = 'Locus viewer';

/** A name the recipient will understand, including the version when a link cited an old one. */
function copyName(f: PlanFile): string {
  const name = basename(f.path);
  if (!f.rev) return name;
  const ext = extname(name);
  return `${stem(name)} (version ${f.revLabel ?? f.rev.slice(0, 7)})${ext ? '.' + ext : ''}`;
}

export interface ExportResult {
  folder: string;
  files: number;
  notes: number;
  failed: string[];
}

/**
 * Writes the folder. `viewerJs` is the viewer bundle that ships inside Locus; `dest` is a folder
 * that does not exist yet. `embeds` holds, for each note, the views the app drew (a highlighted
 * area of a PDF page, a slide, cells), by link destination.
 */
export async function writeExport(
  ctx: PlanContext,
  plan: ExportPlan,
  dest: string,
  viewerJs: string,
  workspaceName: string,
  embeds: Record<string, Record<string, string>> = {},
): Promise<ExportResult> {
  const viewerDir = join(dest, VIEWER_DIR);
  await fs.mkdir(viewerDir, { recursive: true });
  const failed: string[] = [];

  // 1. Every file the note cites, as a script the page can load from a disk.
  const parts: string[] = [];
  let n = 0;
  for (const f of plan.files) {
    if (f.missing) continue;
    let bytes: Uint8Array;
    try {
      bytes = f.outside ? await fs.readFile(f.path) : await readWorkspaceFile(ctx.root, f.path, f.rev);
    } catch {
      failed.push(f.path);
      f.missing = true;
      continue;
    }
    const name = `data-${++n}.js`;
    const line = `window.LOCUS_FILES=window.LOCUS_FILES||{};window.LOCUS_FILES[${JSON.stringify(key(f.path, f.rev))}]="${Buffer.from(bytes).toString('base64')}";\n`;
    await fs.writeFile(join(viewerDir, name), line, 'utf8');
    parts.push(name);
  }

  // 2. The notes, rendered as the viewer shows them.
  const notes: Record<string, { path: string; title: string; html: string }> = {};
  for (const note of plan.notes) {
    notes[note.path] = { path: note.path, title: note.title, html: noteHtml(note, plan, await imagesOf(note, ctx.root), embeds[note.path]) };
  }
  const itemNotes: Record<string, string> = {};
  for (const [i, { path, item }] of plan.items.entries()) {
    if (!item.notes.trim()) continue;
    const note = { path, title: item.name, markdown: item.notes };
    itemNotes[path] = noteHtml(note, plan, await imagesOf(note, ctx.root), {}, `item-${i + 1}-`);
  }
  const data = {
    workspace: workspaceName,
    main: plan.main,
    exported: new Date().toISOString(),
    notes,
    map: plan.items.length ? { entries: plan.items, citations: mapCitations(plan), notes: itemNotes } : undefined,
    files: Object.fromEntries(plan.files.map((f) => [key(f.path, f.rev), { path: f.path, rev: f.rev, revLabel: f.revLabel, copy: f.missing ? undefined : copyName(f) }])),
  };
  await fs.writeFile(join(viewerDir, 'export.js'), `window.LOCUS_EXPORT=${JSON.stringify(data)};\n`, 'utf8');
  await fs.writeFile(join(viewerDir, 'viewer.js'), viewerJs, 'utf8');

  // 3. The page to double-click.
  const title = stem(plan.main);
  const scripts = ['export.js', ...parts, 'viewer.js'].map((f) => `<script src="${VIEWER_DIR.replace(/ /g, '%20')}/${f}"></script>`).join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body>
<div id="root"></div>
${scripts}
</body>
</html>
`;
  await fs.writeFile(join(dest, `START HERE - ${title.replace(/[<>:"/\\|?*]/g, '')}.html`), html, 'utf8');

  // 4. Plain copies, in the formats the files are in.
  let copied = 0;
  if (plan.scope === 'workspace') {
    const folder = join(dest, workspaceName.replace(/[<>:"/\\|?*]/g, '') || 'Workspace');
    for (const p of await git.listWorking(ctx.root).catch(() => [])) {
      if (p.startsWith('/.locus/') || /\.(md|canvas|mapitem)$/i.test(p)) continue;
      const to = join(folder, p.slice(1));
      await fs.mkdir(dirname(to), { recursive: true });
      await fs.copyFile(join(ctx.root, p.slice(1)), to).then(() => copied++, () => failed.push(p));
    }
    const outside = plan.files.filter((f) => f.outside && !f.missing);
    for (const f of outside) {
      const to = join(dest, 'Outside the workspace', pathBase(f.path));
      await fs.mkdir(dirname(to), { recursive: true });
      await fs.copyFile(f.path, to).then(() => copied++, () => failed.push(f.path));
    }
    // Older versions a link cites are not in the folder above.
    for (const f of plan.files.filter((x) => x.rev && !x.missing && !x.outside)) {
      const to = join(folder, dirname(f.path).slice(1), copyName(f));
      await fs.mkdir(dirname(to), { recursive: true });
      await fs.writeFile(to, await readWorkspaceFile(ctx.root, f.path, f.rev)).then(() => copied++, () => failed.push(f.path));
    }
  } else {
    const folder = join(dest, 'Original files');
    await fs.mkdir(folder, { recursive: true });
    for (const f of plan.files) {
      if (f.missing || f.picture || isCanvas(f.path) || isMapItem(f.path)) continue;
      const to = join(folder, copyName(f));
      try {
        await fs.writeFile(to, f.outside ? await fs.readFile(f.path) : await readWorkspaceFile(ctx.root, f.path, f.rev));
        copied++;
      } catch {
        failed.push(f.path);
      }
    }
  }
  return { folder: dest, files: copied, notes: plan.notes.length, failed };
}
