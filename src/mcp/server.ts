// MCP server that lets Claude read a Locus workspace and write notes whose links jump
// to exact places in files and versions. Run with: node dist/mcp/server.mjs [workspace-folder]
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileKind, isLegacyOffice } from '../core/link';
import { isCanvas } from '../core/canvas';
import { isMapItem, parseItem, TRAVEL_MODES, MAP_ICONS } from '../core/mapitem';
import { describeItem, readMapItems, writeMapItems } from './mapitems';
import skillDoc from '../../plugin/skills/locus/SKILL.md';
import { renderForClaude, readWorkbook } from './reader';
import { readDeck } from '../core/slides';
import { readWord } from '../core/word';
import {
  git,
  initWorkspace,
  listFiles,
  makeReference,
  openWorkspace,
  pdfPages,
  readBytes,
  describeCanvas,
  validateFile,
  writeFlowchart,
  writeNote,
  wsPath,
  type LinkCheck,
} from './workspace';

if (process.argv[2]) process.env.LOCUS_WORKSPACE = process.argv[2];

const INSTRUCTIONS = `Locus notes are markdown files whose links jump to exact places in a workspace:
PDF pages and highlighted areas, code lines, spreadsheet ranges, note headings, media times, and past versions of files.
Never hand-write reference links: get each one from make_reference, which verifies the target and records the version.
Before finishing a note, run validate_note and fix anything that is not "ok".`;

/** The app's version, set when the server is bundled. */
declare const __LOCUS_VERSION__: string;

const server = new McpServer({ name: 'locus', version: typeof __LOCUS_VERSION__ === 'string' ? __LOCUS_VERSION__ : '0.0.0' }, { instructions: INSTRUCTIONS });

