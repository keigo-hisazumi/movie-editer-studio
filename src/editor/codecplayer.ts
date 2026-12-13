/**
 * WebCodecs で自分でデコードして再生する Player（既定。filmcraft の再生の仕組みを参考にしたもの）。
 *
 * <video> に任せる VideoPlayer と違い、デコードとコマの保持をこちらで受け持つ：
 * - 元動画の moov だけを読み（mp4.ts）、コマ（サンプル）ごとの位置・時刻・キーフレームを知る。コマのデータは Range でまとめて読む
 * - 再生の並び（区間の順）を見て、区間ごとに「直前のキーフレームから区間の終わりまで」を 1 つのデコーダーに順に入れる。
 *   区間の外のコマはデコードしてもすぐ捨てる。次の区間の頭は前もってデコードしておくので、切れ目でシークも 2 本同時のデコードも要らない
 * - デコードしたコマは画面の大きさの ImageBitmap にしてためておき（先読みは 1 秒まで）、音の時計（AudioClock）の位置のコマを canvas に描く。
 *   間に合わなければ手元のいちばん近いコマを出し続ける（止まらずに進む）
 * - 再生し始めは、最初のコマがそろうまで（最大 0.5 秒）待ってから時計と音を動かす
 * - 止めている間のシーク：その GOP（キーフレームから次のキーフレームの前まで）をデコードしてためておくので、1 コマずつの移動はすぐ出る
 *
 * WebCodecs が無い・この動画の形式をデコードできないときは、VideoPlayer（<video>）に任せる。
 */
import { httpRange, writeLog } from '../lib/native';
import { frameAt, parseVideoTrack, readMoov, syncBefore, type VideoTrack } from '../lib/mp4';
import { locate, type Seg } from '../lib/plan';
import { AudioClock } from './audioclock';
import { PlayMeter, type PlayStats } from './meter';
import { VideoPlayer, type Player } from './player';

/** 先読みする長さ（秒）と、ためておくコマの数の上限 */
const AHEAD_S = 1.0;
const MAX_FRAMES = 80;
/** 止めている間のシークでためる範囲（目当てのコマの前後、秒） */
const SEEK_KEEP_S = 0.6;
/** デコーダーに入れておくコマの数の上限 */
const QUEUE = 8;
/** 再生し始めに待つ最初のコマの数と、待つ長さの上限（ミリ秒） */
const PREROLL_FRAMES = 6;
const PREROLL_MS = 500;
/** 1 回に読むコマのデータの大きさの上限（バイト） */
const BLOCK_BYTES = 4 << 20;
/** ためておく ImageBitmap の高さの上限（px。元動画の高さ 2622 のままだと 1 コマ 9MB になる） */
const MAX_HEIGHT = 1280;
/** デコードが遅れたとき、手元のコマを出してよい遅れの上限（秒） */
const LOOKBACK_S = 1.0;
/** デコードがこれだけ遅れたら、次のキーフレームまで飛ばして追いつく（秒） */
const CATCH_UP_S = 0.3;
/** 表示の順とデコードの順のずれの上限（B フレーム） */
const REORDER = 16;

interface Cached {
  t: number;
  end: number;
  img: ImageBitmap;
}

/** デコーダーに入れる範囲（デコードの順の番号 a から b まで） */
interface Run {
  a: number;
  b: number;
}

type ReadFn = (start: number, len: number) => Promise<ArrayBuffer>;

/** この WebView で WebCodecs を使えるか */
export const hasWebCodecs = (): boolean => typeof window !== 'undefined' && 'VideoDecoder' in window && 'EncodedVideoChunk' in window;

export class CodecPlayer implements Player {
  readonly el: HTMLDivElement;
  onTick: ((sec: number) => void) | null = null;
  onMessage: ((text: string) => void) | null = null;
  onLoaded: (() => void) | null = null;
  onEnded: (() => void) | null = null;
  onResize: (() => void) | null = null;
  onStats: ((s: PlayStats) => void) | null = null;

