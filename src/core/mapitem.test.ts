import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDestination, formatReference, parseDestination, fileKind } from './link.ts';
import { extractLinks } from './mdlinks.ts';
import { rewriteLinks } from './rewrite.ts';
import { addNoteId, readNoteId } from './noteid.ts';
import { updateLinks } from './upkeep.ts';
import {
  allLabels, byTime, flightLine, googleMapsUrl, itemFileName, itemLinks, mapReference, mapTarget, newItem, parseItem, parseMinutes, planLegs,
  relabel, rewriteItem, rewriteMapLinks, routeText, serializeItem, targetItems, type MapEntry, type MapTarget,
} from './mapitem.ts';

const entry = (id: string, item: Parameters<typeof newItem>[1], type: 'place' | 'area' | 'route' = 'place'): MapEntry => ({ path: `/maps/${id}.mapitem`, id, item: newItem(type, item) });
const A = entry('aaaaaaaaaaaa', { name: 'Tokyo', at: [139.7, 35.7], labels: ['Day 1', 'city'], date: '2027-04-01' });
const B = entry('bbbbbbbbbbbb', { name: 'Kyoto', at: [135.8, 35], labels: ['Day 2', 'city'], date: '2027-04-02', time: '09:00' });
const C = entry('cccccccccccc', { name: 'Alps', labels: [] }, 'area');
const all = [A, B, C];

test('an item survives being written and read, with fields Locus does not know', () => {
  const item = newItem('route', { name: 'R', notes: 'a\n"b"', stops: [{ item: 'x' }, { at: [1, 2], name: 'P' }], legs: [{ mode: 'train', minutes: 75 }], locusId: 'abcdefghijkl', mine: { a: 1 } });
  const back = parseItem(serializeItem(item));
  assert.equal(back.notes, item.notes);
  assert.deepEqual(back.mine, { a: 1 });
  assert.equal(back.stops!.length, 2);
  assert.equal(back.legs![0].minutes, 75);
  assert.equal(serializeItem(back), serializeItem(parseItem(serializeItem(back))));
});