const workspaceArg = z
  .string()
  .optional()
  .describe('Absolute path of the workspace folder (or any folder inside it). Defaults to the configured workspace or current directory.');

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const fail = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(e as Error).message}` }], isError: true });

function wrap<A>(fn: (args: A) => Promise<string>) {
  return async (args: A) => {
    try {
      return text(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };
}

server.registerTool(
  'workspace_overview',
  {
    title: 'Workspace overview',
    description: 'Start here. Shows the workspace root, its files, and recent versions (commits). Use it to plan a tour or find files to cite.',
    inputSchema: { workspace: workspaceArg },
  },
  wrap(async ({ workspace }) => {
    const ws = await openWorkspace(workspace);
    const files = await listFiles(ws);
    const versions = ws.isRepo ? await git.log(ws.root) : [];
    let out = `Workspace "${ws.name}" at ${ws.root}\n`;
    out += ws.isRepo ? `Version history: ${versions.length} versions, latest ${versions[0]?.sha.slice(0, 10) ?? 'none'}\n` : 'No version history yet (init_workspace sets it up; links will have no version until then).\n';
    out += `\nFiles (${files.length}${files.length > 400 ? ', first 400 shown' : ''}):\n`;
    out += files.slice(0, 400).map((f) => `  ${f}  [${fileKind(f)}]`).join('\n');
    if (versions.length) {
      out += `\n\nRecent versions (newest first):\n`;
      out += versions.slice(0, 25).map((v) => `  ${v.sha.slice(0, 10)}  ${v.date.slice(0, 16).replace('T', ' ')}  ${v.message}`).join('\n');
    }
    return out;
  }),
);

server.registerTool(
  'read_file',
  {
    title: 'Read a file',
    description:
      'Reads any workspace file as citable text: code/markdown with line numbers, PDFs page by page (file page numbers), Word documents paragraph by paragraph (numbered), slides with their speaker notes, spreadsheets as cells with addresses and named ranges. Pass version to read a past version.',
    inputSchema: {
      workspace: workspaceArg,
      path: z.string().describe('File path relative to the workspace root, e.g. "src/app.py" or "/docs/spec.pdf"'),
      version: z.string().optional().describe('A version (commit SHA) to read instead of the latest'),
      start_line: z.number().int().optional(),
      end_line: z.number().int().optional(),
      pages: z.tuple([z.number().int(), z.number().int()]).optional().describe('PDF page range [first, last]'),
      paragraphs: z.tuple([z.number().int(), z.number().int()]).optional().describe('Word paragraph range [first, last]'),
      slides: z.tuple([z.number().int(), z.number().int()]).optional().describe('PowerPoint slide range [first, last]'),
      sheet: z.string().optional().describe('Only this sheet of a workbook'),
    },
  },
  wrap(async (a) => {
    const ws = await openWorkspace(a.workspace);
    const path = wsPath(ws, a.path);
    const data = await readBytes(ws, path, a.version);
    if (isCanvas(path)) return describeCanvas(path, new TextDecoder().decode(data));
    if (isMapItem(path)) {
      const item = parseItem(new TextDecoder().decode(data));
      return describeItem(await readMapItems(ws), { path, id: item.locusId ?? '', item });
    }
    return renderForClaude(path, data, { startLine: a.start_line, endLine: a.end_line, pages: a.pages, paragraphs: a.paragraphs, slides: a.slides, sheet: a.sheet });
  }),
);

server.registerTool(
  'search_workspace',
  {
    title: 'Search the workspace',
    description: 'Finds text across code, notes, PDFs (by page), Word documents (by paragraph), slides (by slide) and spreadsheets (by cell). Returns where each hit is, ready to pass to make_reference.',
    inputSchema: {
      workspace: workspaceArg,
      query: z.string().describe('Text to find (case-insensitive)'),
      max_results: z.number().int().optional(),
    },
  },
  wrap(async ({ workspace, query, max_results }) => {
    const ws = await openWorkspace(workspace);
    const q = query.toLowerCase();
    const limit = max_results ?? 40;
    const hits: string[] = [];
    for (const path of await listFiles(ws)) {
      if (hits.length >= limit) break;
      const kind = fileKind(path);
      try {
        if (kind === 'code' || kind === 'markdown' || kind === 'map') {
          const st = await fs.stat(join(ws.root, path));
          if (st.size > 2_000_000) continue;
          const lines = new TextDecoder().decode(await readBytes(ws, path)).split(/\r?\n/);
          lines.forEach((l, i) => {
            if (hits.length < limit && l.toLowerCase().includes(q)) hits.push(`${path}  L${i + 1}: ${l.trim().slice(0, 160)}`);
          });
        } else if (kind === 'pdf') {
          for (const p of await pdfPages(ws, path)) {
            const t = p.text.replace(/\s+/g, ' ');
            const i = t.toLowerCase().indexOf(q);
            if (i >= 0 && hits.length < limit) hits.push(`${path}  page ${p.page}: …${t.slice(Math.max(0, i - 60), i + q.length + 60)}…`);
          }
        } else if (kind === 'doc' && !isLegacyOffice(path)) {
          for (const p of (await readWord(await readBytes(ws, path))).paragraphs) {
            const flat = p.text.replace(/\s+/g, ' ');
            const at = flat.toLowerCase().indexOf(q);
            if (at >= 0 && hits.length < limit) hits.push(`${path}  paragraph ${p.n}: …${flat.slice(Math.max(0, at - 60), at + q.length + 60)}…`);
          }
        } else if (kind === 'slides' && !isLegacyOffice(path)) {
          (await readDeck(await readBytes(ws, path))).forEach((s, i) => {
            for (const [t, where] of [[s.text, ''], [s.notes, ' (speaker notes)']]) {
              const flat = t.replace(/\s+/g, ' ');
              const at = flat.toLowerCase().indexOf(q);
              if (at >= 0 && hits.length < limit) hits.push(`${path}  slide ${i + 1}${where}: …${flat.slice(Math.max(0, at - 60), at + q.length + 60)}…`);
            }
          });
        } else if (kind === 'sheet') {
          const wb = await readWorkbook(await readBytes(ws, path), path);
          for (const s of wb.sheets) {
            for (const [r, cells] of s.rows) {
              for (const [c, t] of cells) {
                if (hits.length < limit && t.toLowerCase().includes(q)) hits.push(`${path}  ${s.name}!${c}${r}: ${t.slice(0, 120)}`);
              }
            }
          }
        }
      } catch {
        /* unreadable file: skip */
      }
    }
    return hits.length ? hits.join('\n') : `No matches for "${query}".`;
  }),
);

server.registerTool(
  'make_reference',
  {
    title: 'Make a reference link',
    description: `Builds a verified markdown reference to an exact place in a file. Paste the returned markdown into the note unchanged.
