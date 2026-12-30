# Link format spec (v1)

Status: draft · Name: Locus

A **reference** is an ordinary markdown link whose destination points at a file in the
workspace plus a location inside it. Notes stay plain `.md` files; nothing is stored anywhere
else. Any markdown tool can read them, GitHub can follow most of them, and the app can always
get back to the exact spot.

```markdown
[backoff loop](/src/net/client.py#L40-L72&at=3f2a9c1e08 "for attempt in range(retries)")
\____label___/ \____path________/ \__location__/\__version__/ \_______quote_______________/
```

## 1. Workspace

- A **workspace** is one folder with one version history (a git repository). Notes and the
  files they cite live inside it.
- The workspace root is the nearest ancestor folder containing `.locus/`. Opening a plain
  folder creates `.locus/workspace.json` and, if needed, a git repository.
- `.locus/workspace.json` holds `{ "format": 1, "name": "<display name>" }`.
  `.locus/cache/` is local-only and git-ignored.

## 2. Destination

### 2.1 Path

| Form | Meaning | Written by the app? |
|---|---|---|
| `/docs/spec.pdf` | Relative to the **workspace root** | Yes (default) |
| `docs/spec.pdf`, `../spec.pdf` | Relative to the note's folder | No, but always read (Folio compatibility) |
| `file:///C:/Users/me/spec.pdf` | **External** file outside the workspace | Only when citing an external file |
| `https://…` | Web page | Not a reference; treated as a normal link |

- Root-relative paths mean **moving a note never breaks its links**. GitHub also resolves a
  leading `/` against the repository root.
- Paths use `/` separators. When a destination contains spaces or parentheses the app writes
  it in angle brackets: `[Loads](</data/Bracket loads.xlsx#Loads!B4:D12>)`. Readers also
  accept `%20` encoding.

### 2.2 Fragment (location + version)

The fragment is a list of parts joined by `&`. The first part is usually the location; the
others are `key=value` pairs in any order.

| Target | Location syntax | Example |
|---|---|---|
| Code / text | `L<n>` or `L<a>-L<b>` (GitHub style) | `#L12-L18` |
| PDF page | `page=<n>` (1-based page in the file) | `#page=18` |
| PDF area | `page=<n>&viewrect=<left>,<top>,<width>,<height>` in PDF points from the page's top-left | `#page=12&viewrect=72,140,300,95` |
| Slide deck | `slide=<n>`, with an optional `&viewrect=<left>,<top>,<width>,<height>` in points of a 960 x 540 slide from its top-left | `#slide=4&viewrect=80,60,420,180` |
| Word document (.docx) | `para=<n>` or `para=<a>-<b>`: paragraphs of the body, 1-based, in the file's order (each table cell's paragraphs row by row; a text box's paragraphs right after the paragraph holding it). Headers, footers and notes are not counted | `#para=12` |
| Spreadsheet | Excel reference: `Sheet!A1:B2`, `'Sheet name'!A1`, `Sheet!4:12`, `Sheet!F:H`, or a named range | `#'Load cases'!B4:D12` |
| Markdown note | GitHub heading slug | `#design-basis` |
| Audio / video | `t=<seconds>` or `t=<m:ss>` / `t=<h:mm:ss>` | `#t=14:32` |
| Image | `rect=<x>,<y>,<w>,<h>` in image pixels | `#rect=40,60,200,120` |

Spreadsheet parsing: a part starting with `'` runs to the closing quote (`''` is an escaped
quote) followed by `!range`. Otherwise a part containing `!` is a sheet reference, and a bare
identifier on a spreadsheet target is a named range.

### 2.3 Version parts

| Part | Meaning |
|---|---|
| `rev=<sha>` | **Pinned.** Always show the file exactly as it was at that version. |
| `at=<sha>` | **Live.** Show the latest file. The location was recorded at `<sha>`, so the app can map it forward if the file changed. |

- SHAs are written as 10 hex characters; readers accept 7–40.
- A pinned link interprets the **path at that version**, so moving or deleting the file later
  can never break it.
