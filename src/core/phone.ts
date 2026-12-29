// "Export for your phone": one web page holding an itinerary and a card for everything it cites
// on the map, with notes, small pictures and a Google Maps link each. Everything except Google
// Maps is inside the page, so it reads without a connection.
import { parseDestination, resolvePath, slugify, basename } from './link.ts';
import { extractLinks } from './mdlinks.ts';
import {
  byTime, googleMapsUrl, isLabels, kmText, labelsName, mapTarget, minutesText, routeText, stopName, targetItems, whenText,
  type MapEntry, type MapTarget,
} from './mapitem.ts';
import { renderMarkdown, escapeHtml as esc } from './render.ts';
import { buildPage } from './page.ts';

export interface PhoneNote {
  path: string;
  markdown: string;
}

export interface PhoneOptions {
  title: string;
  /** The itinerary; without one, the page is every map item. */
  note?: PhoneNote;
  entries: MapEntry[];
  /** Shrunken pictures as data addresses, by workspace path. */
  pictures: Record<string, string>;
  /** Embedded views of the note, already drawn (as for a web page). */
  embeds?: Record<string, string>;
  /** Where it came from, at the top. */
  from: string;
}

const linksOf = (n: PhoneNote): MapTarget[] =>
  extractLinks(n.markdown).flatMap((l) => (l.image ? [] : (mapTarget(parseDestination(l.dest), n.path) ?? [])));

/** What goes on the page: what the note cites, what those items' own notes cite, and the stops of routes. */
export function phoneItems(entries: MapEntry[], note?: PhoneNote): MapEntry[] {
  if (!note) return [...entries].sort(byTime);
  const found = new Set<MapEntry>();
  const queue = linksOf(note).flatMap((t) => targetItems(entries, t));
  while (queue.length) {
    const e = queue.shift()!;
    if (found.has(e)) continue;
    found.add(e);
    queue.push(...linksOf({ path: e.path, markdown: e.item.notes }).flatMap((t) => targetItems(entries, t)));
    for (const s of e.item.stops ?? []) queue.push(...entries.filter((x) => s.item && x.id === s.item));
  }
  return [...found].sort(byTime);
}

/** Workspace paths of every picture the page shows. */
export function phonePictures(entries: MapEntry[], note?: PhoneNote): string[] {
  const items = phoneItems(entries, note);
  const inNote = (n: PhoneNote) =>
    extractLinks(n.markdown).flatMap((l) => {
      const ref = l.image ? parseDestination(l.dest) : undefined;
      return ref?.pathKind !== 'web' && ref?.pathKind !== 'external' && ref?.path && !ref.rev ? [resolvePath(ref, n.path)] : [];
    });
  return [...new Set([...(note ? inNote(note) : []), ...items.flatMap((e) => [...e.item.pictures, ...inNote({ path: e.path, markdown: e.item.notes })])])];
}

const CSS = `
.note { max-width: 640px; padding: 20px 16px 60px; }
.export-head { padding-left: 16px; padding-right: 16px; }
.day { margin: 1.8em 0 0.6em; }
.card { background: var(--panel); border: 1px solid var(--border); border-left: 5px solid var(--c, var(--accent)); border-radius: 10px; padding: 14px 16px; margin: 12px 0; scroll-margin-top: 12px; }
.card:target, .set:target { box-shadow: 0 0 0 3px var(--highlight); }
.card h3 { margin: 0; }
.card .sub { color: var(--muted); font-size: 0.9em; }
.card .labels span { display: inline-block; background: var(--accent-soft); color: var(--accent); border-radius: 12px; padding: 0 10px; margin: 6px 6px 0 0; font-size: 0.85em; }
.pics { display: flex; gap: 8px; overflow-x: auto; margin: 10px 0; }
.pics img { height: 190px; max-width: 100%; object-fit: cover; flex: none; }
.go { display: block; text-align: center; margin-top: 12px; padding: 11px; border-radius: 8px; background: var(--accent); color: #fff; font-weight: 600; }
.stops { padding-left: 1.4em; }
.stops .way { color: var(--muted); font-size: 0.9em; }
.set { scroll-margin-top: 12px; }
`;

const MODES = { drive: 'Drive', walk: 'Walk', flight: 'Fly', train: 'Train or bus' };

