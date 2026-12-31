import { beforeEach, describe, expect, it } from 'vitest';
import { loadLastCut, parseStudioLink, saveLastCut } from '../src/lib/link';

describe('parseStudioLink', () => {
  it('ME Hub の作るリンクを読む', () => {
    const q = new URLSearchParams({ video: '20261017', topic: '3', serve: 'http://mac-mini.local:8765' });
    expect(parseStudioLink(`mestudio://open?${q}`)).toEqual({ video: '20261017', topic: 3, serve: 'http://mac-mini.local:8765' });
  });

  it('日本語の動画名と、ポートの無い本体の URL', () => {
    const q = new URLSearchParams({ video: '雑談 回', topic: '12', serve: 'mac-mini.local' });
    expect(parseStudioLink(`mestudio://open?${q}`)).toEqual({ video: '雑談 回', topic: 12, serve: 'http://mac-mini.local:8765' });
  });

  it('本体の URL が無ければ null のまま（いまの設定を使う）', () => {
    expect(parseStudioLink('mestudio://open?video=a&topic=1')).toEqual({ video: 'a', topic: 1, serve: null });
  });

  it('形が違うものは読まない', () => {
    expect(parseStudioLink('https://example.com/open?video=a&topic=1')).toBeNull();
    expect(parseStudioLink('mestudio://delete?video=a&topic=1')).toBeNull();
    expect(parseStudioLink('mestudio://open?video=&topic=1')).toBeNull();
    expect(parseStudioLink('mestudio://open?video=a&topic=0')).toBeNull();
    expect(parseStudioLink('mestudio://open?video=a&topic=1.5')).toBeNull();
    expect(parseStudioLink('mestudio://open?video=../x&topic=1')).toBeNull();
    expect(parseStudioLink('mestudio://open?video=a&topic=1&serve=file:///etc')).toBeNull();
    expect(parseStudioLink('mestudio://open?video=a&topic=1&serve=http://h:1/x')).toBeNull();
    expect(parseStudioLink('壊れた')).toBeNull();
  });
});

describe('最後に開いたカット', () => {
  beforeEach(() => localStorage.clear());

  it('覚えて読み直す', () => {
    expect(loadLastCut()).toBeNull();
    saveLastCut({ video: 'a', topic: 2, serve: 'http://127.0.0.1:8765' });
    expect(loadLastCut()).toEqual({ video: 'a', topic: 2, serve: 'http://127.0.0.1:8765' });
  });

  it('壊れていれば null', () => {
    localStorage.setItem('movie-editer-studio:last-cut', '{"video": "a", "topic": 0, "serve": "x"}');
    expect(loadLastCut()).toBeNull();
    localStorage.setItem('movie-editer-studio:last-cut', '{');
    expect(loadLastCut()).toBeNull();
  });
});
