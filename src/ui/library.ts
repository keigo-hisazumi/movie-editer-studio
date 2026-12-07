/**
 * ホームの中身：元動画の一覧 → 動画のトピックの一覧 → 依頼（serve の API 2：/api/sources・/api/v/<動画名>/topics・/api/jobs）。
 * - 元動画を選ぶとトピックの一覧。トピックが無ければ「トピックを作る」
 * - トピックにチェックを付けて「カットを作る」「学習させる」。カットがあるトピックは「開く」で編集画面へ
 * - 依頼の欄：処理中の手順・経過・Claude Code の報告・エラー。待ちの依頼は取り消せる。処理中があれば 3 秒、無ければ 10 秒ごとに見る。
 *   依頼が終わったら一覧を読み直す（通知はアプリの常駐が出す）
 * 前の serve（/api/sources が無い）では使わない（ホームが前の一覧を出す）。
 */
import { Api, ApiError, type JobAction, type JobItem, type SourceItem, type TopicItem } from '../lib/api';
import { clock, esc } from '../lib/fmt';

export interface LibraryHost {
  api: Api;
  openTopic(name: string, topic: number): void;
  /** 依頼を出す前に聞く（テストでは差し替える） */
  confirm?(text: string): boolean;
}

const ACTION: Record<string, string> = { topics: 'トピック', cut: 'カット', learn: '学習', short: 'ショート', scan: '一覧の更新' };
const STATUS: Record<string, string> = { queued: '待ち', running: '処理中', done: '完了', error: 'エラー' };

/** 元動画の状態のチップ（文） */
export function sourceChips(s: SourceItem): string[] {
  const out: string[] = [];
  out.push(s.transcript ? '文字起こし' : '文字起こし前');
  if (s.topics === -1) out.push('トピックが読めない');
  else if (s.topics) out.push(`トピック ${s.topics}`);
  if (s.cuts) out.push(`カット ${s.cuts}`);
  if (s.learned) out.push(`学習 ${s.learned}`);
  if (s.topic_shorts) out.push(`ショート ${s.topic_shorts}`);
  return out;
}

/** トピックの状態のチップ（文） */
export function topicChips(t: TopicItem): string[] {
  const out: string[] = [];
  if (t.cut) out.push('カット');
  if (t.revision !== null) out.push(`版 ${t.revision}（${t.by === 'human' ? '人' : 'AI'}）`);
  if (t.short) out.push('ショート');
  if (t.learned) out.push('学習');
  return out;
}

