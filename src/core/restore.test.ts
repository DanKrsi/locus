import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairById, planFrom } from './restore.ts';
import type { FileChange } from '../shared/api.ts';

const skip = (p: string) => p.startsWith('/.locus/');
const yes = async () => true;
const no = async () => false;
const changes: FileChange[] = [
  { path: '/a.md', kind: 'modified' },
  { path: '/gone.pdf', kind: 'deleted' },
  { path: '/fresh.md', kind: 'added' },
  { path: '/loose.md', kind: 'untracked' },
  { path: '/new name.md', from: '/old name.md', kind: 'renamed' },
  { path: '/.locus/x.json', kind: 'modified' },
];

test('the whole workspace: old names come back, what is new is extra, and .locus is left out', async () => {
  assert.deepEqual(await planFrom(changes, null, yes, skip), {
    changed: [{ path: '/a.md', from: '/a.md' }],
    back: [{ path: '/gone.pdf', from: '/gone.pdf' }, { path: '/old name.md', from: '/old name.md' }],
    extra: ['/fresh.md', '/loose.md', '/new name.md'],
  });
});

test('a renamed note on its own keeps the name it has now, asked for by either name', async () => {
  for (const p of ['/old name.md', '/new name.md'])
    assert.deepEqual(await planFrom(changes, [p], yes, skip), { changed: [{ path: '/new name.md', from: '/old name.md' }], back: [], extra: [] });
});

test('files that only look alike stay two files', async () => {
  assert.deepEqual(await planFrom(changes, ['/old name.md'], no, skip), { changed: [], back: [{ path: '/old name.md', from: '/old name.md' }], extra: [] });
  assert.deepEqual(await planFrom(changes, ['/new name.md'], no, skip), { changed: [], back: [], extra: [] });
});

test('a note that went and one that came are one note when they carry the same identity', async () => {
  const list: FileChange[] = [
    { path: '/b.md', kind: 'added' },
    { path: '/copy.md', kind: 'added' },
    { path: '/a.md', kind: 'deleted' },
    { path: '/other.md', kind: 'deleted' },
    { path: '/x.pdf', kind: 'deleted' },
  ];
  const ids: Record<string, string> = { '/a.md': 'one', '/b.md': 'one', '/copy.md': 'one' };
  const id = async (p: string) => ids[p];
  assert.deepEqual(await pairById(list, id, id), [
    { path: '/b.md', from: '/a.md', kind: 'renamed' },
    { path: '/copy.md', kind: 'added' },
    { path: '/other.md', kind: 'deleted' },
    { path: '/x.pdf', kind: 'deleted' },
  ]);
});