- Code: give lines [start, end], or a quote of the code and the lines are found for you.
- PDF: give a quote (exact text from the page) and optionally page; set highlight=true to draw a box around the quoted passage. Without a quote, give page.
- Word (.docx): give a quote and the paragraphs holding it are found for you, or paragraphs [first, last] as read_file numbers them.
- PowerPoint: give slide (number), or a quote from the slide; with a quote, highlight=true boxes the text it is in.
- Spreadsheet: give range, e.g. "'Load cases'!B4:D12", "Margins!B2:C6" or a named range.
- Markdown note: give heading.
- Audio/video: give time "m:ss".
version: omit for a live link to the latest file; pass a commit SHA to pin the link to that past version (use file_history to find SHAs).
Old .doc and .ppt files can only be linked as a whole file.
embed=true shows the place in the note instead of linking to it: a picture of the PDF page (or the highlighted box), the Word paragraphs or the slide, or a table of the spreadsheet range (read-only). Live views follow the file; pinned ones keep that version. Put it on a line of its own.`,
    inputSchema: {
      workspace: workspaceArg,
      path: z.string(),
      label: z.string().optional().describe('Link text shown in the note. Defaults to a name like "spec p5" or "client.py" (no line numbers: lines move).'),
      lines: z.tuple([z.number().int(), z.number().int()]).optional(),
      page: z.number().int().optional(),
      quote: z.string().optional().describe('Exact text from the cited spot; shown on hover and used to find the spot again'),
      highlight: z.boolean().optional().describe('PDF or PowerPoint: box the quoted passage'),
      range: z.string().optional(),
      slide: z.number().int().optional().describe('PowerPoint: slide number (or give a quote from the slide)'),
      paragraphs: z.tuple([z.number().int(), z.number().int()]).optional().describe('Word: first and last paragraph (or give a quote)'),
      heading: z.string().optional(),
      time: z.string().optional(),
      version: z.string().optional(),
      embed: z.boolean().optional().describe('PDF, Word, PowerPoint or spreadsheet: show a picture of the page, box, paragraphs or slide, or a table of the range, in the note'),
    },
  },
  wrap(async (a) => {
    const ws = await openWorkspace(a.workspace);
    const r = await makeReference(ws, a);
    return [r.markdown, '', `→ ${r.location}; version: ${r.version}`, ...r.notes.map((n) => `note: ${n}`)].join('\n');
  }),
);

server.registerTool(
  'validate_note',
  {
    title: 'Check a note’s links',
    description: 'Checks every link in a note or flowchart (.canvas): files exist, pages/lines/ranges are valid, quotes are where the link says, and whether code has changed since it was cited. Pass path for a saved file or markdown for a draft note.',
    inputSchema: {
      workspace: workspaceArg,
      path: z.string().describe('Where the note lives (or will live) in the workspace, e.g. "notes/tour.md"'),
      markdown: z.string().optional().describe('Draft content to check instead of the saved file'),
    },
  },
  wrap(async (a) => {
    const ws = await openWorkspace(a.workspace);
    const path = wsPath(ws, a.path);
    const md = a.markdown ?? new TextDecoder().decode(await readBytes(ws, path));
    const checks = await validateFile(ws, path, md);
    return formatChecks(checks);
  }),
);

server.registerTool(
  'file_history',
  {
    title: 'Version history',
    description: 'Lists the versions (commits) of one file, or of the whole workspace, newest first. Use the SHAs with read_file and make_reference to cite how something used to be.',
    inputSchema: { workspace: workspaceArg, path: z.string().optional(), limit: z.number().int().optional() },
  },
  wrap(async (a) => {
    const ws = await openWorkspace(a.workspace);
    if (!ws.isRepo) return 'This workspace has no version history yet.';
    const path = a.path ? wsPath(ws, a.path) : undefined;
    const versions = await git.log(ws.root, path);
    if (!versions.length) return 'No versions found.';
    return versions
      .slice(0, a.limit ?? 50)
      .map((v) => `${v.sha.slice(0, 10)}  ${v.date.slice(0, 16).replace('T', ' ')}  ${v.message}${v.auto ? '  (automatic)' : ''}`)
      .join('\n');
  }),
);

server.registerTool(
  'write_note',
  {
    title: 'Save a note',
    description: 'Writes a markdown note into the workspace (creating folders as needed) and returns the link check for it. Overwrites an existing note at that path.',
    inputSchema: { workspace: workspaceArg, path: z.string().describe('e.g. "notes/codebase-tour.md"'), content: z.string() },
  },
  wrap(async (a) => {
    const ws = await openWorkspace(a.workspace);
    const path = await writeNote(ws, a.path, a.content);
    const checks = await validateFile(ws, path, a.content);
    return `Saved ${path}.\n\n${formatChecks(checks)}`;
  }),
);

const citeSchema = z.object({
  path: z.string(),
  label: z.string().optional().describe('Link text in the box, e.g. "backoff()" or "client.py L26"'),
  lines: z.tuple([z.number().int(), z.number().int()]).optional(),
  quote: z.string().optional().describe('Exact text from the cited spot (code lines are found from it)'),
  page: z.number().int().optional(),
  highlight: z.boolean().optional(),
  range: z.string().optional(),
  slide: z.number().int().optional(),
  paragraphs: z.tuple([z.number().int(), z.number().int()]).optional(),
  heading: z.string().optional(),
  time: z.string().optional(),
  version: z.string().optional(),
});

server.registerTool(
  'write_flowchart',
  {
    title: 'Draw a flowchart',
    description: `Writes a flowchart (.canvas, opens on the left in Locus and in Obsidian) laid out automatically from boxes, loops and arrows. Each box can cite exact places with cite (same options as make_reference: code by quote or lines, PDF quote/page, ranges, slides…); the verified links are added to the box text.
