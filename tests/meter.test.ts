import { expect, test } from 'vitest';
import { PlayMeter, statsLine } from '../src/editor/meter';

test('再生の記録：出したコマ・平均の fps・止まって見えた回数と最長の間・始まるまで', () => {
  const m = new PlayMeter(1000);
  // 1100 ms に最初のコマ、その後 30fps で 30 コマ、1 回だけ 200 ms 空く
  let t = 1100;
  m.frame(t);
  for (let i = 0; i < 30; i++) {
    t += i === 10 ? 200 : 1000 / 30;
    m.frame(t);
  }
  m.event('hold');
  m.event('miss');
  m.event('miss');
  const s = m.finish(5);
  expect(s.startMs).toBe(100);
  expect(s.shown).toBe(31);
  expect(s.stalls).toBe(1);
  expect(s.maxGapMs).toBe(200);
  expect(s.holds).toBe(1);
  expect(s.misses).toBe(2);
  expect(s.dropped).toBe(5);
  expect(s.fps).toBeCloseTo(30 / (s.seconds), 5);
  expect(statsLine(s)).toContain('止まって見えた 1 回（最長 200 ms）');
  expect(statsLine(s)).toContain('落としたコマ 5');
  expect(statsLine(s)).toContain('始まるまで 100 ms');
});

test('再生の記録：コマが 1 つも出なければ、始まるまでは無し・fps は 0', () => {
  const s = new PlayMeter(0).finish(null);
  expect(s.startMs).toBeNull();
  expect(s.fps).toBe(0);
  expect(statsLine(s)).not.toContain('落としたコマ');
});
