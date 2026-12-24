/**
 * movie-editer の serve（shorts/studio.py）の API を呼ぶ。
 *
 * serve は Mac で動かす（studio が起動するか、`shorts setup service` で常駐させる）。別の Mac からは、常駐させた本体の
 * URL（例 http://<名前>.local:8765）を設定する。
 */
import type { EditDoc, JobItem, LearningDoc, ServeStatus, SourceItem, TopicItem, VideoDoc } from 'movie-editer-schema';

export type { JobItem, LearningDoc, SourceItem, TopicItem, VideoDoc };
export type JobAction = 'topics' | 'cut' | 'learn' | 'short' | 'voice';
import { httpBytes, httpRequest, type HttpResponse } from './native';

export const TIMEOUT_MS = 15_000;

/** 素材のフォルダ 1 つ（serve の GET /api/settings/folders。変えるのは `shorts setup config <arg> <フォルダ>`） */
export interface FolderSetting {
  key: string;
  arg: string;
  title: string;
  /** 設定されたフォルダ（未設定なら空） */
  path: string;
  exists: boolean;
}

export interface FolderSettings {
  folders: FolderSetting[];
  /** 画像のフォルダ（image_dir）の中で使うフォルダ。selected が空ならすべて。choices は選べるもの（2 段まで） */
  image_folders: { selected: string[]; choices: string[]; arg: string };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** HTTP を呼ぶ手段（テストでは差し替える） */
export type Transport = (url: string, method: string, body: string | null, timeoutMs: number) => Promise<HttpResponse>;
export type BytesTransport = (url: string, timeoutMs: number) => Promise<ArrayBuffer>;

export interface TopicSummary {
  topic: number;
  title: string;
  revision: number | null;
  by: 'ai' | 'human' | null;
  step: string | null;
}

export interface VideoSummary {
  name: string;
  topics: TopicSummary[];
  video: boolean;
  proxy: boolean;
  peaks: boolean;
}

export interface Segment {
  id: number | null;
  start: number;
  end: number;
  text: string;
}

export interface TopicData {
  edit: EditDoc;
  cut: { title?: string; [k: string]: unknown };
  /** トピックの区間（秒）。元動画の表示の横軸 */
  range: [number, number];
  segments: Segment[];
  /** audio：区間の切れ目で途切れずに鳴らす音声（WAV。前の serve には無い） */
  media: { video: string | null; audio?: string | null; 'proxy.mp4': string | null; 'peaks.json': string | null };
  /** Premiere のプロジェクトの依頼（前の serve には無い） */
  premiere?: PremiereJob | null;
  /** 作成済みのショート（いちばん新しい版の Premiere のプロジェクト。XML だけでプロジェクトが無ければ revision・project は null）。無ければ null（前の serve には無い） */
  short?: { revision: number | null; project: string | null } | null;
}

export interface Peaks {
  fps?: number;
  /** 1 秒あたりの数（無ければ 1 フレームごとの前の形） */
  rate?: number;
  peaks: number[];
}

/** Premiere のプロジェクトを作る依頼（serve の topic_XX/premiere.json。作るのは movie-editer-premiere のパネル） */
export interface PremiereJob {
  status: 'queued' | 'running' | 'done' | 'error';
  revision: number;
  /** 作る .prproj のパス */
  project: string;
  message: string;
}

export interface ExportResult {
  revision: number;
  files: string[];
  dir: string;
  /** 前の serve には無い */
  premiere?: PremiereJob | null;
}

export interface ShortResult extends ExportResult {
  /** ショートの長さ（秒） */
  duration: number;
  /** 効果音・画像を Claude Code に決めてもらったときの報告（決めていなければ null） */
  decided?: string | null;
}

// Python の urllib.parse.quote(url, safe=":/?#[]@!$&'()*+,;=%~") と同じ（ASCII 以外と空白などを %XX にする）
const SAFE = new Set(":/?#[]@!$&'()*+,;=%~-._".split(''));
export function quoteUrl(url: string): string {
  let out = '';
  for (const ch of url) {
    if (/^[A-Za-z0-9]$/.test(ch) || SAFE.has(ch)) out += ch;
    else for (const b of new TextEncoder().encode(ch)) out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

/** パスの 1 つの部分（動画名）を %XX にする（quote(name, safe='')） */
const part = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export class Api {
  readonly base: string;

  constructor(
    base: string,
    private readonly transport: Transport = httpRequest,
    private readonly bytesTransport: BytesTransport = httpBytes,
  ) {
    this.base = base.replace(/\/+$/, '');
  }

  /**
   * API が返す /media/... などの URL を、serve の URL 付きにする。
   * serve は動画名（日本語のこともある）をそのまま URL に入れて返すので、ASCII 以外を %XX にする（すでに %XX のものはそのまま）
   */
  url(path: string): string {
    return quoteUrl(/^https?:\/\//.test(path) ? path : this.base + path);
  }

  private async call<T>(path: string, method = 'GET', body: unknown = undefined, timeoutMs = TIMEOUT_MS): Promise<T> {
    const data = body === undefined ? null : JSON.stringify(body);
    let r: HttpResponse;
    try {
      r = await this.transport(this.url(path), method, data, timeoutMs);
    } catch {
      throw new ApiError(0, `movie-editer の serve（${this.base}）につながりません`);
    }
    if (r.status >= 400) {
      let msg = `HTTP ${r.status}`;
      try {
        msg = (JSON.parse(r.body) as { error?: string }).error || msg;
      } catch {
        // JSON でない返事はそのまま HTTP の番号を出す
      }
      throw new ApiError(r.status, msg);
    }
    return (r.body ? JSON.parse(r.body) : null) as T;
  }

  async alive(): Promise<boolean> {
    try {
      await this.call('/api/videos', 'GET', undefined, 2000);
      return true;
    } catch {
      return false;
    }
  }

  /** serve の状態（外付けのドライブを待っている間は、これだけが答える） */
  status(): Promise<Partial<ServeStatus>> {
    return this.call('/api/status', 'GET', undefined, 5000);
  }

  videos(): Promise<VideoSummary[]> {
    return this.call('/api/videos');
  }

  topic(name: string, topic: number): Promise<TopicData> {
    return this.call(`/api/v/${part(name)}/t/${topic}`);
  }

  edits(name: string, topic: number): Promise<Partial<EditDoc>[]> {
    return this.call(`/api/v/${part(name)}/t/${topic}/edits`);
  }

  save(name: string, topic: number, baseRevision: number, doc: EditDoc): Promise<EditDoc> {
    return this.call(`/api/v/${part(name)}/t/${topic}/edit`, 'PUT', { base_revision: baseRevision, doc });
  }

  /** いまの edit.json から Premiere 用の XML と字幕を topic_XX/ に書き出し直す（serve が書く） */
  export(name: string, topic: number): Promise<ExportResult> {
    return this.call(`/api/v/${part(name)}/t/${topic}/export`, 'POST', {}, 120_000);
  }

  /**
   * いまの edit.json から、BGM・効果音・画像・画面の文字を付けたショートを作り、Premiere のプロジェクトの依頼を出す。
   * 効果音・画像がまだ決まっていなければ serve が Claude Code に決めてもらう（数分かかる）。新しい serve はそのとき
   * 依頼の列に入れて `{job}` を返す（終わるまで `jobs` で見る）。前の serve は作り終えるまで待って結果を返す
   */
  short(name: string, topic: number): Promise<ShortResult | { job: JobItem }> {
    return this.call(`/api/v/${part(name)}/t/${topic}/short`, 'POST', { async: true }, 30 * 60_000);
  }

  /** ボツにしたカット（topic_XX/ まるごと）を Mac のゴミ箱に移す（そのトピックの依頼が待ち・処理中なら ApiError 409。前の serve は 404） */
  deleteTopic(name: string, topic: number): Promise<{ deleted: string; trash: string | null }> {
    return this.call(`/api/v/${part(name)}/t/${topic}`, 'DELETE');
  }

  /** 元動画の一覧と状態（serve の API 2 から。前の serve は 404） */
  sources(): Promise<SourceItem[]> {
    return this.call('/api/sources');
  }

  /** 動画のトピックの一覧と topic_XX/ の状態 */
  topics(name: string): Promise<TopicItem[]> {
    return this.call(`/api/v/${part(name)}/topics`);
  }

  /** 依頼の一覧（新しい順）。video（元動画の相対パスか動画名）で絞る */
  jobs(video?: string): Promise<JobItem[]> {
    return this.call(video ? `/api/jobs?video=${part(video)}` : '/api/jobs');
  }

  /** 依頼を出す（同じ依頼が待ち・処理中ならそれが返る） */
  submitJob(action: JobAction, video: string, topics?: number[]): Promise<JobItem> {
    return this.call('/api/jobs', 'POST', topics ? { action, video, topics } : { action, video });
  }

  /** 待ちの依頼を取り消す（処理中は ApiError 409） */
  cancelJob(id: string): Promise<JobItem> {
    return this.call(`/api/jobs/${part(id)}`, 'DELETE');
  }

  /** 出力一覧（ビューアが Firestore の videos から読むものと同じ VideoDoc。前の serve は 404） */
  viewerVideos(): Promise<VideoDoc[]> {
    return this.call('/api/viewer/videos', 'GET', undefined, 60_000);
  }

  /** 動画 1 本の VideoDoc（無ければ ApiError 404） */
  viewerVideo(name: string): Promise<VideoDoc> {
    return this.call(`/api/viewer/v/${part(name)}`, 'GET', undefined, 60_000);
  }

  /** 素材のフォルダの設定（BGM・効果音・画像など）と、画像のフォルダの中で使うフォルダ（前の serve は 404） */
  folderSettings(): Promise<FolderSettings> {
    return this.call('/api/settings/folders');
  }

  /** 出力フォルダ直下の学び（cut_learning.md・short_learning.md） */
  viewerLearning(): Promise<LearningDoc> {
    return this.call('/api/viewer/learning');
  }

  /** 音声などのバイナリを読む（読めなければ ApiError） */
  async bytes(path: string, timeoutMs = 120_000): Promise<ArrayBuffer> {
    try {
      return await this.bytesTransport(this.url(path), timeoutMs);
    } catch (e) {
      throw new ApiError(0, String(e instanceof Error ? e.message : e));
    }
  }

  peaks(path: string): Promise<Peaks> {
    return this.call(path, 'GET', undefined, 60_000);
  }
}

/** URL がこの PC（localhost・127.0.0.1）の serve ならポート番号、ほかの PC なら null（起動しない） */
export function localPort(base: string): number | null {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return null;
  }
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname)) return null;
  return u.port ? Number(u.port) : 80;
}
