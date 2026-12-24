/**
 * アプリ（Tauri の Rust 側、src-tauri/src/lib.rs）に頼むこと：serve への HTTP・常駐（serve の見張り）・画面を隠す・終わる・記録の書き込み・self-check。
 *
 * serve は CORS のヘッダーを返さないので、API は画面（WebView）の fetch でなく Rust 側から呼ぶ。
 * 動画（<video>）は CORS が要らないので、画面から serve の URL をそのまま読む。
 */
import { invoke } from '@tauri-apps/api/core';
import type { ServeStatus } from 'movie-editer-schema';

export interface HttpResponse {
  status: number;
  body: string;
}

/** Tauri の中で動いているか（ブラウザで vite の画面だけを開いたときは false） */
export const inTauri = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** HTTP で呼ぶ。つながらなければ例外（Error） */
export async function httpRequest(url: string, method: string, body: string | null, timeoutMs: number): Promise<HttpResponse> {
  if (inTauri()) return invoke<HttpResponse>('http_request', { url, method, body, timeoutMs });
  // ブラウザで開いたとき（開発用）：fetch で呼ぶ（serve が同じオリジンでないと CORS で止まる）
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method,
      body,
      headers: body === null ? {} : { 'Content-Type': 'application/json' },
      signal: ctl.signal,
    });
    return { status: r.status, body: await r.text() };
  } finally {
    clearTimeout(timer);
  }
}

/** バイナリ（音声など）を GET で読む。読めなければ例外（HTTP のエラーは serve の理由） */
export async function httpBytes(url: string, timeoutMs: number): Promise<ArrayBuffer> {
  if (inTauri()) return invoke<ArrayBuffer>('http_bytes', { url, timeoutMs });
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.arrayBuffer();
}

/**
 * start バイトめから len バイトを Range で読む（元動画の一部）。ファイルの終わりを越えた分は返らない
 * （serve が範囲の外で全体を返しても、全体は読まない）
 */
export async function httpRange(url: string, start: number, len: number, timeoutMs: number): Promise<ArrayBuffer> {
  if (inTauri()) return invoke<ArrayBuffer>('http_bytes', { url, timeoutMs, range: [start, len] });
  const r = await fetch(url, { headers: { Range: `bytes=${start}-${start + len - 1}` } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if (r.status !== 206 || !r.body) {
    void r.body?.cancel();
    return new ArrayBuffer(0);
  }
  const out = new Uint8Array(len);
  let n = 0;
  const reader = r.body.getReader();
  while (n < len) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.length, len - n);
    out.set(value.subarray(0, take), n);
    n += take;
  }
  void reader.cancel().catch(() => undefined);
  return out.buffer.slice(0, n);
}

/** 常駐（メニューバー）の設定。repo が空なら serve を起動しない */
export interface ServiceConfig {
  repo: string;
  port: number;
  prevent_sleep: boolean;
  /** つなぐだけ（serve を起動せず、url の本体を使う） */
  connect: boolean;
  url: string;
  /** 本体を起動し直すための合言葉を入れてあるか（合言葉そのものは画面に渡さない） */
  has_key: boolean;
}

/** serve の /api/status（前の serve には無い項目もある） */
export type ServeApiStatus = Partial<ServeStatus>;

/** 常駐の様子（connected・disconnected は、つなぐだけのとき） */
export interface ServiceStatus {
  mode: 'off' | 'setup' | 'waiting' | 'starting' | 'running' | 'external' | 'stopped' | 'connected' | 'disconnected';
  message: string;
  api: ServeApiStatus | null;
}

/**
 * 使う serve を決める（アプリが保存する）。connect なら起動せずに url の本体を見張り、
 * そうでなければ repo の serve --watch を port で起動して見張る
 */
export const setService = (repo: string, port: number, connect: boolean, url: string): Promise<ServiceConfig> =>
  invoke('set_service', { repo, port, connect, url });