- List boxes in reading order, one step per box, a few words each (the citation carries the detail).
- shape: terminal for start/end/return/raise, decision for a yes/no or condition (label its arrows "yes"/"no"), io for reading or writing data, subprocess for a call explained elsewhere, note for a side remark; default process.
- Loops: define each loop once (label like "for attempt in range(RETRIES)"; parent for a loop inside a loop) and set loop on the boxes of its body (the innermost loop). Draw the loop-back as an arrow from the last box of the body to the first one; arrows that go back up are drawn dashed up the side of the loop. An arrow can start or end at a loop id (e.g. from the loop to what happens when it finishes).
- The person can rearrange it afterwards; overwriting the path replaces the file.`,
    inputSchema: {
      workspace: workspaceArg,
      path: z.string().describe('e.g. "notes/retry-flow.canvas"'),
      boxes: z.array(
        z.object({
          id: z.string(),
          text: z.string().optional().describe('Markdown; keep it short'),
          shape: z.enum(['process', 'decision', 'terminal', 'io', 'subprocess', 'note']).optional(),
          loop: z.string().optional().describe('Id of the innermost loop this box is inside'),
          cite: z.array(citeSchema).optional().describe('Places to cite in this box, each made like make_reference'),
        }),
      ),
      loops: z.array(z.object({ id: z.string(), label: z.string(), parent: z.string().optional() })).optional(),
      arrows: z.array(
        z.object({ from: z.string(), to: z.string(), label: z.string().optional(), dashed: z.boolean().optional().describe('Loop-backs are dashed by default') }),
      ),
    },
  },
  wrap(async (a) => {
    const ws = await openWorkspace(a.workspace);
    const r = await writeFlowchart(ws, a);
    const checks = await validateFile(ws, r.path, r.text);
    const loops = a.loops?.length ?? 0;
    return `Saved ${r.path}: ${a.boxes.length} boxes, ${loops} loop${loops === 1 ? '' : 's'}, ${a.arrows.length} arrows. Open it in Locus with Open note.\n\n${formatChecks(checks)}`;
  }),
);

server.registerTool(
  'write_map_items',
  {
    title: 'Put places on the map',
    description: `Creates places, areas and routes on the workspace's map, or changes the ones that already have that name (only the fields you give). Returns the link to each for notes, and a link per label that shows everything carrying it. Use it for trips, sites, or anything with a location.