/** The whole page. */
export function phonePage(o: PhoneOptions): string {
  const items = phoneItems(o.entries, o.note);
  const cardId = (e: MapEntry) => `item-${items.indexOf(e) + 1}`;
  const sets: Extract<MapTarget, { labels: string[] }>[] = [];
  const mapHref = (t: MapTarget): string | null => {
    const hits = targetItems(o.entries, t);
    if (!hits.length) return null;
    if (!isLabels(t)) return items.includes(hits[0]) ? `#${cardId(hits[0])}` : null;
    const name = labelsName(t);
    if (!sets.some((s) => labelsName(s) === name)) sets.push(t);
    return `#set-${sets.findIndex((s) => labelsName(s) === name) + 1}`;
  };
  const words = (n: PhoneNote, prefix = '') =>
    renderMarkdown(n.markdown, {
      headingId: (t) => prefix + slugify(t),
      img: (dest) => {
        const ref = parseDestination(dest);
        if (ref?.pathKind === 'web') return dest;
        return ref?.path ? (o.pictures[resolvePath(ref, n.path)] ?? null) : null;
      },
      embed: (dest) => (o.embeds && Object.prototype.hasOwnProperty.call(o.embeds, dest) ? o.embeds[dest] : null),
      // Files stay on the computer: a link to one is just its words here.
      href: (dest) => {
        const ref = parseDestination(dest);
        if (!ref) return null;
        if (ref.pathKind === 'web') return dest;
        const t = mapTarget(ref, n.path);
        if (t) return mapHref(t);
        return !ref.path && ref.loc.heading ? `#${prefix}${ref.loc.heading}` : null;
      },
    });

  const card = (e: MapEntry): string => {
    const { item } = e;
    const pics = item.pictures.map((p) => o.pictures[p]).filter(Boolean);
    const url = googleMapsUrl(o.entries, item);
    const type = { place: '', area: 'Area', route: 'Route' }[item.type];
    const sub = [type, whenText(item), routeText(item)].filter(Boolean).join(' · ');
    const stops = (item.stops ?? []).map((s, i) => {
      const to = items.find((x) => s.item && x.id === s.item);
      const name = esc(stopName(o.entries, s));
      const leg = item.legs?.[i];
      const way = leg && i < item.stops!.length - 1 ? `<div class="way">${MODES[leg.mode]}${leg.km ? ` · ${kmText(leg.km)}` : ''}${leg.minutes !== undefined ? ` · ${minutesText(leg.minutes)}` : ''}</div>` : '';
      return `<li>${to ? `<a href="#${cardId(to)}">${name}</a>` : name}${way}</li>`;
    });
    return `<section class="card" id="${cardId(e)}" style="--c:${/^#[0-9a-f]{3,8}$/i.test(item.color) ? item.color : '#1f5c45'}">
<h3>${esc(item.name)}</h3>
${sub ? `<div class="sub">${esc(sub)}</div>` : ''}
${item.labels.length ? `<div class="labels">${item.labels.map((l) => `<span>${esc(l)}</span>`).join('')}</div>` : ''}
${pics.length ? `<div class="pics">${pics.map((p) => `<img src="${esc(p)}" alt="">`).join('')}</div>` : ''}
${stops.length ? `<ol class="stops">${stops.join('')}</ol>` : ''}
${item.notes.trim() ? words({ path: e.path, markdown: item.notes }, `${cardId(e)}-`) : ''}
${item.files.length ? `<div class="sub">On your computer: ${item.files.map((f) => esc(basename(f))).join(', ')}</div>` : ''}
${url ? `<a class="go" href="${esc(url)}" target="_blank" rel="noopener">Open in Google Maps</a>` : ''}
</section>`;
  };

  const note = o.note ? words(o.note) : `<h1>${esc(o.title)}</h1>`;
  // Drawn before the label lists: a card's own notes can cite labels too.
  const days: string[] = [];
  let day: string | undefined;
  for (const e of items) {
    const d = whenText({ date: e.item.date });
    if (d !== day) days.push(`<h2 class="day">${esc(d || (day === undefined ? 'Places' : 'Any time'))}</h2>`);
    day = d;
    days.push(card(e));
  }
  const lists = sets.map((s, i) => `<section class="set" id="set-${i + 1}"><h2>${esc(labelsName(s))}</h2><ul>${targetItems(o.entries, s).sort(byTime).map((e) => `<li>${items.includes(e) ? `<a href="#${cardId(e)}">${esc(e.item.name)}</a>` : esc(e.item.name)}</li>`).join('')}</ul></section>`);
  return buildPage({ title: o.title, note: o.from, css: CSS, body: [note, ...lists, ...days].join('\n') });
}
