import { describe, expect, it, vi } from 'vitest';
import type { VideoData } from 'movie-editer-viewer/src/types';
import { Api, type JobItem, type SourceItem, type Transport, type VideoDoc } from '../src/lib/api';
import { finishedSince, Pages, pollDelay, routeOf, toRequest, toSourcesDoc } from '../src/ui/pages';
import { scopeCss } from '../src/ui/scope-css';

const SRC: SourceItem = {
  name: '20261017',
  rel: '2026-10/20261017.mp4',
  size: 1,
  mtime: '2026-10-17T12:00:00+00:00',
  transcript: true,
  topics: 2,
  cuts: 1,
  learned: 0,
  topic_shorts: 0,
};
const SRC2: SourceItem = { ...SRC, name: '20261020', rel: '2026-10/20261020.mp4', transcript: false, topics: null, cuts: 0 };

const DATA: VideoData = {
  schema: 2,
  name: '20261017',
  updated: '2026-10-17T12:00:00+00:00',
  stream_length: 900,
  topics: [
    { id: 1, start: 0, title: '雑談', summary: '', points: [] },
    { id: 2, start: 300, title: 'ゲーム', summary: '', points: ['叫ぶ'] },
  ],
  topics_error: '',
  legacy_topics: false,
  cuts: [],
  cuts_error: '',
  topic_cuts: [
    {
      name: 'topic_02', topic: 2, files: ['20261017_topic_02_cut.xml'], adjusted: null, adjusted_mtime: null, memo: null,
      cut: {
        topic: 2, title: 'ゲームで叫ぶ', titles: ['ゲームで叫ぶ'], heading: '[叫ぶ]', summary: '', reason: '', start: '00:05:00.000',
        end: '00:07:00.000', duration: 75, removed: {}, cuts: [['00:05:00.000', '00:05:30.000']], drop: [], files: [], made: '',
      },
    },
  ],
};
const DOC: VideoDoc = {
  schema: 2, name: '20261017', updated: DATA.updated, published: DATA.updated, topics_count: 2, shorts_count: 0, cuts_count: 1, sig: 'x',
  data: JSON.stringify(DATA),
};

const job = (id: string, status: JobItem['status'], extra: Partial<JobItem> = {}): JobItem => ({
  id, origin: 'studio', action: 'cut', video: SRC.rel, topics: [2], status, created: '2026-12-07T00:00:00+00:00', ...extra,
});

/** serve の偽物（old なら /api/viewer が無い前の serve） */
function fakeServe(opts: { old?: boolean } = {}) {
  const jobs: JobItem[] = [];
  const posted: unknown[] = [];
  const deleted: string[] = [];
  let data = DATA;
  const transport: Transport = async (url, method, body) => {
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname);
    const json = (status: number, obj: unknown) => ({ status, body: JSON.stringify(obj) });
    if (p === '/api/sources') return json(200, [SRC, SRC2]);
    if (p === '/api/jobs' && method === 'GET') return json(200, jobs);
    if (p === '/api/jobs' && method === 'POST') {
      const b = JSON.parse(body!);
      posted.push(b);
      const j = job(`j${jobs.length + 1}`, 'queued', b);
      jobs.unshift(j);
      return json(202, j);
    }
    if (p.startsWith('/api/jobs/') && method === 'DELETE') {
      const j = jobs.find((x) => x.id === p.split('/').pop())!;
      j.status = 'error';
      j.error = '取り消しました';
      return json(200, j);
    }
    if (opts.old) return json(404, { error: '見つかりません' });
    if (p.startsWith('/api/v/') && method === 'DELETE') {
      deleted.push(p);
      data = { ...data, topic_cuts: [] };
      return json(200, { deleted: 'topic_02', trash: '/Users/k/.Trash/topic_02' });
    }
    if (p === '/api/viewer/videos') return json(200, [DOC]);
    if (p === '/api/viewer/learning') return json(200, { updated: '', cut: '', short: '' });
    if (p === '/api/viewer/v/20261017') return json(200, { ...DOC, data: JSON.stringify(data) });
    if (p.startsWith('/api/viewer/v/')) return json(404, { error: '動画がありません: x' });
    return json(404, { error: '見つかりません' });
  };
  return { api: new Api('http://127.0.0.1:8765', transport), jobs, posted, deleted };
}

