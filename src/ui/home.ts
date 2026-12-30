/**
 * ホーム：ビューア（movie-editer-viewer）と同じ画面（pages.ts。ビューアのコードと見た目で、元動画・出力一覧・動画ごとのトピックと
 * カット・学習・依頼）と、studio だけのもの：
 * - 本体の様子（つながっているか・外付けのドライブ・ビューアの依頼・処理中の依頼・movie-editer を新しくした後の再起動）
 * - 上の「準備」：本体が自分で確かめた環境と studio 自身の更新（prepare.ts。直すのは本体に頼む）
 * - 上の「設定」：つなぐ本体の URL（既定 http://127.0.0.1:8765）・本体を動かす API の合言葉・再生・素材のフォルダ
 * studio は本体（movie-editer）を動かさない。本体は Mac に単体で常駐している（movie-editer の shorts setup service）。
 * 準備・設定は一覧と入れ替わる専用の画面に出す（「一覧へ」か Esc で戻る）
 */
import { domDialogs } from './dialogs';
import { Api, localPort } from '../lib/api';
import { esc } from '../lib/fmt';
import { listen } from '@tauri-apps/api/event';
import { appUpdateCheck, inTauri, restartServe, serviceConfig, serviceStatus, setService, setUpdateKey, type ServeApiStatus, type ServiceStatus } from '../lib/native';
import { loadPlayerKind, loadScrubAudio, loadSettings, normalizeUrl, savePlayerKind, saveScrubAudio, saveSettings } from '../lib/settings';
import { SCHEMA_VERSION } from 'movie-editer-schema';
import { FolderSettingsView } from './folders';
import { installViewerCss, Pages } from './pages';
import { Prepare } from './prepare';

export interface HomeHost {
  api: Api;
  openTopic(name: string, topic: number): void;
  /** 準備・設定の画面を開いた（'prepare'・'settings'）・閉じた（null）（窓の題を変える） */
  panelShown?(panel: 'prepare' | 'settings' | null): void;
}

