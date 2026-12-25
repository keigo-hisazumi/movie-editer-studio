/**
 * movie-editer-studio：movie-editer の AI が作ったカットと字幕を、人がフレーム単位で直す Mac・Windows のアプリ（Tauri）。
 * ファイルの読み書きは movie-editer の serve（`shorts serve`）の API に頼む。
 */
import { getCurrentWindow } from '@tauri-apps/api/window';
import './style.css';
import { Editor } from './editor/editor';
import { Api, ApiError, type Peaks } from './lib/api';
import { listen } from '@tauri-apps/api/event';
import { envCheck, envLast, hideWindow, inTauri, quitApp, selfCheckTarget, writeLog, type EnvResult } from './lib/native';
import { loadSettings } from './lib/settings';
import { runSelfCheck } from './selfcheck';
import { domDialogs } from './ui/dialogs';
import { Home } from './ui/home';
import { Prepare } from './ui/prepare';

const APP = 'movie-editer studio';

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
  readonly prepare: Prepare;
  private readonly root: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.home = new Home(this);
    this.prepare = new Prepare({ done: () => void this.leavePrepare() });
    this.prepare.el.hidden = true;
    root.append(this.home.el, this.prepare.el);
  }

  /** 「準備」の画面にする（編集中なら保存していない変更を聞いてから） */
  async openPrepare(r: EnvResult | null = null): Promise<void> {
    if (!(await this.confirmLeave())) return;
    this.closeEditor();
    this.home.el.hidden = true;
    this.prepare.el.hidden = false;
    this.setTitle(`準備 — ${APP}`);
    if (r) this.prepare.show(r);
    else await this.prepare.check(true);
  }

  private async leavePrepare(): Promise<void> {
    this.prepare.el.hidden = true;
    this.home.syncSettings(); // 「別の Mac の本体につなぐ」で変わっていることがある
    this.showHome();
    this.home.showEnv(await envLast().catch(() => null));
    await this.home.reload();
  }

  /** ホームの設定の画面を開いた・閉じた */
  settingsShown(open: boolean): void {
    this.setTitle(open ? `設定 — ${APP}` : APP);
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
    this.home.closeSettings();
    this.setTitle(APP);
    this.prepare.el.hidden = true;
    this.home.el.hidden = false;
    await this.home.reload();
  }

  /** 一覧の画面にする（閉じた画面を次に開いたとき一覧から始まるように） */
  showHome(): void {
    this.home.closeSettings();
    this.setTitle(APP);
    this.prepare.el.hidden = true;
    this.home.el.hidden = false;
  }

  closeEditor(): void {
    this.editor?.destroy();
    this.editor = null;
  }
}

/** 起動時の確かめの結果（まだならアプリが確かめ終わるまで待つ。60 秒たっても無ければ自分で確かめる） */
async function firstEnv(): Promise<EnvResult | null> {
  const last = await envLast().catch(() => null);
  if (last) return last;
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: EnvResult | null): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    void listen<EnvResult>('studio://env', (e) => finish(e.payload));
    setTimeout(() => void envCheck(true).then(finish, () => finish(null)), 60_000);
  });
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
    // 閉じるボタン：保存していない変更を聞いてから、一覧に戻して画面を隠す（アプリはメニューバーに残り、serve も動かし続ける）
    const win = getCurrentWindow();
    void win.onCloseRequested(async (e) => {
      e.preventDefault();
      if (!(await app.confirmLeave())) return;
      app.closeEditor();
      app.showHome();
      await hideWindow();
    });
    // ⌘Q・メニューバーの「終了」：保存していない変更を聞いてから、アプリに終わってもらう（依頼の処理中ならアプリが聞く）
    void listen('studio://quit-requested', async () => {
      if (!(await app.confirmLeave())) return;
      app.closeEditor();
      await quitApp();
    });
    // メニューバーの「準備・確認…」・起動時の確かめで必須が足りないとき
    void listen('studio://open-prepare', () => void envLast().then((r) => app.openPrepare(r)));
    // 起動時の確かめ（アプリが起動してすぐ始める）の結果を待ち、必須が足りなければ「準備」から始める
    const r = await firstEnv();
    app.home.showEnv(r);
    if (r && !r.ok) {
      await app.openPrepare(r);
      return;
    }
  }
  await app.home.reload();
}

void main();
