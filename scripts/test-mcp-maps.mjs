// Claude's map tool over stdio, with the map services stood in for.
// Usage: node scripts/build-mcp.mjs && node scripts/test-mcp-maps.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const ws = join(tmpdir(), 'locus-test-mcp-maps');
await rm(ws, { recursive: true, force: true });
await mkdir(ws, { recursive: true });
const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url);
  const f = (name, id, type, at, extent) => ({ properties: { osm_type: 'R', osm_id: id, type, osm_value: type, name, country: 'Japan', extent }, geometry: { coordinates: at } });
  const body = url.startsWith('/search')
    ? { features: /Nowhere/.test(url) ? [] : /Kyoto/.test(url) ? [f('Kyoto', 7, 'city', [135.7, 35], [135.5, 35.3, 135.9, 34.8])] : [f('Tokyo Tower', 1, 'house', [139.7454, 35.6586])] }
    : url.startsWith('/border')
      ? { features: [{ geometry: { type: 'Polygon', coordinates: [[[135.5, 34.8], [135.9, 34.8], [135.7, 35.3], [135.5, 34.8]]] } }] }
      : { code: 'Ok', routes: [{ distance: 5000, duration: 600, geometry: { coordinates: [[139.7, 35.6], [139.75, 35.65], [139.8, 35.7]] } }] };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const b = `http://127.0.0.1:${server.address().port}`;
const client = new Client({ name: 'test', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve(repo, 'dist/mcp/server.mjs'), ws], env: { ...process.env, LOCUS_MAP_SERVICES: JSON.stringify({ search: `${b}/search`, border: `${b}/border`, drive: `${b}/drive/`, walk: `${b}/walk/` }) } }));
let failures = 0;
const call = async (what, name, args, expect, wantError = false) => {
  const r = await client.callTool({ name, arguments: args });
  const out = r.content.map((c) => c.text).join('\n');
  const ok = !!r.isError === wantError && expect.test(out);
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n${out}`}`);
  return out;
};
const item = async (n) => JSON.parse(await readFile(join(ws, 'maps', `${n}.mapitem`), 'utf8'));
const is = (ok, what, got) => (ok || failures++, console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ' ' + JSON.stringify(got)}`));

const out = await call('places, an area and a route in one call', 'write_map_items', { items: [
  { name: 'Day trip', type: 'route', stops: [{ item: 'tokyo tower' }, { item: 'Hotel' }, { name: 'Airport', lat: 35.55, lon: 139.78 }], travel: [{ mode: 'drive' }, { mode: 'train', minutes: 45 }] },
  { name: 'Tokyo Tower', labels: ['Day 1'], date: '2027-04-01', time: '10:00', notes: 'Go **up**' },
  { name: 'Hotel', lat: 35.7, lon: 139.8, icon: 'bed', labels: ['Day 1', 'booked'] },
  { name: 'Kyoto', type: 'area' },
] }, /Saved 4 items[\s\S]*found as Tokyo Tower, Japan[\s\S]*label=Day%201/);
const route = await item('Day trip');
is(route.stops[0].item === (await item('Tokyo Tower')).locusId && route.legs[0].minutes === 10 && route.legs[0].line.length > 2 && route.legs[1].minutes === 45, 'the route joins its places by road, with the time given for the train', route);
is((await item('Kyoto')).shape?.type === 'Polygon', 'the area has its border');
const links = [...out.matchAll(/^- (\[.*\)) {2}\(/gm)].map((m) => m[1]);
await call('its links are good in a note', 'write_note', { path: 'Trip.md', content: `# Trip\n\n${links.join('\n')}\n[Day 1](/maps#label=Day%201)\n` }, /^(?![\s\S]*(BROKEN|WARNING))[\s\S]*Saved/);
await call('an empty label is reported', 'validate_note', { path: 'x.md', markdown: '[x](/maps#label=Nope)' }, /BROKEN[\s\S]*Nothing on the map carries Nope/);
await call('changing one field keeps the rest', 'write_map_items', { items: [{ name: 'Tokyo Tower', time: '11:30' }] }, /changed/);
const t = await item('Tokyo Tower');
is(t.time === '11:30' && t.notes === 'Go **up**' && t.at[0] === 139.7454, 'time changed, notes and position stayed', t);
const n = (await readdir(join(ws, 'maps'))).length;
await call('a place that cannot be found saves nothing', 'write_map_items', { items: [{ name: 'Fine', lat: 1, lon: 1 }, { name: 'Nowhere land' }] }, /Nowhere land[\s\S]*Nothing was saved/, true);
await call('a stop that is not on the map saves nothing', 'write_map_items', { items: [{ name: 'R', type: 'route', stops: [{ item: 'Hotel' }, { item: 'Moon' }] }] }, /no place called "Moon"/, true);
is((await readdir(join(ws, 'maps'))).length === n, 'and nothing was written');
await call('an item reads as words', 'read_file', { path: 'maps/Day trip.mapitem' }, /Map route "Day trip"[\s\S]*1\. Tokyo Tower → drive[\s\S]*google\.com\/maps\/dir/);
await call('make_reference links to an item', 'make_reference', { path: 'maps/Hotel.mapitem' }, /\[Hotel\]\(\/maps\/Hotel\.mapitem#id=[a-z0-9]{12}\)/);
await client.close();
server.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
