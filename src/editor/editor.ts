/**
 * トピックの編集画面：元動画を見ながら、カット（残す区間）と字幕をフレーム単位で直して、edit.json の新しい版として保存する。
 *
 * 再生は2通り：
 * - ショート：残す区間だけを、並びの順につないで再生する（外した所は飛ばす）
 * - 元動画：外した所も含めてそのまま再生する（外した文を戻すか決めるとき）
 * キー：Space 再生・停止／← → 1 フレーム（Shift で 10 フレーム）／Return 頭へ／B いまの位置で分割／T R 拡大・縮小／
 *       Shift+Z 全体／Tab ショートと元動画の切り替え／[ ] いまの位置を区間の頭・終わりに／I O いまの位置を字幕の頭・終わりに／
 *       / いまの位置で字幕を分ける／N 字幕を足す／Delete 選んだクリップ・字幕をまとめて消す／Ctrl(⌘)+Z 取り消し／Ctrl(⌘)+S 保存
 * 再生中・フレーム送り・タイムラインのクリックで位置が動くと、字幕の一覧の選択がその位置の字幕に付いていく
 * （字幕の文字を入力している間は動かさない）
 */
import type { EditDoc } from 'movie-editer-schema';
import { Api, ApiError, localPort, type JobItem, type Peaks, type PremiereJob, type ShortResult, type TopicData } from '../lib/api';
import { clock, frames, timecode } from '../lib/fmt';
import * as tl from '../lib/timeline';
import type { Caption, Edge, Keep } from '../lib/timeline';
import { buildPlan } from '../lib/plan';
import { validate } from '../lib/validate';
import { domDialogs, isOpen, type Dialogs } from '../ui/dialogs';
import { openExternal, writeLog } from '../lib/native';
import { statsDetail, statsLine } from './meter';
import { VideoPlayer, type Player } from './player';
import { CodecPlayer } from './codecplayer';
import { loadPlayerKind, loadScrubAudio, saveScrubAudio } from '../lib/settings';
import { TrackView, type ClipKind, type Mode } from './track';

export const MAX_CHARS = 9; // 字幕 1 行の文字数の目安（movie-editer の subtitle.max_chars_per_line）
const NEW_CAPTION_SEC = 1; // 足す字幕の長さ（秒）

/** キーの押し方（KeyboardEvent の一部。テストからも渡す） */
export interface KeyPress {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

export interface EditorOptions {
  player?: Player;
  dialogs?: Dialogs;
  /** 「閉じる」を押した（studio を閉じる。カットは ME Hub の一覧から開く） */
  onClose?: () => void;
  /** 「設定」を押した（再生のやり方・つまみの音） */
  onSettings?: () => void;
  /** 未保存の変更の有無・版が変わった（ウィンドウの題などに） */
  onDirty?: (dirty: boolean) => void;
  /** 書き出しの後、Premiere のプロジェクトができるのを待つ長さ（ミリ秒）と、見に行く間隔 */
  premiereWaitMs?: number;
  premierePollMs?: number;
  /** ショートの依頼（serve の依頼の列）を見に行く間隔（ミリ秒） */
  jobPollMs?: number;
  /** 音声を読めなかったときに読み直すまでの待ち（ミリ秒。テスト用） */
  audioRetryMs?: number[];
  /** 作ったショートの Premiere のプロジェクトを開く（既定は OS で開く。Mac だけ） */
  openFile?: (path: string) => Promise<void>;
}

const PREMIERE_WAIT_MS = 60_000;
const PREMIERE_POLL_MS = 2_000;
const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p;

const HELP =
  'Space 再生・停止／← → 1 フレーム（Shift で 10）／Return 頭へ／B いまの位置で分割／T R 拡大・縮小／Shift+Z 全体／' +
  '目盛りをドラッグで位置を動かす／字幕・映像をドラッグで囲んで選ぶ（Shift で足す）→ Delete でまとめて消す／[ ] いまの位置を区間の頭・終わりに／I O いまの位置を字幕の頭・終わりに／' +
  'N 字幕を足す／H 選んだ字幕を冒頭に置く（タイムラインで複数選ぶとまとめて。もう一度で外す）／Tab ショート・元動画／Shift+S つまみの音';

/** つまみ（タイムラインのクリック・ドラッグ）で鳴らす音の長さ（秒）。1 コマずつの移動は 2 コマ分 */
const SCRUB_SEC = 0.08;
/** 音声を読めなかったときに読み直すまでの待ち（ミリ秒。最初は 0） */
const AUDIO_RETRY_MS = [0, 1000, 3000];


function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids);
  return el;
}

function button(label: string, title: string, fn: () => void, cls = ''): HTMLButtonElement {
  const b = h('button', { textContent: label, title, className: cls });
  b.addEventListener('click', () => fn());
  b.addEventListener('mousedown', (e) => e.preventDefault()); // 押してもフォーカスを取らない（キーを編集画面に残す）
  return b;
}

export class Editor {
  readonly el: HTMLElement;
  readonly timeline: TrackView;
  readonly player: Player;
  readonly fps: number;
  doc: EditDoc;
  base: number;
  peaks: number[];
  peakSpf: number;
  undo: [Keep[], Caption[], Keep | undefined][] = [];
  keepsChanged = false;
  dirty = false;
  mode: Mode = 'short';
  src: number;
  cap = -1; // 選んだ字幕
  caret: [number, number] | null = null; // 字幕の文字を入力中のカーソルの位置（行、文字目）
  typing = false;
  playing = false;
  playKeep = -1;
  /** 字幕の文字を直している行（入力欄が出ている間） */
  editingRow: number | null = null;
  private editStart: { caps: Caption[]; undo: number; dirty: boolean } | null = null;
  subText = ''; // 動画の上に出している字幕
  message = ''; // 動画が無い・再生できないときの知らせ
  /** 区間の音声（serve の /audio）を読んでいるか */
  private audioLoad: 'none' | 'loading' | 'ok' | 'failed' = 'none';
  private closed = false;

  private readonly dialogs: Dialogs;
  /** ショートが作成済みか（ボタンを「ショートを作り直す」にし、作る前に確かめる） */
  private shortMade = false;
  private readonly range: [number, number];
  private readonly ui: {
    rev: HTMLElement;
    summary: HTMLElement;
    summaryText: HTMLElement;
    hookLine: HTMLElement;
    tc: HTMLElement;
    pos: HTMLElement;
    stats: HTMLElement;
    posSrc: HTMLElement;
    posOut: HTMLElement;
    play: HTMLButtonElement;
    mode: HTMLButtonElement;
    sub: HTMLElement;
    msg: HTMLElement;
    stage: HTMLElement;
    capsBox: HTMLElement;
    caps: HTMLTableSectionElement;
    save: HTMLButtonElement;
    short: HTMLButtonElement;
    openShort: HTMLButtonElement;
  };

