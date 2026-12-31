/**
 * アプリ（Tauri の Rust 側、src-tauri/src/lib.rs）に頼むこと：serve への HTTP・studio 自身の更新・ME Hub を開く・
 * 記録の書き込み・self-check。studio は本体を動かさない（つなぐだけ。本体の見張り・準備・設定は ME Hub）。
 *
 * serve は CORS のヘッダーを返さないので、API は画面（WebView）の fetch でなく Rust 側から呼ぶ。
 * 動画（<video>）は CORS が要らないので、画面から serve の URL をそのまま読む。
 */
import { invoke } from '@tauri-apps/api/core';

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

/** アプリを終わらせる（⌘Q で、保存していない変更を聞いたあと） */
export const quitApp = (): Promise<void> => invoke('quit_app');

/** studio 自身の更新を確かめた結果（Rust の appupdate.rs の item。warn なら新しい版がある） */
export interface AppUpdateItem {
  id: string;
  title: string;
  status: 'ok' | 'missing' | 'warn' | 'error' | 'skip';
  detail: string;
}

/** studio 自身の新しい版を確かめる（Releases の latest.json） */
export const appUpdateCheck = (): Promise<AppUpdateItem> => invoke<AppUpdateItem>('app_update_check');
/** studio 自身の新しい版（確かめたもの）を入れてアプリを起動し直す（成功すると戻らない） */
export const installAppUpdate = (): Promise<void> => invoke('app_update_install');
/** 作ったショートの Premiere のプロジェクト・https の URL を開く */
export const openExternal = (target: string): Promise<void> => invoke('open_external', { target });
/** ME Hub を開く（入っていなければ例外（理由）） */
export const openHub = (): Promise<void> => invoke('open_hub');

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
