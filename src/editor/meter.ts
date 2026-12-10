/**
 * 再生の記録（filmcraft の PlaybackMeter を参考にしたもの）。再生を始めてから止めるまでに、
 * 画面に出したコマ・コマとコマの間（止まって見えた所）・落としたコマ・切れ目で起きたことを数える。
 * Mac で再生がカクつくときに、どこが重いかを数字で見るために使う（画面の下に 1 行で出す）。
 */

/** 止まって見えたとみなすコマとコマの間（ミリ秒） */
export const STALL_GAP_MS = 100;

export interface PlayStats {
  /** 再生を押してから最初のコマが出るまで（ミリ秒。出なければ null） */
  startMs: number | null;
  /** 最初のコマから最後のコマまで（秒） */
  seconds: number;
  /** 画面に出したコマ */
  shown: number;
  /** 出したコマの平均の fps */
  fps: number;
  /** コマとコマの間がいちばん長かった所（ミリ秒） */
  maxGapMs: number;
  /** コマとコマの間が STALL_GAP_MS を超えた回数（止まって見えた回数） */
  stalls: number;
  /** WebView が落としたコマ（2 つの動画の合計。分からなければ null） */
  dropped: number | null;
  /** 映像が音から大きくずれてシークで合わせた回数 */
  hardSeeks: number;
  /** 区間の切れ目で、裏の動画が間に合わず表を止めて待った回数 */
  holds: number;
  /** 区間の切れ目で、裏の動画の用意が間に合わずシークした回数 */
  misses: number;
  /** 再生中に音が止まった回数 */
  audioStalls: number;
  /** デコードが追いつかず、次のキーフレームまで飛ばした回数（WebCodecs） */
  skips: number;
}

export type PlayEvent = 'hardSeek' | 'hold' | 'miss' | 'audioStall' | 'skip';

export class PlayMeter {
  private first = -1;
  private last = -1;
  private shown = 0;
  private maxGap = 0;
  private stalls = 0;
  private counts: Record<PlayEvent, number> = { hardSeek: 0, hold: 0, miss: 0, audioStall: 0, skip: 0 };

  /** startedAt：再生を押した時刻（performance.now()） */
  constructor(private readonly startedAt: number) {}

  /** 画面にコマを 1 つ出した（requestVideoFrameCallback の now） */
  frame(now: number): void {
    if (this.first < 0) this.first = now;
    else {
      const gap = now - this.last;
      if (gap > this.maxGap) this.maxGap = gap;
      if (gap > STALL_GAP_MS) this.stalls++;
    }
    this.last = now;
    this.shown++;
  }

  event(kind: PlayEvent): void {
    this.counts[kind]++;
  }

  get frames(): number {
    return this.shown;
  }

  finish(dropped: number | null): PlayStats {
    const ms = this.shown > 1 ? this.last - this.first : 0;
    return {
      startMs: this.first >= 0 ? Math.round(this.first - this.startedAt) : null,
      seconds: ms / 1000,
      shown: this.shown,
      fps: ms > 0 ? ((this.shown - 1) * 1000) / ms : 0,
      maxGapMs: Math.round(this.maxGap),
      stalls: this.stalls,
      dropped,
      hardSeeks: this.counts.hardSeek,
      holds: this.counts.hold,
      misses: this.counts.miss,
      audioStalls: this.counts.audioStall,
      skips: this.counts.skip,
    };
  }
}

/** 画面の下に出す 1 行 */
export function statsLine(s: PlayStats): string {
  const parts = [
    `直前の再生 ${s.seconds.toFixed(1)} 秒`,
    `平均 ${s.fps.toFixed(1)} fps`,
    `止まって見えた ${s.stalls} 回（最長 ${s.maxGapMs} ms）`,
  ];
  if (s.dropped !== null) parts.push(`落としたコマ ${s.dropped}`);
  if (s.startMs !== null) parts.push(`始まるまで ${s.startMs} ms`);
  return parts.join('・');
}

/** 1 行の詳しい説明（マウスを乗せたときに出す） */
export function statsDetail(s: PlayStats): string {
  return [
    `出したコマ ${s.shown}`,
    `区間の切れ目で裏の用意が間に合わずシーク ${s.misses} 回`,
    `区間の切れ目で裏を待った ${s.holds} 回`,
    `音とのずれをシークで合わせた ${s.hardSeeks} 回`,
    `音が止まった ${s.audioStalls} 回`,
    `デコードが追いつかず飛ばした ${s.skips} 回`,
  ].join('\n');
}