/** 経過時間（秒）を「3 分 12 秒」に */
export function elapsed(fromIso: string | undefined, now = Date.now()): string {
  if (!fromIso) return '';
  const sec = Math.max(0, Math.round((now - Date.parse(fromIso)) / 1000));
  if (!Number.isFinite(sec)) return '';
  return sec >= 60 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${sec} 秒`;
}

/** 依頼の 1 行目（何を・どの動画の・どのトピック） */
export function jobTitle(j: JobItem): string {
  const name = (j.video.split('/').pop() ?? j.video).replace(/\.[^.]+$/, '');
  const topics = j.topics?.length ? `（${j.topics.join('・')}）` : '';
  return `${name} の${ACTION[j.action] ?? j.action}${topics}`;
}

/** 次に依頼を見に行くまで（処理中・待ちがあれば 3 秒、無ければ 10 秒） */
export const pollDelay = (jobs: JobItem[]): number => (jobs.some((j) => j.status === 'queued' || j.status === 'running') ? 3000 : 10_000);

/** 前に見たときは待ち・処理中で、いま終わった依頼があるか */
export function finishedSince(prev: JobItem[], cur: JobItem[]): boolean {
  const active = new Set(prev.filter((j) => j.status === 'queued' || j.status === 'running').map((j) => j.id));
  return cur.some((j) => active.has(j.id) && (j.status === 'done' || j.status === 'error'));
}

export class Library {
  readonly el: HTMLElement;
  private readonly srcList: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly jobList: HTMLElement;
  private sources: SourceItem[] = [];
  private topics: TopicItem[] = [];
  private jobs: JobItem[] = [];
  private selected: string | null = null;
  private checked = new Set<number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = false;

  constructor(private readonly host: LibraryHost) {
    this.el = document.createElement('div');
    this.el.className = 'library';
    this.el.innerHTML = `
      <div class="sources" tabindex="0"></div>
      <div class="detail"></div>
      <div class="jobs"><div class="head">依頼</div><div class="list"></div></div>`;
    this.srcList = this.el.querySelector('.sources')!;
    this.detail = this.el.querySelector('.detail')!;
    this.jobList = this.el.querySelector('.jobs .list')!;
  }

  /** 読み込む。前の serve（/api/sources が無い）なら false */
  async load(): Promise<boolean> {
    let sources: SourceItem[];
    try {
      sources = await this.host.api.sources();
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 503)) {
        this.stop();
        return false;
      }
      throw e;
    }
    this.sources = sources;
    if (!this.selected || !sources.some((s) => s.rel === this.selected)) this.selected = sources[0]?.rel ?? null;
    this.renderSources();
    await Promise.all([this.loadTopics(), this.loadJobs()]);
    this.start();
    return true;
  }

  private current(): SourceItem | undefined {
    return this.sources.find((s) => s.rel === this.selected);
  }

  private async loadTopics(): Promise<void> {
    const s = this.current();
    this.topics = s ? await this.host.api.topics(s.name).catch(() => []) : [];
    const ids = new Set(this.topics.map((t) => t.id));
    for (const id of [...this.checked]) if (!ids.has(id)) this.checked.delete(id);
    this.renderDetail();
  }

  private async loadJobs(): Promise<void> {
    const prev = this.jobs;
    try {
      this.jobs = await this.host.api.jobs();
    } catch {
      return; // つながらない間はそのまま（次にまた見る）
    }
    this.renderJobs();
    if (finishedSince(prev, this.jobs)) {
      // 終わった依頼の結果（トピック・カットなど）を一覧に出す
      this.sources = await this.host.api.sources().catch(() => this.sources);
      this.renderSources();
      await this.loadTopics();
    }
  }

  /** 依頼を見に行き続ける（ホームが出ている間） */
  start(): void {
    this.active = true;
    this.schedule();
  }

  stop(): void {
    this.active = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.active) return;
    this.timer = setTimeout(() => {
      if (!this.active) return;
      if (this.el.isConnected && !this.el.closest('[hidden]') && document.visibilityState !== 'hidden') {
        void this.loadJobs().finally(() => this.schedule());
      } else this.schedule();
    }, pollDelay(this.jobs));
  }

  private renderSources(): void {
    if (!this.sources.length) {
      this.srcList.innerHTML = '<div class="empty">元動画がありません（元動画のフォルダ video_dir を確かめてください）</div>';
      return;
    }
    this.srcList.innerHTML = this.sources
      .map((s) => {
        const date = s.mtime.slice(0, 10);
        const chips = sourceChips(s).map((c) => `<span class="chip">${esc(c)}</span>`).join('');
        const sel = s.rel === this.selected ? ' sel' : '';
        return `<div class="src${sel}" data-rel="${esc(s.rel)}"><div class="name">${esc(s.name)}<span class="date">${esc(date)}</span></div><div class="chips">${chips}</div></div>`;
      })
      .join('');
    for (const el of this.srcList.querySelectorAll<HTMLElement>('.src')) {
      el.addEventListener('click', () => {
        if (this.selected === el.dataset.rel) return;
        this.selected = el.dataset.rel!;
        this.checked.clear();
        this.renderSources();
        void this.loadTopics();
      });
    }
  }

  private renderDetail(): void {
    const s = this.current();
    if (!s) {
      this.detail.innerHTML = '';
      return;
    }
    const running = (a: JobAction): boolean =>
      this.jobs.some((j) => j.video === s.rel && j.action === a && (j.status === 'queued' || j.status === 'running'));
    const head = `<div class="head"><b>${esc(s.name)}</b><span class="grow"></span>`;
    if (!this.topics.length) {
      this.detail.innerHTML =
        `${head}</div><div class="empty">トピックがまだありません。` +
        (running('topics') ? '作っています（下の依頼の欄）' : '文字起こしからトピックを作ります（数十分かかります）') +
        `</div><div class="actions"><button type="button" class="primary do-topics"${running('topics') ? ' disabled' : ''}>トピックを作る</button></div>`;
      this.detail.querySelector('.do-topics')!.addEventListener('click', () => void this.request('topics', []));
      return;
    }
    const rows = this.topics
      .map((t) => {
        const chips = topicChips(t).map((c) => `<span class="chip">${esc(c)}</span>`).join('');
        const points = t.points.length ? `<details><summary>${esc(t.summary || '出来事')}</summary><ul>${t.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></details>` : `<div class="summary">${esc(t.summary)}</div>`;
        const open = t.cut && t.revision !== null ? '<button type="button" class="open">開く</button>' : '';
        return (
          `<div class="topic${t.cut ? '' : ' nocut'}" data-id="${t.id}">` +
          `<input type="checkbox"${this.checked.has(t.id) ? ' checked' : ''}>` +
          `<span class="id">${t.id}</span><span class="start mono">${clock(t.start).replace(/\.\d+$/, '')}</span>` +
          `<div class="body"><div class="title">${esc(t.title)}</div>${points}</div>` +
          `<div class="chips">${chips}</div><div>${open}</div></div>`
        );
      })
      .join('');
    const n = this.checked.size;
    this.detail.innerHTML =
      `${head}<span class="sel-count">${n ? `${n} 件を選択中` : 'トピックにチェックを付けて頼む'}</span>` +
      `<button type="button" class="do-cut primary"${n ? '' : ' disabled'}>カットを作る</button>` +
      `<button type="button" class="do-learn"${n ? '' : ' disabled'}>学習させる</button></div>` +
      `<div class="topic-list">${rows}</div>`;
    for (const el of this.detail.querySelectorAll<HTMLElement>('.topic')) {
      const id = Number(el.dataset.id);
      const box = el.querySelector<HTMLInputElement>('input')!;
      box.addEventListener('change', () => {
        if (box.checked) this.checked.add(id);
        else this.checked.delete(id);
        this.renderDetail();
      });
      el.querySelector('.open')?.addEventListener('click', () => this.host.openTopic(s.name, id));
      el.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('input,button,summary')) return;
        const t = this.topics.find((x) => x.id === id);
        if (t?.cut && t.revision !== null) this.host.openTopic(s.name, id);
      });
    }
    this.detail.querySelector('.do-cut')!.addEventListener('click', () => void this.request('cut', [...this.checked]));
    this.detail.querySelector('.do-learn')!.addEventListener('click', () => void this.request('learn', [...this.checked]));
  }

  /** 依頼を出す（トピック ID は小さい順） */
  async request(action: JobAction, topics: number[]): Promise<JobItem | null> {
    const s = this.current();
    if (!s) return null;
    const ids = [...topics].sort((a, b) => a - b);
    if (action === 'learn') {
      const nocut = this.topics.filter((t) => ids.includes(t.id) && !t.cut).map((t) => t.id);
      if (nocut.length && !(this.host.confirm ?? window.confirm)(`トピック ${nocut.join('・')} にはまだカットがありません。学習させますか？`)) return null;
    }
    let job: JobItem;
    try {
      job = await this.host.api.submitJob(action, s.rel, action === 'topics' ? undefined : ids);
    } catch (e) {
      this.jobList.insertAdjacentHTML('afterbegin', `<div class="job error">依頼できませんでした：${esc(e instanceof Error ? e.message : String(e))}</div>`);
      return null;
    }
    this.checked.clear();
    if (!this.jobs.some((j) => j.id === job.id)) this.jobs = [job, ...this.jobs];
    this.renderJobs();
    this.renderDetail();
    this.schedule();
    return job;
  }

  private renderJobs(): void {
    const shown = this.jobs.filter((j) => j.action !== 'scan').slice(0, 30);
    if (!shown.length) {
      this.jobList.innerHTML = '<div class="empty">依頼はまだありません</div>';
      return;
    }
    this.jobList.innerHTML = shown
      .map((j) => {
        const from = j.origin === 'viewer' ? '<span class="chip">ビューア</span>' : '';
        const when =
          j.status === 'running' ? elapsed(j.started) : j.status === 'queued' ? '' : (j.finished ?? '').slice(5, 16).replace('T', ' ');
        const step = j.status === 'running' && j.step ? `<div class="step">${esc(j.step)}</div>` : '';
        const err = j.status === 'error' && j.error ? `<div class="err">${esc(j.error)}</div>` : '';
        const log = j.log ? `<details><summary>Claude Code の報告</summary><pre>${esc(j.log)}</pre></details>` : '';
        const cancel = j.status === 'queued' ? `<button type="button" class="cancel" data-id="${esc(j.id)}">取り消す</button>` : '';
        return (
          `<div class="job ${j.status}"><div class="line"><span class="st">${STATUS[j.status] ?? j.status}</span>` +
          `<span class="what">${esc(jobTitle(j))}</span>${from}<span class="grow"></span><span class="when">${esc(when)}</span>${cancel}</div>` +
          `${step}${err}${log}</div>`
        );
      })
      .join('');
    for (const b of this.jobList.querySelectorAll<HTMLElement>('.cancel')) {
      b.addEventListener('click', () => void this.cancel(b.dataset.id!));
    }
  }

  async cancel(id: string): Promise<void> {
    try {
      const j = await this.host.api.cancelJob(id);
      this.jobs = this.jobs.map((x) => (x.id === id ? j : x));
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      await this.loadJobs();
      return;
    }
    this.renderJobs();
    this.renderDetail();
  }
}