- Positions: leave out lat and lon and it is looked up on OpenStreetMap from the name (find: other search words, "Fushimi Inari, Kyoto"). Check the "found as" answer. Never make up coordinates.
- An area gets its region's real border when found, or give box.
- A route joins places by name (in this call or already on the map), or points with lat and lon. travel has one entry per leg; drive and walk follow real roads with distance and time; for train (also buses) and flight give minutes if a source says so.
- labels group items: a day, a city, "food", "booked". An item can have several.
- notes are markdown and can hold links from make_reference (the booking PDF, the guide's page).`,
    inputSchema: {
      workspace: workspaceArg,
      items: z
        .array(
          z.object({
            name: z.string(),
            type: z.enum(['place', 'area', 'route']).optional().describe('Default place'),
            find: z.string().optional().describe('What to search OpenStreetMap for, when the name alone is not enough'),
            lat: z.number().optional(),
            lon: z.number().optional(),
            box: z.array(z.number()).optional().describe('Area: [west, south, east, north]'),
            icon: z.enum(MAP_ICONS).optional(),
            color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('#rrggbb'),
            labels: z.array(z.string()).optional(),
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD'),
            time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe('HH:MM, 24-hour'),
            notes: z.string().optional().describe('Markdown; replaces the notes it has'),
            pictures: z.array(z.string()).optional().describe('Pictures in the workspace'),
            files: z.array(z.string()).optional().describe('Attached files in the workspace, e.g. a booking PDF'),
            stops: z.array(z.object({ item: z.string().optional().describe('Name of a place on the map'), name: z.string().optional(), lat: z.number().optional(), lon: z.number().optional() })).optional().describe('Route: the stops in order'),
            travel: z.array(z.object({ mode: z.enum(TRAVEL_MODES as [string, ...string[]]), minutes: z.number().optional() })).optional().describe('Route: how each leg is travelled'),
          }),
        )
        .min(1)
        .max(40),
    },
  },
  wrap(async (a) => writeMapItems(await openWorkspace(a.workspace), a.items as Parameters<typeof writeMapItems>[1])),
);

server.registerTool(
  'init_workspace',
  {
    title: 'Set up version history',
    description: 'Turns a plain folder into a workspace with version history, exactly as the app does when it opens a folder. Only needed when workspace_overview says there is no history.',
    inputSchema: { workspace: workspaceArg },
  },
  wrap(async ({ workspace }) => {
    const ws = await initWorkspace(workspace);
    return `Workspace "${ws.name}" ready at ${ws.root} (${ws.managed ? 'app-managed history' : 'existing repository'}).`;
  }),
);

// Claude Desktop has no skills, so the same guidance is offered as a prompt.
const skillBody = skillDoc.replace(/^---[sS]*?---s*/, '');

server.registerPrompt(
  'write_tour',
  {
    title: 'Write a tour',
    description: 'Write a guided tour of the workspace (or part of it) as a Locus note with exact references',
    argsSchema: { topic: z.string().optional().describe('What the tour should cover, e.g. "the retry logic" or "the whole codebase"') },
  },
  ({ topic }) => ({
    messages: [
      {
        role: 'user' as const,
        content: { type: 'text' as const, text: `${skillBody}

---

Write a tour of ${topic || 'this workspace'} following the guidance above, save it with write_note, and fix anything validate_note flags.` },
      },
    ],
  }),
);

function formatChecks(checks: LinkCheck[]): string {
  const refs = checks.filter((c) => c.status !== 'web');
  if (!refs.length) return 'No references found in the note.';
  const bad = refs.filter((c) => c.status === 'broken' || c.status === 'warning');
  const lines = refs.map((c) => `${c.status.toUpperCase().padEnd(8)} line ${c.line}  [${c.label}]${c.detail ? `  — ${c.detail}` : ''}`);
  const summary = bad.length ? `${bad.length} of ${refs.length} references need attention.` : `All ${refs.length} references resolve.`;
  return `${summary}\n${lines.join('\n')}`;
}


await server.connect(new StdioServerTransport());
