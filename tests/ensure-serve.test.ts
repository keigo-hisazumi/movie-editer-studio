import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const setService = vi.fn(async (..._: unknown[]) => ({}));

vi.mock('../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native')>()),
  inTauri: () => true,
  setService: (...a: unknown[]) => setService(...a),
}));

const { ensureServe } = await import('../src/ui/home');

describe('本体につなぐ（studio は本体を動かさない）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setService.mockClear();
  });

  /** alive が n 回目から true になる本体 */
  const body = (base: string, n: number, st: unknown = {}) => {
    let calls = 0;
    return { base, alive: async () => ++calls >= n, status: async () => st } as never;
  };

  it('つなぐ先をアプリに伝えてつなぐ（同じ Mac でもほかの Mac でも、起動はしない）', async () => {
    for (const base of ['http://mac-mini.local:8765', 'http://127.0.0.1:8765']) {
      const p = ensureServe(body(base, 1));
      await vi.runAllTimersAsync();
      expect(await p).toBeNull();
      expect(setService).toHaveBeenLastCalledWith(base);
    }
  });

  it('本体が起動し直す間は待つ', async () => {
    const p = ensureServe(body('http://127.0.0.1:8765', 12), undefined, 40);
    await vi.runAllTimersAsync();
    expect(await p).toBeNull();
  });

  it('つながらなければ、本体の場所に合った確かめ方を出す', async () => {
    const run = async (base: string, st: unknown = null): Promise<string | null> => {
      const p = ensureServe(body(base, Infinity, st));
      await vi.runAllTimersAsync();
      return p;
    };
    expect(await run('http://mac-mini.local:8765')).toContain('ローカルネットワーク');
    expect(await run('http://127.0.0.1:8765')).toContain('setup service');
    // 本体は答えるが、外付けのドライブを待っている
    expect(await run('http://mac-mini.local:8765', { storage: { ok: false, missing: ['RAID'], error: '' } })).toContain('「RAID」');
  });
});
