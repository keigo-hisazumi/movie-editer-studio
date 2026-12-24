/**
 * ホームの一覧：ビューア（movie-editer-viewer）と同じ画面を、ビューアのコード（render・sources・stages・learning・fold）で描く。
 * データは Firestore でなく serve から読む（ビューアが Firestore から読むものと同じ形）：
 * - 出力一覧・動画：GET /api/viewer/videos・/api/viewer/v/<動画名>（VideoDoc）
 * - 学び：GET /api/viewer/learning（LearningDoc）
 * - 元動画：GET /api/sources（SourceItem[]。ビューアの SourcesDoc に包む）
 * - 依頼：GET /api/jobs（JobItem[]。ビューアの RequestDoc にする）。ボタンは Firestore に書く代わりに POST /api/jobs
 * studio だけのもの：カットのあるトピック・カットのカードの「開く」（編集画面）と「削除」（ボツにしたカットの topic_XX/ を
 * ゴミ箱に移す）、待ちの依頼の「取り消す」。
 * 依頼は処理中・待ちがあれば 3 秒、無ければ 10 秒ごとに見て、終わったら（と 30 秒ごとに）一覧を読み直す。
 */
import { FoldState, reveal } from 'movie-editer-viewer/src/fold';
import { esc } from 'movie-editer-viewer/src/format';
import { learningBody } from 'movie-editer-viewer/src/learning';
import { indexBody, videoBody } from 'movie-editer-viewer/src/render';
import { sourcesBody } from 'movie-editer-viewer/src/sources';
import { topicCuts, videoRequests, type StageCtx } from 'movie-editer-viewer/src/stages';
import viewerCss from 'movie-editer-viewer/src/style.css?raw';
import type { RequestDoc, SourcesDoc, VideoData } from 'movie-editer-viewer/src/types';
import { Api, ApiError, type JobAction, type JobItem, type LearningDoc, type SourceItem, type VideoDoc } from '../lib/api';
import { domDialogs } from './dialogs';
import { scopeCss } from './scope-css';

export interface PagesHost {
  api: Api;
  openTopic(name: string, topic: number): void;
  /** 依頼を出す前に聞く（テストでは差し替える。既定は画面の中のダイアログ。window.confirm は Tauri では
   * dialog の権限（ACL）で止められるので使わない） */
  confirm?(text: string): boolean | Promise<boolean>;
}

/** ビューアの見た目を .vw の中だけに入れる（一度だけ） */
export function installViewerCss(doc: Document = document): void {
  if (doc.getElementById('viewer-css')) return;
  const style = doc.createElement('style');
  style.id = 'viewer-css';
  style.textContent = scopeCss(viewerCss);
  doc.head.append(style);
}

/** serve の依頼（JobItem）を、ビューアの依頼（RequestDoc）の形にする */
export function toRequest(j: JobItem): RequestDoc {
  const created = j.created ? new Date(j.created) : null;
  return { ...j, by: j.origin, created: created && !Number.isNaN(created.getTime()) ? created : null };
}

/** 元動画の一覧を、ビューアの SourcesDoc（Firestore の sources/all）の形に包む */
export function toSourcesDoc(items: SourceItem[], now = new Date()): SourcesDoc {
  return { updated: now.toISOString(), count: items.length, data: JSON.stringify(items) };
}

/** 次に依頼を見に行くまで（処理中・待ちがあれば 3 秒、無ければ 10 秒） */
export const pollDelay = (jobs: JobItem[]): number => (jobs.some((j) => j.status === 'queued' || j.status === 'running') ? 3000 : 10_000);

/** 前に見たときは待ち・処理中で、いま終わった依頼があるか */
export function finishedSince(prev: JobItem[], cur: JobItem[]): boolean {
  const active = new Set(prev.filter((j) => j.status === 'queued' || j.status === 'running').map((j) => j.id));
  return cur.some((j) => active.has(j.id) && (j.status === 'done' || j.status === 'error'));
}

/** 一覧を読み直す間隔（依頼で変わらないもの：書き出した XML・Premiere のプロジェクトなど） */
const REFRESH_MS = 30_000;

export type Route = { kind: 'index' } | { kind: 'video'; name: string };