- Which one gets written: viewing an older version always writes `rev=`. Viewing the latest
  version writes `at=` (**Live**, the default) or `rev=` (**Pinned**), chosen in the Cite
  button's menu; the choice is remembered. A link can be switched later from its hover card
  (**Make live** turns `rev=X` into `at=X`; **Pin** turns `at=X` into `rev=X`).
- If the cited file has changes that aren't in a version yet, the app first saves an
  automatic version so the SHA always exists (see §5).

### 2.4 Title (quote)

The optional link title holds text selected in the document when citing (max 200 characters,
`"` escaped as `\"`). It's shown in the hover card, shown as a tooltip by GitHub, and used as
a fallback anchor when the location no longer matches.

## 3. Labels

When citing:
1. If text is selected **in the note**, it becomes the label.
2. Otherwise the app proposes a default label, pre-selected so typing replaces it and Enter
   keeps it:

| Target | Default label |
|---|---|
| PDF page / area | `<file stem> p<n>` (printed page label when the PDF has one) |
| Slide | `<file stem> slide <n>` |
| Word paragraph | `<file stem> para <n>` (the first, for a range) |
| Code | `<file name>` (no line numbers: lines move and the link follows them) |
| Spreadsheet | `<file stem> <reference>` |
| Note heading | `<heading text>` |
| Media | `<file stem> <m:ss>` |

## 4. Resolving a reference

1. **Resolve the path.** Root-relative → workspace root; note-relative → note folder;
   `file:` → external.
2. **Pinned (`rev=`)**: read the file at that version (`git show <sha>:<path>`). Done.
3. **Live**: read the working file.
   - If `at=` is present and the file changed since then, **map the location forward**:
     - code/text: walk the diff hunks from `at` to the working file and shift/clip the line range;
     - PDF/docx: search for the quote near the original page;
     - spreadsheet: named ranges resolve directly; plain ranges are kept and the quote, if any, is checked.
4. **Missing file**: follow renames in history from `at` (or the last version that had the
   path). If found → status `moved`, offer **Fix links**. If deleted → status `deleted`, offer
   **Open last version**.

Statuses surfaced in the UI: `ok`, `remapped`, `changed`, `moved`, `deleted`, `missing`, `external`.

### 2.5 Note identity

A note is edited all the time, so it can't be recognised by its content the way a PDF can. A
note or flowchart that something links to carries a permanent 12-character identity (lowercase
letters and digits), written once and never changed:

- markdown: a comment on the last line, `<!-- locus-id: k3v9x0q2m7ab -->`, which the editor
  never shows (it is split off on opening and put back on saving);
- flowchart: a top-level `"locusId"` key, which other canvas apps ignore.

It is added the first time something links to the note (citing it, **Copy link to this note**,
`make_reference`, or **Record**), not before. The link records it as `id=<identity>` in its
address: `[basis](/notes/design-basis.md#loads&id=k3v9x0q2m7ab)`. When the path no longer finds
the note, the app finds it by this identity. A copy of a note is a new note with no identity.

### 2.6 Picture width

`#w=<pixels>` on a picture's address records a width chosen in the editor. Other markdown tools
ignore it and show the picture at its own size.

### 2.7 Embedded views

A reference written as a markdown picture, with `!` in front, to a PDF, a slide deck, a Word
document or a spreadsheet shows what it cites in the note instead of linking to it (UI spec §4.9):

```markdown
![Figure 3](</docs/BDS-100.pdf#page=5&viewrect=72,140,300,220&at=817340b0b8>)
![Kickoff slide](/decks/kickoff.pptx#slide=2&rev=2e5414fdc4&w=480)
![Load cases](</data/Bracket loads.xlsx#'Load cases'!B4:D12&at=4edd7411ee>)
```

- PDF: a picture of the page, or of the `viewrect` box on it.
- Slides: a picture of the slide, or of the `viewrect` box on it (in slide pixels, 960 wide).
- Word: a picture of the `para` paragraphs as the page draws them (a passage that runs onto the
  next page is shown in one piece). A Word view needs `para`.