test('odd values in a file get safe ones', () => {
  const i = parseItem('{"type":"spaceship","labels":["a"," a ",3],"at":[999,"x"],"color":"red;}","icon":"zz"}');
  assert.equal(i.type, 'place');
  assert.deepEqual(i.labels, ['a']);
  assert.equal(i.at, undefined);
  assert.match(i.color, /^#[0-9a-f]{6}$/);
  assert.equal(i.icon, 'pin');
  assert.throws(() => parseItem('[]'));
});

test('label links round-trip through a note whatever the label holds', () => {
  for (const label of ['Day 2', "Ana's & Ben's", 'a#b', '(maybe)', '50% off', 'x=y', '東京', '<b>', 'a "q"', "'"]) {
    for (const mode of ['any', 'all'] as const) {
      const t: MapTarget = { labels: [label, 'food'], mode };
      const md = `See ${formatReference('it', mapReference(t))} there`;
      const links = extractLinks(md);
      assert.equal(links.length, 1, md);
      assert.deepEqual(mapTarget(parseDestination(links[0].dest)), t);
    }
  }
});

test('item links carry the identity; pinned and other links are not map links', () => {
  const dest = formatDestination(mapReference({ path: '/maps/Fushimi Inari.mapitem', id: 'abcdefghijkl' }));
  assert.equal(dest, '</maps/Fushimi Inari.mapitem#id=abcdefghijkl>');
  assert.deepEqual(mapTarget(parseDestination(dest.slice(1, -1))), { path: '/maps/Fushimi Inari.mapitem', id: 'abcdefghijkl' });
  assert.equal(mapTarget(parseDestination('/maps/a.mapitem#rev=abcdef1')), null);
  assert.equal(mapTarget(parseDestination('/maps')), null);
  assert.equal(mapTarget(parseDestination('/docs/a.pdf#label=x')), null);
  assert.equal(mapTarget(parseDestination('https://x.com/maps#label=x')), null);
  assert.equal(fileKind('/maps/a.mapitem'), 'map');
});

test('targets resolve by identity first, and labels by any or all', () => {
  assert.deepEqual(targetItems(all, { path: '/old.mapitem', id: B.id }), [B]);
  assert.deepEqual(targetItems(all, { path: A.path }), [A]);
  assert.deepEqual(targetItems(all, { labels: ['Day 1', 'Day 2'], mode: 'any' }), [A, B]);
  assert.deepEqual(targetItems(all, { labels: ['Day 1', 'city'], mode: 'all' }), [A]);
  assert.deepEqual(targetItems(all, { labels: ['none'], mode: 'any' }), []);
  assert.deepEqual(allLabels(all), ['city', 'Day 1', 'Day 2']);
  assert.deepEqual([C, B, A].sort(byTime), [A, B, C]);
});

test('moving the maps folder moves item links and leaves label links alone', () => {
  const md = '[a](/maps/a.mapitem#id=abcdefghijkl) [d](/maps#label=Day%202)';
  const r = rewriteLinks(md, '/n.md', '/n.md', [{ from: '/maps', to: '/trip/maps' }]);
  assert.equal(r.text, '[a](/trip/maps/a.mapitem#id=abcdefghijkl) [d](/maps#label=Day%202)');
});

test('renaming a label rewrites its links, and names that were the label', () => {
  const md = '[Day 2](/maps#label=Day%202) [my day](/maps#label=Day%202&label=food&match=all) [x](/maps#label=food)';
  const r = rewriteMapLinks(md, '/n.md', (t, label) => ('labels' in t && t.labels.includes('Day 2') ? { to: { ...t, labels: relabel(t.labels, 'Day 2', 'Kyoto day') }, label: label === 'Day 2' ? 'Kyoto day' : undefined } : null), formatReference);
  assert.equal(r.text, '[Kyoto day](/maps#label=Kyoto%20day) [my day](/maps#label=Kyoto%20day&label=food&match=all) [x](/maps#label=food)');
  assert.equal(r.count, 2);
});

test('links in an item’s notes, its pictures and files follow moves', () => {
  const text = serializeItem(newItem('place', { notes: 'See [t](/docs/a.pdf#page=2)', files: ['/docs/a.pdf'], pictures: ['/images/x.png'] }));
  const links = itemLinks(text);
  assert.equal(links[0].dest, '/docs/a.pdf#page=2');
  assert.match(text.split('\n')[links[0].noteLine - 1], /"notes"/);
  const r = rewriteItem(text, (md) => rewriteLinks(md, '/maps/x.mapitem', '/maps/x.mapitem', [{ from: '/docs', to: '/d' }]), (p) => (p.startsWith('/docs/') ? '/d/' + p.slice(6) : null))!;
  assert.equal(r.count, 2);
  assert.deepEqual(parseItem(r.text).files, ['/d/a.pdf']);
  assert.match(parseItem(r.text).notes, /\(\/d\/a\.pdf#page=2\)/);
  const u = updateLinks('/maps/x.mapitem', text, [{ dest: '/docs/a.pdf#page=2', newDest: '/docs/a.pdf#page=3' }]);
  assert.match(parseItem(u.text).notes, /page=3/);
});

test('an item takes an identity once', () => {
  const text = serializeItem(newItem('place'));
  const with_ = addNoteId('/maps/a.mapitem', text, 'abcdefghijkl');
  assert.equal(readNoteId('/maps/a.mapitem', with_), 'abcdefghijkl');
  assert.equal(addNoteId('/maps/a.mapitem', with_, 'zzzzzzzzzzzz'), with_);
});

test('legs are planned, kept while nothing moved, and looked up only when they are roads', () => {
  const stops = [{ item: A.id }, { item: B.id }, { at: [135, 34] as [number, number] }];
  const p = planLegs(all, stops, [{ mode: 'train', minutes: 75, key: 'train,x' }, { mode: 'drive' }]);
  assert.equal(p.legs[0].minutes, 75);
  assert.equal(p.lookUp.length, 1);
  assert.equal(p.lookUp[0].index, 1);
  const done = [p.legs[0], { ...p.legs[1], key: p.lookUp[0].key, minutes: 60 }];
  const again = planLegs(all, stops, done);
  assert.equal(again.lookUp.length, 0);
  assert.equal(again.legs[1], done[1]);
  assert.match(routeText(newItem('route', { legs: done })), /km · 2 h 15 min$/);
  assert.deepEqual(planLegs(all, [{ item: 'gone' }, { item: B.id }], []).legs, [{ mode: 'drive' }]);
});

test('a flight over the Pacific goes the short way', () => {
  const line = flightLine([139.7, 35.7], [-122.4, 37.6]);
  assert.ok(line[40][0] > 180);
});

test('times as people type them', () => {
  for (const [t, m] of [['75', 75], ['1:15', 75], ['1h 15', 75], ['2 h', 120], ['1.5h', 90], ['90 min', 90], ['2 hours 5 minutes', 125]] as const) assert.equal(parseMinutes(t), m, t);
  assert.equal(parseMinutes('soon'), undefined);
});

test('google maps links', () => {
  assert.equal(googleMapsUrl(all, A.item), 'https://www.google.com/maps/search/?api=1&query=35.7%2C139.7');
  assert.equal(googleMapsUrl(all, C.item), null);
  const url = new URL(googleMapsUrl(all, newItem('route', { stops: [{ item: A.id }, { at: [1, 2] }, { item: B.id }], legs: [{ mode: 'walk' }, { mode: 'walk' }] }))!);
  assert.equal(url.searchParams.get('waypoints'), '2,1');
  assert.equal(url.searchParams.get('travelmode'), 'walking');
});

test('file names', () => {
  assert.equal(itemFileName('A/B: "c"?'), 'A B c');
  assert.equal(itemFileName('CON'), 'item CON');
  assert.equal(itemFileName('...'), 'item');
});
