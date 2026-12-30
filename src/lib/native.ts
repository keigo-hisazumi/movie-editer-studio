/**
 * アプリ（Tauri の Rust 側、src-tauri/src/lib.rs）に頼むこと：serve への HTTP・本体の見張り（つなぐ先・合言葉・つながっているか）・
 * 本体を動かす API（合言葉付き）・studio 自身の更新・記録の書き込み・self-check。studio は本体を動かさない（つなぐだけ）。
 *
 * serve は CORS のヘッダーを返さないので、API は画面（WebView）の fetch でなく Rust 側から呼ぶ。
 * 動画（<video>）は CORS が要らないので、画面から serve の URL をそのまま読む。
 */
import { invoke } from '@tauri-apps/api/core';
import type { DoctorReport, ServeStatus, SetupState, SetupTask } from 'movie-editer-schema';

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

/** つなぐ本体の設定（アプリが service.json に置く） */
export interface ServiceConfig {
  /** つなぐ本体の URL（既定 http://127.0.0.1:8765） */
  url: string;
  /** 本体を動かす API の合言葉を入れてあるか（合言葉そのものは画面に渡さない） */
  has_key: boolean;
}

/** serve の /api/status（前の serve には無い項目もある） */
export type ServeApiStatus = Partial<ServeStatus>;

/** 本体の様子（off はまだ見ていない） */
export interface ServiceStatus {
  mode: 'off' | 'connected' | 'disconnected';
  message: string;
  api: ServeApiStatus | null;
}

/** つなぐ本体の URL を決める（アプリが保存して、見張る先を変える） */
export const setService = (url: string): Promise<ServiceConfig> => invoke('set_service', { url });
/** 本体を動かす API の合言葉を覚える（空なら忘れる） */
export const setUpdateKey = (key: string): Promise<ServiceConfig> => invoke('set_update_key', { key });
export const serviceConfig = async (): Promise<ServiceConfig | null> => (inTauri() ? invoke<ServiceConfig>('service_config') : null);
export const serviceStatus = async (): Promise<ServiceStatus | null> => (inTauri() ? invoke<ServiceStatus>('service_status') : null);
/** 本体に起動し直してもらう（依頼の処理中・合言葉が違うなどなら例外（理由）） */
export const restartServe = (): Promise<void> => invoke('restart_serve');

/** アプリを終わらせる（⌘Q で、保存していない変更を聞いたあと） */
export const quitApp = (): Promise<void> => invoke('quit_app');

/** 環境の確かめの項目の直し方（movie-editer の `shorts doctor --json` の fix。app は studio 自身の更新） */
export interface EnvFix {
  /** auto（本体の shorts setup）・pick_folder・pick_file（選んで本体の shorts setup config に）・manual（本体の Mac で手で）・app */
  kind: 'auto' | 'pick_folder' | 'pick_file' | 'manual' | 'app';
  setup?: string;
  arg?: string;
  help?: string;
  url?: string;
  command?: string;
}

/** 環境の確かめの項目（movie-editer-schema の DoctorItem。studio 自身の更新の項目も同じ形） */
export interface EnvItem {
  id: string;
  title: string;
  status: 'ok' | 'missing' | 'warn' | 'error' | 'skip';
  required: boolean;
  detail: string;
  fix?: EnvFix | null;
  waiting?: boolean;
}

/** 本体の API を合言葉付きで呼んで JSON を読む。HTTP のエラーは本体の理由で例外 */
async function bodyJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await invoke<HttpResponse>('body_call', { method, path, body: body === undefined ? null : JSON.stringify(body) });
  let data: unknown = null;
  try {
    data = JSON.parse(r.body);
  } catch {
    // 前の本体（API 3 まで）は HTML の 404 を返す
  }
  if (r.status >= 400) {
    const err = (data as { error?: string } | null)?.error;
    throw new Error(err ?? (r.status === 404 ? '本体が古いので使えません（movie-editer を更新してください）' : `HTTP ${r.status}`));
  }
  return data as T;
}

/** 本体が自分で確かめた環境（GET /api/service/doctor）。recheck なら確かめ直しを頼む（POST。すぐ返る） */
export const bodyDoctor = (recheck = false): Promise<DoctorReport> =>
  recheck ? bodyJson('POST', '/api/service/doctor', {}) : bodyJson('GET', '/api/service/doctor');
/** 本体のいま・最後の準備（GET /api/service/setup） */
export const bodySetupState = (): Promise<SetupState> => bodyJson('GET', '/api/service/setup');
/** 本体に準備（shorts setup <item>）を頼む。config だけ args（["--bgm-dir", "/path"] など）を取る */
export const bodySetup = (item: string, args: string[] = []): Promise<SetupTask> =>
  bodyJson('POST', '/api/service/setup', args.length ? { item, args } : { item });

/** studio 自身の新しい版を確かめる（Releases の latest.json）。「準備」の項目の形 */
export const appUpdateCheck = (): Promise<EnvItem> => invoke<EnvItem>('app_update_check');
/** studio 自身の新しい版（確かめたもの）を入れてアプリを起動し直す（成功すると戻らない） */
export const installAppUpdate = (): Promise<void> => invoke('app_update_install');
/** 作ったショートの Premiere のプロジェクト・https の URL を開く */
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
