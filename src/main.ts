/**
 * movie-editer-studio（ME Studio）：movie-editer の AI が作ったカットと字幕を、人がフレーム単位で直す Mac のアプリ（Tauri）。
 * ファイルの読み書きは movie-editer の本体（Mac に常駐している `shorts serve`）の API に頼む。studio は本体を動かさない。
 *
 * 画面は編集画面だけ。カットは ME Hub の一覧の「開く」から、リンク（mestudio://open?video=&topic=&serve=、src/lib/link.ts）で開く。
 * studio だけを起動したときは、前に開いたカットを開く（無い・開けなければ「ME Hub からカットを開いてください」の画面）。
 * 一覧・準備・設定・本体の見張り・通知は ME Hub にある。閉じたらアプリは終わる（メニューバーには残らない）。
 */
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { getCurrent as linksAtLaunch, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import './style.css';
import { App, report } from './app';
import { inTauri, quitApp, selfCheckTarget } from './lib/native';
import { runSelfCheck } from './selfcheck';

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
  if (!inTauri()) {
    await app.openLast();
    return;
  }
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
  // ME Hub からのリンク：開いている間に来たもの（イベント）と、リンクで起動したときのもの
  void onOpenUrl((urls) => {
    for (const u of urls.slice(-1)) void app.openLink(u);
  }).catch(() => undefined);
  const first = await linksAtLaunch().catch(() => null);
  if (first?.length) await app.openLink(first[first.length - 1]);
  else await app.openLast();
  void app.checkUpdate();
}

void main();
