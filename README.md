<h1 align="center">Locus</h1>

<p align="center">
  <b>Notes that link to the exact spot.</b><br>
  Write on the left. Read the source on the right. Every link lands right where it points.
</p>

<p align="center">
  <a href="https://github.com/DanKrsi/locus/releases/latest"><b>Download for Windows</b></a>
  &nbsp;·&nbsp;
  <a href="#get-started">Get started</a>
  &nbsp;·&nbsp;
  <a href="docs/claude.md">Use with Claude</a>
</p>

<p align="center">
  <img src="docs/images/hero.gif" alt="Clicking links in a Locus note: a PDF table, another PDF page, an older edition of the same PDF, lines of code, spreadsheet cells and a slide, each opening at the exact spot">
</p>

## Click a link, land on the spot

Select something in a document, press **Cite**, and a link drops into your note. Click it any
time and you're back there, highlighted and centred:

| Link to | And land on |
|---|---|
| **PDFs** | the page, or the exact passage, boxed |
| **Code** | the lines, even after code above them moved |
| **Word documents** | the paragraph, highlighted, even after paragraphs above it were added |
| **Spreadsheets** | a cell range or a named range |
| **Slides, images, recordings** | the slide, the words or area on it, the second |
| **The past** | any earlier version of a file |

## A map for trips and places

Plan a trip in a note: click a place, a day or a route and the map beside it flies there. Pins hold
notes, pictures and bookings, labels tie places together, and one export puts it all on your phone.

## Flowcharts that cite the code

Draw boxes, decisions and nested loops, route the arrows how you like, and put citations right
in the boxes. Click one and the code opens beside it.

![A flowchart of a function's loops on the left; clicking a box opened the matching line of code on the right](docs/images/flowchart.png)

## Links that keep up with change

Locus quietly keeps a version history of your folder, with no setup and no git knowledge
needed. Each link either **follows the latest version** (and flags when the part you cited has
changed) or **stays pinned** to the version you cited. Pick two versions and compare them side
by side.

![A pinned link's first draft compared with the latest code, changed lines highlighted](docs/images/compare.png)

## Claude writes the tour

Connect Claude Code or Claude Desktop in one click from **Settings → Claude**, then ask:

> *"Give me a tour of this codebase as a Locus note."*

Claude reads your folder and writes notes and flowcharts where every link is checked against
the real file: the right lines, the right page, the right version. [More about Claude](docs/claude.md)

## And also

- **Plain files.** Notes are markdown (`.md`) and flowcharts are JSON Canvas (`.canvas`), so
  they open in other apps too, Obsidian included. Nothing is locked in.
- **Workspace** window: every file now and in every version, notes, flowcharts and map items included. Compare versions, and restore a file, a folder or everything, with Undo.
- **Share** a whole workspace, history and all, as one `.locus` file, or sync it through GitHub.
- **Tour mode** steps through every link in a note with the arrow keys.
- Light and dark themes.

## Get started

1. **Install.** From the [latest release](https://github.com/DanKrsi/locus/releases/latest),
   download `Locus-Setup-<version>.exe` and run it. It installs just for you, needs no admin
   rights, and includes everything it needs.
   > Windows may say "Windows protected your PC" because the installer isn't signed yet. Click
   > **More info**, then **Run anyway**.
2. **Try the demo.** Click **Try the demo** on the welcome screen. It opens a small workspace with
   three notes and a flowchart linking into a PDF, code, a spreadsheet, slides, an image, a
   recording and a map, with live views of the places they cite. Open **Start here** and click any green link, or press **Tour** to walk through
   them all.
   > Want it somewhere of your own? **Put a copy in a folder of my own…** under the button asks
   > where to put it. Already past the welcome screen? **Settings → Demo workspace → Create a
   > demo workspace…** does the same. (Or download `Locus-demo.locus` from the same release and
   > double-click it.)
3. **Use your own folder.** Click the workspace name at the top left (or **Open a folder** on the
   welcome screen) and pick any folder of documents. **Open** at the top opens files: notes and
   flowcharts on the left, everything else on the right.

Locus runs on Windows for now.

## Learn more

- [Locus and Claude](docs/claude.md): setup and the tools Claude gets
- [Link format](docs/spec/link-format.md) and [how the app works](docs/spec/ui.md)
- [Building from source](docs/development.md) · [Roadmap](docs/roadmap.md)

## License

[MIT](LICENSE)
