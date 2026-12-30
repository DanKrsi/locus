import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnWidths, delimiterCells, dragWidths, insertWidth, wholeWidths } from './tablewidths.ts';

const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
const sum = (w: number[]) => w.reduce((a, b) => a + b, 0);

test('widths are written in the alignment line and read back', () => {
  for (const w of [[25, 75], [20, 30], [6, 6, 88], [100], [33, 33, 33]])
    assert.deepEqual(columnWidths(line(delimiterCells(w.map((_, i) => ['---', ':---', ':---:'][i % 3]), w))), w);
  assert.equal(line(delimiterCells([':' + '-'.repeat(40), '-'.repeat(60) + ':'], null)), '| :--- | ---: |');
});

test('ordinary tables have no widths, however their lines are padded', () => {
  for (const l of ['| --- | --- |', '|---|---|', '|-------|------------|', '| :---------------- | ---: |', '--- | ---']) assert.equal(columnWidths(l), null, l);
});

test('dragging: the table grows to the note, then the columns to the right give way', () => {
  assert.deepEqual(dragWidths([20, 20, 20], 0, 10), [30, 20, 20]);
  assert.deepEqual(dragWidths([30, 40, 30], 0, 20), [50, 20, 30]);
  assert.deepEqual(dragWidths([30, 40, 30], 0, 90), [88, 6, 6]);
  assert.deepEqual(dragWidths([30, 40, 30], 2, 10), [30, 40, 30]);
  assert.deepEqual(dragWidths([30, 40, 30], 1, -90), [30, 6, 30]);
});

test('whole widths fit the note, and a new column finds room', () => {
  assert.equal(sum(wholeWidths([33.6, 33.6, 33.6])!), 100);
  assert.equal(wholeWidths(Array(17).fill(3)), null);
  assert.deepEqual(insertWidth([30, 30], 1, 0), [30, 15, 30]);
  assert.deepEqual(insertWidth([60, 40], 1, 0), [30, 30, 40]);
});
