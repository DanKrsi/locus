import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newItem, type MapEntry } from './mapitem.ts';
import { phoneItems, phonePage, phonePictures } from './phone.ts';

const e = (id: string, item: MapEntry['item']): MapEntry => ({ id, path: `/maps/${item.name}.mapitem`, item });
const shrine = e('aaaaaaaaaaa1', newItem('place', { name: 'Shrine <1>', at: [135.7, 34.9], labels: ['Day 2'], date: '2027-04-02', time: '08:00', pictures: ['/maps/a.png'], notes: 'Go **early**, see [the hall](/docs/a.pdf#page=2) and [Hotel](/maps/Hotel.mapitem#id=aaaaaaaaaaa3)', files: ['/docs/tickets.pdf'] }));
const ramen = e('aaaaaaaaaaa2', newItem('place', { name: 'Ramen', at: [135.8, 35], labels: ['Day 2'] }));
const hotel = e('aaaaaaaaaaa3', newItem('place', { name: 'Hotel', at: [135.9, 35], date: '2027-04-01' }));
const other = e('aaaaaaaaaaa4', newItem('place', { name: 'Unrelated', at: [1, 1] }));
const route = e('aaaaaaaaaaa5', newItem('route', { name: 'Loop', stops: [{ item: shrine.id }, { item: ramen.id }], legs: [{ mode: 'walk', km: 4.2, minutes: 51 }] }));
const all = [other, ramen, shrine, hotel, route];
const note = { path: '/Trip.md', markdown: '# Trip\n\nMorning at [the shrine](</maps/Shrine 1.mapitem#id=aaaaaaaaaaa1>), rest of [Day 2](/maps#label=Day%202), [walk](/maps/Loop.mapitem#id=aaaaaaaaaaa5), [paper](/docs/x.pdf), [site](https://example.com).\n\n![pic](pics/b.png)' };

test('the page holds what the note cites, and what that leads to, by date', () => {
  assert.deepEqual(phoneItems(all, note).map((x) => x.item.name), ['Hotel', 'Shrine <1>', 'Ramen', 'Loop'].sort((a, b) => phoneItems(all, note).findIndex((x) => x.item.name === a) - phoneItems(all, note).findIndex((x) => x.item.name === b)));
  assert.equal(phoneItems(all, note)[0].item.name, 'Hotel');
  assert.equal(phoneItems(all, note).length, 4);
  assert.equal(phoneItems(all).length, 5);
  assert.deepEqual(phonePictures(all, note), ['/pics/b.png', '/maps/a.png']);
});

test('links go to cards, files become words, and every place opens in Google Maps', () => {
  const html = phonePage({ title: 'Trip', note, entries: all, pictures: { '/maps/a.png': 'data:image/jpeg;base64,AAAA', '/pics/b.png': 'data:image/jpeg;base64,BBBB' }, from: 'W' });
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const [, to] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(to), `#${to} exists`);
  assert.match(html, /<a href="#item-2"[^>]*>the shrine<\/a>/);
  assert.match(html, /<a href="#set-1"[^>]*>Day 2<\/a>/);
  assert.ok(html.includes('Shrine &lt;1&gt;') && !html.includes('Shrine <1>'));
  assert.ok(!html.includes('/docs/x.pdf') && html.includes('paper') && html.includes('https://example.com'));
  assert.equal(html.match(/Open in Google Maps/g)?.length, 4);
  assert.match(html, /Walk · 4\.2 km · 51 min/);
  assert.ok(html.includes('BBBB') && html.includes('AAAA') && html.includes('tickets.pdf'));
  assert.ok(!html.includes('Unrelated') && !html.includes('file:'));
});

test('without a note it is everything on the map', () => {
  const html = phonePage({ title: 'Japan', entries: all, pictures: {}, from: 'W' });
  assert.match(html, /<h1>Japan<\/h1>/);
  assert.ok(html.includes('Unrelated'));
});
