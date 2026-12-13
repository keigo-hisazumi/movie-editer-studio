/**
 * 音の時計（WebCodecs で再生するときに使う。VideoPlayer の音の部分と同じ考え方）。
 *
 * - トピックの区間の音声（serve の /audio）を、再生の並び（区間の順）どおりに Web Audio で前もって鳴らす時刻を決める。切れ目でも途切れない
 * - 再生中の位置は、この音が実際に進んだ時刻で決める（音が時計。filmcraft と同じ）
 * - 開いている間は音の出力を動かしたままにする（無音を鳴らす）。止まっていた出力は動き出すまで時間がかかるため
 * - 音の時計が止まったら（出力の機器の切り替えなど）、その間は壁の時計で進め、動き出したら音をいまの位置から鳴らし直す
 * - AudioContext が動かないまま（resume しても running にならない・時刻が進まない）なら、作り直す。読んだ音（AudioBuffer）はそのまま使える
 */
import { startOf, type Seg } from '../lib/plan';

/** 音を鳴らし始めるまでの余裕（秒） */
const LEAD = 0.06;
/** 切れ目のプチッという音を消すフェード（秒） */
const FADE = 0.002;
/** 音の時計がこれだけ進まなければ、止まったとみなす（ミリ秒） */
const STALL_MS = 120;
/**
 * 音の時計がこれだけ止まったままなら、AudioContext を作り直す（ミリ秒）。
 * 出力の機器が変わった・スリープから戻ったなどで、WebKit の AudioContext が resume しても動かないままになることがある
 * （一覧に戻って開き直すと音が出る＝新しい AudioContext なら動く）
 */
const RENEW_MS = 1500;

/**
 * つまみ（スクラブ）の音：元動画の sec 秒の所の音を len 秒だけ鳴らす（前に鳴らしたものは止める。filmcraft の Audio During Scrubbing）。
 * 鳴らしたものを返す（次に止めるため）
 */
export function playGrain(
  ctx: AudioContext,
  buf: AudioBuffer,
  bufStart: number,
  sec: number,
  len: number,
  prev: AudioScheduledSourceNode | null,
): AudioScheduledSourceNode | null {
  try {
    prev?.stop();
  } catch {
    // もう止まった
  }
  const at = sec - bufStart;
  if (ctx.state !== 'running' || at < 0 || at + len > buf.duration) return null;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const gain = ctx.createGain();
  const t = ctx.currentTime + 0.005;
  const fade = Math.min(0.008, len / 4);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(1, t + fade);
  gain.gain.setValueAtTime(1, t + len - fade);
  gain.gain.linearRampToValueAtTime(0, t + len);
  src.connect(gain).connect(ctx.destination);
  src.start(t, at, len);
  return src;
}

interface Clip {
  /** buf の頭が元動画の何秒か */
  start: number;
  /** 鳴らすのはここから（元動画の秒。前に読んだ音声と重なる分は鳴らさない） */
  from: number;
  /** 鳴らすのはここまで（元動画の秒。ほかの音声と重ならないように切る） */
  e: number;
  buf: AudioBuffer;
}

/** 読み足した音声をいくつまで取っておくか（古いものから捨てる） */
const MAX_EXTRA = 6;

export class AudioClock {
  private ctx: AudioContext | null = null;
  /**
   * 読んだ音声（元動画の start 秒から e 秒までの所を鳴らす）。いちばん前がトピックの区間の音声、後は元動画の表示で
   * 区間の外を再生したときに読み足したもの。重ならないように e で切る
   */
  private clips: Clip[] = [];
  private nodes: AudioScheduledSourceNode[] = [];
  private keepAlive: AudioScheduledSourceNode | null = null;
  private plan: Seg[] = [];
  /** 並びの頭（0 秒）にあたる AudioContext の時刻 */
  private t0: number | null = null;
  private seen = 0;
  private seenAt = 0;
  private stalledAt: { el: number; wall: number } | null = null;
  private grain: AudioScheduledSourceNode | null = null;
  /** 最後に AudioContext を作り直した時刻（performance.now()） */
  private renewedAt = 0;
  private destroyed = false;
  /** 音が止まったとき（再生の記録に数える） */
  onStall: (() => void) | null = null;
  /** AudioContext を作り直したとき（記録に残す） */
  onRenew: ((why: string) => void) | null = null;

  constructor() {
    window.addEventListener('pointerdown', this.wake, true);
    window.addEventListener('keydown', this.wake, true);
  }

