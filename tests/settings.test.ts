import { expect, test } from 'vitest';
import { connectOnly, loadPlayerKind, loadSettings, normalizeUrl, savePlayerKind, saveSettings } from '../src/lib/settings';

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

test('つなぐだけ：選んだときと、ほかの Mac の URL のとき。前の設定はそのまま', () => {
  localStorage.setItem('movie-editer-studio:settings', JSON.stringify({ serveUrl: 'http://127.0.0.1:8765', repo: '/x' }));
  expect(loadSettings()).toEqual({ serveUrl: 'http://127.0.0.1:8765', repo: '/x', connect: false });
  expect(connectOnly(loadSettings())).toBe(false);
  saveSettings({ ...loadSettings(), connect: true });
  expect(connectOnly(loadSettings())).toBe(true);
  expect(connectOnly({ serveUrl: 'http://mac-mini.local:8765', connect: false })).toBe(true);
});
