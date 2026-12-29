/**
 * ホームの「準備」：本体（movie-editer）が自分で確かめた環境（`GET /api/service/doctor`）と studio 自身の更新を並べ、
 * 直すのは本体に頼む（`POST /api/service/setup`。合言葉が要る）。studio は movie-editer を動かさない（2026-12-30 に分けた）。
 * - auto：「直す」「更新する」（本体が `shorts setup <項目>` を動かす。終わったら本体が起動し直すので、つなぎ直す）
 * - pick_folder / pick_file：「選ぶ」「変える」（この Mac で選んだものを `shorts setup config` に渡す。本体が同じ Mac にあるときだけ。
 *   出力フォルダは前の中身を新しい所に写してから変える（前のものは消さない））
 * - manual：「やり方」（本体の Mac でやること。コマンドのコピー・リンク）
 * - app：「更新する」（studio 自身の新しい版を入れて起動し直す。本体は止まらない）
 * 一覧の上の「準備」で開く（設定と同じく一覧と入れ替わり、「一覧へ」か Esc で戻る）。
 */
import { domDialogs } from './dialogs';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import type { DoctorReport, SetupTask } from 'movie-editer-schema';
import { localPort, type Api } from '../lib/api';
import { esc } from '../lib/fmt';
import { appUpdateCheck, bodyDoctor, bodySetup, bodySetupState, inTauri, installAppUpdate, openExternal, type EnvItem } from '../lib/native';

export interface PrepareHost {
  api(): Api;
  /** 本体が起動し直した後につなぎ直し、一覧を読み直す（waitSec 秒まで待つ） */
  reconnect(waitSec: number): Promise<boolean>;
}

