/**
 * MP4（ISO BMFF）の映像のトラックの読み取り（WebCodecs で自分でデコードするため）。
 *
 * - 元動画は moov がファイルの最後にあるので、先頭から箱の頭（大きさと種類）だけを Range で読んで moov を探し、moov だけを読む
 * - 映像のトラックの、サンプル（コマ）ごとのファイルの中の位置・大きさ・表示する時刻・キーフレームか、と
 *   VideoDecoder の設定（codec の文字列・hvcC / avcC）を返す
 * - 表示する時刻は編集リスト（elst）の最初の区間の media_time を引く（<video> と同じ時刻にそろえる）
 */

/** ファイルの start バイトめから len バイトを読む（ファイルの終わりを越えた分は返らない） */
export type ReadRange = (start: number, len: number) => Promise<ArrayBuffer>;

export interface VideoTrack {
  /** VideoDecoder の codec（hvc1.1.6.L153.B0 など） */
  codec: string;
  /** hvcC / avcC の中身 */
  description: Uint8Array;
  width: number;
  height: number;
  /** デコードの順の、サンプルごとの値 */
  offsets: Float64Array;
  sizes: Uint32Array;
  /** 表示する時刻（秒） */
  pts: Float64Array;
  /** 表示の長さ（秒） */
  durs: Float64Array;
  sync: Uint8Array;
  /** 表示の順に並べたサンプルの番号（デコードの順の番号） */
  order: Uint32Array;
  /** 長さ（秒） */
  duration: number;
}

const text = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** moov を探して読む（見つからなければ例外） */
export async function readMoov(read: ReadRange): Promise<Uint8Array> {
  let at = 0;
  for (let n = 0; n < 64; n++) {
    const head = new Uint8Array(await read(at, 16));
    if (head.length < 8) break;
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = dv.getUint32(0);
    const type = text(head, 4);
    if (size === 1) {
      if (head.length < 16) break;
      size = dv.getUint32(8) * 2 ** 32 + dv.getUint32(12);
    } else if (size === 0) {
      if (type !== 'moov') break; // ファイルの終わりまでの箱（moov でなければ、その後ろには何も無い）
      size = Number.MAX_SAFE_INTEGER;
    }
    if (size < 8) break;
    if (type === 'moov') {
      const body = new Uint8Array(await read(at, Math.min(size, 256 * 1024 * 1024)));
      if (body.length < 8) break;
      return body;
    }
    at += size;
  }
  throw new Error('MP4 の moov が見つかりません');
}

interface Box {
  type: string;
  /** 中身の始まり（箱の頭の後）と終わり */
  start: number;
  end: number;
}

function* boxes(b: Uint8Array, start: number, end: number): Generator<Box> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = start;
  while (at + 8 <= end) {
    let size = dv.getUint32(at);
    const type = text(b, at + 4);
    let head = 8;
    if (size === 1) {
      size = dv.getUint32(at + 8) * 2 ** 32 + dv.getUint32(at + 12);
      head = 16;
    } else if (size === 0) size = end - at;
    if (size < head || at + size > end) return;
    yield { type, start: at + head, end: at + size };
    at += size;
  }
}

const child = (b: Uint8Array, box: Box, type: string): Box | null => {
  for (const c of boxes(b, box.start, box.end)) if (c.type === type) return c;
  return null;
};

const path = (b: Uint8Array, box: Box, ...types: string[]): Box | null => {
  let cur: Box | null = box;
  for (const t of types) {
    if (!cur) return null;
    cur = child(b, cur, t);
  }
  return cur;
};

const hex = (n: number): string => n.toString(16).toUpperCase();

