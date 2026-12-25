/**
 * ホーム：ビューア（movie-editer-viewer）と同じ画面（pages.ts。ビューアのコードと見た目で、元動画・出力一覧・動画ごとのトピックと
 * カット・学習・依頼）と、studio だけのもの：
 * - 本体（serve）の動かし方：この Mac の studio が動かす（メニューバーに常駐して serve --watch を動かし続ける。画面を閉じても
 *   止めない。すでに動いている serve があれば、それを使う）か、つなぐだけ（この Mac に常駐させた本体・ほかの Mac の本体）
 * - serve の URL（既定 http://127.0.0.1:8765）・movie-editer のフォルダ・本体を起動し直すための合言葉
 * - 常駐の様子（serve・ビューアの依頼・処理中の依頼・movie-editer を新しくした後の再起動）
 * 設定（本体・serve の URL・フォルダ・合言葉・再生・素材のフォルダ）は、上の「設定」で開く専用の画面に出す（一覧と入れ替える。
 * 「一覧へ」か Esc で戻る）
 */
import { domDialogs } from './dialogs';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { Api, localPort } from '../lib/api';
import { esc } from '../lib/fmt';
import { listen } from '@tauri-apps/api/event';
import { inTauri, restartServe, serveLog, serviceConfig, serviceStatus, setService, setUpdateKey, type EnvResult, type ServeApiStatus, type ServiceStatus } from '../lib/native';
import { connectOnly, DEFAULT_PORT, DEFAULT_URL, loadPlayerKind, loadScrubAudio, loadSettings, normalizeUrl, savePlayerKind, saveScrubAudio, saveSettings } from '../lib/settings';
import { SCHEMA_VERSION } from 'movie-editer-schema';
import { FolderSettingsView } from './folders';
import { installViewerCss, Pages } from './pages';

