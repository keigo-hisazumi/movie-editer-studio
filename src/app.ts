/**
 * movie-editer-studio（ME Studio）の画面の中身（App）。
 * movie-editer の AI が作ったカットと字幕を、人がフレーム単位で直す Mac のアプリ（Tauri）。
 * ファイルの読み書きは movie-editer の本体（Mac に常駐している `shorts serve`）の API に頼む。studio は本体を動かさない。
 *
 * 画面は編集画面だけ。カットは ME Hub の一覧の「開く」から、リンク（mestudio://open?video=&topic=&serve=、src/lib/link.ts）で開く。
 * studio だけを起動したときは、前に開いたカットを開く（無い・開けなければ「ME Hub からカットを開いてください」の画面）。
 * 一覧・準備・設定・本体の見張り・通知は ME Hub にある。閉じたらアプリは終わる（メニューバーには残らない）。
 */
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Editor } from './editor/editor';
import { Api, ApiError, type Peaks } from './lib/api';
import { esc } from './lib/fmt';
import { loadLastCut, parseStudioLink, saveLastCut } from './lib/link';
import { appUpdateCheck, inTauri, installAppUpdate, openHub, quitApp, writeLog } from './lib/native';
import { loadPlayerKind, loadScrubAudio, loadSettings, savePlayerKind, saveScrubAudio, saveSettings, savedServeUrl } from './lib/settings';
import { domDialogs } from './ui/dialogs';

const APP = 'ME Studio';

/** 思わぬエラーを記録に書き、画面に出す */
export async function report(title: string, e: unknown): Promise<void> {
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

/** 再生のやり方・つまみの音の設定（この Mac だけ）。再生のやり方は次にカットを開いたときから */
export function showPlaySettings(): Promise<void> {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML =
      '<div class="modal modal-info" role="dialog"><h2>設定</h2><div class="play-settings">' +
      '<label>再生のやり方<select name="player"><option value="webcodecs">WebCodecs（既定）</option><option value="video">標準</option></select></label>' +
      '<label><input type="checkbox" name="scrub">つまみ（スクラブ）の音を鳴らす（Shift+S でも切り替え）</label>' +
      '<p class="modal-msg">再生のやり方は、次にカットを開いたときから変わります。</p></div>' +
      '<div class="modal-buttons"><button class="primary">閉じる</button></div></div>';
    const player = back.querySelector<HTMLSelectElement>('[name=player]')!;
    const scrub = back.querySelector<HTMLInputElement>('[name=scrub]')!;
    player.value = loadPlayerKind();
    scrub.checked = loadScrubAudio();
    player.addEventListener('change', () => savePlayerKind(player.value === 'video' ? 'video' : 'webcodecs'));
    scrub.addEventListener('change', () => saveScrubAudio(scrub.checked));
    const close = (): void => {
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      resolve();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    back.querySelector('.modal-buttons button')!.addEventListener('click', close);
    document.body.append(back);
    document.addEventListener('keydown', onKey, true);
    player.focus();
  });
}