/** 本体の確かめ・準備の要約（/api/status の upkeep）から、一覧の上に出す知らせ（無ければ null） */
export function upkeepNotice(api: ServeApiStatus | null | undefined, appUpdate = false): string | null {
  const u = api?.upkeep;
  if (u?.setup) return `本体が準備（setup ${u.setup}）をしています`;
  if (u?.ok === false) return '本体の準備で足りないものがあります';
  if (u?.update) return 'movie-editer などに更新があります';
  if (appUpdate) return 'studio（このアプリ）の新しい版があります';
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

/** 本体につながるまで waitSec 秒まで待つ。つながらなければその理由 */
export async function ensureServe(api: Api, onWait?: (msg: string) => void, waitSec = 5): Promise<string | null> {
  if (inTauri()) await setService(api.base).catch(() => undefined);
  if (await api.alive()) return null;
  onWait?.('本体につないでいます…');
  for (let n = 0; n < waitSec; n++) {
    await sleep(1000);
    if (await api.alive()) return null;
  }
  const why = storageNotice(await api.status().catch(() => null));
  if (why) return why;
  return localPort(api.base) !== null
    ? `${api.base} の本体につながりません。この Mac に本体が常駐しているか（movie-editer のフォルダで .venv/bin/python -m shorts setup service）を確かめてください`
    : `${api.base} の本体につながりません。本体の Mac が起きているか、同じ LAN にいるか、` +
        'この Mac のシステム設定 ▸ プライバシーとセキュリティ ▸ ローカルネットワーク で studio を許しているかを確かめてください';
}

/** 本体の様子の 1 行（HTML） */
export function serviceLine(s: ServiceStatus | null): string {
  if (!s || s.mode === 'off') return '';
  const host = s.api?.host;
  const parts = [
    s.mode === 'connected' ? (host ? `本体：${esc(host)} につながっています` : '本体：つながっています') : '本体：つながりません（つながると自動で読み直します）',
  ];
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
  private readonly key: HTMLInputElement;
  /** 本体につながらなかった（つながったら読み直す） */
  private failed = false;
  private readonly status: HTMLElement;
  private readonly service: HTMLElement;
  /** 設定の画面（開いている間は一覧を隠す） */
  private readonly conn: HTMLElement;
  private readonly folders: FolderSettingsView;
  readonly prepare: Prepare;
  readonly pages: Pages;
  private lastStatus: ServiceStatus | null = null;
  /** studio 自身の新しい版がある（起動したときに確かめる） */
  private appUpdate = false;

  constructor(private readonly host: HomeHost) {
    installViewerCss();
    this.el = document.createElement('div');
    this.el.className = 'home vw';
    this.el.innerHTML = `
      <header><span class="crumb-box"></span><span class="nav-box"></span><span class="user">
        <button type="button" class="open-prepare" title="本体が確かめた環境と更新を見て、直すのを本体に頼む">準備</button>
        <button type="button" class="toggle-conn">設定</button></span></header>
      <main>
        <section class="conn" hidden>
        <div class="conn-head"><h2>設定</h2><span class="grow"></span><button type="button" class="close-conn">一覧へ</button></div>
        <form class="settings">
          <label>本体の URL</label>
          <div class="row"><input name="url" spellcheck="false" placeholder="例 http://mac-mini.local:8765（同じ Mac なら http://127.0.0.1:8765）"><button type="submit" class="primary">つなぐ</button></div>
          <label class="key-row">合言葉</label>
          <div class="row key-row"><input name="key" type="password" autocomplete="off"><button type="button" class="save-key">覚える</button><span class="muted small key-note"></span></div>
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
        <div class="service"><span class="line"></span><button type="button" class="small restart" hidden>本体を再起動</button></div>
      </main>`;
    const form = this.el.querySelector('form')!;
    this.url = form.querySelector('[name=url]')!;
    this.key = form.querySelector('[name=key]')!;
    this.status = this.el.querySelector('.status')!;
    this.service = this.el.querySelector('.service')!;
    this.conn = this.el.querySelector('.conn')!;
    // 素材のフォルダ（本体の設定。変えると本体が起動し直す）
    this.folders = new FolderSettingsView(() => this.host.api, async () => void (await this.reload(60)));
    this.conn.append(this.folders.el);
    this.prepare = new Prepare({ api: () => this.host.api, reconnect: (sec) => this.reload(sec) });
    this.conn.after(this.prepare.el);
    this.prepare.el.querySelector('.close-prepare')!.addEventListener('click', () => this.closePanels());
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
    for (const b of this.el.querySelectorAll('.open-prepare')) b.addEventListener('click', () => this.openPrepare());
    this.el.querySelector('.toggle-conn')!.addEventListener('click', () => (this.settingsOpen ? this.closePanels() : this.openSettings()));
    this.el.querySelector('.close-conn')!.addEventListener('click', () => this.closePanels());
    // Esc で一覧に戻る（確かめのダイアログが開いているときは、ダイアログが Esc を受け取って先に止める）
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || this.el.hidden || !this.panelOpen) return;
      e.preventDefault();
      this.closePanels();
    });
    if (inTauri()) {
      // 本体の様子が変わるたびにアプリが知らせる
      void listen<ServiceStatus>('studio://status', (e) => this.showService(e.payload));
      void serviceStatus().then((st) => this.showService(st));
      // studio 自身の更新は、起動したときに 1 回確かめる（「準備」を開くと確かめ直す）
      void appUpdateCheck()
        .then((i) => {
          this.appUpdate = i.status === 'warn';
          this.showService(this.lastStatus);
        })
        .catch(() => undefined);
    }
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      // つながったら一覧に戻る（つながらなければ設定の画面のまま理由を出す）
      void this.reload().then((ok) => {
        if (ok) this.closePanels();
      });
    });
  }

  private onOpenSettings: () => void = () => undefined;

  /** 設定の画面を開いているか */
  get settingsOpen(): boolean {
    return !this.conn.hidden;
  }

  /** 設定か準備の画面を開いているか */
  get panelOpen(): boolean {
    return !this.conn.hidden || !this.prepare.el.hidden;
  }

  /** 設定の画面にする（一覧・パンくずを隠す）。開くたびに、ほかの画面で変わったものを読み直す */
  openSettings(): void {
    if (this.settingsOpen) return;
    this.showPanel('settings');
    this.onOpenSettings();
  }

  /** 準備の画面にする（本体の確かめの結果を読み直す） */
  openPrepare(): void {
    if (this.prepare.el.hidden) this.showPanel('prepare');
    void this.prepare.load();
  }

  /** 一覧に戻る */
  /** つなぐ本体の URL を変える（ME Hub からのリンクで来たとき）。次の reload でつなぎ直して覚える */
  setServeUrl(url: string): void {
    this.url.value = url;
  }

  closePanels(): void {
    if (this.panelOpen) this.showPanel(null);
  }

  private showPanel(panel: 'prepare' | 'settings' | null): void {
    this.conn.hidden = panel !== 'settings';
    this.prepare.el.hidden = panel !== 'prepare';
    const open = panel !== null;
    this.el.classList.toggle('settings-open', open);
    this.pages.body.hidden = open;
    this.pages.crumb.hidden = open;
    this.pages.nav.hidden = open;
    const b = this.el.querySelector<HTMLButtonElement>('.toggle-conn')!;
    b.classList.toggle('on', panel === 'settings');
    b.setAttribute('aria-pressed', String(panel === 'settings'));
    this.el.querySelector<HTMLButtonElement>('header .open-prepare')!.classList.toggle('on', panel === 'prepare');
    if (open) this.el.scrollTop = 0;
    this.host.panelShown?.(panel);
  }

  /** 保存してある接続の設定を欄に出す */
  syncSettings(): void {
    this.url.value = loadSettings().serveUrl;
  }

  private async showKey(): Promise<void> {
    const c = await serviceConfig().catch(() => null);
    const here = localPort(normalizeUrl(this.url.value)) !== null;
    this.key.placeholder = c?.has_key
      ? '（入れてあります。変えるときだけ）'
      : here
        ? '同じ Mac の本体なら空でよい（本体の合言葉のファイルを読みます）'
        : '本体の Mac の ~/.config/shorts/update-key の中身';
  }

  private async saveKey(): Promise<void> {
    const note = this.el.querySelector<HTMLElement>('.key-note')!;
    if (!inTauri() || !this.key.value.trim()) return;
    try {
      await setUpdateKey(this.key.value);
      this.key.value = '';
      note.textContent = '覚えました（本体を起動し直す・準備を頼むときに使います）';
      await this.showKey();
    } catch (e) {
      note.textContent = `覚えられませんでした：${String(e)}`;
    }
  }

  showService(s: ServiceStatus | null): void {
    this.lastStatus = s;
    const outdated = !!s?.api?.outdated;
    let line = serviceLine(s);
    if (outdated) line += '・movie-editer が新しくなっています（本体を再起動すると反映されます）';
    const version = versionNotice(s?.api);
    if (version) line += `・${esc(version)}`;
    this.service.querySelector('.line')!.innerHTML = line;
    const bad = s?.mode === 'disconnected' || !!version || !!storageNotice(s?.api);
    this.service.classList.toggle('warn', outdated || bad);
    // 本体の準備の知らせ（足りない・更新がある）
    const text = s?.mode === 'connected' ? upkeepNotice(s.api, this.appUpdate) : this.appUpdate ? upkeepNotice(null, true) : null;
    const notice = this.el.querySelector<HTMLElement>('.notice')!;
    notice.hidden = !text;
    notice.classList.toggle('error', s?.api?.upkeep?.ok === false);
    notice.querySelector('.text')!.textContent = text ?? '';
    // つながらなかった本体につながった（スリープから戻った・ドライブがつながったなど）：一覧を読み直す
    const back = s?.mode === 'connected' && !storageNotice(s.api);
    if (back && this.failed && !this.el.hidden) void this.reload();
    (this.service.querySelector('.restart') as HTMLButtonElement).hidden = !(s?.mode === 'connected' && !!s.api?.restart && outdated);
  }

  private async restart(): Promise<void> {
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
  }

  private setStatus(html: string, error = false): void {
    this.status.innerHTML = html;
    this.status.classList.toggle('error', error);
    this.status.hidden = !html;
  }

  /** 本体につないで、いまのページ（一覧・動画）を読み直す。waitSec は、つながるまで待つ秒数 */
  async reload(waitSec?: number): Promise<boolean> {
    this.failed = false;
    const url = normalizeUrl(this.url.value);
    this.url.value = url;
    saveSettings({ serveUrl: url });
    this.host.api = new Api(url);
    this.setStatus('つないでいます…');
    const err = await ensureServe(this.host.api, (m) => this.setStatus(esc(m)), waitSec);
    if (err) {
      this.failed = true;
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
