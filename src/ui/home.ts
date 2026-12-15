/**
 * ホーム：ビューア（movie-editer-viewer）と同じ画面（pages.ts。ビューアのコードと見た目で、元動画・出力一覧・動画ごとのトピックと
 * カット・学習・依頼）と、studio だけのもの：
 * - serve の URL（既定 http://127.0.0.1:8765。Windows など別の PC からは、Mac で `serve --lan` にしてその URL）
 * - movie-editer のフォルダ（アプリがメニューバーに常駐して serve --watch を動かし続ける。画面を閉じても止めない。
 *   ターミナルで起動した serve がすでに動いていれば、それを使う）
 * - 常駐の様子（serve・ビューアの依頼・処理中の依頼・movie-editer を新しくした後の再起動）
 */
import { domDialogs } from './dialogs';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { Api, localPort } from '../lib/api';
import { esc } from '../lib/fmt';
import { listen } from '@tauri-apps/api/event';
import { inTauri, restartServe, serveLog, serviceConfig, serviceStatus, setService, type EnvResult, type ServiceStatus } from '../lib/native';
import { loadPlayerKind, loadScrubAudio, loadSettings, savePlayerKind, saveScrubAudio, saveSettings } from '../lib/settings';
import { FolderSettingsView } from './folders';
import { installViewerCss, Pages } from './pages';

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
  private readonly service: HTMLElement;
  private readonly conn: HTMLDetailsElement;
  private readonly folders: FolderSettingsView;
  readonly pages: Pages;

  constructor(private readonly host: HomeHost) {
    const s = loadSettings();
    installViewerCss();
    this.el = document.createElement('div');
    this.el.className = 'home vw';
    this.el.innerHTML = `
      <header><span class="crumb-box"></span><span class="nav-box"></span><span class="user">
        <button type="button" class="open-prepare" title="Homebrew・Python・movie-editer・設定・更新を確かめて直す">準備</button>
        <button type="button" class="toggle-conn">設定</button></span></header>
      <main>
        <details class="conn"><summary class="muted small">設定</summary>
        <form class="settings">
          <label>serve の URL</label>
          <div class="row"><input name="url" spellcheck="false"><button type="submit" class="primary">つなぐ</button></div>
          <label>movie-editer のフォルダ</label>
          <div class="row"><input name="repo" spellcheck="false" placeholder="この PC で serve を起動するときだけ（例 ~/movie-editer）"><button type="button" class="pick">選ぶ…</button></div>
        </form>
        <div class="settings play-settings">
          <label for="set-player">再生のやり方</label>
          <div class="row"><select id="set-player" name="player">
            <option value="webcodecs">WebCodecs（おすすめ。自分でデコードしてためておく）</option>
            <option value="video">標準（video 要素）</option>
          </select><span class="muted small">微調整の画面を開き直すと切り替わります</span></div>
          <label for="set-scrub">つまみの音</label>
          <div class="row"><label class="check"><input type="checkbox" id="set-scrub" name="scrub"> 再生位置を動かしたときに音を鳴らす（微調整の画面では Shift+S でも切り替え）</label></div>
        </div></details>
        <div class="notice" hidden><span class="text"></span><button type="button" class="small open-prepare">準備を開く</button></div>
        <div class="status"></div>
        <div class="service"><span class="line"></span><button type="button" class="small restart" hidden>serve を再起動</button></div>
      </main>`;
    const form = this.el.querySelector('form')!;
    this.url = form.querySelector('[name=url]')!;
    this.repo = form.querySelector('[name=repo]')!;
    this.status = this.el.querySelector('.status')!;
    this.service = this.el.querySelector('.service')!;
    this.conn = this.el.querySelector('.conn')!;
    // 素材のフォルダ（serve の設定。変えると serve を起動し直す）
    this.folders = new FolderSettingsView(() => this.host.api, () => this.reload());
    this.conn.append(this.folders.el);
    this.pages = new Pages(this.host);
    this.el.querySelector('.crumb-box')!.replaceWith(this.pages.crumb);
    this.el.querySelector('.nav-box')!.replaceWith(this.pages.nav);
    this.el.querySelector('main')!.append(this.pages.body);
    // 上の帯の高さ（ボタンの帯・# の移動先が隠れないように。ビューアと同じ --head-h）
    const header = this.el.querySelector('header')!;
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => this.el.style.setProperty('--head-h', `${header.offsetHeight}px`)).observe(header);
    }
    this.url.value = s.serveUrl;
    this.repo.value = s.repo;
    // 再生の設定（この PC だけ。変えたらすぐ保存）
    const player = this.el.querySelector<HTMLSelectElement>('[name=player]')!;
    const scrub = this.el.querySelector<HTMLInputElement>('[name=scrub]')!;
    player.value = loadPlayerKind();
    scrub.checked = loadScrubAudio();
    player.addEventListener('change', () => savePlayerKind(player.value === 'video' ? 'video' : 'webcodecs'));
    scrub.addEventListener('change', () => saveScrubAudio(scrub.checked));
    // 設定を開くたびに読み直す（微調整の画面の Shift+S で変わっていることがある）
    this.conn.addEventListener('toggle', () => {
      if (!this.conn.open) return;
      player.value = loadPlayerKind();
      scrub.checked = loadScrubAudio();
      if (this.host.api) void this.folders.load();
    });
    this.service.querySelector('.restart')!.addEventListener('click', () => void this.restart());
    for (const b of this.el.querySelectorAll('.open-prepare')) b.addEventListener('click', () => this.host.openPrepare());
    this.el.querySelector('.toggle-conn')!.addEventListener('click', () => (this.conn.open = !this.conn.open));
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
    if (busy && !(await domDialogs.confirm('serve の再起動', '処理中・待ちの依頼があります。serve を再起動すると止まります。再起動しますか？', '再起動'))) return;
    await restartServe();
    this.setStatus('serve を再起動しています…');
    await sleep(2500);
    await this.reload();
  }

  private setStatus(html: string, error = false): void {
    this.status.innerHTML = html;
    this.status.classList.toggle('error', error);
    this.status.hidden = !html;
  }

  /** serve につないで、いまのページ（一覧・動画）を読み直す */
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
      this.pages.stop();
      this.pages.body.replaceChildren();
      return;
    }
    this.showService(await serviceStatus().catch(() => null));
    this.setStatus('');
    await this.pages.load();
  }
}