export class App {
  api = new Api(loadSettings().serveUrl);
  editor: Editor | null = null;
  /** 開くカットが無いときの画面 */
  readonly start = document.createElement('div');
  private readonly root: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.start.className = 'start';
    root.append(this.start);
    this.showStart('開いています…');
  }

  private setTitle(t: string): void {
    document.title = t;
    if (inTauri()) void getCurrentWindow().setTitle(t).catch(() => undefined);
  }

  /** 開くカットが無いときの画面（reason は開けなかった理由。null なら案内だけ。文字だけなら開いている途中） */
  showStart(loading?: string, reason?: string): void {
    this.closeEditor();
    this.setTitle(APP);
    this.start.hidden = false;
    if (loading) {
      this.start.innerHTML = `<p>${esc(loading)}</p>`;
      return;
    }
    this.start.innerHTML =
      '<h1>ME Hub からカットを開いてください</h1>' +
      '<p>ME Hub の一覧で、カットの「開く」を押すと、ここで開きます。</p>' +
      (reason ? `<p class="err">${esc(reason)}</p>` : '') +
      '<button class="primary" data-hub>ME Hub を開く</button>';
    this.start.querySelector('[data-hub]')!.addEventListener('click', () => {
      void openHub().catch((e: unknown) => domDialogs.warn('ME Hub を開けません', e instanceof Error ? e.message : String(e)));
    });
  }

  /** つなぐ本体を変える（覚えて、次からもこの本体につなぐ） */
  useServe(url: string): void {
    saveSettings({ serveUrl: url });
    if (url !== this.api.base) this.api = new Api(url);
  }

  /** カットを開く。開けなければ理由（開けたら null）。quiet なら知らせを出さない（画面に理由を出すとき） */
  async openTopic(name: string, topic: number, quiet = false): Promise<string | null> {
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
      if (e instanceof ApiError) {
        const text = `${label} を開けません：${e.message}`;
        if (!quiet) await domDialogs.warn('開けません', e.message);
        return text;
      }
      await report(`${label} を開けません`, e); // serve の返事が思っていた形でないなど
      return `${label} を開けません`;
    }
    document.body.classList.remove('busy');
    this.closeEditor();
    try {
      this.editor = new Editor(this.api, name, topic, data, peaks, {
        onClose: () => void this.close(),
        onSettings: () => void showPlaySettings(),
        onDirty: (dirty) => this.setTitle(`${dirty ? '● ' : ''}${label} — ${APP}`),
      });
    } catch (e) {
      this.editor = null;
      await report(`${label} を開けません`, e);
      return `${label} を開けません`;
    }
    this.start.hidden = true;
    this.root.append(this.editor.el);
    this.setTitle(`${label} — ${APP}`);
    saveLastCut({ video: name, topic, serve: this.api.base });
    return null;
  }

  /** studio だけを起動したとき：前に開いたカットを開く。無い・開けなければ案内の画面 */
  async openLast(): Promise<void> {
    const last = loadLastCut();
    if (!last) {
      this.showStart();
      return;
    }
    this.useServe(last.serve);
    const why = await this.openTopic(last.video, last.topic, true);
    if (why) this.showStart(undefined, `前に開いたカットを開けませんでした。${why}`);
  }

  private lastLink = { raw: '', at: 0 };

  /** ME Hub からのリンクで、そのカットを開く。前につないだ本体と違えば、確かめてから変えて覚える */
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
    const saved = savedServeUrl();
    if (link.serve && saved && link.serve !== saved) {
      const ok = await domDialogs.confirm(
        'つなぐ本体を変えますか',
        `ME Hub から ${link.video} のトピック ${link.topic} を開くように頼まれました。つなぐ本体を ${saved} から ${link.serve} に変えて開きます（次からもこの本体につなぎます）`,
        '変えて開く',
      );
      if (!ok) return;
    }
    if (link.serve) this.useServe(link.serve);
    const why = await this.openTopic(link.video, link.topic, !this.editor);
    if (why && !this.editor) this.showStart(undefined, why);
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

  /** 「閉じる」：保存していない変更を聞いてから studio を閉じる（本体は別に動いているので止まらない） */
  async close(): Promise<void> {
    if (!(await this.confirmLeave())) return;
    this.closeEditor();
    if (inTauri()) await quitApp();
    else this.showStart();
  }

  closeEditor(): void {
    this.editor?.destroy();
    this.editor = null;
  }

  /** studio の新しい版があれば、上に 1 行出す（入れるのはボタンを押したときだけ） */
  async checkUpdate(): Promise<void> {
    const item = await appUpdateCheck().catch(() => null);
    if (item?.status !== 'warn') return;
    const bar = document.createElement('div');
    bar.className = 'update-bar';
    bar.innerHTML = `<span class="grow">${esc(item.detail)}</span><button>更新する</button><button data-later>あとで</button>`;
    const [install, later] = bar.querySelectorAll('button');
    later.addEventListener('click', () => {
      bar.remove();
      this.root.classList.remove('with-update');
    });
    install.addEventListener('click', async () => {
      if (!(await this.confirmLeave())) return;
      install.disabled = true;
      install.textContent = '更新しています…';
      try {
        await installAppUpdate(); // 成功するとアプリが起動し直す
      } catch (e) {
        install.disabled = false;
        install.textContent = '更新する';
        await domDialogs.warn('更新できません', e instanceof Error ? e.message : String(e));
      }
    });
    this.root.prepend(bar);
    this.root.classList.add('with-update');
  }
}

