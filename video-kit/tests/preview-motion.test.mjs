import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMotionSamples } from '../WORK/modules/video/preview-motion.mjs';

const beats = [
  { id: 'S01', beatId: 'B01', start: 0, end: 3, duration: 3, frames: 90 },
  { id: 'S02', beatId: 'B02', start: 3, end: 7, duration: 4, frames: 120 },
  { id: 'S03', beatId: 'B03', start: 7, end: 10, duration: 3, frames: 90 },
];

test('buildMotionSamples computes default 4 intra-beat fractions and supports custom times', () => {
  const res = buildMotionSamples({ mode: 'beat', beats, fps: 30, id: 'B02' });
  assert.equal(res.mode, 'beat');
  assert.equal(res.samples.length, 4);
  assert.deepEqual(res.samples.map(s => s.localT), [0.48, 1.52, 2.6, 3.6]);
  assert.deepEqual(res.samples.map(s => s.globalT), [3.48, 4.52, 5.6, 6.6]);
  assert.ok(res.samples.every(s => s.beatId === 'B02'));

  const custom = buildMotionSamples({ mode: 'beat', beats, fps: 30, id: 'S01', times: [0.1, 1.5] });
  assert.equal(custom.samples.length, 2);
  assert.deepEqual(custom.samples.map(s => s.globalT), [0.1, 1.5]);

  assert.throws(() => buildMotionSamples({ mode: 'beat', beats, fps: 30, id: 'S01', times: [0, 1, 2, 2.5, 2.9] }), /最多支持 4/);
  assert.throws(() => buildMotionSamples({ mode: 'beat', beats, fps: 30, id: 'S99' }), /段号不存在/);
});

test('buildMotionSamples computes exact boundary 4-frame transition window and rejects non-adjacent beats', () => {
  const res = buildMotionSamples({ mode: 'transition', beats, fps: 30, fromId: 'B01', toId: 'B02' });
  assert.equal(res.mode, 'transition');
  assert.equal(res.boundary, 3);
  assert.equal(res.samples.length, 4);
  assert.equal(res.samples[0].beatId, 'B01');
  assert.ok(Math.abs(res.samples[0].globalT - 2.65) < 1e-4);
  assert.equal(res.samples[1].beatId, 'B01');
  assert.ok(Math.abs(res.samples[1].globalT - (3 - 1 / 30)) < 1e-4);
  assert.equal(res.samples[2].beatId, 'B02');
  assert.equal(res.samples[2].globalT, 3);
  assert.equal(res.samples[2].localT, 0);
  assert.equal(res.samples[3].beatId, 'B02');
  assert.ok(Math.abs(res.samples[3].globalT - 3.35) < 1e-4);

  assert.throws(() => buildMotionSamples({ mode: 'transition', beats, fps: 30, fromId: 'B01', toId: 'B03' }), /不相邻/);
  assert.throws(() => buildMotionSamples({ mode: 'transition', beats, fps: 30, fromId: 'B02', toId: 'B01' }), /不相邻/);
});
