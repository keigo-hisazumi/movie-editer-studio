import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceStatus } from '../src/lib/native';

const status = vi.fn<() => Promise<ServiceStatus | null>>();
const log = vi.fn<() => Promise<string>>();
const setService = vi.fn(async (..._: unknown[]) => ({}));

vi.mock('../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native')>()),
  inTauri: () => true,
  setService: (...a: unknown[]) => setService(...a),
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
    setService.mockClear();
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

describe('つなぐだけ', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setService.mockClear();
  });

  const body = (base: string, n: number, st: unknown = {}) => {
    let calls = 0;
    return { base, alive: async () => ++calls >= n, status: async () => st } as never;
  };

  it('ほかの Mac の URL なら、movie-editer のフォルダが残っていても起動せずにつなぐ', async () => {
    const p = ensureServe(body('http://mac-mini.local:8765', 1), '~/Developer/movie-editer');
    await vi.runAllTimersAsync();
    expect(await p).toBeNull();
    expect(setService).toHaveBeenCalledWith('~/Developer/movie-editer', 8765, true, 'http://mac-mini.local:8765');
  });

  it('この Mac に常駐させた本体にもつなぐだけにできる。選ばなければ今までどおり起動する', async () => {
    const p = ensureServe(body('http://127.0.0.1:8765', 1), '/x', undefined, true);
    await vi.runAllTimersAsync();
    expect(await p).toBeNull();
    expect(setService).toHaveBeenLastCalledWith('/x', 8765, true, 'http://127.0.0.1:8765');
    await ensureServe(body('http://127.0.0.1:8765', 1), '/x');
    expect(setService).toHaveBeenLastCalledWith('/x', 8765, false, '');
  });

  it('本体が起動し直す間は待つ', async () => {
    const p = ensureServe(body('http://127.0.0.1:8765', 12), '', undefined, true, 40);
    await vi.runAllTimersAsync();
    expect(await p).toBeNull();
  });

  it('つながらなければ、本体の場所に合った確かめ方を出す', async () => {
    const run = async (base: string, st: unknown = null): Promise<string | null> => {
      const p = ensureServe(body(base, Infinity, st), '', undefined, true);
      await vi.runAllTimersAsync();
      return p;
    };
    expect(await run('http://mac-mini.local:8765')).toContain('ローカルネットワーク');
    expect(await run('http://127.0.0.1:8765')).toContain('setup service');
    // 本体は答えるが、外付けのドライブを待っている
    expect(await run('http://mac-mini.local:8765', { storage: { ok: false, missing: ['RAID'], error: '' } })).toContain('「RAID」');
  });
});
