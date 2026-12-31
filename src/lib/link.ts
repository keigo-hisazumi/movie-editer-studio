/**
 * ME Hub から Studio を開くリンク（mestudio://open?video=<動画名>&topic=<番号>&serve=<本体の URL>）と、
 * 最後に開いたカットの記録。形は movie-editer-hub の src/lib/link.ts（studioLink）と同じにする。
 *
 * リンクで来た本体の URL は覚える（Studio に本体の URL を入れなくてよいように）。
 * 最後に開いたカットは、Studio だけを起動したときに開くため（ホームを外す段階で使う）
 */
import { normalizeUrl } from './settings';

export const STUDIO_SCHEME = 'mestudio';

export interface StudioTarget {
  /** 動画名（出力フォルダ output/<動画名>/ の名前） */
  video: string;
  /** トピックの番号（topic_XX の XX） */
  topic: number;
  /** 本体の URL（そろえたもの。リンクに無ければ null） */
  serve: string | null;
}

/** リンクを読む。形が違えば null（動画名が空・トピックが 1 以上の整数でない・本体の URL が http(s) でない） */
export function parseStudioLink(raw: string): StudioTarget | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== `${STUDIO_SCHEME}:`) return null;
  // mestudio://open?... は host が open。mestudio:open?... のように書かれても読む
  const action = (u.host || u.pathname.replace(/^\/+/, '')).replace(/\/+$/, '');
  if (action !== 'open') return null;
  const video = (u.searchParams.get('video') ?? '').trim();
  const topicText = (u.searchParams.get('topic') ?? '').trim();
  if (!video || video.includes('/') || video.includes('\\') || !/^\d+$/.test(topicText)) return null;
  const topic = Number(topicText);
  if (topic < 1) return null;
  const serveText = (u.searchParams.get('serve') ?? '').trim();
  let serve: string | null = null;
  if (serveText) {
    serve = normalizeUrl(serveText);
    if (!/^https?:\/\/[^/?#]+$/i.test(serve)) return null;
  }
  return { video, topic, serve };
}

const LAST_KEY = 'movie-editer-studio:last-cut';

export interface LastCut {
  video: string;
  topic: number;
  serve: string;
}

/** 最後に開いたカットを覚える */
export function saveLastCut(c: LastCut): void {
  try {
    localStorage.setItem(LAST_KEY, JSON.stringify(c));
  } catch {
    // 覚えられなくても、次にリンクで開けばよい
  }
}

/** 最後に開いたカット（無い・壊れていれば null） */
export function loadLastCut(): LastCut | null {
  try {
    const c = JSON.parse(localStorage.getItem(LAST_KEY) ?? 'null') as Partial<LastCut> | null;
    if (!c || typeof c.video !== 'string' || !c.video || !Number.isInteger(c.topic) || (c.topic as number) < 1 || typeof c.serve !== 'string') return null;
    return { video: c.video, topic: c.topic as number, serve: c.serve };
  } catch {
    return null;
  }
}