/** hvcC から codec の文字列（ISO/IEC 14496-15 の付録 E） */
export function hevcCodec(entry: string, c: Uint8Array): string {
  const space = ['', 'A', 'B', 'C'][c[1] >> 6];
  const tier = (c[1] >> 5) & 1 ? 'H' : 'L';
  const profile = c[1] & 0x1f;
  let compat = ((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> 0;
  let rev = 0;
  for (let i = 0; i < 32; i++) {
    rev = ((rev << 1) | (compat & 1)) >>> 0;
    compat >>>= 1;
  }
  const level = c[12];
  const cons = Array.from(c.subarray(6, 12));
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  const parts = [entry, `${space}${profile}`, hex(rev), `${tier}${level}`, ...cons.map(hex)];
  return parts.join('.');
}

/** avcC から codec の文字列 */
export function avcCodec(entry: string, c: Uint8Array): string {
  return `${entry}.${[c[1], c[2], c[3]].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

/** moov から映像のトラックを読む */
export function parseVideoTrack(moov: Uint8Array): VideoTrack {
  const b = moov;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const root: Box = { type: 'moov', start: 8, end: b.length };
  for (const trak of boxes(b, root.start, root.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(b, trak, 'mdia');
    const hdlr = mdia && child(b, mdia, 'hdlr');
    if (!mdia || !hdlr || text(b, hdlr.start + 8) !== 'vide') continue;
    const mdhd = child(b, mdia, 'mdhd')!;
    const timescale = b[mdhd.start] === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);
    const stbl = path(b, mdia, 'minf', 'stbl');
    if (!stbl) break;
    // サンプルの種類と、デコーダーの設定
    const stsd = child(b, stbl, 'stsd')!;
    const entry = boxes(b, stsd.start + 8, stsd.end).next().value as Box;
    const etype = text(b, entry.start - 4);
    const width = dv.getUint16(entry.start + 24);
    const height = dv.getUint16(entry.start + 26);
    let codec = '';
    let description = new Uint8Array();
    for (const c of boxes(b, entry.start + 78, entry.end)) {
      if (c.type === 'hvcC') {
        description = b.slice(c.start, c.end);
        codec = hevcCodec(etype, description);
      } else if (c.type === 'avcC') {
        description = b.slice(c.start, c.end);
        codec = avcCodec(etype, description);
      }
    }
    if (!codec) throw new Error(`この形式の映像には対応していません（${etype}）`);

    // サンプルの大きさ
    const stsz = child(b, stbl, 'stsz')!;
    const fixed = dv.getUint32(stsz.start + 4);
    const count = dv.getUint32(stsz.start + 8);
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);

    // ファイルの中の位置（チャンクの位置と、チャンクごとのサンプルの数から）
    const stco = child(b, stbl, 'stco');
    const co64 = child(b, stbl, 'co64');
    const chunkBox = (stco ?? co64)!;
    const nChunks = dv.getUint32(chunkBox.start + 4);
    const chunk = (i: number): number =>
      stco ? dv.getUint32(stco.start + 8 + i * 4) : dv.getUint32(co64!.start + 8 + i * 8) * 2 ** 32 + dv.getUint32(co64!.start + 12 + i * 8);
    const stsc = child(b, stbl, 'stsc')!;
    const nStsc = dv.getUint32(stsc.start + 4);
    const offsets = new Float64Array(count);
    let s = 0;
    for (let e = 0; e < nStsc; e++) {
      const first = dv.getUint32(stsc.start + 8 + e * 12) - 1;
      const per = dv.getUint32(stsc.start + 12 + e * 12);
      const last = e + 1 < nStsc ? dv.getUint32(stsc.start + 8 + (e + 1) * 12) - 1 : nChunks;
      for (let c = first; c < last && s < count; c++) {
        let at = chunk(c);
        for (let k = 0; k < per && s < count; k++) {
          offsets[s] = at;
          at += sizes[s];
          s++;
        }
      }
    }

    // 時刻：デコードの時刻（stts）＋ 表示のずれ（ctts）− 編集リストの頭
    const stts = child(b, stbl, 'stts')!;
    const dts = new Float64Array(count);
    const durs = new Float64Array(count);
    let t = 0;
    s = 0;
    for (let e = 0, n = dv.getUint32(stts.start + 4); e < n; e++) {
      const cnt = dv.getUint32(stts.start + 8 + e * 8);
      const d = dv.getUint32(stts.start + 12 + e * 8);
      for (let k = 0; k < cnt && s < count; k++, s++) {
        dts[s] = t;
        durs[s] = d / timescale;
        t += d;
      }
    }
    const ctts = child(b, stbl, 'ctts');
    const comp = new Float64Array(count);
    if (ctts) {
      const signed = b[ctts.start] === 1;
      s = 0;
      for (let e = 0, n = dv.getUint32(ctts.start + 4); e < n; e++) {
        const cnt = dv.getUint32(ctts.start + 8 + e * 8);
        const off = signed ? dv.getInt32(ctts.start + 12 + e * 8) : dv.getUint32(ctts.start + 12 + e * 8);
        for (let k = 0; k < cnt && s < count; k++, s++) comp[s] = off;
      }
    }
    let shift = 0;
    const elst = path(b, trak, 'edts', 'elst');
    if (elst) {
      const v1 = b[elst.start] === 1;
      const n = dv.getUint32(elst.start + 4);
      for (let e = 0; e < n; e++) {
        const at = elst.start + 8 + e * (v1 ? 20 : 12);
        const mt = v1 ? dv.getInt32(at + 8) * 2 ** 32 + dv.getUint32(at + 12) : dv.getInt32(at + 4);
        if (mt >= 0) {
          shift = mt; // 最初の空でない区間の頭（空の区間 media_time = -1 は飛ばす）
          break;
        }
      }
    }
    const pts = new Float64Array(count);
    for (let i = 0; i < count; i++) pts[i] = (dts[i] + comp[i] - shift) / timescale;

    const sync = new Uint8Array(count);
    const stss = child(b, stbl, 'stss');
    if (stss) {
      for (let e = 0, n = dv.getUint32(stss.start + 4); e < n; e++) {
        const i = dv.getUint32(stss.start + 8 + e * 4) - 1;
        if (i < count) sync[i] = 1;
      }
    } else sync.fill(1);

    const order = Uint32Array.from({ length: count }, (_, i) => i).sort((x, y) => pts[x] - pts[y]);
    const lastIdx = order[count - 1];
    const duration = count ? pts[lastIdx] + durs[lastIdx] : 0;
    return { codec, description, width, height, offsets, sizes, pts, durs, sync, order, duration };
  }
  throw new Error('映像のトラックがありません');
}

/** 表示の順で、時刻 t（秒）に出ているサンプルの、表示の順の番号（t が頭より前なら 0） */
export function frameAt(track: VideoTrack, t: number): number {
  const { order, pts } = track;
  let lo = 0;
  let hi = order.length - 1;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pts[order[mid]] <= t + 1e-6) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** デコードの順の番号 i の直前（i を含む）のキーフレーム */
export function syncBefore(track: VideoTrack, i: number): number {
  for (let k = i; k >= 0; k--) if (track.sync[k]) return k;
  return 0;
}
