/** 設定（serve の URL・movie-editer のフォルダ）。アプリの WebView の localStorage に置く（この PC だけのもの） */

export const DEFAULT_URL = 'http://127.0.0.1:8765';
const KEY = 'movie-editer-studio:settings';

export interface Settings {
  serveUrl: string;
  repo: string;
}

export function loadSettings(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    return { serveUrl: s.serveUrl || DEFAULT_URL, repo: s.repo ?? '' };
  } catch {
    return { serveUrl: DEFAULT_URL, repo: '' };
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // 書けなくても次に開くときに聞き直すだけ
  }
}

/** つまみ（スクラブ）の音を鳴らすか（Shift+S で切り替え。既定はオン）。この PC だけの設定 */
const SCRUB_KEY = 'movie-editer-studio:scrub-audio';

export function loadScrubAudio(): boolean {
  try {
    return localStorage.getItem(SCRUB_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function saveScrubAudio(on: boolean): void {
  try {
    localStorage.setItem(SCRUB_KEY, on ? 'on' : 'off');
  } catch {
    // 書けなければ次も既定
  }
}

/**
 * 再生のやり方：WebCodecs（自分でデコードしてためる。既定）か標準（<video>）。この PC だけの設定。
 * 2026-12-10 に元動画で比べて WebCodecs を既定にした（平均 10.5 → 31.4 fps、止まって見えた 18 → 1 回）
 */
export type PlayerKind = 'video' | 'webcodecs';
const PLAYER_KEY = 'movie-editer-studio:player';

export function loadPlayerKind(): PlayerKind {
  try {
    return localStorage.getItem(PLAYER_KEY) === 'video' ? 'video' : 'webcodecs';
  } catch {
    return 'webcodecs';
  }
}

export function savePlayerKind(k: PlayerKind): void {
  try {
    localStorage.setItem(PLAYER_KEY, k);
  } catch {
    // 書けなければ次も標準
  }
}
