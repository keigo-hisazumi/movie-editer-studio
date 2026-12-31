/**
 * movie-editer-studio：movie-editer の AI が作ったカットと字幕を、人がフレーム単位で直す Mac のアプリ（Tauri）。
 * ファイルの読み書きは movie-editer の本体（Mac に常駐している `shorts serve`）の API に頼む。studio は本体を動かさない。
 * 画面はホーム（ビューアと同じ一覧・準備・設定）と編集画面だけ。閉じたらアプリは終わる（メニューバーには残らない）。
 * ME Hub からのリンク（mestudio://open?video=&topic=&serve=、src/lib/link.ts）で、そのカットを開く。
 */
import { getCurrentWindow } from '@tauri-apps/api/window';
import './style.css';
import { Editor } from './editor/editor';
import { Api, ApiError, type Peaks } from './lib/api';
import { listen } from '@tauri-apps/api/event';
import { getCurrent as linksAtLaunch, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { parseStudioLink, saveLastCut } from './lib/link';
import { inTauri, quitApp, selfCheckTarget, writeLog } from './lib/native';
import { loadSettings } from './lib/settings';
import { runSelfCheck } from './selfcheck';
import { domDialogs } from './ui/dialogs';
import { Home } from './ui/home';

const APP = 'ME Studio';

/** 思わぬエラーを記録に書き、画面に出す */
async function report(title: string, e: unknown): Promise<void> {
  const text = e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ''}` : String(e);
  let path = '';
  try {
    path = await writeLog(title, text);
  } catch {
    path = '（記録に書けませんでした）';
  }
  const head = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  await domDialogs.error(title, `${head}\n\n記録：${path}`, text);
}

class App {
  api = new Api(loadSettings().serveUrl);
  editor: Editor | null = null;
  readonly home: Home;
  private readonly root: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.home = new Home(this);
    root.append(this.home.el);
  }

  /** ホームの準備・設定の画面を開いた・閉じた */
  panelShown(panel: 'prepare' | 'settings' | null): void {
    this.setTitle(panel === 'settings' ? `設定 — ${APP}` : panel === 'prepare' ? `準備 — ${APP}` : APP);
  }

  private setTitle(t: string): void {
    document.title = t;
    if (inTauri()) void getCurrentWindow().setTitle(t).catch(() => undefined);
  }

  async openTopic(name: string, topic: number): Promise<void> {
    const label = `${name} topic_${String(topic).padStart(2, '0')}`;
    document.body.classList.add('busy');
    let data;
    let peaks: Peaks | null = null;
    try {
      data = await this.api.topic(name, topic);
      const p = data.media?.['peaks.json'];
      if (p) peaks = await this.api.peaks(p).catch(() => null);
    } catch (e) {
      document.body.classList.remove('busy');
      if (e instanceof ApiError) await domDialogs.warn('開けません', e.message);
      else await report(`${label} を開けません`, e); // serve の返事が思っていた形でないなど
      return;
    }
    document.body.classList.remove('busy');
    this.closeEditor();
    try {
      this.editor = new Editor(this.api, name, topic, data, peaks, {
        onBack: () => void this.goHome(),
        onDirty: (dirty) => this.setTitle(`${dirty ? '● ' : ''}${label} — ${APP}`),
      });
    } catch (e) {
      this.editor = null;
      await report(`${label} を開けません`, e);
      return;
    }
    this.home.el.hidden = true;
    this.root.append(this.editor.el);
    this.setTitle(`${label} — ${APP}`);
    saveLastCut({ video: name, topic, serve: this.api.base });
  }

  private lastLink = { raw: '', at: 0 };

  /** ME Hub からのリンクで、そのカットを開く。本体の URL が今と違えば、確かめてから変えて覚える */
  async openLink(raw: string): Promise<void> {
    // 起動したときのリンクは、起動時の読み出しとイベントの両方で届くことがあるので、続けて来た同じものは 1 回にする
    const now = Date.now();
    if (raw === this.lastLink.raw && now - this.lastLink.at < 5000) return;
    this.lastLink = { raw, at: now };
    const link = parseStudioLink(raw);
    if (!link) {
      await domDialogs.warn('開けません', `読めないリンクです：${raw}`);
      return;
    }
    if (!(await this.confirmLeave())) return;
    const current = loadSettings().serveUrl;
    if (link.serve && link.serve !== current) {
      const ok = await domDialogs.confirm(
        'つなぐ本体を変えますか',
        `ME Hub から ${link.video} のトピック ${link.topic} を開くように頼まれました。つなぐ本体を ${current} から ${link.serve} に変えて開きます（次からもこの本体につなぎます）`,
        '変えて開く',
      );
      if (!ok) return;
      this.closeEditor();
      this.home.closePanels();
      this.home.el.hidden = false;
      this.setTitle(APP);
      this.home.setServeUrl(link.serve);
      if (!(await this.home.reload())) return;
    }
    await this.openTopic(link.video, link.topic);
  }

  /** 保存していない変更があれば聞く。離れてよければ true */
  async confirmLeave(): Promise<boolean> {
    if (!this.editor) return true;
    if (this.editor.editingRow !== null) this.editor.finishEdit(true);
    if (!this.editor.dirty) return true;
    const r = await domDialogs.askSave();
    if (r === 'save') return this.editor.save();
    return r === 'discard';
  }

  async goHome(): Promise<void> {
    if (!(await this.confirmLeave())) return;
    this.closeEditor();
    this.home.closePanels();
    this.setTitle(APP);
    this.home.el.hidden = false;
    await this.home.reload();
  }

  closeEditor(): void {
    this.editor?.destroy();
    this.editor = null;
  }
}

async function main(): Promise<void> {
  const root = document.getElementById('app')!;
  const check = await selfCheckTarget();
  if (check) {
    await runSelfCheck(root, check);
    return;
  }
  window.addEventListener('error', (e) => void report('エラーが起きました', e.error ?? e.message));
  window.addEventListener('unhandledrejection', (e) => void report('エラーが起きました', e.reason));
  const app = new App(root);
  if (inTauri()) {
    // 閉じるボタン・⌘Q：保存していない変更を聞いてから閉じる（アプリは終わる。本体は別に動いているので止まらない）
    const win = getCurrentWindow();
    void win.onCloseRequested(async (e) => {
      if (!app.editor?.dirty && app.editor?.editingRow == null) return;
      e.preventDefault();
      if (!(await app.confirmLeave())) return;
      app.closeEditor();
      await win.destroy();
    });
    void listen('studio://quit-requested', async () => {
      if (!(await app.confirmLeave())) return;
      app.closeEditor();
      await quitApp();
    });
  }
  await app.home.reload();
  if (inTauri()) {
    // ME Hub からのリンク：開いている間に来たもの（イベント）と、リンクで起動したときのもの
    void onOpenUrl((urls) => {
      for (const u of urls.slice(-1)) void app.openLink(u);
    }).catch(() => undefined);
    const first = await linksAtLaunch().catch(() => null);
    if (first?.length) await app.openLink(first[first.length - 1]);
  }
}

void main();