/** ?v=動画名 のリンク（ビューアの videoUrl。base は空）から行き先を読む。ページの外へのリンクは null */
export function routeOf(href: string): { route: Route; hash: string } | null {
  if (!href.startsWith('?') && href !== '' && !href.startsWith('/')) return null;
  const [path, hash = ''] = href.split('#');
  const name = new URLSearchParams(path.replace(/^[^?]*/, '')).get('v');
  return { route: name ? { kind: 'video', name } : { kind: 'index' }, hash: decodeURIComponent(hash) };
}

export class Pages {
  /** パンくず（ビューアの header .crumb） */
  readonly crumb: HTMLElement;
  /** 上のタブ（ビューアの #nav） */
  readonly nav: HTMLElement;
  /** 本文（ビューアの main #app） */
  readonly body: HTMLElement;
  route: Route = { kind: 'index' };
  private sources: SourceItem[] = [];
  private videos: VideoDoc[] = [];
  private video: VideoDoc | null | undefined;
  private learning: LearningDoc | null = null;
  private jobs: JobItem[] = [];
  private error: string | null = null;
  private data: VideoData | null = null;
  private ctx: StageCtx | null = null;
  private readonly checked = new Set<number>();
  private folds: FoldState | null = null;
  private stopTrack: () => void = () => undefined;
  private open: Set<string> | null = null; // 元動画の開いているフォルダ
  private html = '';
  private pendingHash = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastLoad = 0;
  private active = false;

  constructor(private readonly host: PagesHost) {
    this.crumb = document.createElement('span');
    this.crumb.className = 'crumb';
    this.nav = document.createElement('span');
    this.nav.className = 'nav';
    this.body = document.createElement('div');
    this.body.className = 'pages';
    for (const el of [this.crumb, this.nav, this.body]) el.addEventListener('click', (e) => this.onClick(e));
    this.body.addEventListener('change', (e) => this.onChange(e));
    // 元動画のフォルダの開け閉めを覚える（toggle は伝わらないので capture で拾う）
    this.body.addEventListener(
      'toggle',
      (ev) => {
        const el = ev.target as HTMLElement;
        if (!(el instanceof HTMLDetailsElement) || el.dataset.folder === undefined) return;
        this.open = new Set(
          [...this.body.querySelectorAll<HTMLDetailsElement>('details[data-folder]')].filter((d) => d.open).map((d) => d.dataset.folder!),
        );
      },
      true,
    );
  }

  /** 行き先のページにして読み込む */
  async go(route: Route, hash = ''): Promise<void> {
    const same = route.kind === this.route.kind && (route.kind === 'index' || (this.route.kind === 'video' && this.route.name === route.name));
    this.route = route;
    this.pendingHash = hash;
    if (!same) {
      this.checked.clear();
      this.video = undefined;
      this.html = '';
      this.stopTrack();
      this.folds = route.kind === 'video' ? new FoldState(route.name) : null;
      this.stopTrack = this.folds?.track(this.body) ?? (() => undefined);
      this.body.innerHTML = '<p class=muted>読み込み中…</p>';
      this.body.closest('.vw')?.scrollTo?.(0, 0);
    }
    await this.load();
  }

