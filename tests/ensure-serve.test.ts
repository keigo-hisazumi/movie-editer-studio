import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceStatus } from '../src/lib/native';

const status = vi.fn<() => Promise<ServiceStatus | null>>();
const log = vi.fn<() => Promise<string>>();

vi.mock('../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native')>()),
  inTauri: () => true,
  setService: vi.fn(async () => ({})),
  serviceStatus: () => status(),
  serveLog: () => log(),
}));

const { ensureServe } = await import('../src/ui/home');

const st = (mode: string, message = ''): ServiceStatus => ({ mode, message }) as ServiceStatus;

/** alive が n 回目から true になる Api */
const fakeApi = (n: number) => {
  let calls = 0;
  return { base: 'http://127.0.0.1:8765', alive: async () => ++calls >= n } as never;
};

describe('serve につながるまで待つ', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    status.mockReset();
    log.mockReset();
  });

  it('起動時の確かめが 30 秒を超えても待ち、その様子を知らせる', async () => {
    status.mockResolvedValue(st('setup', '起動時の確認をしています'));
    const waits: string[] = [];
    // 確かめに 45 秒（180 回）かかってからつながる
    const p = ensureServe(fakeApi(182), '~/Developer/movie-editer', (m) => waits.push(m));
    await vi.runAllTimersAsync();
    expect(await p).toBeNull();
    expect(waits[0]).toContain('起動時の確認');
  });

  it('起動しないまま 60 秒たったら、記録が空でも常駐の様子を出す', async () => {
    status.mockResolvedValue(st('starting'));
    log.mockResolvedValue('');
    const p = ensureServe(fakeApi(Infinity), '~/Developer/movie-editer');
    await vi.runAllTimersAsync();
    expect(await p).toBe('serve が起動しませんでした：（出力なし）');
  });

  it('準備が足りなければすぐ知らせる', async () => {
    status.mockResolvedValue(st('setup', '準備が終わっていません'));
    const p = ensureServe(fakeApi(Infinity), '~/Developer/movie-editer');
    await vi.runAllTimersAsync();
    expect(await p).toContain('準備・確認');
  });
});
