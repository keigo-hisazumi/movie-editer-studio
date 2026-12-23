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
  decodeAudioData() {
    return Promise.resolve({ duration: 60 } as AudioBuffer);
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

function setVisibility(v: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

test('画面が隠れていた後に見えるようになったら、止めている間の AudioContext を作り直す（running のまま音が出なくなるため）', async () => {
  vi.stubGlobal('AudioContext', FakeCtx);
  const now = vi.spyOn(performance, 'now');
  now.mockReturnValue(1000);
  const clock = new AudioClock();
  const renews: [string, boolean][] = [];
  clock.onRenew = (why, stuck) => renews.push([why, stuck]);
  await clock.setAudio(new ArrayBuffer(8), 0);
  expect(await clock.ready(5)).toBe(true);
  setVisibility('hidden');
  now.mockReturnValue(1500);
  setVisibility('visible'); // すぐ戻った：作り直さない
  expect(FakeCtx.made.length).toBe(1);
  setVisibility('hidden');
  now.mockReturnValue(60_000);
  setVisibility('visible');
  expect(FakeCtx.made.length).toBe(2);
  expect(FakeCtx.made[0].state).toBe('closed');
  expect(renews.length).toBe(1);
  expect(renews[0][1]).toBe(false); // 念のための作り直し（記録には書かない）
  expect(await clock.ready(5)).toBe(true);
  expect(clock.covers([{ s: 1, e: 2 }])).toBe(true); // 読んだ音はそのまま
  clock.destroy();
  now.mockRestore();
  setVisibility('visible');
});

test('再生中に戻ってきたら、作り直した出力でいまの位置から鳴らし直す', async () => {
  vi.stubGlobal('AudioContext', FakeCtx);
  const now = vi.spyOn(performance, 'now');
  now.mockReturnValue(0);
  const clock = new AudioClock();
  await clock.setAudio(new ArrayBuffer(8), 0);
  expect(await clock.ready(5)).toBe(true);
  clock.start([{ s: 0, e: 30 }], 0);
  const old = FakeCtx.made[0];
  old.currentTime = 5; // 5 秒鳴らした
  now.mockReturnValue(5000);
  expect(clock.elapsed()).toBeCloseTo(5, 2);
  clock.refresh('テスト');
  const fresh = FakeCtx.made[1];
  expect(old.state).toBe('closed');
  await Promise.resolve();
  expect(fresh.state).toBe('running');
  // 新しい出力の時刻が進むまでは壁の時計で進める
  now.mockReturnValue(5500);
  expect(clock.elapsed()).toBeCloseTo(5.5, 2);
  fresh.currentTime = 0.1;
  now.mockReturnValue(5600);
  const at = clock.elapsed()!;
  expect(at).toBeCloseTo(5.6, 2);
  expect(fresh.starts.length).toBe(1);
  const [, offset] = fresh.starts[0];
  expect(offset).toBeCloseTo(at + 0.06, 2); // いまの位置（＋余裕）から
  clock.destroy();
  now.mockRestore();
});

test('ほかのアプリ（Premiere など）から戻ってきたら、AudioContext を作り直す', async () => {
  vi.stubGlobal('AudioContext', FakeCtx);
  const now = vi.spyOn(performance, 'now');
  now.mockReturnValue(10_000);
  const clock = new AudioClock();
  await clock.setAudio(new ArrayBuffer(8), 0);
  expect(await clock.ready(5)).toBe(true);
  window.dispatchEvent(new Event('blur'));
  now.mockReturnValue(11_000);
  window.dispatchEvent(new Event('focus')); // すぐ戻った：作り直さない
  expect(FakeCtx.made.length).toBe(1);
  window.dispatchEvent(new Event('blur'));
  now.mockReturnValue(100_000);
  window.dispatchEvent(new Event('focus'));
  expect(FakeCtx.made.length).toBe(2);
  expect(FakeCtx.made[0].state).toBe('closed');
  clock.destroy();
  now.mockRestore();
});