  /** いまのページのデータを読み直して描く。前の serve（/api/viewer が無い）なら false */
  async load(): Promise<boolean> {
    const api = this.host.api;
    this.lastLoad = Date.now();
    try {
      const [sources, jobs] = await Promise.all([api.sources(), api.jobs()]);
      this.sources = sources;
      this.jobs = jobs;
      if (this.route.kind === 'index') {
        [this.videos, this.learning] = await Promise.all([api.viewerVideos(), api.viewerLearning()]);
      } else {
        this.video = await api.viewerVideo(this.route.name).catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 404 && e.message.startsWith('動画がありません')) return null;
          throw e;
        });
      }
      this.error = null;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        this.error = 'serve が古いため一覧を出せません。「準備」で movie-editer を更新し、serve を再起動してください。';
        this.draw();
        return false;
      }
      this.error = `読み込めませんでした：${e instanceof Error ? e.message : String(e)}`;
    }
    this.draw();
    this.start();
    return true;
  }

  private requests(): RequestDoc[] {
    return this.jobs.map(toRequest);
  }

  /** 描く（中身が変わったときだけ。スクロール・入力中のものを崩さない） */
  draw(): void {
    let html: string;
    let tabs: [string, string][] = [];
    let crumbs: [string, string | null][] = [];
    this.data = null;
    this.ctx = null;
    if (this.error) {
      html = `<p class=err>${esc(this.error)}</p>`;
    } else if (this.route.kind === 'index') {
      const outputs = new Set(this.videos.map((d) => d.name));
      html =
        `<div id=sources-box>${sourcesBody(toSourcesDoc(this.sources), this.requests(), '', outputs, this.open)}</div>` +
        indexBody(this.videos, '') +
        `<div id=learning-box>${learningBody(this.learning)}</div>`;
      tabs = [
        ['元動画', 'sources'],
        ['出力一覧', 'outputs'],
        ['学習', 'learning'],
      ];
    } else {
      const name = this.route.name;
      crumbs = [[name, null]];
      if (this.video === undefined) {
        html = '<p class=muted>読み込み中…</p>';
      } else if (!this.video) {
        html = `<h1>${esc(name)}</h1><p class=muted>出力フォルダにこの動画がありません。</p>`;
      } else {
        this.data = JSON.parse(this.video.data) as VideoData;
        const rel = this.sources.find((s) => s.name === name)?.rel ?? null;
        this.ctx = { rel, requests: videoRequests(this.requests(), rel, name), checked: this.checked };
        html = videoBody(this.data, this.ctx, '');
        tabs = [
          ['トピック', 'topics'],
          ['カット', 'cuts'],
          ['学習', 'learn'],
        ];
      }
    }
    this.crumb.innerHTML = [['出力一覧', '?'] as [string, string | null], ...crumbs]
      .map(([t, u]) => (u ? `<a href="${esc(u)}">${esc(t)}</a>` : esc(t)))
      .join(' / ');
    this.nav.innerHTML = tabs.length ? '<nav class=tabs>' + tabs.map(([t, a]) => `<a href="#${esc(a)}">${esc(t)}</a>`).join('') + '</nav>' : '';
    if (html === this.html && !this.pendingHash) return;
    this.html = html;
    this.body.innerHTML = html;
    this.decorate();
    this.folds?.apply(this.body);
    if (this.pendingHash) {
      reveal(this.pendingHash)?.scrollIntoView();
      this.pendingHash = '';
    }
  }

  /** studio だけのもの（ビューアの HTML に足す） */
  private decorate(): void {
    // ビューアの説明（watch の起動）を studio 向けにする。「一覧を更新」は読み直すだけ
    const head = this.body.querySelector('#sources + p');
    const scan = head?.querySelector('button[data-request=scan]');
    if (head && scan) {
      head.innerHTML = '本体（serve）が、依頼を 1 本ずつ順に処理します。';
      scan.removeAttribute('disabled');
      scan.textContent = '一覧を更新';
      head.append(' ', scan);
    }
    // 待ちの依頼の「取り消す」（行はビューアの依頼の並びと同じ順）
    const reqHead = this.body.querySelector('#requests');
    const table = reqHead?.closest('details.sec') ?? reqHead?.nextElementSibling;
    const shown = this.route.kind === 'index' ? this.jobs : (this.ctx?.requests ?? []);
    table?.querySelectorAll('tbody > tr').forEach((tr, i) => {
      const j = shown[i];
      if (j?.status === 'queued') {
        tr.lastElementChild?.insertAdjacentHTML('beforeend', ` <button class=small data-cancel="${esc(j.id)}">取り消す</button>`);
      }
    });
    if (this.route.kind !== 'video' || !this.data) return;
    // 「声を作り直す」（voice-adjuster を直した後など。同じ動画の作り直しが待ち・処理中の間は押せない）
    if (this.ctx?.rel) {
      const redoing = (this.ctx.requests ?? []).some((r) => r.action === 'voice' && (r.status === 'queued' || r.status === 'running'));
      this.body
        .querySelector('h1')
        ?.insertAdjacentHTML(
          'afterend',
          `<p><button class=small data-voice ${redoing ? 'disabled' : ''} title="声の処理（ノイズ除去・コンプなど）をやり直して、新しい版の声（${esc(this.route.name)}_voice_v2 など）を作る">声を作り直す</button></p>`,
        );
    }
    // カットのあるトピック・カットのカードに「開く」（編集画面。カット・字幕を直して、Premiere に書き出す・ショートを作る）
    // どのカット（topic_XX/）にも「削除」（ボツにしたものをゴミ箱へ。そのトピックの依頼が待ち・処理中の間は押せない）
    const cuts = topicCuts(this.data);
    const busy = new Set(
      (this.ctx?.requests ?? []).filter((r) => r.status === 'queued' || r.status === 'running').flatMap((r) => r.topics ?? []),
    );
    for (const [topic, tc] of cuts) {
      const open = tc.cut
        ? `<button class='small' data-open=${topic} title="カット・字幕を直す（Premiere への書き出し・ショート作りもここから）">開く</button> `
        : '';
      const del =
        `<button class='small danger' data-delete=${topic} ${busy.has(topic) ? 'disabled' : ''} ` +
        `title="ボツにしたカット（${esc(tc.name)}/ のファイルすべて）をゴミ箱に移す">削除</button>`;
      this.body.querySelector(`tr#topic-${topic} > td:last-child`)?.insertAdjacentHTML('beforeend', `<div>${open}${del}</div>`);
      this.body.querySelector(`details.card[id="${tc.name}"] > summary > h3`)?.insertAdjacentHTML('afterend', `<div>${open}${del}</div>`);
    }
  }

  private async ask(text: string, ok = 'OK'): Promise<boolean> {
    if (this.host.confirm) return await this.host.confirm(text);
    return domDialogs.confirm('確認', text, ok);
  }

  private onChange(ev: Event): void {
    const box = ev.target as HTMLInputElement;
    if (box.dataset.topic === undefined) return;
    const t = Number(box.dataset.topic);
    if (box.checked) this.checked.add(t);
    else this.checked.delete(t);
    this.draw();
  }

  private onClick(ev: Event): void {
    const target = ev.target as HTMLElement;
    const a = target.closest<HTMLAnchorElement>('a[href]');
    if (a) {
      const href = a.getAttribute('href') ?? '';
      ev.preventDefault(); // 画面（WebView）ごと移らないように、自分で移る
      if (href.startsWith('#')) {
        reveal(decodeURIComponent(href.slice(1)))?.scrollIntoView();
        return;
      }
      const r = routeOf(href);
      if (r) void this.go(r.route, r.hash);
      return;
    }
    const button = target.closest<HTMLButtonElement>('button');
    if (!button) return;
    const d = button.dataset;
    if (d.foldAll && this.folds) {
      this.folds.setAll(this.body, d.foldAll);
      return;
    }
    if (d.open !== undefined && this.route.kind === 'video') {
      ev.preventDefault(); // カードの summary の中なので、開け閉めしない
      this.host.openTopic(this.route.name, Number(d.open));
      return;
    }
    if (d.delete !== undefined && this.route.kind === 'video') {
      ev.preventDefault(); // カードの summary の中なので、開け閉めしない
      void this.remove(this.route.name, Number(d.delete), button);
      return;
    }
    if (d.cancel) {
      void this.cancel(d.cancel, button);
      return;
    }
    if (d.request === 'scan') {
      button.disabled = true;
      void this.load();
      return;
    }
    if (d.voice !== undefined && this.route.kind === 'video' && this.ctx?.rel) {
      const rel = this.ctx.rel;
      const name = this.route.name;
      void (async () => {
        if (
          !(await this.ask(
            `${name} の声（_voice）を作り直します。数分かかり、_voice_v2 のように版の付いた新しいファイルになります（今のファイルは残ります）。` +
              '作ったショート（Premiere のプロジェクト）は前の声のままです。新しい声にするには、この後でショートを作り直してください。よいですか？',
          ))
        )
          return;
        await this.submit('voice', rel, undefined, button);
      })();
      return;
    }
    if (d.request === 'topics') {
      const video = d.video ?? '';
      const warn = 'トピックの番号が変わると、作ったカット（topic_XX/）と合わなくなります。';
      void (async () => {
        if (d.redo && !(await this.ask(`${video} のトピック（topics.yaml）を作り直します（今のファイルは書き換わります）。${warn}よいですか？`))) return;
        await this.submit('topics', video, undefined, button);
      })();
      return;
    }
    if (!d.stage || !this.data || !this.ctx?.rel) return;
    const cuts = topicCuts(this.data);
    if (d.stage === 'cut') {
      const topics = [...this.checked].sort((x, y) => x - y);
      if (!topics.length) return;
      const made = topics.filter((t) => cuts.get(t)?.cut);
      const rel = this.ctx.rel;
      void (async () => {
        if (
          made.length &&
          !(await this.ask(
            `トピック ${made.join('・')} のカットは作成済みです。作り直すと今のカットの XML は書き換わります（微調整して書き出した XML はそのまま残ります）。よいですか？`,
          ))
        )
          return;
        await this.submit('cut', rel, topics, button);
      })();
      return;
    }
    const t = Number(d.topic);
    const rel = this.ctx.rel;
    void (async () => {
      if (d.redo && !(await this.ask(`トピック ${t} の ${cuts.get(t)?.adjusted} はもう学習済みです。もう一度学習させますか？`))) return;
      await this.submit('learn', rel, [t], button);
    })();
  }

  /** 依頼を出す */
  async submit(action: JobAction, video: string, topics: number[] | undefined, button?: HTMLButtonElement): Promise<JobItem | null> {
    if (button) button.disabled = true;
    let job: JobItem;
    try {
      job = await this.host.api.submitJob(action, video, topics);
    } catch (e) {
      if (button) button.disabled = false;
      await domDialogs.warn('依頼できませんでした', e instanceof Error ? e.message : String(e));
      return null;
    }
    if (action === 'cut') this.checked.clear();
    if (!this.jobs.some((j) => j.id === job.id)) this.jobs = [job, ...this.jobs];
    this.draw();
    this.schedule();
    return job;
  }

  /** ボツにしたカット（topic_XX/）をゴミ箱に移す（確かめてから） */
  async remove(name: string, topic: number, button?: HTMLButtonElement): Promise<boolean> {
    const tc = this.data ? topicCuts(this.data).get(topic) : undefined;
    const dir = tc?.name ?? `topic_${String(topic).padStart(2, '0')}`;
    const parts = ['カットの XML・編集の記録（字幕の直しも）'];
    if (tc?.memo) parts.push('ショート');
    if (tc?.learn) parts.push('学習の記録（学んだことは cut_learning.md などに残ります）');
    parts.push('Premiere のプロジェクト');
    if (!(await this.ask(`トピック ${topic} のカット（${dir}/ の中身すべて：${parts.join('・')}）をゴミ箱に移します。よいですか？\n（ゴミ箱から戻せます）`, '削除')))
      return false;
    if (button) button.disabled = true;
    try {
      await this.host.api.deleteTopic(name, topic);
    } catch (e) {
      if (button) button.disabled = false;
      const old = e instanceof ApiError && e.status === 404 && e.message === '見つかりません';
      await domDialogs.warn(
        '削除できませんでした',
        old
          ? 'serve が古いため削除できません。「準備」で movie-editer を更新し、serve を再起動してください。'
          : e instanceof Error
            ? e.message
            : String(e),
      );
      return false;
    }
    this.checked.delete(topic);
    await this.load();
    return true;
  }

  async cancel(id: string, button?: HTMLButtonElement): Promise<void> {
    if (button) button.disabled = true;
    try {
      const j = await this.host.api.cancelJob(id);
      this.jobs = this.jobs.map((x) => (x.id === id ? j : x));
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
    }
    await this.poll();
  }

  /** 依頼を見て、終わったものがあれば（30 秒たっていても）一覧を読み直す */
  async poll(): Promise<void> {
    const prev = this.jobs;
    try {
      this.jobs = await this.host.api.jobs();
    } catch {
      return; // つながらない間はそのまま（次にまた見る）
    }
    if (finishedSince(prev, this.jobs) || Date.now() - this.lastLoad >= REFRESH_MS) await this.load();
    else this.draw();
  }

  /** 見に行き続ける（ホームが出ている間） */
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
      if (this.body.isConnected && !this.body.closest('[hidden]') && document.visibilityState !== 'hidden') {
        void this.poll().finally(() => this.schedule());
      } else this.schedule();
    }, pollDelay(this.jobs));
  }
}
