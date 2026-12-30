import { expect, test } from 'vitest';
import { loadPlayerKind, loadSettings, normalizeUrl, savePlayerKind, saveSettings } from '../src/lib/settings';

test('再生のやり方：既定は WebCodecs、標準を選んだら標準', () => {
  localStorage.removeItem('movie-editer-studio:player');
  expect(loadPlayerKind()).toBe('webcodecs');
  savePlayerKind('video');
  expect(loadPlayerKind()).toBe('video');
  savePlayerKind('webcodecs');
  expect(loadPlayerKind()).toBe('webcodecs');
});

test('serve の URL：http:// とポートは省ける', () => {
  expect(normalizeUrl('')).toBe('http://127.0.0.1:8765');
  expect(normalizeUrl(' mac-mini.local ')).toBe('http://mac-mini.local:8765');
  expect(normalizeUrl('192.168.1.5:9000/')).toBe('http://192.168.1.5:9000');
  expect(normalizeUrl('http://mac-mini.local:8765')).toBe('http://mac-mini.local:8765');
  expect(normalizeUrl('http://[::1]')).toBe('http://[::1]:8765');
});

test('前の版の設定（repo・connect）は読み飛ばし、URL だけを使う', () => {
  localStorage.setItem('movie-editer-studio:settings', JSON.stringify({ serveUrl: 'http://mac-mini.local:8765', repo: '/x', connect: true }));
  expect(loadSettings()).toEqual({ serveUrl: 'http://mac-mini.local:8765' });
  saveSettings({ serveUrl: 'http://127.0.0.1:8765' });
  expect(JSON.parse(localStorage.getItem('movie-editer-studio:settings')!)).toEqual({ serveUrl: 'http://127.0.0.1:8765' });
});
