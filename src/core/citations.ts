// Every reference one note, flowchart or map item makes to something in the workspace.
import { canvasLinks, isCanvas } from './canvas';
import { parseDestination, resolvePath } from './link';
import { around, isMapItem, itemLinks, mapTarget } from './mapitem';
import { extractLinks } from './mdlinks';
import type { Citation } from '../shared/api';

export function citationsOf(note: string, md: string): Citation[] {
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
  return cites;
}
