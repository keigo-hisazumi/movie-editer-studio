import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { frameAt, parseVideoTrack, readMoov, syncBefore, type ReadRange } from '../src/lib/mp4';

/** ファイルを Range で読む代わり（読んだ範囲も記録する） */
function reader(name: string): { read: ReadRange; reads: [number, number][]; size: number } {
  const buf = readFileSync(resolve(__dirname, 'data', name));
  const reads: [number, number][] = [];
  const read: ReadRange = async (start, len) => {
    reads.push([start, len]);
    const part = buf.subarray(start, Math.min(buf.length, start + len));
    return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) as ArrayBuffer;
  };
  return { read, reads, size: buf.length };
}

test('MP4：moov が最後にあっても、箱の頭だけを読んで moov を見つける', async () => {
  const r = reader('hevc-bframes.mp4');
  const moov = await readMoov(r.read);
  expect(String.fromCharCode(...moov.subarray(4, 8))).toBe('moov');
  // 読んだのは箱の頭（16 バイト）と moov だけ（mdat の中身は読まない）
  expect(r.reads.filter(([, len]) => len !== 16)).toHaveLength(1);
  expect(r.reads.reduce((a, [, len]) => a + Math.min(len, r.size), 0)).toBeLessThan(r.size);
});

test('MP4：HEVC（B フレームあり）のコマの位置・表示する時刻・キーフレーム・codec', async () => {
  const r = reader('hevc-bframes.mp4');
  const t = parseVideoTrack(await readMoov(r.read));
  expect(t.codec).toBe('hvc1.1.6.L30.90'); // ffprobe の level=30（レベル 1）
  expect([t.width, t.height]).toEqual([64, 128]);
  expect(t.pts.length).toBe(30);
  // ffprobe の packet の順（デコードの順）の表示する時刻
  expect(Array.from(t.pts.subarray(0, 6), (x) => Math.round(x * 30))).toEqual([0, 2, 1, 5, 4, 3]);
  expect(t.sync[0]).toBe(1);
  expect(t.sync[10]).toBe(1);
  expect(t.sync[1]).toBe(0);
  expect(t.duration).toBeCloseTo(1, 3);
  // 表示の順
  expect(Array.from(t.order.subarray(0, 6))).toEqual([0, 2, 1, 5, 4, 3]);
  // 0.1 秒（3 コマめ）に出ているのはデコードの順で 5 番め、その前のキーフレームは 0
  const k = frameAt(t, 0.1);
  expect(t.order[k]).toBe(5);
  expect(syncBefore(t, t.order[k])).toBe(0);
  expect(syncBefore(t, t.order[frameAt(t, 0.5)])).toBe(10);
  // サンプルの位置と大きさは mdat の中
  const total = Array.from(t.sizes).reduce((a, b) => a + b, 0);
  expect(total).toBeGreaterThan(0);
  expect(Math.max(...Array.from(t.offsets)) + t.sizes[29]).toBeLessThanOrEqual(r.size);
});

test('MP4：H.264 の codec の文字列', async () => {
  const t = parseVideoTrack(await readMoov(reader('h264-bframes.mp4').read));
  expect(t.codec).toMatch(/^avc1\.[0-9a-f]{6}$/);
  expect(t.pts.length).toBe(30);
});