  /** 音の出力を動かしておく（最初の操作の後でないと動かせないことがある） */
  wake = (): void => {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'closed') return;
    if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
    if (this.keepAlive) return;
    try {
      const src = ctx.createConstantSource();
      src.offset.value = 0;
      src.connect(ctx.destination);
      src.start();
      this.keepAlive = src;
    } catch {
      // ConstantSourceNode が無い：無音は鳴らさない
    }
  };

  private makeContext(): AudioContext | null {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx || this.destroyed) return null;
    const ctx = new Ctx({ latencyHint: 'interactive' });
    // 止められた（ほかのアプリが音を使った・スリープなど）ら、すぐ動かし直す
    ctx.onstatechange = () => {
      if (ctx === this.ctx && ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => undefined);
    };
    return ctx;
  }

  async setAudio(data: ArrayBuffer | null, start: number): Promise<void> {
    if (!data) {
      this.clips = [];
      return;
    }
    if (this.destroyed) return;
    this.ctx ??= this.makeContext();
    const ctx = this.ctx;
    if (!ctx) return;
    const buf = await ctx.decodeAudioData(data);
    if (this.destroyed) return; // 読んでいる間に閉じた
    this.clips = [{ start, from: start, e: start + buf.duration, buf }];
    this.wake();
  }

  /**
   * 音声を読み足す（元動画の表示で、トピックの区間の外を再生するとき）。すでに読んだ所と重なる分は鳴らさない。
   * 再生中なら、足した所を鳴らす時刻もすぐ決める
   */
  async addAudio(data: ArrayBuffer, start: number): Promise<void> {
    const ctx = this.ctx ?? (this.ctx = this.makeContext());
    if (!ctx || this.destroyed) return;
    const buf = await ctx.decodeAudioData(data);
    if (this.destroyed) return;
    let s = start;
    let e = start + buf.duration;
    for (const c of this.clips) {
      if (c.start <= s && c.e > s) s = c.e;
      if (c.start > s && c.start < e) e = c.start;
    }
    if (e - s < 0.05) return;
    const clip: Clip = { start, from: s, e, buf };
    if (this.clips.length > MAX_EXTRA) this.clips.splice(1, 1);
    this.clips.push(clip);
    this.wake();
    if (this.t0 !== null && !this.stalledAt && this.ctx === ctx) this.scheduleClip(clip, (this.elapsed() ?? 0) + LEAD);
  }

  /** 読んだ音声の、元動画の秒の区間（重ならないように切ったもの） */
  get loadedRanges(): [number, number][] {
    return this.clips.map((c) => [c.from, c.e]);
  }

  /** 音を読み終えたか */
  get loaded(): boolean {
    return this.clips.length > 0;
  }

  /** 音を読み終えていて、AudioContext が動いているか */
  get running(): boolean {
    return this.clips.length > 0 && this.ctx?.state === 'running';
  }

  /**
   * AudioContext を作り直す（いまのものが動かないとき）。読んだ音はそのまま使う。
   * 鳴らしていた音は止めるので、鳴らし直すのは呼んだ側
   */
  private renew(why: string): void {
    const old = this.ctx;
    if (!old || this.destroyed) return;
    this.renewedAt = performance.now();
    this.stopNodes();
    try {
      this.keepAlive?.stop();
    } catch {
      // もう止まった
    }
    this.keepAlive = null;
    this.grain = null;
    old.onstatechange = null;
    void old.close().catch(() => undefined);
    this.ctx = this.makeContext();
    this.wake();
    this.onRenew?.(why);
  }

  /** つまみ（スクラブ）の音 */
  scrub(sec: number, len: number): void {
    const c = this.clips.find((c) => sec >= c.from && sec + len <= c.e);
    if (this.ctx && c && this.t0 === null) this.grain = playGrain(this.ctx, c.buf, c.start, sec, len, this.grain);
  }

  /** 並びが読んだ音声と重なるか（重ならなければ音の時計を使わず、壁の時計で再生する。重なれば、外の所は音なしで時計は進める） */
  covers(plan: Seg[]): boolean {
    if (!this.ctx) return false;
    return this.clips.some((c) => plan.some((g) => g.e > c.from + 0.01 && g.s < c.e - 0.01));
  }

  /** 音の出力が動き出すのを待つ（timeoutMs まで）。動いていれば true */
  async ready(timeoutMs: number): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctx = this.ctx;
      if (!ctx) return false;
      if (ctx.state === 'running') return true;
      this.wake();
      await Promise.race([ctx.resume().catch(() => undefined), new Promise((r) => setTimeout(r, timeoutMs))]);
      if (ctx !== this.ctx) continue; // 待っている間にほかで作り直した
      if ((ctx.state as AudioContextState) === 'running') return true; // resume で変わる（型の上では絞られたまま）
      // 動かない AudioContext は作り直してもう一度だけ待つ
      if (attempt === 0) this.renew(`再生し始めに音の出力が動きません（${ctx.state}）`);
    }
    return this.ctx?.state === 'running';
  }

  /** 並びの頭から elapsed 秒の所から鳴らし始める */
  start(plan: Seg[], elapsed: number): void {
    this.stop();
    this.plan = plan;
    this.schedule(elapsed);
  }

  private schedule(elapsed: number): void {
    const ctx = this.ctx!;
    const when = ctx.currentTime + LEAD;
    const from = elapsed + LEAD;
    this.t0 = when - from;
    this.seen = ctx.currentTime;
    this.seenAt = performance.now();
    this.stalledAt = null;
    for (const c of this.clips) this.scheduleClip(c, from);
  }

  /** 読んだ音声 c のうち、並びの頭から from 秒より後に鳴る所を鳴らす（外の所は音なし。時計はそのまま進む） */
  private scheduleClip(c: Clip, from: number): void {
    const ctx = this.ctx!;
    const t0 = this.t0!;
    const lo = c.from;
    let off = 0;
    for (const g of this.plan) {
      const off0 = off;
      off += g.e - g.s;
      const cs = Math.max(g.s, lo);
      const ce = Math.min(g.e, c.e);
      if (ce <= cs) continue;
      const a = Math.max(from, off0 + (cs - g.s));
      const b = off0 + (ce - g.s);
      if (b <= a) continue;
      const src = ctx.createBufferSource();
      src.buffer = c.buf;
      const gain = ctx.createGain();
      const start = t0 + a;
      const end = t0 + b;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(1, start + FADE);
      gain.gain.setValueAtTime(1, Math.max(start + FADE, end - FADE));
      gain.gain.linearRampToValueAtTime(0, end);
      src.connect(gain).connect(ctx.destination);
      src.start(start, g.s + (a - off0) - c.start, b - a);
      this.nodes.push(src);
    }
  }

  /** 並びの頭から何秒めか（鳴らし始める前は 0 より前の値） */
  elapsed(): number | null {
    const ctx = this.ctx;
    if (!ctx || this.t0 === null || !this.clips.length) return null;
    const now = performance.now();
    if (ctx.currentTime > this.seen) {
      this.seen = ctx.currentTime;
      this.seenAt = now;
      if (this.stalledAt) {
        // 音が動き出した：止まっていた間に進めた位置から鳴らし直す
        const at = this.stalledAt.el + (now - this.stalledAt.wall) / 1000;
        this.stopNodes();
        this.schedule(at);
        return at;
      }
    } else if (!this.stalledAt && (now - this.seenAt > STALL_MS || ctx.state !== 'running')) {
      const latency = (ctx as AudioContext & { outputLatency?: number }).outputLatency ?? ctx.baseLatency ?? 0;
      this.stalledAt = { el: this.seen - latency - this.t0 + (now - this.seenAt) / 1000, wall: now };
      if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
      this.onStall?.();
    }
    if (this.stalledAt) {
      const el = this.stalledAt.el + (now - this.stalledAt.wall) / 1000;
      if (now - this.seenAt > RENEW_MS && now - this.renewedAt > RENEW_MS) {
        // 止まったまま動かない：作り直し、動き出したら（時刻が 0 から進んだら）いまの位置から鳴らし直す
        this.renew(`再生中に音の出力が止まったままです（${ctx.state}）`);
        const fresh = this.ctx;
        if (!fresh) return el;
        this.seen = fresh.currentTime;
        this.seenAt = now;
        void fresh.resume().catch(() => undefined);
      }
      return el;
    }
    const latency = (ctx as AudioContext & { outputLatency?: number }).outputLatency ?? ctx.baseLatency ?? 0;
    return ctx.currentTime - latency - this.t0;
  }

  /** 並びの長さ（秒） */
  get total(): number {
    return startOf(this.plan, this.plan.length);
  }

  private stopNodes(): void {
    for (const n of this.nodes) {
      try {
        n.stop();
      } catch {
        // まだ鳴らしていない・もう止まった
      }
      n.disconnect();
    }
    this.nodes = [];
  }

  stop(): void {
    this.stopNodes();
    this.t0 = null;
    this.stalledAt = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.stop();
    window.removeEventListener('pointerdown', this.wake, true);
    window.removeEventListener('keydown', this.wake, true);
    try {
      this.keepAlive?.stop();
    } catch {
      // もう止まった
    }
    this.keepAlive = null;
    if (this.ctx) this.ctx.onstatechange = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }
}