/** 本体を起動し直すための合言葉を覚える（空なら忘れる） */
export const setUpdateKey = (key: string): Promise<ServiceConfig> => invoke('set_update_key', { key });
export const serviceConfig = async (): Promise<ServiceConfig | null> => (inTauri() ? invoke<ServiceConfig>('service_config') : null);
export const serviceStatus = async (): Promise<ServiceStatus | null> => (inTauri() ? invoke<ServiceStatus>('service_status') : null);
/** serve を起動し直す（つなぐだけのときは本体に頼む。依頼の処理中・合言葉が違うなどなら例外（理由）） */
export const restartServe = (): Promise<void> => invoke('restart_serve');
/** アプリが起動した serve の出力（最後の 4000 文字ほど） */
export const serveLog = (): Promise<string> => invoke<string>('serve_log');
/** 画面を隠す（serve は動かし続ける。メニューバーに残る） */
export const hideWindow = (): Promise<void> => invoke('hide_window');
/** アプリを終わらせる（依頼が処理中ならアプリが聞く） */
export const quitApp = (): Promise<void> => invoke('quit_app');

/** 環境の確かめの項目（movie-editer の `shorts doctor --json` と同じ形。studio 自身が確かめるものも同じ形） */
export interface EnvFix {
  /**
   * auto（shorts setup）・pick_folder・pick_file（選んで shorts setup config）・manual（手で）・brew（Homebrew で入れる）・
   * clone（movie-editer を入れる）・app（studio 自身の新しい版を入れて起動し直す）
   */
  kind: 'auto' | 'pick_folder' | 'pick_file' | 'manual' | 'brew' | 'clone' | 'app';
  setup?: string;
  arg?: string;
  help?: string;
  url?: string;
  command?: string;
  /** manual のとき開くもの（terminal・fda） */
  open?: string;
  packages?: string[];
  dest?: string;
  label?: string;
}

export interface EnvItem {
  id: string;
  title: string;
  status: 'ok' | 'missing' | 'warn' | 'error' | 'skip';
  required: boolean;
  detail: string;
  fix: EnvFix | null;
  /** 外付けのドライブがつながるのを待っている（元動画・出力。準備が足りないことにはしない） */
  waiting?: boolean;
}

export interface EnvResult {
  ok: boolean;
  repo: string;
  quick: boolean;
  /** つなぐだけのときの結果か */
  connect?: boolean;
  items: EnvItem[];
}

/** 環境を確かめる（quick なら Firestore・git fetch を飛ばす。ふだんは数秒）。必須が足りなければアプリは serve を起動しない */
export const envCheck = (quick: boolean): Promise<EnvResult> => invoke<EnvResult>('env_check', { quick });
/** 最後に確かめた結果（まだなら null） */
export const envLast = async (): Promise<EnvResult | null> => (inTauri() ? invoke<EnvResult | null>('env_last') : null);
/**
 * 直す。kind：brew（arg はパッケージ）・clone（arg は置き場所）・setup（arg は shorts setup の項目、extra はその引数）。
 * 出力は studio://setup-log で 1 行ずつ届く。失敗したら例外（理由）
 */
export const runFix = (kind: 'brew' | 'clone' | 'setup', arg: string, extra: string[] = []): Promise<void> =>
  invoke('run_fix', { kind, arg, extra });
/** studio 自身の新しい版（確かめたもの）を入れ、serve を止めてアプリを起動し直す（成功すると戻らない） */
export const installAppUpdate = (): Promise<void> => invoke('app_update_install');
/** ターミナル（terminal）・フルディスクアクセスの設定（fda）・https の URL を開く */
export const openExternal = (target: string): Promise<void> => invoke('open_external', { target });

/** 思わぬエラーを記録に書く。記録の場所を返す */
export async function writeLog(title: string, text: string): Promise<string> {
  if (!inTauri()) {
    console.error(title, text);
    return '（ブラウザのコンソール）';
  }
  return invoke<string>('write_log', { title, text });
}

export interface SelfCheckTarget {
  /** 確かめる動画の URL（アプリの中の小さな HTTP サーバーが Range にも答えて渡す）。動画を渡されなければ null */
  url: string | null;
  name: string | null;
}

/** --self-check で起動されたら、確かめる動画。普通に起動されたら null */
export async function selfCheckTarget(): Promise<SelfCheckTarget | null> {
  if (!inTauri()) return null;
  return invoke<SelfCheckTarget | null>('self_check_target');
}

/** self-check の結果を self-check.log と標準出力に書き、アプリを閉じる（ok でなければ終了コード 1） */
export const selfCheckDone = (text: string, ok: boolean): Promise<void> => invoke('self_check_done', { text, ok });