function mount(opts: { old?: boolean; confirm?: (t: string) => boolean } = {}) {
  const serve = fakeServe(opts);
  const openTopic = vi.fn();
  const pages = new Pages({ api: serve.api, openTopic, confirm: opts.confirm ?? (() => true) });
  const root = document.createElement('div');
  root.className = 'vw';
  root.append(pages.crumb, pages.nav, pages.body);
  document.body.replaceChildren(root);
  return { ...serve, pages, openTopic, body: pages.body };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('ビューアの CSS を .vw の中だけにする', () => {
  it('ダークモードだけ：prefers-color-scheme:dark の中身はいつも使う', () => {
    expect(scopeCss(':root{--bg:#fff}\n@media (prefers-color-scheme:dark){:root{--bg:#000}}')).toBe('.vw{--bg:#fff}\n.vw{--bg:#000}');
  });
  it(':root・body は .vw に、ほかは頭に .vw を付ける（@media の中も）', () => {
    const css = '/* x */:root{--a:1}\nbody{margin:0}\na,b>c{color:red}\n@media (max-width:640px){:root{--a:2}td{display:block}}';
    expect(scopeCss(css)).toBe('.vw{--a:1}\n.vw{margin:0}\n.vw a,.vw b>c{color:red}\n@media (max-width:640px){.vw{--a:2}\n.vw td{display:block}}');
  });
});

describe('serve のデータをビューアの形にする', () => {
  it('依頼・元動画の一覧', () => {
    const r = toRequest(job('a', 'done'));
    expect(r.created?.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(r.by).toBe('studio');
    expect(JSON.parse(toSourcesDoc([SRC]).data)).toEqual([SRC]);
  });
  it('リンクの行き先', () => {
    expect(routeOf('?v=20261017#topics')).toEqual({ route: { kind: 'video', name: '20261017' }, hash: 'topics' });
    expect(routeOf('?')).toEqual({ route: { kind: 'index' }, hash: '' });
    expect(routeOf('https://example.com/')).toBeNull();
  });
  it('依頼を見る間隔・終わった依頼', () => {
    expect(pollDelay([job('a', 'running')])).toBe(3000);
    expect(pollDelay([job('a', 'done')])).toBe(10_000);
    expect(finishedSince([job('a', 'running')], [job('a', 'done')])).toBe(true);
    expect(finishedSince([job('a', 'done')], [job('a', 'done')])).toBe(false);
  });
});

describe('ホームの一覧（ビューアと同じ画面）', () => {
  it('元動画・出力一覧・学習を出し、「トピックを作る」で依頼を出す', async () => {
    const m = mount();
    expect(await m.pages.load()).toBe(true);
    m.pages.stop();
    expect(m.body.querySelector('#sources')?.textContent).toContain('元動画（2 本）');
    expect(m.body.querySelector('#outputs')).not.toBeNull();
    expect(m.body.querySelector('#learning')).not.toBeNull();
    expect(m.pages.nav.textContent).toContain('出力一覧');
    m.body.querySelector<HTMLButtonElement>('button[data-request=topics][data-video="2026-10/20261020.mp4"]')!.click();
    await tick();
    expect(m.posted).toEqual([{ action: 'topics', video: '2026-10/20261020.mp4' }]);
    // 待ちの依頼は取り消せる
    const cancel = m.body.querySelector<HTMLButtonElement>('button[data-cancel=j1]')!;
    expect(cancel).not.toBeNull();
    cancel.click();
    await tick();
    await tick();
    expect(m.jobs[0].status).toBe('error');
    m.pages.stop();
  });

  it('動画名のリンクで動画のページに移り、カットを頼む・編集画面を開く', async () => {
    const m = mount();
    await m.pages.load();
    m.body.querySelector<HTMLAnchorElement>('a[href="?v=20261017"]')!.click();
    await tick();
    await tick();
    m.pages.stop();
    expect(m.pages.route).toEqual({ kind: 'video', name: '20261017' });
    expect(m.body.querySelector('h1')?.textContent).toBe('20261017');
    expect(m.pages.crumb.textContent).toBe('出力一覧 / 20261017');
    const box = m.body.querySelector<HTMLInputElement>('input[data-topic="1"]')!;
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    const cut = m.body.querySelector<HTMLButtonElement>('button[data-stage=cut]')!;
    expect(cut.disabled).toBe(false);
    cut.click();
    await tick();
    expect(m.posted).toEqual([{ action: 'cut', video: SRC.rel, topics: [1] }]);
    // カットのあるトピック（表とカードの 2 か所）に「開く」
    const open = m.body.querySelectorAll<HTMLButtonElement>('button[data-open="2"]');
    expect(open.length).toBe(2);
    open[1].click();
    expect(m.openTopic).toHaveBeenCalledWith('20261017', 2);
    m.pages.stop();
  });

  it('「削除」は確かめてから topic_XX/ をゴミ箱に移し、一覧を読み直す', async () => {
    const asked: string[] = [];
    let ok = false;
    const m = mount({ confirm: (t) => (asked.push(t), ok) });
    await m.pages.go({ kind: 'video', name: '20261017' });
    m.pages.stop();
    const del = m.body.querySelectorAll<HTMLButtonElement>('button[data-delete="2"]');
    expect(del.length).toBe(2);
    expect(m.body.querySelector('button[data-delete="1"]')).toBeNull();
    del[1].click();
    await tick();
    expect(asked[0]).toContain('topic_02/');
    expect(asked[0]).toContain('ゴミ箱');
    expect(m.deleted).toEqual([]);
    ok = true;
    expect(await m.pages.remove('20261017', 2)).toBe(true);
    m.pages.stop();
    expect(m.deleted).toEqual(['/api/v/20261017/t/2']);
    expect(m.body.querySelector('button[data-delete="2"]')).toBeNull();
    expect(m.body.querySelector('button[data-open="2"]')).toBeNull();
  });

  it('依頼が待ち・処理中のトピックは「削除」を押せない', async () => {
    const m = mount();
    m.jobs.push(job('j9', 'running', { action: 'learn', topics: [2] }));
    await m.pages.go({ kind: 'video', name: '20261017' });
    m.pages.stop();
    const del = m.body.querySelectorAll<HTMLButtonElement>('button[data-delete="2"]');
    expect([...del].every((b) => b.disabled)).toBe(true);
  });

  it('「声を作り直す」は確かめてから voice の依頼を出し、作り直し中は押せない', async () => {
    const asked: string[] = [];
    const m = mount({ confirm: (t) => (asked.push(t), true) });
    await m.pages.go({ kind: 'video', name: '20261017' });
    m.pages.stop();
    const btn = m.body.querySelector<HTMLButtonElement>('button[data-voice]')!;
    expect(btn.disabled).toBe(false);
    btn.click();
    await tick();
    await tick();
    m.pages.stop();
    expect(asked[0]).toContain('作り直します');
    expect(asked[0]).toContain('前の声のまま'); // 前のファイルは残るので、作ったショートの声は変わらない
    expect(m.posted).toEqual([{ action: 'voice', video: SRC.rel }]);
    expect(m.body.querySelector<HTMLButtonElement>('button[data-voice]')!.disabled).toBe(true);
  });

  it('前の serve では更新を促す', async () => {
    const m = mount({ old: true });
    expect(await m.pages.load()).toBe(false);
    expect(m.body.textContent).toContain('serve が古い');
  });
});

describe('ネイティブのダイアログ', () => {
  it('window.confirm・alert・prompt は使わない（Tauri では dialog の権限で止められ「not allowed by ACL」になる）', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') ? [join(d, e.name)] : []));
    const bad = walk('src').filter((f) => /window\.(confirm|alert|prompt)\(/.test(readFileSync(f, 'utf8')));
    expect(bad).toEqual([]);
  });
});