const MARK: Record<EnvItem['status'], string> = { ok: '✓', missing: '✗', warn: '!', error: '✗', skip: '–' };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 直すボタンの文（直せないものは null） */
export function fixLabel(i: EnvItem): string | null {
  if (i.status === 'skip' || !i.fix) return null;
  // 設定できているフォルダ・ファイルも選び直せる（出力フォルダは中身を新しい所に写してから変える）
  if (i.status === 'ok') return i.fix.kind === 'pick_folder' || i.fix.kind === 'pick_file' ? '変える' : null;
  switch (i.fix.kind) {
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

/** 本体の準備が終わるまで待つ（進み具合の文は onLines に渡す）。本体が起動し直して答えなくなったら、最後に見たもの */
export async function waitSetup(task: SetupTask, onLines?: (lines: string[]) => void, everyMs = 1000): Promise<SetupTask> {
  let cur = task;
  for (let misses = 0; cur.status === 'running' && misses < 5; ) {
    await sleep(everyMs);
    try {
      const t = (await bodySetupState()).task;
      if (t && t.id === task.id) cur = t;
      misses = 0;
      onLines?.(cur.lines);
    } catch {
      misses++; // 起動し直している
    }
  }
  return cur;
}

/** 本体の確かめの結果から、一覧の上に出す知らせ（無ければ null） */
export function doctorNotice(r: Pick<DoctorReport, 'ok' | 'items'> | null): string | null {
  if (!r || r.ok === null) return null;
  if (!r.ok) return '本体の準備で足りないものがあります（直すまで依頼を処理できないことがあります）';
  const items = r.items as EnvItem[];
  if (items.some((i) => i.id === 'update' && i.status === 'warn' && i.fix?.setup === 'update')) return 'movie-editer などに更新があります';
  return null;
}

export class Prepare {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly log: HTMLElement;
  private readonly msg: HTMLElement;
  private items: EnvItem[] = [];
  private appItem: EnvItem | null = null;
  private running = false;

  constructor(private readonly host: PrepareHost) {
    this.el = document.createElement('section');
    this.el.className = 'prepare';
    this.el.hidden = true;
    this.el.innerHTML = `
      <div class="conn-head"><h2>準備</h2><span class="grow"></span>
        <button type="button" class="recheck">確かめ直す</button><button type="button" class="close-prepare">一覧へ</button></div>
      <div class="msg muted small"></div>
      <div class="items"></div>
      <pre class="log mono" hidden></pre>`;
    this.list = this.el.querySelector('.items')!;
    this.log = this.el.querySelector('.log')!;
    this.msg = this.el.querySelector('.msg')!;
    this.el.querySelector('.recheck')!.addEventListener('click', () => void this.load(true));
  }

  /** 本体が同じ Mac にあるか（フォルダを選べるのはそのときだけ。選んだパスは本体の Mac のパスなので） */
  private get bodyHere(): boolean {
    return localPort(this.host.api().base) !== null;
  }

  private setBusy(on: boolean): void {
    this.running = on;
    this.el.classList.toggle('running', on);
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('button:not(.close-prepare)')) b.disabled = on;
  }

  private showLines(lines: string[]): void {
    this.log.hidden = !lines.length;
    this.log.textContent = lines.join('\n');
    this.log.scrollTop = this.log.scrollHeight;
  }

  /** 本体の確かめの結果を読む（recheck なら確かめ直してもらう。少しかかる）。studio 自身の更新も確かめる */
  async load(recheck = false): Promise<void> {
    let running: SetupTask | null = null;
    this.setBusy(true);
    this.msg.textContent = recheck ? '本体に確かめ直してもらっています（少しかかります）…' : '読んでいます…';
    try {
      let r = await bodyDoctor(recheck);
      for (let n = 0; r.checking && n < 120; n++) {
        await sleep(1000);
        r = await bodyDoctor();
      }
      if (inTauri() && (recheck || !this.appItem)) this.appItem = await appUpdateCheck().catch(() => null);
      this.show(r);
      running = (await bodySetupState().catch(() => null))?.task ?? null;
    } catch (e) {
      this.msg.innerHTML = `<span class="warn">本体から読めませんでした：${esc(String(e instanceof Error ? e.message : e))}</span>`;
    } finally {
      this.setBusy(false);
    }
    // ほかの画面から頼んだ準備がまだ動いている
    if (running?.status === 'running') void this.follow(running);
  }

  show(r: DoctorReport): void {
    this.items = [...(r.items as EnvItem[]), ...(this.appItem ? [this.appItem] : [])];
    const missing = this.items.filter((i) => i.required && i.status !== 'ok');
    const when = r.checked ? `（本体が ${new Date(r.checked).toLocaleString('ja-JP')} に確かめたもの${r.quick ? '。更新はまだ確かめていません' : ''}）` : '';
    this.msg.innerHTML = r.error
      ? `<span class="warn">本体が確かめられませんでした：${esc(r.error)}</span>`
      : r.ok === null
        ? '本体がまだ確かめていません。「確かめ直す」で確かめてもらえます。'
        : r.ok
          ? `必須のものはそろっています${esc(when)}`
          : `<span class="warn">必須のものが ${missing.length} 件足りません（${missing.map((i) => esc(i.title)).join('・')}）${esc(when)}</span>`;
    const groups: [string, EnvItem[]][] = [
      ['必須', this.items.filter((i) => i.required)],
      ['任意', this.items.filter((i) => !i.required && i.id !== 'update' && i.id !== 'app-update')],
      ['更新', this.items.filter((i) => i.id === 'update' || i.id === 'app-update')],
    ];
    const html: string[] = [];
    for (const [name, items] of groups) {
      if (!items.length) continue;
      html.push(`<h3>${name}</h3>`);
      for (const i of items) {
        const label = fixLabel(i);
        html.push(
          `<div class="item ${esc(i.status)}" data-n="${this.items.indexOf(i)}">` +
            `<span class="mark">${MARK[i.status] ?? ''}</span>` +
            `<span class="title">${esc(i.title)}</span>` +
            `<span class="detail">${esc(i.detail)}</span>` +
            (label ? `<button type="button" class="fix">${esc(label)}</button>` : '<span></span>') +
            `<div class="help" hidden></div>` +
            `</div>`,
        );
      }
    }
    this.list.innerHTML = html.join('');
    for (const row of this.list.querySelectorAll<HTMLElement>('.item')) {
      const i = this.items[Number(row.dataset.n)];
      row.querySelector('.fix')?.addEventListener('click', () => void this.fix(i, row));
    }
    this.setBusy(this.running);
  }

  /** 本体の Mac で手でやること（やり方）を開く・閉じる */
  private toggleHelp(i: EnvItem, row: HTMLElement): void {
    const help = row.querySelector<HTMLElement>('.help')!;
    if (!help.hidden) {
      help.hidden = true;
      return;
    }
    const f = i.fix!;
    const parts = [`<p>本体の Mac で：${esc(f.help ?? '')}</p>`];
    if (f.command) parts.push(`<div class="cmd"><code class="mono">${esc(f.command)}</code><button type="button" class="copy">コピー</button></div>`);
    if (f.url?.startsWith('https://')) parts.push(`<div class="btns"><button type="button" class="link">${esc(new URL(f.url).host)} を開く</button></div>`);
    help.innerHTML = parts.join('');
    help.hidden = false;
    help.querySelector('.copy')?.addEventListener('click', () => void navigator.clipboard.writeText(f.command ?? ''));
    help.querySelector('.link')?.addEventListener('click', () => void openExternal(f.url!).catch((e) => (this.msg.textContent = String(e))));
  }

  /** 1 項目を直す（本体に頼む）。終わったら読み直す */
  private async fix(i: EnvItem, row: HTMLElement): Promise<void> {
    const f = i.fix;
    if (!f) return;
    if (f.kind === 'manual') {
      this.toggleHelp(i, row);
      return;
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
      return;
    }
    let args: string[] = [];
    if (f.kind === 'pick_folder' || f.kind === 'pick_file') {
      if (!this.bodyHere) {
        await domDialogs.warn(i.title, '本体が別の Mac にあるので、ここでは選べません（選ぶのは本体のある Mac の studio で）。');
        return;
      }
      const d = await openDialog({ directory: f.kind === 'pick_folder', title: i.title });
      if (typeof d !== 'string') return;
      if (f.arg === '--output-root' && i.status === 'ok') {
        const msg =
          `出力フォルダを ${d} に変えます。\n\n` +
          'いまの出力フォルダの中身を新しい所に写してから変えます（前のものは消しません。量が多いと数分かかります）。' +
          'Premiere のプロジェクトは前の場所の声のファイルなどを指したままなので、前のフォルダは確かめるまで残してください。\n\n変えますか？';
        if (!(await domDialogs.confirm('出力フォルダを変える', msg, '変える'))) return;
      }
      args = [f.arg ?? '', d];
    }
    this.setBusy(true);
    this.msg.textContent = `${i.title}：本体に頼んでいます…`;
    let task: SetupTask;
    try {
      task = await bodySetup(f.setup ?? 'config', args);
    } catch (e) {
      this.setBusy(false);
      this.msg.innerHTML = `<span class="warn">${esc(i.title)}：${esc(e instanceof Error ? e.message : String(e))}</span>`;
      return;
    }
    await this.follow(task);
  }

  /** 本体の準備が終わるまで進み具合を出し、終わったら（起動し直したらつなぎ直して）読み直す */
  private async follow(task: SetupTask): Promise<void> {
    this.setBusy(true);
    this.msg.textContent = `setup ${task.item}：本体が動かしています…`;
    const done = await waitSetup(task, (lines) => this.showLines(lines));
    this.showLines(done.lines);
    this.setBusy(false);
    if (done.status === 'error') {
      this.msg.innerHTML = `<span class="warn">setup ${esc(done.item)} が失敗しました：${esc(done.message)}</span>`;
      return;
    }
    if (done.restart || done.status === 'running') {
      this.msg.textContent = '本体が起動し直しています…';
      await sleep(2000);
      await this.host.reconnect(60);
    }
    await this.load();
    this.msg.textContent = `${done.message || `setup ${done.item} が終わりました`}`;
  }
}