  private readonly canvas: HTMLCanvasElement;
  private readonly g: CanvasRenderingContext2D | null;
  private readonly audio = new AudioClock();
  /** WebCodecs で再生できないときに任せる先 */
  private fallback: VideoPlayer | null = null;
  private pendingAudio: [ArrayBuffer | null, number] | null = null;
  private track: VideoTrack | null = null;
  private config: VideoDecoderConfig | null = null;
  private decoder: VideoDecoder | null = null;
  private read: ReadFn | null = null;
  private url = '';
  /** hvcC / avcC の NAL の長さのバイト数 */
  private lenSize = 4;
  /** CRA（開いた GOP）から入れ始めたので、続く RASL（前の GOP を参照するコマ）を飛ばしている */
  private skipRasl = false;
  /** 次に入れるコマから新しくデコードし始める（前のコマを入れていない） */
  private fresh = true;
  /** デコーダーに入れた最後のコマ（デコードできなかったときの記録） */
  private lastFed: { i: number; key: boolean; nal: number } | null = null;
  private source = 0;

  private cache: Cached[] = [];
  private converting = 0;
  /** 描いているコマの時刻（秒） */
  private drawn = -1;
  private target = 0;

  /** デコードの世代（シーク・再生のやり直しで増やす。前の世代のコマは捨てる） */
  private gen = 0;
  private mode: 'idle' | 'seek' | 'play' = 'idle';
  /** デコーダーに入れる範囲と、次に入れるコマ */
  private runs: Run[] = [];
  private runI = 0;
  /** next をどの範囲のために進めているか */
  private fedRun = -1;
  private next = -1;
  /** 前の範囲の続きで入れているか（false ならキーフレームから） */
  private pumping = false;
  private block: { a: number; b: number; base: number; data: Uint8Array } | null = null;
  private blockLoad: Promise<void> | null = null;
  /** いま欲しいコマ（ためるコマ）の区間：再生なら並び、シークなら GOP */
  private want: Seg[] = [];

