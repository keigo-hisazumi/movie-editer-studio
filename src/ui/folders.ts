/**
 * ホームの「設定」の「素材のフォルダ」：BGM・効果音・画像などの素材のフォルダと、画像のフォルダの中で使うフォルダを選び直す。
 * - 今の値は serve の GET /api/settings/folders（config.yaml・config.local.yaml・style.md を重ねたもの）
 * - 変えるときは `shorts setup config <引数> <値>`（config.local.yaml の行だけ書き換える）。書いた後アプリが serve を起動し直す
 * - 本体が別の Mac にあるときは見るだけ（設定ファイルは本体の Mac にある）
 * - 「使わない」は空にする（その素材を付けない）。画像のフォルダの中で使うフォルダを 1 つも選ばなければ、すべてを使う
 */
import { domDialogs } from './dialogs';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { localPort, type Api, type FolderSettings } from '../lib/api';
import { esc } from '../lib/fmt';
import { inTauri, runFix, serviceStatus } from '../lib/native';
import { connectOnly, loadSettings } from '../lib/settings';

/** 設定の画面の中身（素材のフォルダの行と、使う画像のフォルダのチェック） */
export function folderSettingsHtml(s: FolderSettings): string {
  const rows = s.folders
    .map((f) => {
      const where = f.path
        ? `<span class="path${f.exists ? '' : ' warn'}">${esc(f.path)}${f.exists ? '' : '（見つかりません）'}</span>`
        : '<span class="muted">未設定（使わない）</span>';
      return `<div class="row folder" data-key="${esc(f.key)}"><span class="name">${esc(f.title)}</span>${where}
        <button type="button" class="small pick-folder" data-arg="${esc(f.arg)}" data-title="${esc(f.title)}">変える…</button>
        ${f.path ? `<button type="button" class="small clear-folder" data-arg="${esc(f.arg)}">使わない</button>` : ''}</div>`;
    })
    .join('');
  const img = s.image_folders;
  const sel = new Set(img.selected);
  const checks = img.choices.length
    ? img.choices
        .map(
          (c) =>
            `<label class="check${c.includes('/') ? ' sub' : ''}"><input type="checkbox" name="image-folder" value="${esc(c)}"${
              sel.has(c) ? ' checked' : ''
            }> ${esc(c)}</label>`,
        )
        .join('')
    : '<span class="muted small">画像のフォルダにサブフォルダがありません</span>';
  return `${rows}
    <label>使う画像のフォルダ</label>
    <div class="muted small">選んだフォルダの中の画像だけを、ショートを作るときに選びます（1 つも選ばなければすべて）</div>
    <div class="image-folders">${checks}</div>
    <div class="row"><button type="button" class="small save-image-folders" data-arg="${esc(img.arg)}">使う画像のフォルダを保存</button></div>`;
}

/** チェックした画像のフォルダ（親を選んだら、その下のフォルダは書かない） */
export function checkedFolders(el: ParentNode): string[] {
  const all = [...el.querySelectorAll<HTMLInputElement>('input[name=image-folder]:checked')].map((i) => i.value);
  return all.filter((f) => !all.some((p) => p !== f && f.startsWith(`${p}/`)));
}

export class FolderSettingsView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly msg: HTMLElement;

  constructor(
    private readonly api: () => Api,
    /** 書き換えた後、serve が起動し直してから一覧を読み直す */
    private readonly reload: () => Promise<void>,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'settings folder-settings';
    this.el.innerHTML = '<label>素材のフォルダ</label><div class="body"></div><div class="msg muted small"></div>';
    this.body = this.el.querySelector('.body')!;
    this.msg = this.el.querySelector('.msg')!;
    this.el.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!b) return;
      if (b.classList.contains('pick-folder')) void this.pick(b.dataset.arg ?? '', b.dataset.title ?? '');
      else if (b.classList.contains('clear-folder')) void this.set(b.dataset.arg ?? '', '');
      else if (b.classList.contains('save-image-folders')) void this.set(b.dataset.arg ?? '', JSON.stringify(checkedFolders(this.el)));
    });
  }

  /** 今の値を serve から読み直す */
  async load(): Promise<void> {
    try {
      this.body.innerHTML = folderSettingsHtml(await this.api().folderSettings());
      this.msg.textContent = '';
      // 設定ファイルは本体の Mac にあるので、ほかの Mac からは見るだけ
      if (localPort(this.api().base) === null) {
        for (const b of this.el.querySelectorAll('button, input')) (b as HTMLButtonElement | HTMLInputElement).disabled = true;
        this.msg.textContent = '素材のフォルダは、本体のある Mac の studio で変えます';
      }
    } catch (e) {
      this.body.replaceChildren();
      this.msg.textContent = `読めませんでした（serve が古いときは movie-editer を更新してください）：${String(e)}`;
    }
  }

  private async pick(arg: string, title: string): Promise<void> {
    if (!inTauri()) return;
    const d = await openDialog({ directory: true, title });
    if (typeof d === 'string') await this.set(arg, d);
  }

  private async set(arg: string, value: string): Promise<void> {
    if (!inTauri() || !arg) return;
    const st = await serviceStatus().catch(() => null);
    const busy = !!st?.api?.jobs?.running || (st?.api?.jobs?.queued ?? 0) > 0;
    if (busy && connectOnly(loadSettings())) {
      await domDialogs.warn('設定', '処理中・待ちの依頼があります。終わってから変えてください。');
      return;
    }
    if (busy && !(await domDialogs.confirm('設定', '処理中・待ちの依頼があります。設定を変えると serve を起動し直すので止まります。変えますか？', '変える'))) return;
    for (const b of this.el.querySelectorAll('button')) b.disabled = true;
    this.msg.textContent = '設定を書き換えています…';
    try {
      await runFix('setup', 'config', [arg, value]);
      this.msg.textContent = 'serve を起動し直しています…';
      await this.reload();
      await this.load();
      this.msg.textContent = '変えました';
    } catch (e) {
      this.msg.textContent = `変えられませんでした：${String(e)}`;
      for (const b of this.el.querySelectorAll('button')) b.disabled = false;
    }
  }
}
