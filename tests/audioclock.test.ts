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
  createBufferSource() {
    return { buffer: null, connect: (g: unknown) => g, start() {}, stop() {}, disconnect() {} };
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
