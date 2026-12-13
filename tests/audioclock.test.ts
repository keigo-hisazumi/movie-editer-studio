import { afterEach, expect, test, vi } from 'vitest';
import { AudioClock } from '../src/editor/audioclock';

/** 試しの AudioContext：stuck なら resume しても動かない（WebKit で出力の機器が変わった後などに起きる） */
class FakeCtx {
  static made: FakeCtx[] = [];
  static stuck = 0; // 先に作るこの数だけ動かない
  state: AudioContextState = 'suspended';
  currentTime = 0;
  baseLatency = 0;
  destination = {};
  onstatechange: (() => void) | null = null;
  readonly stuck: boolean;
  constructor() {
    this.stuck = FakeCtx.made.length < FakeCtx.stuck;
    FakeCtx.made.push(this);
  }
  resume() {
    if (this.stuck) return new Promise<void>(() => undefined); // 返事が来ない
    this.state = 'running';
    return Promise.resolve();
  }
  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
  static durations: number[] = [];
  decodeAudioData() {
    return Promise.resolve({ duration: FakeCtx.durations.shift() ?? 60 } as AudioBuffer);
  }
  createConstantSource() {
    return { offset: { value: 0 }, connect() {}, start() {}, stop() {} };
  }
  starts: number[][] = [];
  createBufferSource() {
    const starts = this.starts;
    return { buffer: null, connect: (g: unknown) => g, start: (...a: number[]) => void starts.push(a), stop() {}, disconnect() {} };
  }
  createGain() {
    const g = { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect: () => g };
    return g;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeCtx.made = [];
  FakeCtx.stuck = 0;
  FakeCtx.durations = [];
});

test('動かない AudioContext は作り直して、読んだ音はそのまま使う', async () => {
  FakeCtx.stuck = 1;
  vi.stubGlobal('AudioContext', FakeCtx);
  const clock = new AudioClock();
  const renews: string[] = [];
  clock.onRenew = (why) => renews.push(why);
  await clock.setAudio(new ArrayBuffer(8), 0);
  expect(await clock.ready(5)).toBe(true);
  expect(FakeCtx.made.length).toBe(2);
  expect(FakeCtx.made[0].state).toBe('closed');
  expect(renews.length).toBe(1);
  expect(clock.running).toBe(true);
  expect(clock.covers([{ s: 1, e: 2 }])).toBe(true);
  clock.destroy();
});

test('閉じた後に音声を読み終えても、AudioContext を作らない', async () => {
  vi.stubGlobal('AudioContext', FakeCtx);
  const clock = new AudioClock();
  clock.destroy();
  await clock.setAudio(new ArrayBuffer(8), 0);
  expect(FakeCtx.made.length).toBe(0);
  expect(clock.running).toBe(false);
});

test('元動画の表示：読んだ音声（トピックの区間の前後）の外まで再生しても、中の所は鳴らす', async () => {
  vi.stubGlobal('AudioContext', FakeCtx);
  const clock = new AudioClock();
  await clock.setAudio(new ArrayBuffer(8), 100); // 100〜160 秒の音声
  expect(await clock.ready(5)).toBe(true);
  const plan = [{ s: 130, e: 3600 }]; // 元動画の表示は終わりまで
  expect(clock.covers(plan)).toBe(true);
  expect(clock.covers([{ s: 200, e: 3600 }])).toBe(false);
  clock.start(plan, 0);
  const ctx = FakeCtx.made[0];
  expect(ctx.starts.length).toBe(1);
  const [, offset, dur] = ctx.starts[0];
  expect(offset).toBeCloseTo(30.06, 5); // 130 秒（＋鳴らし始めるまでの余裕）から
  expect(dur).toBeCloseTo(29.94, 5); // 160 秒（読んだ音声の終わり）まで
  clock.destroy();
});

test('元動画の表示：読み足した音声は、重なる所を除いて再生中でも鳴らす', async () => {
  vi.stubGlobal('AudioContext', FakeCtx);
  const clock = new AudioClock();
  FakeCtx.durations = [60, 120];
  await clock.setAudio(new ArrayBuffer(8), 100); // 100〜160 秒
  expect(await clock.ready(5)).toBe(true);
  clock.start([{ s: 130, e: 3600 }], 0);
  const ctx = FakeCtx.made[0];
  expect(ctx.starts.length).toBe(1);
  await clock.addAudio(new ArrayBuffer(8), 150); // 150〜270 秒を読み足す。150〜160 は読んだ音声と重なる
  expect(clock.loadedRanges).toEqual([
    [100, 160],
    [160, 270],
  ]);
  expect(ctx.starts.length).toBe(2);
  const [when, offset, dur] = ctx.starts[1];
  expect(when).toBeCloseTo(30, 5); // 並びの 30 秒め（元動画の 160 秒）から
  expect(offset).toBeCloseTo(10, 5); // 読み足した音声の 10 秒め
  expect(dur).toBeCloseTo(110, 5);
  clock.destroy();
});
