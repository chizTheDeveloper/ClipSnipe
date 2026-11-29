import test from 'node:test';
import assert from 'node:assert/strict';
import { captionSpansFromSamples, coveredShare } from '../src/source-captions.ts';

const at = (t: number, ...ys: number[]) => ({ t, boxes: ys.map((y) => [0.3, y - 0.01, 0.4, 0.02]) });

test('a text row that keeps coming back is a caption; its stretches become spans', () => {
  // subtitles at y≈0.92 from 2s to 5s (2 fps), nothing else
  const samples = Array.from({ length: 20 }, (_, i) => (i >= 4 && i <= 9 ? at(i / 2, 0.92) : at(i / 2)));
  assert.deepEqual(captionSpansFromSamples(samples), [[1.6, 5.4]]);
});

test('one-off scene text at a different height each time is not a caption', () => {
  const samples = Array.from({ length: 20 }, (_, i) => at(i / 2, ...(i % 5 === 0 ? [0.6 + i * 0.015] : [])));
  assert.deepEqual(captionSpansFromSamples(samples), []);
});

test('short gaps between caption lines merge into one span', () => {
  const samples = Array.from({ length: 20 }, (_, i) => at(i / 2, ...([2, 3, 4, 6, 7, 8].includes(i) ? [0.9] : [])));
  assert.equal(captionSpansFromSamples(samples).length, 1);
});

test('coveredShare measures how much of a line is under spans', () => {
  assert.equal(coveredShare([[1, 3]], 2, 4), 0.5);
  assert.equal(coveredShare([[1, 3]], 4, 5), 0);
  assert.equal(coveredShare([[0, 1], [1.5, 3]], 0, 3), 2.5 / 3);
});
