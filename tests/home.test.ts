import { beforeEach, expect, test } from 'vitest';
import { loadPlayerKind, loadScrubAudio, saveScrubAudio } from '../src/lib/settings';
import { Home, type HomeHost } from '../src/ui/home';

beforeEach(() => localStorage.clear());

test('設定：再生のやり方・つまみの音を選ぶとすぐ保存し、開くたびに読み直す', () => {
  const home = new Home({ openPrepare: () => {} } as unknown as HomeHost);
  const player = home.el.querySelector<HTMLSelectElement>('[name=player]')!;
  const scrub = home.el.querySelector<HTMLInputElement>('[name=scrub]')!;
  expect(player.value).toBe('webcodecs');
  expect(scrub.checked).toBe(true);

  player.value = 'video';
  player.dispatchEvent(new Event('change'));
  expect(loadPlayerKind()).toBe('video');
  scrub.checked = false;
  scrub.dispatchEvent(new Event('change'));
  expect(loadScrubAudio()).toBe(false);

  // 微調整の画面（Shift+S）で変わったものは、設定を開いたときに出し直す
  saveScrubAudio(true);
  const conn = home.el.querySelector<HTMLDetailsElement>('.conn')!;
  conn.open = true;
  conn.dispatchEvent(new Event('toggle'));
  expect(scrub.checked).toBe(true);
});
