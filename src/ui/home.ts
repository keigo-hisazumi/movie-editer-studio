/**
 * ホーム：設定と、元動画・トピック・依頼の一覧（library.ts。serve の API 2 から）。前の serve では、カットのあるトピックの一覧だけ。
 * - serve の URL（既定 http://127.0.0.1:8765。Windows など別の PC からは、Mac で `serve --lan` にしてその URL）
 * - movie-editer のフォルダ（アプリがメニューバーに常駐して serve --watch を動かし続ける。画面を閉じても止めない。
 *   ターミナルで起動した serve がすでに動いていれば、それを使う）
 * - 常駐の様子（serve・ビューアの依頼・処理中の依頼・movie-editer を新しくした後の再起動）
 */
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { Api, ApiError, localPort, type VideoSummary } from '../lib/api';
import { esc } from '../lib/fmt';
import { listen } from '@tauri-apps/api/event';
import { inTauri, restartServe, serveLog, serviceConfig, serviceStatus, setService, type EnvResult, type ServiceStatus } from '../lib/native';
import { loadSettings, saveSettings } from '../lib/settings';
import { Library } from './library';

export interface HomeHost {
  api: Api;
  openTopic(name: string, topic: number): void;
  /** 「準備」の画面を開く */
  openPrepare(): void;
}

