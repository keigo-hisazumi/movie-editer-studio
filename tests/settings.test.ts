import { expect, test } from 'vitest';
import { loadPlayerKind, savePlayerKind } from '../src/lib/settings';

test('再生のやり方：既定は WebCodecs、標準を選んだら標準', () => {
  localStorage.removeItem('movie-editer-studio:player');
  expect(loadPlayerKind()).toBe('webcodecs');
  savePlayerKind('video');
  expect(loadPlayerKind()).toBe('video');
  savePlayerKind('webcodecs');
  expect(loadPlayerKind()).toBe('webcodecs');
});
