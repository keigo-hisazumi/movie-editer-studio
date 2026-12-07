import { describe, expect, it } from 'vitest';
import { Api, type JobItem, type SourceItem, type TopicItem, type Transport } from '../src/lib/api';
import { Library, elapsed, finishedSince, jobTitle, pollDelay, sourceChips, topicChips } from '../src/ui/library';

const SRC: SourceItem = {
  name: '20261017',
  rel: '2026-10/20261017.mp4',
  size: 1,
  mtime: '2026-10-17T12:00:00+00:00',
  transcript: true,
  topics: 2,
  cuts: 1,
  learned: 0,
  topic_shorts: 1,
};
const TOPICS: TopicItem[] = [
  { id: 1, start: 0, title: '挨拶', summary: 'はじめ', points: [], cut: false, revision: null, by: null, step: null, short: false, learned: false },
  { id: 2, start: 372.4, title: 'ホラー', summary: '叫ぶ', points: ['a'], cut: true, revision: 3, by: 'human', step: 'captions', short: true, learned: false },
];
const job = (id: string, status: JobItem['status'], extra: Partial<JobItem> = {}): JobItem => ({
  id,
  origin: 'studio',
  action: 'cut',
  video: SRC.rel,
  topics: [2],
  status,
  created: '2026-12-07T00:00:00+00:00',
  ...extra,
});

/** serve の依頼の API の偽物 */
function fakeServe(opts: { old?: boolean } = {}) {
  const jobs: JobItem[] = [];
  const posted: unknown[] = [];
  const transport: Transport = async (url, method, body) => {
    const u = new URL(url);
    const json = (status: number, obj: unknown) => ({ status, body: JSON.stringify(obj) });
    if (opts.old && u.pathname === '/api/sources') return json(404, { error: '見つかりません' });
    if (u.pathname === '/api/sources') return json(200, [SRC]);
    if (u.pathname === '/api/v/20261017/topics') return json(200, TOPICS);
    if (u.pathname === '/api/jobs' && method === 'GET') return json(200, jobs);
    if (u.pathname === '/api/jobs' && method === 'POST') {
      const b = JSON.parse(body!);
      posted.push(b);
      const j = job(`j${jobs.length + 1}`, 'queued', b);
      jobs.unshift(j);
      return json(202, j);
    }
    if (u.pathname.startsWith('/api/jobs/') && method === 'DELETE') {
      const j = jobs.find((x) => x.id === u.pathname.split('/').pop())!;
      j.status = 'error';
      j.error = '取り消しました';
      return json(200, j);
    }
    return json(404, { error: '見つかりません' });
  };
  return { api: new Api('http://127.0.0.1:8765', transport), jobs, posted };
}

describe('ホームの一覧', () => {
  it('状態のチップ・依頼の文', () => {
    expect(sourceChips(SRC)).toEqual(['文字起こし', 'トピック 2', 'カット 1', 'ショート 1']);
    expect(sourceChips({ ...SRC, transcript: false, topics: null, cuts: 0, topic_shorts: 0 })).toEqual(['文字起こし前']);
    expect(topicChips(TOPICS[1])).toEqual(['カット', '版 3（人）', 'ショート']);
    expect(jobTitle(job('a', 'done', { topics: [2, 5] }))).toBe('20261017 のカット（2・5）');
    expect(jobTitle(job('a', 'done', { action: 'topics', topics: undefined }))).toBe('20261017 のトピック');
    expect(elapsed('2026-12-07T00:00:00Z', Date.parse('2026-12-07T00:03:12Z'))).toBe('3 分 12 秒');
    expect(pollDelay([job('a', 'running')])).toBe(3000);
    expect(pollDelay([job('a', 'done')])).toBe(10_000);
    expect(finishedSince([job('a', 'running')], [job('a', 'done')])).toBe(true);
    expect(finishedSince([job('a', 'done')], [job('a', 'done')])).toBe(false);
  });

  it('元動画・トピックを出し、チェックしたトピックのカットを頼み、取り消す', async () => {
    const f = fakeServe();
    const opened: [string, number][] = [];
    const lib = new Library({ api: f.api, openTopic: (n, t) => opened.push([n, t]), confirm: () => true });
    document.body.append(lib.el);
    expect(await lib.load()).toBe(true);
    lib.stop();
    expect(lib.el.querySelector('.src.sel .name')!.textContent).toContain('20261017');
    const rows = lib.el.querySelectorAll<HTMLElement>('.topic');
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector('.open')).toBeNull(); // カットが無いトピックは開けない
    (rows[1].querySelector('.open') as HTMLButtonElement).click();
    expect(opened).toEqual([['20261017', 2]]);
    const cut = (): HTMLButtonElement => lib.el.querySelector('.do-cut')!;
    expect(cut().disabled).toBe(true);
    const box = rows[1].querySelector('input')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(cut().disabled).toBe(false);
    cut().click();
    await new Promise((r) => setTimeout(r, 0));
    lib.stop();
    expect(f.posted).toEqual([{ action: 'cut', video: SRC.rel, topics: [2] }]);
    expect(lib.el.querySelector('.job.queued .what')!.textContent).toBe('20261017 のカット（2）');
    (lib.el.querySelector('.cancel') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(lib.el.querySelector('.job.error .err')!.textContent).toBe('取り消しました');
    lib.el.remove();
  });

  it('前の serve（/api/sources が無い）では false', async () => {
    const lib = new Library({ api: fakeServe({ old: true }).api, openTopic: () => undefined });
    expect(await lib.load()).toBe(false);
  });
});