/** 起動時の確かめの結果から、一覧の上に出す知らせ（無ければ null） */
export function envNotice(r: EnvResult | null): string | null {
  if (!r) return null;
  if (!r.ok) return '準備で足りないものがあります（直すまで serve は起動しません）';
  if (r.items.some((i) => i.id === 'update' && i.status === 'warn' && i.fix?.setup === 'update')) return 'movie-editer などに更新があります';
  const opt = r.items.filter((i) => !i.required && i.id !== 'update' && i.status !== 'ok' && i.status !== 'skip');
  if (opt.length) return `準備で足りないものがあります（任意：${opt.map((i) => i.title).join('・')}）`;
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 常駐に movie-editer のフォルダを伝え（この PC の serve のとき）、serve につながるまで待つ。つながらなければその理由。
 * 起動時の確かめ（新しい Mac の初めての起動では 1 分ほどかかる）の間は待ち時間に数えない（全体で 3 分まで）。
 * 待っている間の様子は onWait に渡す
 */
export async function ensureServe(api: Api, repo: string, onWait?: (msg: string) => void): Promise<string | null> {
  const port = localPort(api.base);
  if (inTauri() && port !== null) await setService(repo, port).catch(() => undefined);
  if (await api.alive()) return null;
  if (!repo || port === null || !inTauri()) {
    const hint = 'Mac で .venv/bin/python -m shorts serve を起動するか、movie-editer のフォルダを設定してください';
    return `${api.base} につながりません。${hint}`;
  }
  let starting = 0;
  let last: Awaited<ReturnType<typeof serviceStatus>> = null;
  for (let n = 0; n < 720; n++) {
    if (await api.alive()) return null;
    const st = await serviceStatus().catch(() => null);
    last = st;
    if (st?.mode === 'stopped') return `serve が起動しませんでした：${st.message}`;
    if (st?.mode === 'waiting') return st.message;
    const checking = st?.mode === 'setup' && st.message.includes('確認をしています');
    if (st?.mode === 'setup' && !checking) return `${st.message}。メニューバーの「準備・確認…」から直せます`;
    if (checking) {
      onWait?.('起動時の確認をしています（新しい Mac の初めての起動は 1 分ほどかかります）…');
    } else {
      // serve の起動（初めては Python の読み込みに時間がかかる）は最大 60 秒待つ。アプリの常駐が 2 秒ごとに確かめる
      onWait?.('serve を起動しています…');
      if (++starting >= 240) break;
    }
    await sleep(250);
  }
  const log = await serveLog().catch(() => '');
  const why = log.slice(-600) || (last?.message ? `${last.message}（${last.mode}）` : '（出力なし）');
  return `serve が起動しませんでした：${why}`;
}

/** 常駐の様子の 1 行（HTML） */
export function serviceLine(s: ServiceStatus | null): string {
  if (!s) return '';
  const mode: Record<string, string> = {
    running: '常駐：serve 動作中',
    external: 'serve：ほかで起動したものを使用中',
    starting: '常駐：serve を起動しています…',
    setup: '常駐：準備が終わっていないので serve を起動していません',
    waiting: `常駐：${esc(s.message)}`,
    stopped: '常駐：serve が止まっています',
    off: '',
  };
  const parts = [mode[s.mode] ?? ''];
  const w = s.api?.watch;
  if (w) parts.push(w.enabled ? (w.reason ? `ビューアの依頼：受け付け中（${esc(w.reason)}）` : 'ビューアの依頼：受け付け中') : `ビューアの依頼：無効（${esc(w.reason)}）`);
  const j = s.api?.jobs;
  if (j?.running) {
    const r = j.running as { action?: string; video?: string; step?: string };
    parts.push(`処理中：${esc(r.video ?? '')} ${esc(r.action ?? '')} ${esc(r.step ?? '')}`);
  }
  if (j && j.queued > 0) parts.push(`待ち ${j.queued} 件`);
  return parts.filter(Boolean).join('・');
}

export class Home {
  readonly el: HTMLElement;
  private readonly url: HTMLInputElement;
  private readonly repo: HTMLInputElement;
  private readonly status: HTMLElement;
  private readonly list: HTMLElement;
  private readonly service: HTMLElement;
  private readonly conn: HTMLDetailsElement;
  private readonly hint: HTMLElement;
  readonly library: Library;

  constructor(private readonly host: HomeHost) {
    const s = loadSettings();
    this.el = document.createElement('div');
    this.el.className = 'home';
    this.el.innerHTML = `
      <details class="conn"><summary>接続の設定</summary>
      <form class="settings">
        <label>serve の URL</label>
        <div class="row"><input name="url" spellcheck="false"><button type="submit" class="primary">つなぐ</button></div>
        <label>movie-editer のフォルダ</label>
        <div class="row"><input name="repo" spellcheck="false" placeholder="この PC で serve を起動するときだけ（例 ~/movie-editer）"><button type="button" class="pick">選ぶ…</button></div>
      </form></details>
      <div class="notice" hidden><span class="text"></span><button type="button" class="open-prepare">準備を開く</button></div>
      <div class="status"></div>
      <div class="service"><span class="line"></span><button type="button" class="restart" hidden>serve を再起動</button></div>
      <div class="topics" tabindex="0"></div>
      <div class="hint">トピックをダブルクリック（または選んで Return）で開く。edit.json が無いトピックは、先に /cut でカットを作る</div>`;
    const form = this.el.querySelector('form')!;
    this.url = form.querySelector('[name=url]')!;
    this.repo = form.querySelector('[name=repo]')!;
    this.status = this.el.querySelector('.status')!;
    this.list = this.el.querySelector('.topics')!;
    this.service = this.el.querySelector('.service')!;
    this.conn = this.el.querySelector('.conn')!;
    this.hint = this.el.querySelector('.hint')!;
    this.library = new Library(this.host);
    this.list.before(this.library.el);
    this.library.el.hidden = true;
    this.url.value = s.serveUrl;
    this.repo.value = s.repo;
    this.service.querySelector('.restart')!.addEventListener('click', () => void this.restart());
    this.el.querySelector('.open-prepare')!.addEventListener('click', () => this.host.openPrepare());
    if (inTauri()) {
      // 常駐の様子が変わるたびにアプリが知らせる。前に保存したフォルダは常駐の設定にもある
      void listen<ServiceStatus>('studio://status', (e) => this.showService(e.payload));
      void serviceStatus().then((st) => this.showService(st));
      void listen<EnvResult>('studio://env', (e) => this.showEnv(e.payload));
      if (!s.repo) void serviceConfig().then((c) => {
        if (c?.repo && !this.repo.value) this.repo.value = c.repo;
      });
    }
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.reload();
    });
    form.querySelector('.pick')!.addEventListener('click', () => void this.pickRepo());
    this.list.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const sel = this.list.querySelector<HTMLElement>('.topic.sel');
      if (sel) this.open(sel);
    });
  }

  private async pickRepo(): Promise<void> {
    if (!inTauri()) return;
    const d = await openDialog({ directory: true, title: 'movie-editer のフォルダ', defaultPath: this.repo.value || undefined });
    if (typeof d === 'string') this.repo.value = d;
  }

  /** 起動時の確かめの結果の知らせ（足りないもの・更新） */
  showEnv(r: EnvResult | null): void {
    const text = envNotice(r);
    const el = this.el.querySelector<HTMLElement>('.notice')!;
    el.hidden = !text;
    el.classList.toggle('error', !!r && !r.ok);
    el.querySelector('.text')!.textContent = text ?? '';
  }

  showService(s: ServiceStatus | null): void {
    const outdated = !!s?.api?.outdated;
    const mine = s?.mode === 'running' || s?.mode === 'stopped';
    let line = serviceLine(s);
    if (outdated) line += '・movie-editer が新しくなっています（serve を再起動すると反映されます）';
    this.service.querySelector('.line')!.innerHTML = line;
    this.service.classList.toggle('warn', outdated || s?.mode === 'stopped');
    (this.service.querySelector('.restart') as HTMLButtonElement).hidden = !(mine && (outdated || s?.mode === 'stopped'));
  }

  private async restart(): Promise<void> {
    const st = await serviceStatus().catch(() => null);
    const busy = !!st?.api?.jobs?.running || (st?.api?.jobs?.queued ?? 0) > 0;
    if (busy && !window.confirm('処理中・待ちの依頼があります。serve を再起動すると止まります。再起動しますか？')) return;
    await restartServe();
    this.setStatus('serve を再起動しています…');
    await sleep(2500);
    await this.reload();
  }

  private setStatus(html: string, error = false): void {
    this.status.innerHTML = html;
    this.status.classList.toggle('error', error);
  }

  async reload(): Promise<void> {
    const url = this.url.value.trim() || loadSettings().serveUrl;
    let repo = this.repo.value.trim();
    if (!repo && inTauri()) {
      // 「準備」で入れた movie-editer は常駐の設定にある（空のまま伝えると serve を止めてしまう）
      repo = (await serviceConfig().catch(() => null))?.repo ?? '';
      this.repo.value = repo;
    }
    saveSettings({ serveUrl: url, repo });
    this.host.api = new Api(url);
    this.setStatus('つないでいます…');
    const err = await ensureServe(this.host.api, repo, (m) => this.setStatus(esc(m)));
    if (err) {
      this.setStatus(esc(err), true);
      this.conn.open = true;
      this.list.replaceChildren();
      this.library.el.hidden = true;
      this.library.stop();
      return;
    }
    const st0 = await serviceStatus().catch(() => null);
    this.showService(st0);
    try {
      if (await this.library.load()) {
        this.setStatus('');
        this.library.el.hidden = false;
        this.list.hidden = true;
        this.hint.hidden = true;
        return;
      }
    } catch (e) {
      this.setStatus(esc(e instanceof ApiError ? e.message : String(e)), true);
      return;
    }
    // 前の serve：カットのあるトピックの一覧だけ
    this.library.el.hidden = true;
    this.list.hidden = false;
    this.hint.hidden = false;
    let videos: VideoSummary[];
    try {
      videos = await this.host.api.videos();
    } catch (e) {
      this.setStatus(esc(e instanceof ApiError ? e.message : String(e)), true);
      return;
    }
    const st = await serviceStatus().catch(() => null);
    const started = st?.mode === 'running' ? '（アプリが常駐させている serve）' : '';
    this.setStatus(`${esc(url)} につながりました${started}`);
    this.showService(st);
    this.fill(videos);
  }

  fill(videos: VideoSummary[]): void {
    const rows: string[] = [];
    for (const v of videos) {
      if (!v.topics.length) continue;
      rows.push(`<div class="video"><b>${esc(v.name)}</b>${v.video || v.proxy ? '' : '<span class="warn">元動画が見つからない</span>'}</div>`);
      for (const t of v.topics) {
        const id = `topic_${String(t.topic).padStart(2, '0')}`;
        const none = t.revision === null;
        const state = none ? 'edit.json なし' : `版 ${t.revision}（${t.by === 'human' ? '人' : 'AI'}・${t.step ?? ''}）`;
        rows.push(
          `<div class="topic${none ? ' none' : ''}" data-name="${esc(v.name)}" data-topic="${t.topic}">` +
            `<span class="id">${id}</span><span class="t">${esc(t.title)}</span><span class="state">${esc(state)}</span></div>`,
        );
      }
    }
    this.list.innerHTML = rows.join('') || '<div class="empty">トピックのある動画がありません</div>';
    for (const el of this.list.querySelectorAll<HTMLElement>('.topic')) {
      el.addEventListener('click', () => {
        this.list.querySelectorAll('.topic.sel').forEach((x) => x.classList.remove('sel'));
        el.classList.add('sel');
      });
      el.addEventListener('dblclick', () => this.open(el));
    }
  }

  private open(el: HTMLElement): void {
    if (el.classList.contains('none')) return;
    this.host.openTopic(el.dataset.name!, Number(el.dataset.topic));
  }
}
