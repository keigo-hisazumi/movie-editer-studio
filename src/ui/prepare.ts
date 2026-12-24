/**
 * 「準備」の画面：起動時の確かめ（アプリの env_check。Homebrew・git・Python・movie-editer と `shorts doctor --json`）の項目を並べ、
 * 項目ごとのボタンで直す。
 * - brew：「入れる」（Homebrew で入れる）・clone：「入れる」（movie-editer を ~/Developer に clone して設定に書く）
 * - auto：「直す」（`shorts setup <項目>`）・pick_folder / pick_file：「選ぶ」（選んだものを `shorts setup config` に渡す。
 *   設定できていても「変える」で選び直せる。出力フォルダは前の中身を新しい所に写してから変える（前のものは消さない））
 * - manual：「やり方」（手順・コマンドのコピー・ターミナルやシステム設定・リンクを開く）
 * - app：「更新する」（studio 自身の新しい版を入れて起動し直す。Releases の latest.json を 1 日 1 回確かめる）
 * 本体を別の Mac で動かしているなら、「つなぐ」でその本体につなぐだけにする（この Mac には何も入れなくてよい）。
 * 必須がすべて OK になると「一覧へ」で一覧に進める。メニューバーの「準備・確認…」からいつでも開ける。
 */
import { domDialogs } from './dialogs';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import { esc } from '../lib/fmt';
import { envCheck, installAppUpdate, openExternal, runFix, serviceStatus, setService, type EnvItem, type EnvResult } from '../lib/native';
import { connectOnly, DEFAULT_PORT, loadSettings, normalizeUrl, saveSettings } from '../lib/settings';

export interface PrepareHost {
  /** 一覧に進む */
  done(): void;
}

const MARK: Record<EnvItem['status'], string> = { ok: '✓', missing: '✗', warn: '!', error: '✗', skip: '–' };

/** 直すボタンの文（直せないものは null） */
export function fixLabel(i: EnvItem): string | null {
  if (i.status === 'skip' || !i.fix) return null;
  // 設定できているフォルダ・ファイルも選び直せる（出力フォルダは中身を新しい所に写してから変える）
  if (i.status === 'ok') return i.fix.kind === 'pick_folder' || i.fix.kind === 'pick_file' ? '変える' : null;
  switch (i.fix.kind) {
    case 'brew':
      return '入れる';
    case 'clone':
      return i.fix.label ?? '入れる';
    case 'auto':
      return i.fix.setup === 'update' ? '更新する' : '直す';
    case 'pick_folder':
    case 'pick_file':
      return '選ぶ';
    case 'manual':
      return 'やり方';
    case 'app':
      return '更新する';
  }
  return null;
}

/** 「足りないものをすべて直す」で順に直すもの（Homebrew → movie-editer → shorts setup。更新・選ぶ・手でやるものは除く） */
export function autoFixOrder(items: EnvItem[]): EnvItem[] {
  const rank = (i: EnvItem): number => ({ brew: 0, clone: 1, auto: 2 })[i.fix?.kind as string] ?? 9;
  return items
    .filter((i) => (i.status === 'missing' || i.status === 'error') && rank(i) < 9)
    .sort((a, b) => rank(a) - rank(b));
}

/** 手でやるものがフルディスクアクセスの設定のことか */
const isFda = (i: EnvItem): boolean => i.fix?.open === 'fda' || /フルディスクアクセス/.test(i.fix?.help ?? '');

export class Prepare {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly log: HTMLElement;
  private readonly msg: HTMLElement;
  private res: EnvResult | null = null;
  private running = false;

