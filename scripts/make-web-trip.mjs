// A made-up trip, with real version history, for trying Locus in a browser. Nothing in it is anyone's.
//   node scripts/make-web-trip.mjs [folder]     (default: a folder in the temp directory)
import { exec } from 'dugite';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const BIG_MB = 88;

export async function makeTrip(root, bigMb = BIG_MB) {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const git = async (args, env = {}) => {
    const r = await exec(args, root, { env: { ...process.env, ...env } });
    if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = async (path, data) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data);
  };
  const commit = async (message, date) => {
    await git(['add', '-A']);
    await git(['commit', '-q', '-m', message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    return git(['rev-parse', 'HEAD']);
  };
  await git(['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.name', 'Trip planner'], ['user.email', 'planner@example.invalid'], ['core.autocrlf', 'false'], ['core.bigFileThreshold', '20m']]) await git(['config', k, v]);

  const pdf = async (pages, title, attach) => {
    const d = await PDFDocument.create();
    const font = await d.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= pages; i++) {
      const p = d.addPage([420, 595]);
      p.drawRectangle({ x: 0, y: 535, width: 420, height: 60, color: rgb(0.12, 0.36, 0.27) });
      p.drawText(title, { x: 30, y: 558, size: 18, font, color: rgb(1, 1, 1) });
      p.drawText(`Page ${i}`, { x: 30, y: 490, size: 16, font });
      p.drawText(i === 2 ? 'Tram 28 leaves from Martim Moniz every ten minutes.' : 'Opening times and prices are at the back.', { x: 30, y: 450, size: 12, font });
    }
    if (attach) await d.attach(attach, 'photos.bin', { mimeType: 'application/octet-stream' });
    return d.save({ useObjectStreams: false });
  };
  const svg = (c, t) => `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420"><rect width="640" height="420" fill="${c}"/><circle cx="510" cy="100" r="46" fill="#f6d365"/><path d="M0 330 L160 190 L300 320 L430 210 L640 350 V420 H0Z" fill="#1f5c45"/><text x="40" y="80" font-family="Georgia" font-size="44">${t}</text></svg>`;
  const item = (name, more) => put(`maps/${name}.mapitem`, JSON.stringify({ type: 'place', name, icon: 'pin', color: '#1f5c45', labels: [], notes: '', pictures: [], files: [], ...more }, null, 2) + '\n');

  await put('images/river.svg', svg('#bfe0ee', 'By the river'));
  await put('images/hill.svg', svg('#f3d9c4', 'Up the hill'));
  await put('docs/City guide.pdf', await pdf(4, 'A small guide to Lisbon'));
  await put('docs/Packing.txt', 'Shoes\nHat\n');
  await put('docs/Ideas.md', '# Ideas\n\n## Food\n\nCustard tarts, more than once.\n\n<!-- locus-id: gggggggggggg -->\n');
  await item('Guesthouse', { locusId: 'aaaaaaaaaaaa', at: [-9.1306, 38.7139], icon: 'bed', labels: ['Day 1'], pictures: ['/images/hill.svg', '/images/river.svg'], files: ['/docs/Packing.txt'], notes: 'Breakfast is **included**. The [guide](/docs/City%20guide.pdf#page=2) says how to get there.' });
  await item('Tile museum', { locusId: 'bbbbbbbbbbbb', at: [-9.1137, 38.7249], icon: 'landmark', labels: ['Day 1'], color: '#1d4f91' });
  await item('Lighthouse', { locusId: 'cccccccccccc', at: [-9.4857, 38.7255], labels: ['Day 2'], color: '#c2410c' });
  await item('Old quarter', { type: 'area', locusId: 'dddddddddddd', box: [-9.135, 38.708, -9.122, 38.717], color: '#c2410c' });
  await item('Coast drive', { type: 'route', locusId: 'eeeeeeeeeeee', stops: [{ item: 'aaaaaaaaaaaa' }, { item: 'cccccccccccc' }], legs: [{ mode: 'drive', line: [[-9.1306, 38.7139], [-9.22, 38.695], [-9.36, 38.69], [-9.4857, 38.7255]], km: 38, minutes: 45 }] });
  const first = await commit('First plan', '2026-10-03T10:00:00+01:00');

  await put('docs/Packing.txt', 'Shoes\nHat\nSun cream\nPlug adapter\n');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Budget');
  sheet.addRows([['What', 'Euros'], ['Flights', 310], ['Rooms', 420], ['Food', 280]]);
  await put('data/Budget.xlsx', Buffer.from(await book.xlsx.writeBuffer()));
  await put('flow/Rainy day.canvas', JSON.stringify({ nodes: [{ id: 'a', type: 'text', text: 'Is it raining?', x: 0, y: 0, width: 200, height: 80 }, { id: 'b', type: 'text', text: '[Tile museum](/maps/Tile%20museum.mapitem)', x: 0, y: 180, width: 220, height: 80 }], edges: [{ id: 'e', fromNode: 'a', toNode: 'b', label: 'yes' }] }, null, 2));
  await put('Start here.md', `# A long weekend in Lisbon

A made-up trip, to try Locus in a browser. Click anything green.

## Day 1

- Drop the bags at the [Guesthouse](/maps/Guesthouse.mapitem#id=aaaaaaaaaaaa), in the [Old quarter](/maps/Old%20quarter.mapitem)
- Take [tram 28](/docs/City%20guide.pdf#page=2)
- Everything on [the first day](/maps#label=Day%201)

![Up the hill](/images/hill.svg)

## Day 2

- The [Coast drive](/maps/Coast%20drive.mapitem) to the [Lighthouse](/maps/Lighthouse.mapitem)
- If it rains, see [what to do](/flow/Rainy%20day.canvas)

## Planning

- [What it costs](/data/Budget.xlsx#sheet=Budget&range=A2:B4)
- [What to pack](/docs/Packing.txt#L3), and [the first list](/docs/Packing.txt#L1-L2&rev=${first.slice(0, 10)})
- [Food ideas](/docs/Ideas.md#food)
- [The big photo book](/docs/Photo%20book.pdf#page=2) (${BIG_MB} MB)
- [Lisbon on the web](https://example.com/)
`);
  await put('docs/Photo book.pdf', await pdf(3, 'Photo book', randomBytes(bigMb * 1024 * 1024)));
  await commit('Second day, budget and photos', '2026-11-14T18:30:00+00:00');
  return { root, first };
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(tmpdir(), 'locus-web-trip'));
  await makeTrip(root);
  console.log(root);
}