- Spreadsheet: a read-only table of the range's values (formulas shown as their results, merged
  cells merged). A spreadsheet view needs a range. Long ranges are cut to the first 200 rows and
  30 columns, and say so.
- Live (`at=`) views show the file as it is now and are drawn again when it changes; if the file
  leaves the workspace they show the version they were cited from, and say so. Pinned (`rev=`)
  views always show that version. `w=` sets the width, as for pictures (§2.6).
- Other markdown tools show these as broken pictures, so exports draw them first (UI spec §7):
  a web page or PDF carries the picture or table itself; a folder for someone without Locus
  carries a link to the file instead.
- Any other file kind written with `!` is a plain picture (§2.6), or a broken one.

### 2.8 Column widths of a table

A table's widths are in its own alignment line, read as a ruler 100 characters long that stands for the
width of the note: a column of 25 dashes takes a quarter of it, and spaces before the last bar are the part
the table leaves free. Dashes and those spaces (beyond the usual one) must come to exactly 100, with at least 3
dashes a column. Any other line, such as `| --- | --- |`, sets no widths. Other markdown apps show the table as usual.

## 5. Automatic versions

- **Simple mode / app-managed workspaces**: an automatic version is a normal commit with the
  message `Automatic version (cited <file>)`, `Automatic version (updated N links)` or
  `Automatic version (moved <old> to <new>)`.
- **Repos with their own history (developer mode)**: automatic versions are written as
  commits on `refs/locus/snapshots` (not on any branch), so the developer's branch history
  stays clean. Sharing pushes `refs/locus/*` along with branches.

## 6. Keeping links healthy

- Renaming or moving a file **inside the app** rewrites every reference in the workspace, and the
  move is recorded there and then as `Automatic version (moved <old> to <new>)`, holding the file
  under both names and the notes whose links followed it. A move saved on its own is a move git
  can still see later: left to be saved beside a week of edits, a file that is renamed and then
  rewritten reads as one file gone and another arrived, and the versions its links cite can no
  longer be read.
- Files moved outside the app are detected through git rename detection at the next version;
  the app offers to fix the affected links. Notes are found by their identity (§2.5).
- After a version is saved, live links whose file changed are brought forward: `at=` becomes the
  new version and the place is mapped (lines through the diff, a PDF quote by searching for it).
  Links whose cited content really changed are shown to the user first (UI spec §4.5). The
  rewrite is saved as `Automatic version (updated N links)`.
- The app keeps a local index (`.locus/cache/`) of all references for "Cited in" markers,
  backlinks, and link health.

## 7. Outside the app

- `#L12-L18`, `#page=18` and `#design-basis` work on GitHub and most viewers as-is.
- **Export → GitHub permalinks** rewrites references to
  `https://github.com/<owner>/<repo>/blob/<sha>/<path>#L12-L18` for sharing outside the app.
- **Export → portable** copies external files into the workspace and rewrites the links.

## 8. The map

    [Fushimi Inari](</maps/Fushimi Inari.mapitem#id=k3v9x0a2m1qz>)
    [Day 2](/maps#label=Day%202)
    [Dinner in Kyoto](/maps#label=Kyoto&label=food&match=all)

An item link names its file and the item's identity (`locusId` in the file); the identity wins when
both are known, so a rename outside Locus doesn't break it. A label link shows every item carrying the
label; several labels mean any of them, or all with `match=all`. Neither records a version.

A `.mapitem` file is JSON, one field per line: `type` (`place`, `area`, `route`), `name`, `icon`,
`color`, `labels`, `date`, `time`, `notes` (markdown), `pictures`, `files` (workspace paths), and
`at` [lon, lat], or `box` [west, south, east, north] with an optional GeoJSON `shape`, or `stops`
(`{item}` or `{name, at}`) with `legs` (`{mode, key, line, km, minutes}`). Fields Locus doesn't know are kept.