  constructor(
    readonly api: Api,
    readonly name: string,
    readonly topic: number,
    readonly data: TopicData,
    peaks: Peaks | null,
    private readonly opts: EditorOptions = {},
  ) {
    this.dialogs = opts.dialogs ?? domDialogs;
    this.peaks = peaks?.peaks ?? [];
    // 波形の 1 フレームあたりの数（movie-editer の peaks.json の rate。前の 1 フレームごとのものには rate が無い）
    this.peakSpf = (peaks?.rate || peaks?.fps || 30) / (peaks?.fps || 30);
    this.doc = structuredClone(data.edit);
    this.doc.captions = tl.sortCaptions(this.doc.captions);
    this.base = this.doc.revision;
    this.fps = Number(this.doc.fps);
    this.range = [Math.trunc(data.range[0] * this.fps), Math.trunc(data.range[1] * this.fps) + 1];
    this.src = this.doc.keeps.length ? this.doc.keeps[0].start : 0;
    this.player = opts.player ?? (loadPlayerKind() === 'webcodecs' ? new CodecPlayer() : new VideoPlayer());
    this.timeline = new TrackView(
      (f) => this.seekClick(f),
      (i) => this.clickCap(i),
      (kind, i, edge, delta, commit) => this.trim(kind, i, edge, delta, commit),
    );
    this.timeline.onCaptionEdit = (i) => this.editCaption(i);

    // 上：閉じる・題・版・取り消し・保存・書き出し・設定
    const ui = {
      rev: h('span', { className: 'rev' }),
      summary: h('div', { className: 'summary' }),
      summaryText: h('div'),
      // 冒頭に置く一言：無いときも 1 行分を空けておく（付け外しで字幕の一覧が上下しないように）
      hookLine: h('div', { className: 'hook-line' }),
      tc: h('span', { className: 'tc mono' }),
      pos: h('div', { className: 'pos' }),
      // 直前の再生の記録：まだ再生していなくても 1 行分を空けておく（出たときに動画が縮まないように）
      stats: h('div', { className: 'play-stats mono' }),
      posSrc: h('span'),
      posOut: h('span'),
      play: button('▶︎ 再生', 'Space', () => this.toggle()),
      mode: button('', 'Tab', () => this.setMode(this.mode === 'short' ? 'source' : 'short')),
      sub: h('div', { className: 'sub' }),
      msg: h('div', { className: 'msg' }),
      stage: h('div', { className: 'stage' }),
      capsBox: h('div', { className: 'caps-box' }),
      caps: h('tbody'),
      save: button('保存', 'Ctrl(⌘)+S', () => void this.save(), 'primary'),
      short: button(
        '',
        'いまのカットと字幕から、縦型レイアウト・字幕・BGM・効果音・画像・画面の文字を付けたショートを' +
          ' Premiere のプロジェクト（_short_rNNNN.prproj）として作る（字幕は Premiere で編集できる字幕トラック、画面の文字は自分で作った型（overlay.prproj）を重ねる。BGM・効果音・画像は cuts.yaml のもので、' +
          '効果音・画像がまだ無ければ Claude Code が決める（数分かかる）。' +
          '保存していない変更は先に保存する。Premiere を開いておく。作成済みなら、前に作ったショートのプロジェクトを消して作り直す）',
        () => void this.makeShort(),
      ),
      openShort: button('ショートを開く', '作ったショートの Premiere のプロジェクト（_short_rNNNN.prproj）を Premiere で開く', () => void this.openShort()),
    };
    this.ui = ui;
    this.shortMade = !!data.short;
    this.showShort();
    ui.pos.append(ui.posSrc, '　', ui.posOut);
    ui.summary.append(ui.summaryText, ui.hookLine);
    const title = h('span', { className: 'title' }, h('b', { textContent: `${name} topic_${String(topic).padStart(2, '0')}` }), ` ${data.cut?.title ?? ''}`);
    const top = h(
      'header',
      { className: 'bar' },
      button('閉じる', 'ME Studio を閉じる（ほかのカットは ME Hub の一覧から開く）', () => opts.onClose?.()),
      title,
      h('span', { className: 'grow' }),
      ui.rev,
      button('取り消し', 'Ctrl(⌘)+Z', () => this.doUndo()),
      ui.save,
      ui.openShort,
      ui.short,
      button('設定', '再生のやり方・つまみの音', () => opts.onSettings?.()),
    );

    // 左：動画と再生
    ui.stage.append(this.player.el, ui.sub, ui.msg);
    const ctl = h(
      'div',
      { className: 'ctl' },
      button('◀︎|', '1 フレーム戻る（←）', () => this.step(-1)),
      button('|▶︎', '1 フレーム進む（→）', () => this.step(1)),
      ui.play,
      ui.tc,
      h('span', { className: 'grow' }),
      ui.mode,
    );
    const left = h('section', { className: 'left' }, ui.stage, ctl, ui.pos, ui.stats);

    // 右：字幕の一覧
    const tools = h(
      'div',
      { className: 'tools' },
      button('頭をいまの位置に', 'I', () => this.capEdge('start')),
      button('終わりをいまの位置に', 'O', () => this.capEdge('end')),
      button('次とつなぐ', '', () => this.capMerge()),
      button('いまの位置に足す', 'N', () => this.capAdd()),
      button(
        '冒頭に置く',
        'H：選んだ字幕（選んでいなければいまの位置の字幕）を、ショートを作るときに元の場所から外して頭に置く。' +
          '隣の字幕で押すと広げ、印の字幕でもう一度押すと外す',
        () => this.toggleHook(),
        'hook-btn',
      ),
    );
    const table = h(
      'table',
      { className: 'caps' },
      h('thead', {}, h('tr', {}, ...['タイムコード', '字幕', '文字数', '操作'].map((t) => h('th', { textContent: t })))),
      ui.caps,
    );
    ui.capsBox.append(table);
    const right = h('section', { className: 'right' }, ui.summary, tools, ui.capsBox);

    // 下：タイムライン
    const lower = h('section', { className: 'lower' }, this.timeline.el, h('div', { className: 'help', textContent: HELP }));
    this.el = h('div', { className: 'editor' }, top, h('div', { className: 'upper' }, left, right), lower);

    this.player.onTick = (sec) => this.tick(sec);
    this.player.onMessage = (text) => this.setMessage(text);
    this.player.onLoaded = () => this.seek(this.src);
    this.player.onEnded = () => this.ended();
    // 再生を止めたら、その再生の記録（止まって見えた回数・落としたコマなど）を 1 行で出す
    this.player.onStats = (s) => {
      this.ui.stats.textContent = statsLine(s);
      this.ui.stats.title = statsDetail(s);
    };
    this.player.onResize = () => this.placeSub();
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.placeSub()).observe(ui.stage);
    window.addEventListener('keydown', this.onKey, true);
    this.loadMedia();
    this.render();
  }

  private loadMedia(): void {
    // 元動画をそのまま再生する。確認用の動画（shorts proxy で作る。元動画が重いとき用）があればそちらを使う
    const url = this.data.media?.['proxy.mp4'] || this.data.media?.video;
    if (url) {
      this.player.setSource(this.api.url(url));
      this.loadAudio();
    } else this.setMessage('元動画が見つかりません（topic_XX/cut.json の場所。動画を動かしたなら /cut で作り直す）');
  }

  /**
   * 区間の切れ目で途切れずに鳴らす音声を読む（トピックの区間。serve が処理済みの声か元動画の音声を切り出す）。
   * 読めなければ少し待って読み直す（serve が忙しい・元動画のドライブが眠っていた、など）。それでも読めなければ
   * 次に再生したときに読み直す（前は開き直すまで音が出なかった。WebCodecs の再生は <video> の音を使えない）
   */
  private loadAudio(): void {
    const path = this.data.media?.audio;
    if (!path || this.audioLoad === 'loading' || this.audioLoad === 'ok') return;
    const [lo, hi] = this.data.range; // 秒
    this.audioLoad = 'loading';
    this.player.audioStatus?.('loading');
    const url = `${path}?start=${lo.toFixed(3)}&end=${hi.toFixed(3)}`;
    const attempt = async (): Promise<void> => {
      let last: unknown = null;
      for (const wait of this.opts.audioRetryMs ?? AUDIO_RETRY_MS) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        if (this.closed) return;
        try {
          const data = await this.api.bytes(url);
          if (this.closed) return;
          await this.player.setAudio(data, lo);
          this.audioLoad = 'ok';
          return;
        } catch (e) {
          last = e;
          console.warn('音声を読めません', e);
        }
      }
      if (this.closed) return;
      this.audioLoad = 'failed';
      this.player.audioStatus?.('failed');
      void writeLog('音声を読めませんでした', `${this.name} topic ${this.topic}\n${url}\n${String(last instanceof Error ? last.message : last)}`).catch(
        () => undefined,
      );
    };
    void attempt();
  }

  destroy(): void {
    this.closed = true;
    window.removeEventListener('keydown', this.onKey, true);
    this.pause();
    this.player.destroy();
    this.timeline.destroy();
    this.el.remove();
  }

  get keeps(): Keep[] {
    return this.doc.keeps;
  }

  get captions(): Caption[] {
    return this.doc.captions;
  }

  /** 冒頭に置く一言の印（edit.json の hook。無ければ null） */
  get hook(): Keep | null {
    return this.doc.hook ?? null;
  }

  /** 再生する並び：ショートの表示では、冒頭に置く一言を頭に移したもの（でき上がるショートと同じ順） */
  get playKeeps(): Keep[] {
    return this.mode === 'short' ? tl.shortKeeps(this.keeps, this.hook) : this.keeps;
  }

  /** 冒頭に置く一言で言っていること（印にかかる字幕の文字） */
  private hookText(): string {
    const hk = this.hook;
    if (!hk) return '';
    return this.captions
      .filter((c) => c.start < hk.end && hk.start < c.end)
      .map((c) => c.text)
      .join('');
  }

  // ------------------------------------------------------------ 表示

  /** caps が false なら字幕の一覧は作り直さない（入力欄の間を移るクリックの最中に作り直すと、移った先の入力欄が消えるため） */
  render(caps = true): void {
    const k = this.keeps;
    this.ui.rev.textContent = `版 ${this.base}${this.dirty ? '（未保存の変更あり）' : ''}`;
    this.ui.mode.textContent = this.mode === 'short' ? '表示：ショート' : '表示：元動画';
    const shown = this.captions.filter((c) => tl.keptFrames(k, c) > 0).length;
    this.ui.summaryText.innerHTML =
      `ショートの長さ <b>${(tl.totalFrames(k) / this.fps).toFixed(1)} 秒</b>（区間 ${k.length} 個）` +
      `　字幕 ${this.captions.length} 個（ショートに出るもの ${shown} 個）`;
    const head = tl.hookParts(k, this.hook);
    const sec = head.reduce((n, x) => n + x.end - x.start, 0) / this.fps;
    const hookLine = head.length ? `冒頭に置く：「${this.hookText()}」（${sec.toFixed(1)} 秒）` : '';
    this.ui.hookLine.textContent = hookLine;
    this.ui.hookLine.title = hookLine;
    this.timeline.setHook(this.hook);
    if (caps) this.fillCaps();
    this.updatePos();
    this.opts.onDirty?.(this.dirty);
  }

  /** 字幕の一覧を作り直す */
  private fillCaps(): void {
    this.editingRow = null;
    this.ui.caps.replaceChildren(...this.captions.map((c, i) => this.capRow(c, i)));
    this.markSelected();
  }

  private capRow(c: Caption, i: number): HTMLTableRowElement {
    const kept = tl.keptFrames(this.keeps, c);
    const state = kept === 0 ? 'out' : kept >= c.end - c.start ? 'in' : 'part';
    const pieces = tl.captionPieces(this.keeps, c);
    const at = pieces.length ? `${timecode(pieces[0][0], this.fps)}\n${timecode(pieces[pieces.length - 1][1], this.fps)}` : '外した所';
    const n = Array.from(c.text).length;
    const hk = this.hook;
    const inHook = !!hk && c.start < hk.end && hk.start < c.end;
    const tr = h('tr', { className: `cap-${state}${inHook ? ' cap-hook' : ''}`, title: inHook ? '冒頭に置く一言（ショートの頭に移す）' : '' });
    // 文字はいつも入力欄に出し、クリック 1 回で直し始める
    const input = h('input', { type: 'text', value: c.text, className: 'cap-input' });
    const text = h('td', { className: 'text' }, input);
    const ops = h(
      'td',
      { className: 'ops' },
      button('分ける', 'いまの位置（文字を入力中ならカーソルの所）で分ける（/）', () => this.rowOp(i, () => this.capSplit())),
      button('消す', '消す（Delete）', () => this.rowOp(i, () => this.capDel())),
    );
    tr.append(h('td', { className: 'at mono', textContent: at }), text, h('td', { className: `count${n > MAX_CHARS ? ' over' : ''}`, textContent: String(n) }), ops);
    // 入力欄をクリック：その字幕を選んで直し始める（入力欄にカーソルが入る）。入力欄の外（時刻・文字数）のクリックは選ぶだけ
    tr.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('.ops')) return;
      const onInput = target === input;
      if (onInput && this.editingRow === i) return; // 入力中の欄の中でカーソルを動かす
      if (this.editingRow !== null) this.finishEdit(true);
      if (!onInput) e.preventDefault();
      else if (i === this.cap) return; // 選んである字幕を直し始めるときは、位置（再生ヘッド）を動かさない
      this.clickCap(i);
    });
    this.bindInput(input, i);
    return tr;
  }

  private markSelected(): void {
    Array.from(this.ui.caps.rows).forEach((r, i) => r.classList.toggle('sel', i === this.cap));
  }

  private rowOp(i: number, fn: () => void): void {
    this.cap = i;
    fn();
  }

  private scrollToRow(i: number): void {
    const row = this.ui.caps.rows[i];
    const box = this.ui.capsBox;
    if (!row) return;
    box.scrollTop = row.offsetTop - box.clientHeight / 2 + row.offsetHeight / 2;
  }

  setMessage(text: string): void {
    this.message = text;
    this.ui.msg.textContent = text;
    this.ui.msg.hidden = !text;
  }

  /** 動画の上の字幕の位置と大きさを、映っている動画の大きさに合わせる */
  private placeSub(): void {
    const box = this.ui.stage;
    const w = box.clientWidth;
    const hgt = box.clientHeight;
    const [iw, ih] = this.player.size;
    let area = { x: 0, y: 0, w, h: hgt };
    if (iw && ih && w && hgt) {
      const s = Math.min(w / iw, hgt / ih);
      area = { x: (w - iw * s) / 2, y: (hgt - ih * s) / 2, w: iw * s, h: ih * s };
    }
    const px = Math.max(14, Math.round(area.h * 0.045));
    Object.assign(this.ui.sub.style, {
      left: `${area.x + area.w / 2}px`,
      top: `${area.y + area.h * 0.76}px`,
      fontSize: `${px}px`,
      webkitTextStrokeWidth: `${Math.max(3, px / 6)}px`, // 縁取り（paint-order で外側の半分だけが見える。Qt の版と同じ太さ）
    });
  }

  /** 文字を変えるのは中身が変わったときだけ（再生中は毎コマ呼ぶので、余計な並べ直しをさせない） */
  private setText(el: HTMLElement, text: string): void {
    if (el.textContent !== text) el.textContent = text;
  }

  updatePos(): void {
    const out = tl.srcToOut(this.keeps, this.src);
    this.setText(this.ui.posSrc, `元動画 ${clock(this.src / this.fps)}（${this.src}f）`);
    this.setText(this.ui.posOut, out === null ? '外した所' : `ショート ${frames(out, this.fps)}`);
    this.ui.posOut.classList.toggle('warn', out === null);
    this.setText(this.ui.play, this.playing ? '❚❚ 停止' : '▶︎ 再生');
    const i = tl.captionAt(this.captions, this.src);
    const visible = i >= 0 && (this.mode === 'source' || out !== null);
    this.subText = visible ? this.captions[i].text : '';
    this.setText(this.ui.sub, this.subText);
    if (this.ui.sub.hidden !== !this.subText) this.ui.sub.hidden = !this.subText;
    const total = tl.totalFrames(this.keeps);
    this.setText(this.ui.tc, `${timecode(out ?? this.nearestOut(), this.fps)} / ${timecode(total, this.fps)}`);
    this.timeline.setData(this.mode, this.fps, this.keeps, this.captions, this.cap, this.peaks, this.range, this.src, this.playing, this.peakSpf);
  }

  // ------------------------------------------------------------ 位置と再生

  /** 元動画のフレーム f へ。再生中と follow のときは、字幕の一覧の選択をその位置の字幕に付いていかせる */
  seek(f: number, fromPlayback = false, follow = false): void {
    this.src = Math.max(0, Math.round(f));
    if (!fromPlayback) {
      this.player.seek((this.src + 0.5) / this.fps); // フレームの真ん中に合わせる
    }
    if (this.playing || follow) this.followCaption();
    this.updatePos();
  }

  /** 字幕の文字を入力している最中か */
  editingText(): boolean {
    return this.editingRow !== null;
  }

  /**
   * いまの位置に出ている字幕を選び、一覧のその行が見えるようにする（動画編集ソフトの字幕の編集と同じ）。
   * 字幕の無い所では前に選んだ字幕のまま。文字を入力している間は、入力を邪魔しないように動かさない。
   */
  followCaption(): void {
    const i = tl.captionAt(this.captions, this.src);
    if (i < 0 || i === this.cap || this.editingText()) return;
    if (this.mode === 'short' && tl.srcToOut(this.keeps, this.src) === null) return; // ショートの表示で外した所（字幕は出ていない）
    this.cap = i;
    this.typing = false;
    this.caret = null;
    this.markSelected();
    this.scrollToRow(i);
  }

  seekClick(f: number): void {
    this.pause();
    const moved = Math.round(f) !== this.src;
    this.seek(f, false, true);
    if (moved) this.scrubSound(SCRUB_SEC);
  }

  /** つまみの音（止めている間に位置を動かしたとき、その所の音を少しだけ鳴らす。Shift+S で切り替え） */
  private scrubSound(len: number): void {
    if (loadScrubAudio()) this.player.scrub?.(this.src / this.fps, len);
  }

  /** ショートの位置で n フレーム動かす（元動画の表示なら元動画で） */
  step(n: number): void {
    this.pause();
    if (this.mode === 'source') {
      this.seek(this.src + n, false, true);
      this.scrubSound(2 / this.fps);
      return;
    }
    const out = tl.srcToOut(this.keeps, this.src) ?? this.nearestOut();
    this.seek(tl.outToSrc(this.keeps, Math.max(0, Math.min(tl.totalFrames(this.keeps) - 1, out + n))), false, true);
    this.scrubSound(2 / this.fps);
  }

  /** 外した所にいるとき、次に残る所のショートの位置 */
  nearestOut(): number {
    let off = 0;
    for (const k of this.keeps) {
      if (this.src < k.start) return off;
      off += k.end - k.start;
    }
    return Math.max(0, off - 1);
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  play(): void {
    if (!this.data.media?.video && !this.data.media?.['proxy.mp4']) return;
    if (this.mode === 'short' && tl.keepIndexAt(this.keeps, this.src) < 0) this.seek(tl.outToSrc(this.keeps, this.nearestOut()));
    // 元動画の表示はトピックの範囲の終わりで止まる。終わりにいれば範囲の頭から
    if (this.mode === 'source' && (this.src + 1) / this.fps > this.data.range[1]) this.seek(this.range[0]);
    this.playing = true;
    // ショートの頭から再生するときは、冒頭に置く一言から（でき上がるショートと同じ順）
    const head = this.mode === 'short' ? tl.hookParts(this.keeps, this.hook) : [];
    if (head.length && this.keeps.length && this.src === this.keeps[0].start) this.seek(head[0].start);
    this.playKeep = tl.keepIndexAt(this.keeps, this.src);
    if (this.audioLoad === 'failed') this.loadAudio(); // 読めなかった音声を読み直す（読めたら再生の途中から鳴る）
    this.player.play(buildPlan(this.playKeeps, this.fps, this.src, this.mode, this.data.range[1]));
    this.updatePos();
  }

  /** 再生中に、いまの時刻（元動画の秒）が届いた。区間の切れ目は Player が並びどおりにつなぐ */
  tick(sec: number): void {
    if (!this.playing) return;
    const f = Math.floor(sec * this.fps + 1e-6);
    const i = tl.keepIndexAt(this.keeps, f);
    if (i >= 0) this.playKeep = i;
    if (f !== this.src) this.seek(f, true);
  }

  /** 並びの最後まで再生した（ショートの表示なら最後の区間の終わりのコマで止める） */
  private ended(): void {
    if (!this.playing) return;
    const last = this.playKeeps[this.playKeeps.length - 1];
    this.pause();
    if (this.mode === 'short' && last) this.seek(last.end - 1);
  }

  pause(): void {
    this.playing = false;
    this.player.pause();
    this.updatePos();
  }

  setMode(m: Mode): void {
    this.mode = m;
    this.render();
    this.replan();
  }

  /** 再生中に区間や表示が変わった：いまの位置から並びを作り直して再生を続ける */
  private replan(): void {
    if (!this.playing) return;
    if (this.mode === 'short' && tl.keepIndexAt(this.keeps, this.src) < 0) {
      this.pause();
      return;
    }
    this.player.play(buildPlan(this.playKeeps, this.fps, this.src, this.mode, this.data.range[1]));
  }

  // ------------------------------------------------------------ 直す

  change(keeps: Keep[] | null = null, captions: Caption[] | null = null): void {
    this.undo.push([this.keeps, this.captions, this.doc.hook]);
    this.timeline.selectClip(null); // 番号が変わるので、選んだクリップは外す
    if (keeps !== null) {
      this.doc.keeps = keeps;
      this.keepsChanged = true;
      if (this.hook && !tl.hookParts(keeps, this.hook).length) {
        // 冒頭に置く一言をカットで外した：印も外す（取り消しで戻る）
        delete this.doc.hook;
        this.setMessage('冒頭に置く一言をカットで外したので、冒頭の印も外しました');
        setTimeout(() => this.message.startsWith('冒頭に置く一言をカット') && this.setMessage(''), 4000);
      }
    }
    if (captions !== null) this.doc.captions = captions;
    this.dirty = true;
    this.typing = false;
    this.render();
    if (keeps !== null) this.replan();
  }

  doUndo(): void {
    const last = this.undo.pop();
    if (!last) return;
    let hook: Keep | undefined;
    [this.doc.keeps, this.doc.captions, hook] = last;
    if (hook) this.doc.hook = hook;
    else delete this.doc.hook;
    this.dirty = this.undo.length > 0;
    if (this.cap >= this.captions.length) this.cap = -1;
    this.typing = false;
    this.render();
    this.replan();
  }

  /** [ ]：いまの位置を区間の頭・終わりにする（区間の中ならその区間、外した所なら隣の区間を広げる） */
  setEdge(edge: Edge): void {
    const k = this.keeps;
    let i = tl.keepIndexAt(k, this.src);
    if (i < 0) {
      // 外した所：頭なら後ろの区間、終わりなら前の区間（元動画でいちばん近いもの）
      let best: [number, number] | null = null;
      k.forEach((x, j) => {
        if (edge === 'start' && x.start > this.src && (!best || x.start < best[0])) best = [x.start, j];
        if (edge === 'end' && x.end <= this.src && (!best || x.end > best[0])) best = [x.end, j];
      });
      i = best ? (best as [number, number])[1] : -1;
    }
    if (i < 0) return;
    this.change(tl.moveEdge(k, i, edge, edge === 'start' ? this.src : this.src + 1));
  }

  /** B：いまの位置で、残す区間と字幕を2つに分ける（Premiere の分割と同じ） */
  blade(): void {
    let keeps = this.keeps;
    let caps = this.captions;
    const i = tl.keepIndexAt(keeps, this.src);
    if (i >= 0 && keeps[i].start < this.src && this.src < keeps[i].end) {
      const k = keeps[i];
      // 分けた2つは元動画でつながっているが、まとめない（片方を消す・端を動かすため）
      keeps = [...keeps.slice(0, i), { start: k.start, end: this.src }, { start: this.src, end: k.end }, ...keeps.slice(i + 1)];
    }
    const j = tl.captionAt(caps, this.src);
    let sel = this.cap;
    if (j >= 0) {
      const pos = this.caret && this.caret[0] === j ? this.caret[1] : null;
      [caps, sel] = tl.splitCaption(caps, j, this.src, pos);
      if (sel < 0) [caps, sel] = [this.captions, this.cap];
    }
    if (keeps === this.keeps && caps === this.captions) return;
    this.cap = sel;
    this.caret = null;
    this.change(keeps === this.keeps ? null : keeps, caps === this.captions ? null : caps);
  }

  /** Return：タイムラインの最初へ（ショートの頭、元動画の表示ならトピックの区間の頭） */
  goStart(): void {
    this.pause();
    const f = this.mode === 'short' && this.keeps.length ? this.keeps[0].start : Math.trunc(this.data.range[0] * this.fps);
    this.timeline.scrollToStart();
    this.seek(f);
  }

  /** タイムラインの字幕をダブルクリック：右上の一覧のその字幕の文字を直し始める */
  editCaption(i: number): void {
    if (i < 0 || i >= this.captions.length) return;
    if (i !== this.cap) this.clickCap(i); // 選んである字幕なら位置を動かさない
    this.scrollToRow(i);
    this.startEdit(i);
  }

  /** タイムラインのクリップを 1 つ消す（映像・音声なら残す区間、字幕なら字幕） */
  deleteClip(kind: ClipKind, i: number): void {
    this.deleteClips(kind === 'keep' ? [i] : [], kind === 'cap' ? [i] : []);
  }

  /** タイムラインで選んだ区間と字幕をまとめて消す（取り消し 1 回で戻る） */
  deleteClips(keepIdx: number[], capIdx: number[]): void {
    this.timeline.selectClip(null);
    if (this.editingRow !== null) this.finishEdit(true);
    const dk = new Set(keepIdx.filter((i) => i >= 0 && i < this.keeps.length));
    const dc = new Set(capIdx.filter((i) => i >= 0 && i < this.captions.length));
    if (dk.size && dk.size >= this.keeps.length) {
      // 区間が無くなるとショートが無くなるので、全部は消さない
      this.setMessage('残す区間を全部は消せません（1 つは残してください）');
      setTimeout(() => this.message.startsWith('残す区間を全部は') && this.setMessage(''), 3000);
      return;
    }
    if (!dk.size && !dc.size) return;
    const keeps = dk.size ? this.keeps.filter((_, j) => !dk.has(j)) : null;
    const caps = dc.size ? this.captions.filter((_, j) => !dc.has(j)) : null;
    if (caps) {
      this.cap = -1;
      this.caret = null;
    }
    this.change(keeps, caps);
  }

  /** タイムラインでクリップの端をドラッグした（delta はフレーム）。ドラッグ中は見せるだけで、離したら直す */
  trim(kind: ClipKind, i: number, edge: Edge, delta: number, commit: boolean): void {
    let keeps = this.keeps;
    let caps = this.captions;
    let sel = this.cap;
    let to: number;
    if (kind === 'keep') {
      if (i < 0 || i >= this.keeps.length) return;
      to = this.keeps[i][edge] + delta;
      keeps = tl.moveEdge(this.keeps, i, edge, to);
    } else {
      if (i < 0 || i >= this.captions.length) return;
      to = this.captions[i][edge] + delta;
      [caps, sel] = tl.moveCaptionEdge(this.captions, i, edge, to);
    }
    if (commit) {
      if (delta === 0) this.render();
      else if (kind === 'keep') this.change(keeps);
      else this.changeCaps(caps, sel);
      return;
    }
    // ドラッグ中：その端のコマを見せ、タイムラインには直した後の形を描く（まだ直さない）
    this.pause();
    this.seek(Math.max(0, edge === 'start' ? to : to - 1));
    this.timeline.setData(this.mode, this.fps, keeps, caps, sel, this.peaks, this.range, this.src, false, this.peakSpf);
  }

  /** 字幕の操作の対象：選んだ字幕、無ければいま出ている字幕 */
  private target(): number {
    return this.cap >= 0 ? this.cap : tl.captionAt(this.captions, this.src);
  }

  private changeCaps(caps: Caption[], select: number): void {
    this.cap = select;
    this.caret = null;
    this.change(null, caps);
  }

  /** H：選んだ字幕（選んでいなければいまの位置の字幕）を冒頭に置く一言の印に足す・外す */
  toggleHook(): void {
    if (this.editingRow !== null) this.finishEdit(true);
    const many = this.timeline.selection().caps;
    if (many.length >= 2) {
      // タイムラインで字幕を 2 つ以上選んでいる：まとめて 1 つの印にする（もう一度押すと外す）
      this.setHook(tl.hookFromCaptions(this.captions, many, this.hook));
      return;
    }
    const i = many.length === 1 ? many[0] : this.target();
    if (i < 0) {
      this.setMessage('冒頭に置く字幕を選んでから押してください');
      setTimeout(() => this.message.startsWith('冒頭に置く字幕を') && this.setMessage(''), 2500);
      return;
    }
    this.setHook(tl.toggleHook(this.captions, this.hook, i));
  }

  private setHook(next: Keep | null): void {
    this.undo.push([this.keeps, this.captions, this.doc.hook]);
    if (next) this.doc.hook = next;
    else delete this.doc.hook;
    this.keepsChanged = true; // ショートの並びが変わるので、カットの版（step: cut）にする
    this.dirty = true;
    this.typing = false;
    this.render();
    this.replan();
  }

  capEdge(edge: Edge): void {
    const i = this.target();
    if (i >= 0) this.changeCaps(...tl.moveCaptionEdge(this.captions, i, edge, edge === 'start' ? this.src : this.src + 1));
  }

  capSplit(): void {
    if (this.editingRow !== null) this.finishEdit(true);
    const i = this.target();
    if (i < 0) return;
    const pos = this.caret && this.caret[0] === i ? this.caret[1] : null;
    const [caps, j] = tl.splitCaption(this.captions, i, this.splitAt(i, pos), pos);
    if (j >= 0) this.changeCaps(caps, j);
  }

  /**
   * 字幕 i を分ける時刻（元動画のフレーム）。いまの位置が字幕の中ならそこ。
   * 文字を直していた欄のカーソルの位置（pos 文字目）があって、いまの位置が字幕の外か頭なら（入力欄をクリックすると頭へ動くため）、
   * 字幕の長さを文字数の比で分けた所
   */
  private splitAt(i: number, pos: number | null): number {
    const c = this.captions[i];
    if (pos === null || (this.src > c.start && this.src < c.end)) return this.src;
    const n = Array.from(c.text).length;
    const at = c.start + Math.round(((c.end - c.start) * (n ? pos : 1)) / (n || 2));
    return Math.max(c.start + 1, Math.min(c.end - 1, at));
  }

  capMerge(): void {
    const i = this.target();
    if (i < 0) return;
    const [caps, j] = tl.mergeCaptionNext(this.captions, i);
    if (j >= 0) this.changeCaps(caps, j);
  }

  capAdd(): void {
    if (tl.captionAt(this.captions, this.src) >= 0) return; // 字幕が出ている所には足さない（分ける）
    const [caps, j] = tl.addCaption(this.captions, this.src, Math.round(NEW_CAPTION_SEC * this.fps));
    this.changeCaps(caps, j);
    this.startEdit(j);
  }

  capDel(): void {
    if (this.editingRow !== null) this.finishEdit(true);
    const i = this.target();
    if (i >= 0) this.changeCaps(this.captions.filter((_, j) => j !== i), -1);
  }

  /** 字幕の文字を直した（一覧は作り直さない。行の番号が変わらないので） */
  setCapText(i: number, text: string): void {
    if (text === this.captions[i].text) return;
    if (!this.typing) {
      this.undo.push([this.keeps, this.captions, this.doc.hook]);
      this.typing = true;
    }
    this.doc.captions = this.captions.map((c, j) => (j === i ? { ...c, text } : c));
    this.dirty = true;
    this.setCount(i, text);
    this.ui.rev.textContent = `版 ${this.base}（未保存の変更あり）`;
    this.opts.onDirty?.(true);
    this.updatePos();
  }

  /** 一覧の i 行目の文字数 */
  private setCount(i: number, text: string): void {
    const count = this.ui.caps.rows[i]?.cells[2];
    if (!count) return;
    const n = Array.from(text).length;
    count.textContent = String(n);
    count.classList.toggle('over', n > MAX_CHARS);
  }

  /** 一覧の i 行目の入力欄 */
  private capInput(i: number): HTMLInputElement | null {
    return this.ui.caps.rows[i]?.querySelector<HTMLInputElement>('.cap-input') ?? null;
  }

  /** 入力欄の操作（入力欄にカーソルが入ったら直し始め、出たら確定する） */
  private bindInput(input: HTMLInputElement, i: number): void {
    const caret = (): void => {
      if (this.editingRow === i) this.caret = [i, Array.from(input.value.slice(0, input.selectionStart ?? input.value.length)).length];
    };
    input.addEventListener('focus', () => {
      this.beginEdit(i);
      caret();
    });
    input.addEventListener('input', () => {
      if (this.editingRow !== i) this.beginEdit(i);
      this.setCapText(i, input.value);
      caret();
    });
    for (const ev of ['keyup', 'click', 'select'] as const) input.addEventListener(ev, caret);
    // 日本語入力の変換を確定する Enter は、文字の確定だけにして直し終えない。
    // macOS の WebView（Safari と同じ）では compositionend の後に確定の Enter の keydown が isComposing=false で届くので、
    // keyCode 229 と、変換を終えた直後かどうかでも見分ける
    let composing = false;
    input.addEventListener('compositionstart', () => {
      composing = true;
    });
    input.addEventListener('compositionend', () => {
      setTimeout(() => {
        composing = false;
      }, 0);
    });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || composing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this.finishEdit(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.finishEdit(false);
      }
    });
    input.addEventListener('blur', () => {
      if (this.editingRow === i) this.finishEdit(true);
    });
  }

  /** i 行目の字幕の文字を直し始めた（入力欄にカーソルが入った）。Esc で戻せるよう直す前を覚える */
  private beginEdit(i: number): void {
    if (this.editingRow === i) return;
    if (this.editingRow !== null) this.finishEdit(true);
    this.cap = i;
    this.markSelected();
    this.editingRow = i;
    this.typing = false;
    this.editStart = { caps: this.captions, undo: this.undo.length, dirty: this.dirty };
  }

  /** 一覧の i 行目の字幕の文字を直し始める（入力欄にカーソルを入れ、文字の終わりへ） */
  startEdit(i: number): void {
    const input = this.capInput(i);
    if (!input) return;
    this.beginEdit(i);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    this.caret = [i, Array.from(input.value).length];
  }

  /** 文字を直し終える（commit が false なら直す前に戻す） */
  finishEdit(commit: boolean): void {
    const i = this.editingRow;
    if (i === null) return;
    this.editingRow = null;
    const input = this.capInput(i);
    if (!commit && this.editStart) {
      this.doc.captions = this.editStart.caps;
      this.undo.length = this.editStart.undo;
      this.dirty = this.editStart.dirty;
      if (input && this.captions[i]) {
        input.value = this.captions[i].text;
        this.setCount(i, input.value);
      }
    }
    this.editStart = null;
    this.typing = false; // カーソルの位置（caret）は、この後の「分ける」で使うので残す
    if (input && document.activeElement === input) input.blur();
    this.markSelected();
    this.render(false);
  }

  clickCap(row: number): void {
    this.cap = row;
    this.typing = false;
    this.pause();
    const c = this.captions[row];
    let f = c.start;
    // ショートの表示では、頭が外した所なら字幕の中で最初に残る所へ
    if (this.mode === 'short' && tl.srcToOut(this.keeps, f) === null) {
      for (let x = c.start; x < c.end; x++) {
        if (tl.srcToOut(this.keeps, x) !== null) {
          f = x;
          break;
        }
      }
    }
    this.markSelected();
    this.seek(f);
  }

  // ------------------------------------------------------------ キー

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.isComposing || !this.el.isConnected || isOpen()) return;
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (this.editingRow !== null) this.finishEdit(true);
      void this.save();
      return;
    }
    if (typing) return; // 字幕の文字の入力中（Enter・Esc で入力を終える）。⌘Z は入力欄の取り消し
    if (this.key(e)) e.preventDefault();
  };

  /** キーを押した。使ったら true */
  key(e: KeyPress): boolean {
    const k = e.key;
    const lower = k.length === 1 ? k.toLowerCase() : k;
    if (e.ctrlKey || e.metaKey) {
      if (lower === 'z' && !e.shiftKey) {
        this.doUndo();
        return true;
      }
      return false;
    }
    const sel = this.timeline.hasSelection();
    if (sel && (k === 'Delete' || k === 'Backspace')) {
      const { keeps, caps } = this.timeline.selection();
      this.deleteClips(keeps, caps);
    } else if (sel && k === 'Escape') this.timeline.selectClip(null);
    else if (k === ' ' || k === 'Spacebar' || k === '　') this.toggle();
    else if ((lower === 't' || lower === 'r') && !e.shiftKey) this.timeline.zoomBy(lower === 't' ? 1.25 : 0.8);
    else if (k === 'ArrowRight' || k === 'ArrowLeft') {
      const n = e.shiftKey ? 10 : 1;
      this.step(k === 'ArrowRight' ? n : -n);
    } else if (k === 'Tab') this.setMode(this.mode === 'short' ? 'source' : 'short');
    else if (lower === 'z' && e.shiftKey) this.timeline.fitAll();
    else if (lower === 's' && e.shiftKey) {
      const on = !loadScrubAudio();
      saveScrubAudio(on);
      this.setMessage(on ? 'つまみの音：オン（Shift+S で切り替え）' : 'つまみの音：オフ（Shift+S で切り替え）');
      setTimeout(() => this.message.startsWith('つまみの音') && this.setMessage(''), 2500);
    }
    else if (k === 'Enter') this.goStart();
    else if (lower === 'b') this.blade();
    else if (k === '[' || k === ']' || k === '「' || k === '」') this.setEdge(k === '[' || k === '「' ? 'start' : 'end');
    else if (lower === 'i') this.capEdge('start');
    else if (lower === 'o') this.capEdge('end');
    else if (k === '/' || k === '・') this.capSplit();
    else if (lower === 'n') this.capAdd();
    else if (lower === 'h') this.toggleHook();
    else if ((k === 'Delete' || k === 'Backspace') && this.cap >= 0) this.capDel(); // 選んだ字幕だけ（何も選んでいなければ消さない）
    else return false;
    return true;
  }

  // ------------------------------------------------------------ 保存

  /** 保存する版。字幕だけを直した版は captions、カットも直した版は cut */
  buildDoc(note: string): EditDoc {
    const captions = this.captions.filter((c) => c.text.trim()).map((c) => ({ ...c, text: c.text.trim() }));
    const doc: EditDoc = { ...this.doc, captions, by: 'human', step: this.keepsChanged ? 'cut' : 'captions' };
    delete doc.note;
    if (note) doc.note = note;
    return doc;
  }

  async save(note: string | null = null): Promise<boolean> {
    if (this.editingRow !== null) this.finishEdit(true); // 入力中の文字を確定する
    if (!this.dirty) return true;
    const doc = this.buildDoc((note ?? '').trim()); // メモは聞かない（指定があったときだけ付ける）
    const errs = validate(doc);
    if (errs.length) {
      await this.dialogs.warn('保存できません', errs.join('\n'));
      return false;
    }
    let saved: EditDoc;
    try {
      saved = await this.api.save(this.name, this.topic, this.base, doc);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      let msg = e.message;
      if (e.status === 409) msg += '。ほかで保存された版があります。一覧に戻って開き直してから直してください';
      await this.dialogs.warn('保存できませんでした', msg);
      return false;
    }
    this.doc = { ...saved, captions: tl.sortCaptions(saved.captions) };
    this.base = saved.revision;
    this.undo = [];
    this.dirty = false;
    this.keepsChanged = false;
    this.cap = -1;
    this.render();
    return true;
  }

  /** ショートのボタン：まだなら「ショートを作る」、作成済みなら「ショートを開く」と赤い「ショートを作り直す」 */
  private showShort(): void {
    const { short, openShort } = this.ui;
    short.textContent = this.shortMade ? 'ショートを作り直す' : 'ショートを作る';
    short.classList.toggle('danger', this.shortMade);
    openShort.hidden = !this.shortMade;
    openShort.disabled = !this.data.short?.project;
    openShort.title = this.data.short?.project
      ? `${baseName(this.data.short.project)} を Premiere で開く`
      : 'Premiere のプロジェクトがまだありません（作り直すと作られます）';
  }

  /** 本体が別の Mac で動いているか（ファイルと Premiere は本体の Mac の側にある） */
  private get remote(): boolean {
    return localPort(this.api.base) === null;
  }

  /** 作ったショートの Premiere のプロジェクトを開く */
  async openShort(): Promise<boolean> {
    const path = this.data.short?.project;
    if (!path) return false;
    try {
      await (this.opts.openFile ?? openExternal)(path);
      return true;
    } catch (e) {
      if (this.remote) {
        await this.dialogs.warn('この Mac では開けません', `${baseName(path)}\n本体のある Mac の Premiere で開いてください（ファイルは本体の Mac の側にあります）。`);
        return false;
      }
      await this.dialogs.warn('ショートを開けませんでした', `${baseName(path)}\n${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** 保存した版から、ショートを Premiere のプロジェクトとして作る（serve がショートを作り、Premiere のパネルがプロジェクトにする）。
   * 作成済みなら、確かめてから作り直す（serve が前に作ったショートのプロジェクトを同じ版のものも消す） */
  async makeShort(): Promise<boolean> {
    if (this.shortMade) {
      const prev = this.data.short?.project ? `（${baseName(this.data.short.project)}）` : '';
      const ok = await this.dialogs.confirm(
        'ショートを作り直す',
        `このトピックのショートは作成済みです${prev}。作り直すと、前に作ったショートの Premiere のプロジェクトは消えます` +
          '（Premiere で仕上げた分も消えます。開いていれば保存せずに閉じます）。作り直しますか？',
        '作り直す',
      );
      if (!ok) return false;
    }
    if (this.dirty && !(await this.save())) return false;
    document.body.classList.add('busy');
    this.ui.short.disabled = true;
    this.ui.short.textContent = 'ショートを作成中…（効果音・画像を決めるときは数分）';
    let out: ShortResult;
    try {
      const r = await this.api.short(this.name, this.topic);
      if ('job' in r) {
        // 効果音・画像を Claude Code に決めてもらっている（serve の依頼の列）。終わるまで待つ
        const done = await this.waitJob(r.job);
        if (done.status !== 'done') {
          await this.dialogs.warn('ショートを作れませんでした', done.error || '依頼が終わりませんでした（ホームの依頼の欄で進み具合が見られます）');
          return false;
        }
        this.shortMade = true;
        const t = await this.api.topic(this.name, this.topic);
        this.data.short = t.short ?? this.data.short;
        out = { revision: t.edit.revision, duration: 0, files: [], dir: '', decided: done.log || '決めました', premiere: t.premiere ?? null };
      } else out = r;
      this.shortMade = true;
      if (out.premiere?.project) this.data.short = { revision: out.premiere.revision, project: out.premiere.project };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      let msg = e.message;
      if (e.status === 501 || (e.status === 404 && msg === '見つかりません')) msg += '（movie-editer を新しくして serve を起動し直してください）'; // ショートの API が無い前の serve
      await this.dialogs.warn('ショートを作れませんでした', msg);
      return false;
    } finally {
      document.body.classList.remove('busy');
      this.ui.short.disabled = false;
      this.showShort();
    }
    const files = (out.files ?? []).map((f) => `・${f}`).join('\n');
    const where = `場所：${out.dir ?? ''}`;
    const head =
      `版 ${out.revision} から${out.duration ? ` ${out.duration.toFixed(1)} 秒の` : ''}ショートを作りました。` +
      (out.decided ? '\n効果音・画像は Claude Code が決めました（cuts.yaml）。' : '');
    if (!out.premiere) {
      await this.dialogs.info('ショートを作りました', `${head}\n${files}\n\n${where}`);
      return true;
    }
    const job = await this.waitPremiere(out.premiere);
    const prproj = baseName(job.project);
    if (job.status === 'done') {
      await this.dialogs.info('Premiere のプロジェクトを作りました', `${head}\n${job.message || prproj}\n\n${where}`);
    } else if (job.status === 'error') {
      await this.dialogs.warn('Premiere のプロジェクトを作れませんでした', `${job.message}\n\nショートの XML と字幕は作ってあります。\n${files}\n\n${where}`);
    } else {
      await this.dialogs.info(
        'ショートの XML と字幕を作りました',
        `${head}\nPremiere からの返事がまだありません。${this.remote ? '本体のある Mac で ' : ''}Premiere を開くと（ウィンドウ ▸ エクステンション ▸ movie-editer）、` +
          `${prproj} が作られます。\n${files}\n\n${where}`,
      );
    }
    return true;
  }

  /** serve の依頼（効果音・画像を決めてショートを作る）が終わるのを待つ（3 秒ごとに見る。最大 60 分） */
  private async waitJob(first: JobItem): Promise<JobItem> {
    const every = this.opts.jobPollMs ?? 3000;
    let job = first;
    for (let t = 0; t < 60 * 60_000 && (job.status === 'queued' || job.status === 'running'); t += every) {
      this.ui.short.textContent =
        job.status === 'queued' ? 'ショート：ほかの依頼が終わるのを待っています…' : `ショート：${job.step || '作成中'}…（効果音・画像を決めるので数分）`;
      await new Promise((r) => setTimeout(r, every));
      try {
        job = (await this.api.jobs(job.video)).find((j) => j.id === first.id) ?? job;
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
      }
    }
    return job;
  }

  /** Premiere のパネルがプロジェクトを作り終えるのを待つ（終わらなければ、最後に見た依頼を返す） */
  private async waitPremiere(first: PremiereJob): Promise<PremiereJob> {
    const wait = this.opts.premiereWaitMs ?? PREMIERE_WAIT_MS;
    const every = this.opts.premierePollMs ?? PREMIERE_POLL_MS;
    let job = first;
    this.ui.short.disabled = true;
    this.ui.short.textContent = 'Premiere で作成中…';
    try {
      for (let t = 0; t < wait && (job.status === 'queued' || job.status === 'running'); t += every) {
        await new Promise((r) => setTimeout(r, every));
        try {
          const now = (await this.api.topic(this.name, this.topic)).premiere;
          if (now && now.revision === first.revision) job = now;
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
        }
      }
    } finally {
      this.ui.short.disabled = false;
      this.showShort();
    }
    return job;
  }
}

