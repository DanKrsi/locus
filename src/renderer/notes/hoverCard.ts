// Hover card for references: preview on the left, details and actions on the right (UI spec §4.1).
import type { EditorView } from '@codemirror/view';
import {
  basename,
  colLetters,
  dirname,
  embedKind,
  fileKind,
  formatReference,
  formatSheetRef,
  formatTime,
  isEmbed,
  isLegacyOffice,
  parseA1Range,
  resolvePath,
  type Location,
  type Reference,
} from '../../core/link';
import { readSlides } from '../../core/slides';
import { readWord } from '../../core/word';
import type { Terminology } from '../../shared/api';
import { decodeText, loadBytes, type FileSource } from '../files';
import { iconSvg, kindIcon } from '../icons';
import { longDate } from '../terms';
import { byTime, isLabels, mapTarget, routeText, targetItems, targetName, whenText, type MapTarget } from '../../core/mapitem';
import { mapState } from '../maps/store';
import { renderThumb } from '../viewers/pdf';
import { cellKey, loadWorkbook, resolveSheetRef } from '../viewers/sheetModel';
import { removeLink, renameLink, replaceLink, revealLink, type LinkInfo, type RefStatus } from './editor';

export interface HoverContext {
  notePath: string;
  terminology: Terminology;
  status: RefStatus;
  versionDate(sha: string): string | undefined;
  follow(info: LinkInfo): void;
  /** Compares the latest file with the version a reference is pinned to or was cited from. */
  compare(info: LinkInfo): void;
  /** Moves a live link to the latest version (asking when what it cites changed). */
  update?(info: LinkInfo): void;
  /** Draws a new box for a link to an area of a PDF page. */
  redraw?(info: LinkInfo): void;
  /** Opens something on the map in the editor for map items. */
  editItem?(id: string): void;
  /** Opens the citation editor for this link. */
  edit?(info: LinkInfo, view: EditorView): void;
  /** The check still running behind an unknown status: the card is drawn again when it lands. */
  whenKnown?: Promise<RefStatus>;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function describeLocation(info: LinkInfo): string {
  const { loc } = info.ref;
  if (loc.page !== undefined) return loc.viewrect ? `Area on page ${loc.page}` : `Page ${loc.page}`;
  if (loc.slide !== undefined) return loc.viewrect ? `Area on slide ${loc.slide}` : `Slide ${loc.slide}`;
  if (loc.para) return loc.para.end !== loc.para.start ? `Paragraphs ${loc.para.start}–${loc.para.end}` : `Paragraph ${loc.para.start}`;
  if (loc.lines) return loc.lines.end !== loc.lines.start ? `Lines ${loc.lines.start}–${loc.lines.end}` : `Line ${loc.lines.start}`;
  if (loc.sheet) return loc.sheet.sheet ? `Cells ${loc.sheet.range} on ${loc.sheet.sheet}` : `Range ${formatSheetRef(loc.sheet)}`;
  if (loc.heading) return `Section: ${loc.heading}`;
  if (loc.time !== undefined) return `At ${formatTime(loc.time)}`;
  return 'Whole file';
}

export function sourceOf(info: LinkInfo, notePath: string): FileSource {
  const external = info.ref.pathKind === 'external';
  return { path: external ? info.ref.path : resolvePath(info.ref, notePath), external, rev: info.ref.rev };
}

export async function buildPreview(loc: Location, src: FileSource): Promise<HTMLElement | null> {
  const kind = fileKind(src.path);
  const data = await loadBytes(src);
  if (kind === 'pdf') return renderThumb(data, loc.page ?? 1, 150, loc.viewrect);
  if (kind === 'code' || kind === 'markdown') {
    const lines = decodeText(data).text.split(/\r?\n/);
    const start = loc.lines?.start ?? 1;
    const end = Math.min(loc.lines?.end ?? start + 6, start + 7, lines.length);
    const pre = el('pre');
    for (let l = start; l <= end; l++) {
      pre.append(el('span', 'ln', String(l)), (lines[l - 1] ?? '') + '\n');
    }
    return pre;
  }
  if (kind === 'sheet' && loc.sheet) {
    const wb = await loadWorkbook(data, basename(src.path));
    const hit = resolveSheetRef(wb, loc.sheet);
    if (!hit) return null;
    const sheet = wb.sheets[hit.sheet];
    const table = el('table');
    const head = el('tr');
    head.append(el('th'));
    const right = Math.min(hit.box.right, hit.box.left + 3, sheet.cols);
    const bottom = Math.min(hit.box.bottom, hit.box.top + 5, sheet.rows);
    for (let c = hit.box.left; c <= right; c++) head.append(el('th', undefined, colLetters(c)));
    table.append(head);
    for (let r = hit.box.top; r <= bottom; r++) {
      const tr = el('tr');
      tr.append(el('th', undefined, String(r)));
      for (let c = hit.box.left; c <= right; c++) {
        const cell = sheet.cells.get(cellKey(r, c));
        const td = el('td', undefined, cell?.text ?? '');
        if (cell?.num) td.style.textAlign = 'right';
        tr.append(td);
      }
      table.append(tr);
    }
    return table;
  }
  if (kind === 'doc' && loc.para && !isLegacyOffice(src.path)) {
    // The cited paragraphs' words: enough to tell it is the right place.
    const { paragraphs } = await readWord(data);
    const box = el('div', 'word-preview');
    const end = Math.min(loc.para.end, loc.para.start + 5, paragraphs.length);
    for (let n = loc.para.start; n <= end; n++) {
      const p = paragraphs[n - 1];
      if (!p.text.trim()) continue;
      const line = el('p', p.heading ? 'heading' : undefined, p.text.length > 280 ? p.text.slice(0, 280).replace(/\s+\S*$/, '') + '…' : p.text);
      box.append(line);
    }
    if (!box.childElementCount) return null;
    if (end < loc.para.end) box.append(el('p', 'more', `and ${loc.para.end - end} more paragraph${loc.para.end - end === 1 ? '' : 's'}`));
    return box;
  }
  if (kind === 'slides' && loc.slide && !isLegacyOffice(src.path)) {
    const text = (await readSlides(data))[loc.slide - 1];
    if (!text?.trim()) return null;
    const box = el('div', 'word-preview');
    for (const line of text.split('\n').slice(0, 6)) box.append(el('p', undefined, line));
    return box;
  }
  if (kind === 'image') {
    const img = el('img');
    img.src = URL.createObjectURL(new Blob([data as BlobPart]));
    img.style.width = '100%';
    return img;
  }
  return null;
}

/**
 * The card for a reference. A link whose check is still running is drawn as what is known so
 * far and drawn again when the answer lands, so a card opened a moment after the file changed
 * does not sit there saying all is well.
 */
export function renderHoverCard(info: LinkInfo, view: EditorView, ctx: HoverContext): HTMLElement {
  const card = el('div', 'hover-card');
  fillCard(card, info, view, ctx);
  if (ctx.status.state === 'unknown' && ctx.whenKnown) {
    void ctx.whenKnown
      .then((status) => {
        if (status.state === 'unknown' || !card.isConnected) return;
        card.replaceChildren();
        fillCard(card, info, view, { ...ctx, status });
      })
      .catch(() => undefined);
  }
  return card;
}

/** The card of a link to the map: the item, or what carries the labels. */
function fillMapCard(card: HTMLElement, target: MapTarget, info: LinkInfo, view: EditorView, ctx: HoverContext): void {
  const { entries } = mapState();
  const items = targetItems(entries, target);
  const one = isLabels(target) ? undefined : items[0];
  if (one?.item.pictures[0]) {
    const preview = el('div', 'preview');
    card.append(preview);
    buildPreview({}, { path: one.item.pictures[0] })
      .then((node) => (node ? preview.replaceChildren(node) : preview.remove()))
      .catch(() => preview.remove());
  }
  const infoEl = el('div', 'info');
  const fname = el('div', 'fname');
  fname.innerHTML = iconSvg(isLabels(target) ? 'tag' : one?.item.type === 'area' ? 'area' : one?.item.type === 'route' ? 'route' : 'pin');
  fname.append(targetName(entries, target));
  infoEl.append(fname);
  if (one) {
    const type = { place: 'Place', area: 'Area', route: 'Route' }[one.item.type];
    infoEl.append(el('div', 'folder', [type, routeText(one.item), whenText(one.item)].filter(Boolean).join(' · ')));
    if (one.item.labels.length) infoEl.append(el('div', undefined, one.item.labels.join(', ')));
  } else if (isLabels(target) && items.length) {
    infoEl.append(el('div', 'folder', `${items.length} thing${items.length === 1 ? '' : 's'} on the map with ${target.labels.length > 1 ? (target.mode === 'all' ? 'all these labels' : 'any of these labels') : 'this label'}`));
    infoEl.append(el('div', undefined, [...items].sort(byTime).slice(0, 8).map((e) => e.item.name).join(', ') + (items.length > 8 ? ` and ${items.length - 8} more` : '')));
  }
  if (ctx.status.state === 'broken') {
    const b = el('div', undefined, ctx.status.reason);
    b.style.color = 'var(--danger)';
    infoEl.append(b);
  }
  const actions = el('div', 'actions');
  const button = (label: string, cls: string, fn: () => void) => {
    const b = el('button', cls, label);
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', fn);
    actions.append(b);
  };
  button('Show on map', 'primary', () => ctx.follow(info));
  if (one && ctx.editItem) button(`Edit ${one.item.type}`, 'outline', () => ctx.editItem!(one.id));
  if (!view.state.readOnly) {
    button('Rename', 'outline', () => renameLink(view, info));
    button('Edit target', 'outline', () => revealLink(view, info));
    button('Remove link', 'danger-text', () => removeLink(view, info));
  }
  infoEl.append(actions);
  card.append(infoEl);
}

function fillCard(card: HTMLElement, info: LinkInfo, view: EditorView, ctx: HoverContext): void {
  const map = mapTarget(info.ref, ctx.notePath);
  if (map) return fillMapCard(card, map, info, view, ctx);
  const src = sourceOf(info, ctx.notePath);
  const preview = el('div', 'preview');
  const kind = fileKind(src.path);
  if (kind === 'pdf' || kind === 'code' || kind === 'markdown' || kind === 'sheet' || kind === 'image') {
    card.append(preview);
    buildPreview(info.ref.loc, src)
      .then((node) => (node ? preview.replaceChildren(node) : preview.remove()))
      .catch(() => preview.remove());
  }

  const infoEl = el('div', 'info');
  const fname = el('div', 'fname');
  fname.innerHTML = iconSvg(kindIcon(kind));
  fname.append(basename(src.path));
  infoEl.append(fname);
  const folder = src.external ? src.path.replace(/[\\/][^\\/]*$/, '') : dirname(src.path);
  infoEl.append(el('div', 'folder', src.external ? `External · ${folder}` : folder === '/' ? 'Workspace root' : folder.slice(1)));
  infoEl.append(el('div', undefined, describeLocation(info)));

  const { rev, at } = info.ref;
  const when = (sha: string) => {
    const date = ctx.versionDate(sha);
    return ctx.terminology === 'git' || !date ? sha.slice(0, 7) : longDate(date);
  };
  if (src.external) {
    infoEl.append(el('div', 'link-kind', 'Outside the workspace · no version history'));
  } else if (rev) {
    infoEl.append(el('div', 'link-kind', `Pinned · always shows the version from ${when(rev)}`));
  } else if (at) {
    infoEl.append(el('div', 'link-kind', `Live · cited from the version of ${when(at)} · follows the file when you save a version`));
  }
  if (ctx.status.changed) infoEl.append(el('div', 'link-changed', `${ctx.status.reason ?? 'Changed since it was cited'}.`));
  if (ctx.status.state === 'broken' && !ctx.status.changed) {
    const b = el('div');
    b.style.color = 'var(--danger)';
    b.textContent = ctx.status.reason ?? 'This link is broken';
    infoEl.append(b);
  }
  if (info.title) infoEl.append(el('div', 'quote', `“${info.title}”`));

  const actions = el('div', 'actions');
  const button = (label: string, cls: string, fn: () => void) => {
    const b = el('button', cls, label);
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', fn);
    actions.append(b);
  };
  // Turns the link into the other kind, keeping its label, location and quote.
  // An embedded view stays one (and a picture a picture).
  const relink = (ref: Reference) => replaceLink(view, info, formatReference(info.label, ref, info.title, info.image));
  const embedded = isEmbed(info.ref, info.image);
  // A link to a page, slide or cells can be shown in the note instead (a table needs its cells).
  const canEmbed = info.image || (embedKind(src.path) === 'table' && !info.ref.loc.sheet) ? null : embedKind(src.path);
  button('Open', 'primary', () => ctx.follow(info));
  // A note viewed read-only offers what doesn't change it.
  const editable = !view.state.readOnly;
  if (rev) {
    button('Compare with latest', 'outline', () => ctx.compare(info));
    if (editable) button('Make live', 'outline', () => relink({ ...info.ref, at: rev, rev: undefined }));
  } else if (at) {
    if (ctx.status.changed && editable && ctx.update) button('Update link to latest', 'outline', () => ctx.update!(info));
    if (ctx.status.changed) button('Compare with cited version', 'outline', () => ctx.compare(info));
    if (editable) button(ctx.status.changed ? 'Pin to cited version' : 'Pin to this version', 'outline', () => relink({ ...info.ref, rev: at, at: undefined }));
  }
  if (editable && ctx.redraw && kind === 'pdf' && info.ref.loc.viewrect && !rev) button('Redraw area', 'outline', () => ctx.redraw!(info));
  if (editable && embedded) button('Show as link', 'outline', () => replaceLink(view, info, formatReference(info.label, info.ref, info.title)));
  else if (editable && canEmbed)
    button(canEmbed === 'table' ? 'Show as table' : 'Show as picture', 'outline', () => replaceLink(view, info, formatReference(info.label, info.ref, info.title, true)));
  if (editable) {
    button('Rename', 'outline', () => renameLink(view, info));
    if (ctx.edit) button('Edit', 'outline', () => ctx.edit!(info, view));
    else button('Edit target', 'outline', () => revealLink(view, info));
    // A view goes whole; a link leaves its words behind.
    if (embedded) button('Remove', 'danger-text', () => replaceLink(view, info, ''));
    else button('Remove link', 'danger-text', () => removeLink(view, info));
  }
  infoEl.append(actions);
  card.append(infoEl);
}

export { parseA1Range };