  constructor(private readonly host: PrepareHost) {
    this.el = document.createElement('div');
    this.el.className = 'prepare';
    this.el.innerHTML = `
      <h2>準備</h2>
      <div class="msg"></div>
      <div class="actions">
        <button type="button" class="primary fixall">足りないものをすべて直す</button>
        <button type="button" class="recheck">確かめ直す</button>
        <button type="button" class="full">更新も確かめる</button>
        <span class="grow"></span>
        <button type="button" class="go">一覧へ</button>
      </div>
      <form class="connect">
        <span>別の Mac で動いている本体につなぐだけなら、この Mac には何も入れなくて大丈夫です。</span>
        <input name="body-url" spellcheck="false" placeholder="例 http://mac-mini.local:8765"><button type="submit">つなぐ</button>
      </form>
      <div class="items"></div>
      <pre class="log mono" hidden></pre>`;
    this.list = this.el.querySelector('.items')!;
    this.log = this.el.querySelector('.log')!;
    this.msg = this.el.querySelector('.msg')!;
    this.el.querySelector('.fixall')!.addEventListener('click', () => void this.fixAll());
    this.el.querySelector('.recheck')!.addEventListener('click', () => void this.check(true));
    this.el.querySelector('.full')!.addEventListener('click', () => void this.check(false));
    this.el.querySelector('.go')!.addEventListener('click', () => this.host.done());
    this.el.querySelector('.connect')!.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.connect(this.el.querySelector<HTMLInputElement>('[name=body-url]')!.value);
    });
    void listen<string>('studio://setup-log', (e) => this.addLog(e.payload));
    // 裏の詳しい確かめが終わったら差し替える
    void listen<EnvResult>('studio://env', (e) => {
      if (!this.running) this.show(e.payload);
    });
  }

  private addLog(line: string): void {
    this.log.hidden = false;
    this.log.textContent = `${this.log.textContent ?? ''}${line}\n`.slice(-20000);
    this.log.scrollTop = this.log.scrollHeight;
  }

  private setBusy(on: boolean): void {
    this.running = on;
    this.el.classList.toggle('running', on);
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('button')) b.disabled = on;
  }

  /** 別の Mac の本体につなぐだけにして、一覧に進む */
  async connect(input: string): Promise<void> {
    if (!input.trim()) {
      this.msg.innerHTML = '<span class="warn">本体のある Mac の URL を入れてください（例 http://mac-mini.local:8765）</span>';
      return;
    }
    const s = { ...loadSettings(), serveUrl: normalizeUrl(input), connect: true };
    try {
      await setService(s.repo, DEFAULT_PORT, true, s.serveUrl);
    } catch (e) {
      this.msg.innerHTML = `<span class="warn">設定できませんでした：${esc(String(e))}</span>`;
      return;
    }
    saveSettings(s);
    if ((await this.check(true))?.ok) this.host.done();
  }

  async check(quick: boolean): Promise<EnvResult | null> {
    this.setBusy(true);
    this.msg.textContent = quick ? '確かめています…' : '更新も確かめています（少しかかります）…';
    try {
      const r = await envCheck(quick);
      this.show(r);
      return r;
    } catch (e) {
      this.msg.textContent = `確かめられませんでした：${String(e)}`;
      return null;
    } finally {
      this.setBusy(false);
    }
  }

  show(r: EnvResult): void {
    this.res = r;
    const missing = r.items.filter((i) => i.required && i.status !== 'ok');
    (this.el.querySelector('.connect') as HTMLElement).hidden = !!r.connect;
    this.msg.innerHTML = r.connect
      ? '本体につなぐだけの設定です。この Mac で必須のものはありません（変えるのは一覧の「設定」）。'
      : r.ok
      ? '必須のものはそろっています。任意のものは使うときに直せます。'
      : `<span class="warn">必須のものが ${missing.length} 件足りません（${missing.map((i) => esc(i.title)).join('・')}）。直すまで serve は起動しません。</span>`;
    (this.el.querySelector('.go') as HTMLButtonElement).hidden = !r.ok;
    (this.el.querySelector('.fixall') as HTMLButtonElement).hidden = autoFixOrder(r.items).length === 0;
    const groups: [string, EnvItem[]][] = [
      ['必須', r.items.filter((i) => i.required)],
      ['任意', r.items.filter((i) => !i.required && i.id !== 'update' && i.id !== 'app-update')],
      ['更新', r.items.filter((i) => i.id === 'update' || i.id === 'app-update')],
    ];
    const html: string[] = [];
    for (const [name, items] of groups) {
      if (!items.length) continue;
      html.push(`<h3>${name}</h3>`);
      items.forEach((i) => {
        const label = fixLabel(i);
        const n = r.items.indexOf(i);
        html.push(
          `<div class="item ${i.status}" data-n="${n}">` +
            `<span class="mark">${MARK[i.status] ?? ''}</span>` +
            `<span class="title">${esc(i.title)}</span>` +
            `<span class="detail">${esc(i.detail)}</span>` +
            (label ? `<button type="button" class="fix">${esc(label)}</button>` : '<span></span>') +
            `<div class="help" hidden></div>` +
            `</div>`,
        );
      });
    }
    this.list.innerHTML = html.join('');
    for (const row of this.list.querySelectorAll<HTMLElement>('.item')) {
      const i = r.items[Number(row.dataset.n)];
      row.querySelector('.fix')?.addEventListener('click', () => void this.fix(i, row));
    }
    this.setBusy(this.running);
  }

  /** 手でやること（やり方）を開く・閉じる */
  private toggleHelp(i: EnvItem, row: HTMLElement): void {
    const help = row.querySelector<HTMLElement>('.help')!;
    if (!help.hidden) {
      help.hidden = true;
      return;
    }
    const f = i.fix!;
    const parts = [`<p>${esc(f.help ?? '')}</p>`];
    if (f.command) parts.push(`<div class="cmd"><code class="mono">${esc(f.command)}</code><button type="button" class="copy">コピー</button></div>`);
    const btns: string[] = [];
    if (f.command || f.open === 'terminal') btns.push('<button type="button" data-open="terminal">ターミナルを開く</button>');
    if (isFda(i)) btns.push('<button type="button" data-open="fda">フルディスクアクセスの設定を開く</button>');
    if (f.url) btns.push(`<button type="button" data-open="${esc(f.url)}">${esc(new URL(f.url).host)} を開く</button>`);
    if (btns.length) parts.push(`<div class="btns">${btns.join('')}</div>`);
    help.innerHTML = parts.join('');
    help.hidden = false;
    help.querySelector('.copy')?.addEventListener('click', () => void navigator.clipboard.writeText(f.command ?? ''));
    for (const b of help.querySelectorAll<HTMLElement>('[data-open]')) {
      b.addEventListener('click', () => void openExternal(b.dataset.open!).catch((e) => (this.msg.textContent = String(e))));
    }
  }

  /** 1 項目を直す。直したら確かめ直す。直せたら true（選ぶのをやめた・手でやるものは false） */
  private async fix(i: EnvItem, row: HTMLElement | null): Promise<boolean> {
    const f = i.fix;
    if (!f) return false;
    if (f.kind === 'manual') {
      if (row) this.toggleHelp(i, row);
      return false;
    }
    if ((f.kind === 'auto' && f.setup === 'update') || f.kind === 'app') {
      const st = await serviceStatus().catch(() => null);
      const busy = !!st?.api?.jobs?.running || (st?.api?.jobs?.queued ?? 0) > 0;
      const only = connectOnly(loadSettings());
      if (busy && only && f.kind === 'auto') {
        // 本体は処理中だと起動し直せない（studio 自身の更新は、本体が別に動いているので止まらない）
        await domDialogs.warn('更新', '処理中・待ちの依頼があります。終わってから更新してください。');
        return false;
      }
      if (busy && !only && !(await domDialogs.confirm('更新', '処理中・待ちの依頼があります。更新すると serve を起動し直すので止まります。更新しますか？', '更新'))) return false;
    }
    if (f.kind === 'app') {
      this.setBusy(true);
      this.msg.textContent = `${i.title}：新しい版を入れています。終わるとアプリが起動し直します…`;
      try {
        await installAppUpdate();
      } catch (e) {
        this.setBusy(false);
        this.msg.innerHTML = `<span class="warn">更新できませんでした：${esc(String(e))}</span>`;
      }
      return false;
    }
    let pick: string | null = null;
    if (f.kind === 'pick_folder' || f.kind === 'pick_file') {
      const d = await openDialog({ directory: f.kind === 'pick_folder', title: i.title });
      if (typeof d !== 'string') return false;
      if (f.arg === '--output-root' && i.status === 'ok') {
        const st = await serviceStatus().catch(() => null);
        const busy = !!st?.api?.jobs?.running || (st?.api?.jobs?.queued ?? 0) > 0;
        const msg =
          `出力フォルダを ${d} に変えます。\n\n` +
          'いまの出力フォルダの中身を新しい所に写してから変えます（前のものは消しません。量が多いと数分かかります）。' +
          'Premiere のプロジェクトは前の場所の声のファイルなどを指したままなので、前のフォルダは確かめるまで残してください。' +
          (busy ? '\n\n処理中・待ちの依頼は、serve を起動し直すので止まります。' : '') +
          '\n\n変えますか？';
        if (!(await domDialogs.confirm('出力フォルダを変える', msg, '変える'))) return false;
      }
      pick = d;
    }
    this.setBusy(true);
    this.addLog(`── ${i.title}`);
    this.msg.textContent = `${i.title}：${fixLabel(i)}…`;
    let ok = true;
    try {
      if (f.kind === 'brew') await runFix('brew', (f.packages ?? []).join(' '));
      else if (f.kind === 'clone') {
        await runFix('clone', f.dest ?? '~/Developer/movie-editer');
        saveSettings({ ...loadSettings(), repo: f.dest ?? '~/Developer/movie-editer' });
      } else if (f.kind === 'auto') await runFix('setup', f.setup ?? '');
      else if (pick !== null) await runFix('setup', f.setup ?? 'config', [f.arg ?? '', pick]);
      this.addLog('完了');
    } catch (e) {
      ok = false;
      this.addLog(`失敗：${String(e)}`);
    } finally {
      this.setBusy(false);
    }
    const r = await this.check(true);
    if (!ok) this.msg.innerHTML = `<span class="warn">${esc(i.title)} を直せませんでした（下の記録）</span>`;
    return ok && !!r;
  }

  /** 自動で直せるものを順に直す（失敗したらそこで止める）。終わったら、選ぶ・手でやるものが残っていれば知らせる */
  private async fixAll(): Promise<void> {
    for (let n = 0; n < 12; n++) {
      const next = autoFixOrder(this.res?.items ?? [])[0];
      if (!next) break;
      if (!(await this.fix(next, null))) return;
    }
    const left = (this.res?.items ?? []).filter((i) => i.required && i.status !== 'ok');
    if (left.length) {
      this.msg.innerHTML = `<span class="warn">残りは選ぶか手でやるものです：${left.map((i) => esc(i.title)).join('・')}</span>`;
    }
  }
}