  private playing = false;
  private plan: Seg[] = [];
  private seq = 0;
  private raf = 0;
  private useAudio = false;
  /** 音なしで再生し始めた（音を読んでいる・出力が動かない）：音が使えるようになったら途中から鳴らす */
  private wantAudio = false;
  private audioState: 'none' | 'loading' | 'failed' = 'none';
  private lastWake = 0;
  private wallStart = 0;
  private meter: PlayMeter | null = null;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'player';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'video front';
    this.el.append(this.canvas);
    this.g = this.canvas.getContext('2d');
    this.audio.onStall = () => this.meter?.event('audioStall');
    this.audio.onRenew = (why) => {
      console.warn('AudioContext を作り直しました', why);
      void writeLog('音の出力を作り直しました', why).catch(() => undefined);
    };
  }

  get time(): number {
    return this.fallback ? this.fallback.time : this.target;
  }

  get size(): [number, number] {
    if (this.fallback) return this.fallback.size;
    return this.track ? [this.track.width, this.track.height] : [0, 0];
  }

  // ---------------------------------------------------------------- 読み込み

  setSource(url: string | null): void {
    this.reset();
    this.track = null;
    this.source++;
    if (this.fallback) {
      this.fallback.setSource(url);
      return;
    }
    if (!url) return;
    const src = this.source;
    this.onMessage?.('動画を読み込んでいます…');
    void this.open(url, src);
  }

  private async open(url: string, src: number): Promise<void> {
    try {
      if (!hasWebCodecs()) throw new Error('この WebView には WebCodecs がありません');
      const read: ReadFn = (start, len) => httpRange(url, start, len, 60_000);
      const track = parseVideoTrack(await readMoov(read));
      const config: VideoDecoderConfig = {
        codec: track.codec,
        description: track.description,
        codedWidth: track.width,
        codedHeight: track.height,
        // prefer-hardware だとハードウェアのデコーダーが無い所では使えない（Mac では言わなくてもハードウェアを使う）
        optimizeForLatency: true,
      };
      const ok = await VideoDecoder.isConfigSupported(config);
      if (!ok.supported) throw new Error(`この形式（${track.codec}）を WebCodecs でデコードできません`);
      if (src !== this.source) return;
      this.track = track;
      this.config = config;
      this.url = url;
      this.lenSize = track.codec.startsWith('hv') || track.codec.startsWith('hev') ? (track.description[21] & 3) + 1 : (track.description[4] & 3) + 1;
      this.read = read;
      this.makeDecoder();
      this.onMessage?.('');
      this.onResize?.();
      this.onLoaded?.();
    } catch (e) {
      if (src !== this.source) return;
      console.warn('WebCodecs で再生できないので <video> で再生します', e);
      this.useFallback(url);
    }
  }

  /**
   * デコードできなかった：記録に書き、<video>（標準の再生）に切り替えて続ける（再生中なら同じ並びの続きから）。
   * Safari の WebCodecs の HEVC はデコードに失敗することがある（WebKit bug 262950）
   */
  private decodeFailed(e: DOMException): void {
    const tr = this.track;
    const f = this.lastFed;
    const info = [
      `error: ${e.name}: ${e.message}`,
      `codec: ${tr?.codec}`,
      `size: ${tr?.width}x${tr?.height}`,
      `hvcC/avcC: ${tr ? Array.from(tr.description.subarray(0, 23), (x) => x.toString(16).padStart(2, '0')).join(' ') : ''}`,
      `last fed: ${f ? `#${f.i} ${f.key ? 'key' : 'delta'} NAL ${f.nal} pts ${tr?.pts[f.i].toFixed(3)}` : 'none'}`,
      `mode: ${this.mode}, target: ${this.target.toFixed(3)}`,
      `url: ${this.url}`,
    ].join('\n');
    console.error('VideoDecoder', e, info);
    void writeLog('WebCodecs でデコードできませんでした', info).catch(() => undefined);
    const wasPlaying = this.playing;
    const plan = this.plan;
    const at = this.target;
    this.stopPlay();
    this.decoder = null;
    this.restart();
    this.audio.destroy();
    this.useFallback(this.url);
    const fb = this.fallback!;
    // 読み込めたら、同じ位置（再生中なら並びのいまの所から）を続ける
    fb.onLoaded = () => {
      fb.onLoaded = () => this.onLoaded?.();
      const note =
        `WebCodecs でデコードできなかったので、標準の再生に切り替えました（このトピックを開いている間）\n` +
        `${e.message}・${tr?.codec ?? ''}・${f ? `${f.key ? 'key' : 'delta'} NAL ${f.nal}` : '入れる前'}（詳しくは記録 ~/Library/Logs/movie-editer studio.log）`;
      this.onMessage?.(note);
      setTimeout(() => this.onMessage?.(''), 15000);
      if (!wasPlaying) {
        fb.seek(at);
        return;
      }
      const k = plan.findIndex((g) => at >= g.s && at < g.e);
      const rest = k < 0 ? plan : [{ s: at, e: plan[k].e }, ...plan.slice(k + 1)];
      fb.seek(at);
      fb.play(rest);
    };
  }

  /** コマの最初の VCL NAL の種類（HEVC。H.264 なら -1） */
  private nalType(data: Uint8Array): number {
    if (!this.track || !/^(hvc|hev)/.test(this.track.codec)) return -1;
    let at = 0;
    while (at + this.lenSize < data.length) {
      let len = 0;
      for (let k = 0; k < this.lenSize; k++) len = len * 256 + data[at + k];
      const type = (data[at + this.lenSize] >> 1) & 0x3f;
      if (type < 32) return type;
      at += this.lenSize + len;
    }
    return -1;
  }

  private useFallback(url: string): void {
    const fb = new VideoPlayer();
    fb.onTick = (s) => this.onTick?.(s);
    fb.onMessage = (t) => this.onMessage?.(t);
    fb.onLoaded = () => this.onLoaded?.();
    fb.onEnded = () => this.onEnded?.();
    fb.onResize = () => this.onResize?.();
    fb.onStats = (s) => this.onStats?.(s);
    this.fallback = fb;
    this.canvas.remove();
    this.el.append(...Array.from(fb.el.childNodes));
    // fb.el の中身をこちらの el に移したので、fb.el ではなく this.el を画面に置いたまま使う
    fb.setSource(url);
    if (this.pendingAudio) void fb.setAudio(...this.pendingAudio);
    this.pendingAudio = null;
  }

  async setAudio(data: ArrayBuffer | null, start: number): Promise<void> {
    if (this.fallback) return this.fallback.setAudio(data, start);
    this.pendingAudio = [data, start]; // デコードできなかったときに <video> に任せるため、取っておく
    try {
      await this.audio.setAudio(data && data.slice(0), start);
      this.audioState = 'none';
    } catch (e) {
      this.audioState = 'failed';
      throw e;
    }
  }

  async addAudio(data: ArrayBuffer, start: number): Promise<void> {
    if (this.fallback) return;
    await this.audio.addAudio(data, start);
    this.audioState = 'none';
  }

  audioRanges(): [number, number][] | null {
    return this.fallback ? null : this.audio.loadedRanges;
  }

  audioStatus(s: 'loading' | 'failed'): void {
    this.audioState = s;
    if (s === 'failed' && this.wantAudio && this.playing) this.onMessage?.(this.silentNote());
  }

  /** 音なしで再生しているときの知らせ */
  private silentNote(): string {
    if (this.audio.covers(this.plan)) return '音の出力が動き出すのを待っています（動いたら音が出ます）';
    if (this.audioState === 'loading') return '音声を読み込んでいます（読めたら音が出ます）';
    if (this.audioState === 'failed') return '音声を読めなかったため、音なしで再生しています（もう一度再生すると読み直します）';
    return this.audio.loaded ? '読み込んだ音声（トピックの区間の前後 30 秒まで）の外なので、音なしで再生しています' : '音声が無いため、音なしで再生しています';
  }

  private makeDecoder(): void {
    this.decoder?.close();
    const gen = this.gen;
    this.decoder = new VideoDecoder({
      output: (f) => this.output(f),
      error: (e) => {
        if (gen !== this.gen && e.name === 'AbortError') return;
        this.decodeFailed(e);
      },
    });
    this.decoder.configure(this.config!);
    // デコーダーの待ちが減ったら次を入れる
    this.decoder.addEventListener('dequeue', () => void this.pump());
  }

  /** デコーダーに入れたものを捨て、ためたコマも捨てる（keep のコマは残す） */
  private restart(keep: (c: Cached) => boolean = () => false): void {
    this.gen++;
    this.runs = [];
    this.runI = 0;
    this.fedRun = -1;
    this.skipRasl = false;
    this.fresh = true;
    this.next = -1;
    this.block = null;
    this.blockLoad = null;
    if (this.decoder && this.decoder.state === 'configured') {
      this.decoder.reset();
      this.decoder.configure(this.config!);
    } else if (this.track && this.config) this.makeDecoder();
    const kept: Cached[] = [];
    for (const c of this.cache) {
      if (keep(c)) kept.push(c);
      else c.img.close();
    }
    this.cache = kept;
  }

  private reset(): void {
    this.stopPlay();
    this.restart();
    this.mode = 'idle';
  }

  // ---------------------------------------------------------------- デコード

  /** 表示の時刻 t が欲しい区間（want）にかかっているか（区間の頭に出ている、少し前のコマも含む） */
  private wanted(t: number, end: number): boolean {
    return this.want.some((g) => end > g.s + 1e-6 && t < g.e);
  }

  private output(f: VideoFrame): void {
    const gen = this.gen;
    const t = f.timestamp / 1e6;
    const end = t + (f.duration ?? 0) / 1e6;
    if (!this.wanted(t, end) || this.cache.some((c) => Math.abs(c.t - t) < 1e-4)) {
      f.close();
      void this.pump(); // 区間の外のコマ（キーフレームから区間の頭までなど）：捨てて次を入れる
      return;
    }
    const [w, h] = this.bitmapSize(f.displayWidth, f.displayHeight);
    this.converting++;
    createImageBitmap(f, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' })
      .then((img) => {
        if (gen !== this.gen) {
          img.close();
          return;
        }
        // 時刻の順に入れる
        let i = this.cache.length;
        while (i > 0 && this.cache[i - 1].t > t) i--;
        this.cache.splice(i, 0, { t, end: end > t ? end : t + 1 / 60, img });
        if (this.mode === 'seek' && !this.playing) this.showAt(this.target);
      })
      .catch((e: unknown) => console.warn('コマを画像にできません', e))
      .finally(() => {
        f.close();
        this.converting--;
        if (gen === this.gen) void this.pump();
      });
  }

  /** ためるコマの大きさ（画面に出す大きさ。高さは MAX_HEIGHT まで） */
  private bitmapSize(w: number, h: number): [number, number] {
    const dpr = window.devicePixelRatio || 1;
    const box = this.el.clientHeight || 900;
    const hh = Math.min(h, MAX_HEIGHT, Math.max(240, Math.round(box * dpr)));
    return [Math.max(2, Math.round((w * hh) / h)), hh];
  }

  /** 並び（またはシークの GOP）を、デコーダーに入れる範囲にする */
  private makeRuns(segs: Seg[]): Run[] {
    const tr = this.track!;
    const n = tr.order.length;
    const runs: Run[] = [];
    for (const g of segs) {
      const pa = frameAt(tr, g.s);
      const pb = frameAt(tr, Math.max(g.s, Math.min(g.e, tr.duration) - 1e-4));
      let dmin = Infinity;
      let dmax = -1;
      for (let p = pa; p <= Math.min(n - 1, pa + REORDER); p++) dmin = Math.min(dmin, tr.order[p]);
      for (let p = Math.max(pa, pb - REORDER); p <= pb; p++) dmax = Math.max(dmax, tr.order[p]);
      const a = syncBefore(tr, dmin);
      const b = Math.min(n - 1, dmax + 2); // B フレームの後ろのコマが出るように少し先まで
      const last = runs[runs.length - 1];
      if (last && a >= last.a && a <= last.b + 1) last.b = Math.max(last.b, b);
      else runs.push({ a, b });
    }
    return runs;
  }

  /** 並びの頭から何秒めに出るか（ためるコマが先読みの範囲か） */
  private elapsedOf(t: number): number {
    let off = 0;
    for (const g of this.plan) {
      if (t >= g.s - 0.1 && t < g.e) return off + Math.max(0, t - g.s);
      off += g.e - g.s;
    }
    return Infinity;
  }

  /** デコーダーにコマを入れる（入れすぎないように、先読み・待ち・ためたコマの数を見て止める） */
  private async pump(): Promise<void> {
    if (this.pumping || !this.decoder || !this.track) return;
    this.pumping = true;
    const gen = this.gen;
    const tr = this.track;
    try {
      while (gen === this.gen && this.decoder && this.decoder.state === 'configured') {
        const run = this.runs[this.runI];
        if (!run) {
          if (this.mode === 'seek' && this.next !== -2) {
            this.next = -2;
            await this.decoder.flush().catch(() => undefined); // 最後のコマまで出す
          }
          break;
        }
        if (this.fedRun !== this.runI) {
          // 新しい範囲：キーフレームから入れる（前の範囲の続きでつながっていれば続きから）
          const prev = this.runs[this.runI - 1];
          if (!(prev && this.fedRun === this.runI - 1 && this.next >= run.a && this.next <= run.b + 1 && run.a >= prev.a)) {
            this.next = run.a;
            this.fresh = true;
          }
          this.fedRun = this.runI;
        }
        if (this.next > run.b) {
          this.runI++;
          continue;
        }
        if (this.decoder.decodeQueueSize >= QUEUE || this.converting >= QUEUE) break;
        if (this.mode === 'play' && this.cache.length >= MAX_FRAMES) break;
        if (this.mode === 'play' && this.playing) {
          const now = this.elapsedNow();
          const at = this.elapsedOf(tr.pts[this.next]);
          if (now !== null && Number.isFinite(at) && at - now > AHEAD_S) break;
          if (now !== null && Number.isFinite(at) && at < now - CATCH_UP_S) {
            // デコードが追いつかない：この範囲の中で、いまより先のキーフレームまで飛ばす（間のコマは出さない）
            let k = this.next + 1;
            while (k <= run.b && !(tr.sync[k] && this.elapsedOf(tr.pts[k]) > now)) k++;
            if (k <= run.b) {
              this.meter?.event('skip');
              this.next = k;
              this.fresh = true;
              continue;
            }
          }
        }
        const i = this.next;
        const data = await this.sample(i);
        if (gen !== this.gen || !data) break;
        const nal = this.nalType(data);
        if (tr.sync[i]) {
          // ここからデコードし始める CRA（開いた GOP）：続く RASL は前の GOP を参照するのでデコードできない。続けてデコードしているときは参照できる
          this.skipRasl = this.fresh && nal === 21;
          this.fresh = false;
        } else if (this.skipRasl && (nal === 8 || nal === 9)) {
          this.next = i + 1; // RASL を飛ばす（区間の頭より前に出るコマなので要らない）
          continue;
        } else if (nal >= 0 && (nal < 6 || nal > 9)) this.skipRasl = false;
        this.lastFed = { i, key: !!tr.sync[i], nal };
        this.decoder.decode(
          new EncodedVideoChunk({
            type: tr.sync[i] ? 'key' : 'delta',
            timestamp: Math.round(tr.pts[i] * 1e6),
            duration: Math.round(tr.durs[i] * 1e6),
            data,
          }),
        );
        this.next = i + 1;
      }
    } catch (e) {
      if (gen === this.gen) console.warn('コマを読めません', e);
    } finally {
      this.pumping = false;
    }
  }

  /** デコードの順の番号 i のコマのデータ（まとめて読んだものから切り出す） */
  private async sample(i: number): Promise<Uint8Array | null> {
    const tr = this.track!;
    const bl = this.block;
    if (bl && i >= bl.a && i <= bl.b) {
      const at = tr.offsets[i] - bl.base;
      return bl.data.subarray(at, at + tr.sizes[i]);
    }
    const gen = this.gen;
    if (!this.blockLoad) {
      // i から先のコマを、BLOCK_BYTES まで 1 回で読む（間に挟まる音声のデータも一緒に読む）
      let b = i;
      let lo = tr.offsets[i];
      let hi = lo + tr.sizes[i];
      while (b + 1 < tr.offsets.length) {
        const o = tr.offsets[b + 1];
        const e = o + tr.sizes[b + 1];
        if (Math.max(hi, e) - Math.min(lo, o) > BLOCK_BYTES) break;
        lo = Math.min(lo, o);
        hi = Math.max(hi, e);
        b++;
      }
      this.blockLoad = this.read!(lo, hi - lo).then((buf) => {
        if (gen !== this.gen) return;
        this.block = { a: i, b, base: lo, data: new Uint8Array(buf) };
      });
    }
    const load = this.blockLoad;
    await load;
    if (gen !== this.gen) return null;
    if (this.blockLoad === load) this.blockLoad = null;
    const nb = this.block;
    if (!nb || i < nb.a || i > nb.b) return null;
    const at = tr.offsets[i] - nb.base;
    if (at + tr.sizes[i] > nb.data.length) return null; // 読めた分が足りない（ファイルの終わり）
    return nb.data.subarray(at, at + tr.sizes[i]);
  }

  // ---------------------------------------------------------------- 表示

  /** 時刻 t に出すコマを描く（無ければ手元のいちばん近いコマのまま）。描けたら true */
  private showAt(t: number): boolean {
    let best: Cached | null = null;
    for (const c of this.cache) {
      if (c.t <= t + 1e-4) best = c;
      else break;
    }
    // デコードが遅れていれば、手元のいちばん新しいコマを出す（止めずに進む。1 秒より古いものは別の場面なので出さない。filmcraft と同じ）
    if (!best || t >= best.end + LOOKBACK_S) return false;
    if (best.t === this.drawn) return true;
    const { img } = best;
    if (this.canvas.width !== img.width || this.canvas.height !== img.height) {
      this.canvas.width = img.width;
      this.canvas.height = img.height;
    }
    this.g?.drawImage(img, 0, 0);
    this.drawn = best.t;
    if (this.playing) this.meter?.frame(performance.now());
    return true;
  }

  /** 通り過ぎたコマを捨てる（これから出る区間のものは残す） */
  private evict(t: number, k: number): void {
    const later = this.plan.slice(k + 1);
    let n = 0;
    while (n < this.cache.length - 1 && this.cache[n + 1].t <= t + 1e-4) {
      const c = this.cache[n];
      if (later.some((g) => c.end > g.s && c.t < g.e)) break;
      n++;
    }
    for (const c of this.cache.splice(0, n)) c.img.close();
  }

  // ---------------------------------------------------------------- 位置

  seek(sec: number): void {
    if (this.fallback) return this.fallback.seek(sec);
    sec = Math.max(0, sec);
    this.target = sec;
    if (!this.track || this.playing) return;
    if (this.showAt(sec) && this.mode === 'seek') return; // ためた GOP の中（1 コマずつの移動）
    // その GOP（キーフレームから次のキーフレームの前まで）をデコードしてためる
    const tr = this.track;
    const d = tr.order[frameAt(tr, sec)];
    const a = syncBefore(tr, d);
    let b = a + 1;
    while (b < tr.sync.length && !tr.sync[b]) b++;
    const lo = Math.min(...Array.from(tr.pts.subarray(a, b)));
    const hi = Math.max(...Array.from(tr.pts.subarray(a, b), (p, j) => p + tr.durs[a + j]));
    this.mode = 'seek';
    this.restart((c) => c.t === this.drawn);
    this.want = [{ s: Math.max(lo, sec - SEEK_KEEP_S), e: Math.min(hi, sec + SEEK_KEEP_S) }];
    this.runs = [{ a, b: b - 1 }];
    void this.pump();
  }

  scrub(sec: number, len: number): void {
    if (this.fallback) this.fallback.scrub(sec, len);
    else if (!this.playing) this.audio.scrub(sec, len);
  }

  // ---------------------------------------------------------------- 再生

  play(plan: Seg[]): void {
    if (this.fallback) return this.fallback.play(plan);
    this.stopPlay();
    if (!this.track || !this.decoder) return;
    const dur = this.track.duration;
    this.plan = plan.map((g) => ({ s: g.s, e: Math.min(g.e, dur) })).filter((g) => g.e > g.s);
    if (!this.plan.length) {
      this.onEnded?.();
      return;
    }
    this.meter = new PlayMeter(performance.now());
    this.playing = true;
    const seq = ++this.seq;
    // 並びの頭に出るコマはそのまま使い、並びをデコーダーに入れ直す
    const first = this.plan[0];
    this.mode = 'play';
    this.want = this.plan;
    this.restart((c) => c.end > first.s && c.t < first.e && c.t <= first.s + 0.2);
    this.runs = this.makeRuns(this.plan);
    void this.pump();
    // 最初のコマがそろい、音が動き出してから、時計と音を動かし始める
    const t0 = performance.now();
    const wait = async (): Promise<void> => {
      const useAudio = this.audio.covers(this.plan) && (await this.audio.ready(1500));
      while (seq === this.seq && performance.now() - t0 < PREROLL_MS) {
        const ready = this.cache.filter((c) => c.end > first.s && c.t < first.e).length;
        if (ready >= Math.min(PREROLL_FRAMES, Math.max(1, Math.round((first.e - first.s) * 30)))) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      if (seq !== this.seq || !this.playing) return;
      this.useAudio = useAudio;
      this.wantAudio = !useAudio;
      this.wallStart = performance.now();
      if (useAudio) this.audio.start(this.plan, 0);
      else this.onMessage?.(this.silentNote());
      this.raf = requestAnimationFrame(this.loop);
    };
    void wait();
  }

  private elapsedNow(): number | null {
    if (!this.playing || !this.raf) return null;
    if (this.useAudio) return this.audio.elapsed();
    return (performance.now() - this.wallStart) / 1000;
  }

  private loop = (): void => {
    if (!this.playing) return;
    this.raf = requestAnimationFrame(this.loop);
    const el = this.elapsedNow();
    if (el === null) return;
    if (this.wantAudio) this.joinAudio(el);
    const at = locate(this.plan, Math.max(0, el));
    if (!at) {
      this.finish();
      return;
    }
    this.target = at.t;
    this.showAt(at.t);
    this.evict(at.t, at.k);
    if (!this.pumping) void this.pump();
    this.onTick?.(at.t);
  };

  /**
   * 音なしで再生し始めた後、音が読めた・出力が動き出したら、いまの位置から音を鳴らし始めて音の時計に切り替える
   * （前は止めて再生し直すまで音が出なかった）
   */
  private joinAudio(el: number): void {
    if (!this.audio.covers(this.plan)) return;
    if (!this.audio.running) {
      const now = performance.now();
      if (now - this.lastWake > 500) {
        this.lastWake = now;
        this.audio.wake();
      }
      return;
    }
    this.wantAudio = false;
    this.audio.start(this.plan, Math.max(0, el));
    this.useAudio = true;
    this.onMessage?.('');
  }

  private finish(): void {
    const last = this.plan[this.plan.length - 1];
    this.stopPlay();
    if (last) this.target = Math.max(last.s, last.e - 0.001);
    this.onEnded?.();
  }

  private stopPlay(): void {
    if (this.meter) {
      const m = this.meter;
      this.meter = null;
      if (m.frames > 0) this.onStats?.(m.finish(null));
    }
    if (this.wantAudio) this.onMessage?.('');
    this.playing = false;
    this.wantAudio = false;
    this.seq++;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.audio.stop();
  }

  pause(): void {
    if (this.fallback) return this.fallback.pause();
    const was = this.playing;
    this.stopPlay();
    if (was && this.track) {
      // 止めた所の GOP をためておく（続けて 1 コマずつ動かせるように）
      this.mode = 'idle';
      this.seek(this.target);
    }
  }

  destroy(): void {
    if (this.fallback) {
      this.fallback.destroy();
      this.fallback = null;
    }
    this.stopPlay();
    this.restart();
    this.decoder?.close();
    this.decoder = null;
    this.audio.destroy();
  }
}