export interface HomeHost {
  api: Api;
  openTopic(name: string, topic: number): void;
  /** 「準備」の画面を開く */
  openPrepare(): void;
  /** 設定の画面を開いた・閉じた（窓の題を変える） */
  settingsShown?(open: boolean): void;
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

/** 本体の外付けのドライブが使えない理由（使える・前の serve で分からないなら null） */
export function storageNotice(api: ServeApiStatus | null | undefined): string | null {
  const s = api?.storage;
  if (!s || s.ok) return null;
  return s.missing.length ? `本体の Mac で、外付けのドライブ「${s.missing.join('・')}」がつながるのを待っています` : `本体の Mac で、外付けのドライブを${s.error}`;
}

/** 本体とこの studio の版が合わないときの知らせ（合っていれば null） */
export function versionNotice(api: ServeApiStatus | null | undefined): string | null {
  const v = api?.schema;
  if (v === undefined || v === SCHEMA_VERSION) return null;
  const old = v < SCHEMA_VERSION ? '本体（movie-editer）' : 'この studio ';
  return `本体とこの studio の版が合いません（データの形：本体 ${v}・studio ${SCHEMA_VERSION}）。${old}を更新してください`;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 常駐に movie-editer のフォルダを伝え（この PC の serve のとき）、serve につながるまで待つ。つながらなければその理由。
 * 起動時の確かめ（新しい Mac の初めての起動では 1 分ほどかかる）の間は待ち時間に数えない（全体で 3 分まで）。
 * 待っている間の様子は onWait に渡す。
 * connect（つなぐだけ。ほかの Mac の URL ならいつも）なら、serve を起動せずに waitSec 秒までつながるのを待つ
 */
export async function ensureServe(api: Api, repo: string, onWait?: (msg: string) => void, connect = false, waitSec = 5): Promise<string | null> {
  const port = localPort(api.base);
  const only = connectOnly({ serveUrl: api.base, connect });
  if (inTauri()) await setService(repo, port ?? DEFAULT_PORT, only, only ? api.base : '').catch(() => undefined);
  if (await api.alive()) return null;
  if (only) {
    onWait?.('本体につないでいます…');
    for (let n = 0; n < waitSec; n++) {
      await sleep(1000);
      if (await api.alive()) return null;
    }
    const why = storageNotice(await api.status().catch(() => null));
    if (why) return why;
    return port !== null
      ? `${api.base} の本体につながりません。この Mac に本体が常駐しているか（movie-editer のフォルダで .venv/bin/python -m shorts setup service）を確かめてください`
      : `${api.base} の本体につながりません。本体の Mac が起きているか、同じ LAN にいるか、` +
          'この Mac のシステム設定 ▸ プライバシーとセキュリティ ▸ ローカルネットワーク で studio を許しているかを確かめてください';
  }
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
  const host = s.api?.host;
  const mode: Record<string, string> = {
    connected: host ? `本体：${esc(host)} につながっています` : '本体：つながっています',
    disconnected: '本体：つながりません（つながると自動で読み直します）',
    running: '常駐：serve 動作中',
    external: 'serve：ほかで起動したものを使用中',
    starting: '常駐：serve を起動しています…',
    setup: '常駐：準備が終わっていないので serve を起動していません',
    waiting: `常駐：${esc(s.message)}`,
    stopped: '常駐：serve が止まっています',
    off: '',
  };
  const parts = [mode[s.mode] ?? ''];
  const storage = storageNotice(s.api);
  if (storage) parts.push(esc(storage));
  const w = s.api?.watch;
  if (w && !storage) parts.push(w.enabled ? (w.reason ? `ビューアの依頼：受け付け中（${esc(w.reason)}）` : 'ビューアの依頼：受け付け中') : `ビューアの依頼：無効（${esc(w.reason)}）`);
  const j = s.api?.jobs;
  if (j?.running) {
    const r = j.running;
    parts.push(`処理中：${esc(r.video ?? '')} ${esc(r.action ?? '')} ${esc(r.step ?? '')}`);
  }
  if (j && j.queued > 0) parts.push(`待ち ${j.queued} 件`);
  return parts.filter(Boolean).join('・');
}

export class Home {
  readonly el: HTMLElement;
  private readonly url: HTMLInputElement;
  private readonly repo: HTMLInputElement;
  private readonly mode: HTMLSelectElement;
  private readonly key: HTMLInputElement;
  /** 本体につながらなかった（つなぐだけのとき。つながったら読み直す） */
  private failed = false;
  private readonly status: HTMLElement;
  private readonly service: HTMLElement;
  /** 設定の画面（開いている間は一覧を隠す） */
  private readonly conn: HTMLElement;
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
        <section class="conn" hidden>
        <div class="conn-head"><h2>設定</h2><span class="grow"></span><button type="button" class="close-conn">一覧へ</button></div>
        <form class="settings">
          <label for="set-mode">本体（serve）</label>
          <div class="row"><select id="set-mode" name="mode">
            <option value="child">この Mac の studio が動かす</option>
            <option value="connect">つなぐだけ（常駐させた本体・別の Mac の本体を使う）</option>
          </select></div>
          <label>serve の URL</label>
          <div class="row"><input name="url" spellcheck="false" placeholder="例 http://mac-mini.local:8765"><button type="submit" class="primary">つなぐ</button></div>
          <label class="repo-row">movie-editer のフォルダ</label>
          <div class="row repo-row"><input name="repo" spellcheck="false" placeholder="この Mac に movie-editer があるときだけ（例 ~/movie-editer）"><button type="button" class="pick">選ぶ…</button></div>
          <label class="key-row" hidden>合言葉</label>
          <div class="row key-row" hidden><input name="key" type="password" autocomplete="off"><button type="button" class="save-key">覚える</button><span class="muted small key-note"></span></div>
        </form>
        <div class="settings play-settings">
          <label for="set-player">再生のやり方</label>
          <div class="row"><select id="set-player" name="player">
            <option value="webcodecs">WebCodecs（おすすめ。自分でデコードしてためておく）</option>
            <option value="video">標準（video 要素）</option>
          </select><span class="muted small">微調整の画面を開き直すと切り替わります</span></div>
          <label for="set-scrub">つまみの音</label>
          <div class="row"><label class="check"><input type="checkbox" id="set-scrub" name="scrub"> 再生位置を動かしたときに音を鳴らす（微調整の画面では Shift+S でも切り替え）</label></div>
        </div></section>
        <div class="notice" hidden><span class="text"></span><button type="button" class="small open-prepare">準備を開く</button></div>
        <div class="status"></div>
        <div class="service"><span class="line"></span><button type="button" class="small restart" hidden>serve を再起動</button></div>
      </main>`;
    const form = this.el.querySelector('form')!;
    this.url = form.querySelector('[name=url]')!;
    this.repo = form.querySelector('[name=repo]')!;
    this.mode = form.querySelector('[name=mode]')!;
    this.key = form.querySelector('[name=key]')!;
    this.status = this.el.querySelector('.status')!;
    this.service = this.el.querySelector('.service')!;
    this.conn = this.el.querySelector('.conn')!;
    // 素材のフォルダ（serve の設定。変えると serve を起動し直す）
    this.folders = new FolderSettingsView(() => this.host.api, async () => void (await this.reload()));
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
    this.syncSettings();
    this.mode.addEventListener('change', () => {
      // この Mac で動かすなら、別の Mac の URL は使わない（残すと「つなぐだけ」に戻ってしまう）
      if (this.mode.value === 'child' && localPort(normalizeUrl(this.url.value)) === null) this.url.value = DEFAULT_URL;
      this.showMode();
    });
    this.url.addEventListener('input', () => this.showMode());
    form.querySelector('.save-key')!.addEventListener('click', () => void this.saveKey());
    // 再生の設定（この PC だけ。変えたらすぐ保存）
    const player = this.el.querySelector<HTMLSelectElement>('[name=player]')!;
    const scrub = this.el.querySelector<HTMLInputElement>('[name=scrub]')!;
    player.value = loadPlayerKind();
    scrub.checked = loadScrubAudio();
    player.addEventListener('change', () => savePlayerKind(player.value === 'video' ? 'video' : 'webcodecs'));
    scrub.addEventListener('change', () => saveScrubAudio(scrub.checked));
    // 設定を開くたびに読み直す（微調整の画面の Shift+S で変わっていることがある）
    this.onOpenSettings = () => {
      player.value = loadPlayerKind();
      scrub.checked = loadScrubAudio();
      if (this.host.api) void this.folders.load();
      void this.showKey();
    };
    this.service.querySelector('.restart')!.addEventListener('click', () => void this.restart());
    for (const b of this.el.querySelectorAll('.open-prepare')) b.addEventListener('click', () => this.host.openPrepare());
    this.el.querySelector('.toggle-conn')!.addEventListener('click', () => (this.settingsOpen ? this.closeSettings() : this.openSettings()));
    this.el.querySelector('.close-conn')!.addEventListener('click', () => this.closeSettings());
    // Esc で一覧に戻る（確かめのダイアログが開いているときは、ダイアログが Esc を受け取って先に止める）
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || this.el.hidden || !this.settingsOpen) return;
      e.preventDefault();
      this.closeSettings();
    });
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
      // つながったら一覧に戻る（つながらなければ設定の画面のまま理由を出す）
      void this.reload().then((ok) => {
        if (ok) this.closeSettings();
      });
    });
    form.querySelector('.pick')!.addEventListener('click', () => void this.pickRepo());
  }

  private onOpenSettings: () => void = () => undefined;

  /** 設定の画面を開いているか */
  get settingsOpen(): boolean {
    return !this.conn.hidden;
  }

  /** 設定の画面にする（一覧・パンくずを隠す）。開くたびに、ほかの画面で変わったものを読み直す */
  openSettings(): void {
    if (this.settingsOpen) return;
    this.setSettingsShown(true);
    this.onOpenSettings();
  }

  /** 一覧に戻る */
  closeSettings(): void {
    if (this.settingsOpen) this.setSettingsShown(false);
  }

  private setSettingsShown(open: boolean): void {
    this.conn.hidden = !open;
    this.el.classList.toggle('settings-open', open);
    this.pages.body.hidden = open;
    this.pages.crumb.hidden = open;
    this.pages.nav.hidden = open;
    const b = this.el.querySelector<HTMLButtonElement>('.toggle-conn')!;
    b.classList.toggle('on', open);
    b.setAttribute('aria-pressed', String(open));
    if (open) this.el.scrollTop = 0;
    this.host.settingsShown?.(open);
  }

  /** 保存してある接続の設定を欄に出す（「準備」の画面で変わっていることがある） */
  syncSettings(): void {
    const s = loadSettings();
    this.url.value = s.serveUrl;
    this.repo.value = s.repo;
    this.mode.value = connectOnly(s) ? 'connect' : 'child';
    this.showMode();
  }

  /** 選んだ動かし方で使う欄だけを出す。合言葉は、ほかの Mac の本体のときだけ要る（この Mac の本体ならアプリがファイルを読む） */
  private showMode(): void {
    const remote = localPort(normalizeUrl(this.url.value)) === null;
    const connect = this.mode.value === 'connect';
    for (const e of this.el.querySelectorAll<HTMLElement>('.repo-row')) e.hidden = connect && remote;
    for (const e of this.el.querySelectorAll<HTMLElement>('.key-row')) e.hidden = !(connect && remote);
  }

  private async showKey(): Promise<void> {
    const c = await serviceConfig().catch(() => null);
    this.key.placeholder = c?.has_key ? '（入れてあります。変えるときだけ）' : '本体の Mac の ~/.config/shorts/update-key の中身';
  }

  private async saveKey(): Promise<void> {
    const note = this.el.querySelector<HTMLElement>('.key-note')!;
    if (!inTauri() || !this.key.value.trim()) return;
    try {
      await setUpdateKey(this.key.value);
      this.key.value = '';
      note.textContent = '覚えました（本体を起動し直すときに使います）';
      await this.showKey();
    } catch (e) {
      note.textContent = `覚えられませんでした：${String(e)}`;
    }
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
    // 起動し直せるもの：studio が起動した serve か、合言葉で頼める本体
    const mine = s?.mode === 'running' || s?.mode === 'stopped' || (s?.mode === 'connected' && !!s.api?.restart);
    let line = serviceLine(s);
    if (outdated) line += '・movie-editer が新しくなっています（serve を再起動すると反映されます）';
    const version = versionNotice(s?.api);
    if (version) line += `・${esc(version)}`;
    this.service.querySelector('.line')!.innerHTML = line;
    const bad = s?.mode === 'stopped' || s?.mode === 'disconnected' || !!version || !!storageNotice(s?.api);
    this.service.classList.toggle('warn', outdated || bad);
    // つながらなかった本体につながった（スリープから戻った・ドライブがつながったなど）：一覧を読み直す
    const back = s?.mode === 'connected' && !storageNotice(s.api);
    const reload = back && this.failed && !this.el.hidden;
    if (reload) void this.reload();
    (this.service.querySelector('.restart') as HTMLButtonElement).hidden = !(mine && (outdated || s?.mode === 'stopped'));
  }

  private async restart(): Promise<void> {
    const st = await serviceStatus().catch(() => null);
    const busy = !!st?.api?.jobs?.running || (st?.api?.jobs?.queued ?? 0) > 0;
    if (connectOnly(loadSettings())) {
      // 処理中かは本体が確かめる（処理中なら断られる）
      try {
        await restartServe();
      } catch (e) {
        await domDialogs.warn('本体を起動し直せませんでした', String(e));
        return;
      }
      this.setStatus('本体を起動し直しています…');
      await sleep(2000);
      await this.reload(40);
      return;
    }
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

  /** serve につないで、いまのページ（一覧・動画）を読み直す。waitSec は、つなぐだけのときに待つ秒数 */
  async reload(waitSec?: number): Promise<boolean> {
    this.failed = false;
    const url = normalizeUrl(this.url.value);
    const connect = connectOnly({ serveUrl: url, connect: this.mode.value === 'connect' });
    this.url.value = url;
    this.mode.value = connect ? 'connect' : 'child';
    this.showMode();
    let repo = this.repo.value.trim();
    if (!repo && inTauri()) {
      // 「準備」で入れた movie-editer は常駐の設定にある（空のまま伝えると serve を止めてしまう）
      repo = (await serviceConfig().catch(() => null))?.repo ?? '';
      this.repo.value = repo;
    }
    saveSettings({ serveUrl: url, repo, connect });
    this.host.api = new Api(url);
    this.setStatus('つないでいます…');
    const err = await ensureServe(this.host.api, repo, (m) => this.setStatus(esc(m)), connect, waitSec);
    if (err) {
      this.failed = connect;
      this.setStatus(esc(err), true);
      this.openSettings();
      this.pages.stop();
      this.pages.body.replaceChildren();
      return false;
    }
    this.showService(await serviceStatus().catch(() => null));
    this.setStatus('');
    await this.pages.load();
    return true;
  }
}
