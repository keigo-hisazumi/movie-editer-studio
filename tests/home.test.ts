import { beforeEach, expect, test } from 'vitest';
import { loadPlayerKind, loadScrubAudio, saveScrubAudio, saveSettings } from '../src/lib/settings';
import type { ServiceStatus } from '../src/lib/native';
import { Home, serviceLine, storageNotice, versionNotice, type HomeHost } from '../src/ui/home';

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

test('設定：つなぐだけのとき、使う欄だけを出す', () => {
  saveSettings({ serveUrl: 'http://mac-mini.local:8765', repo: '', connect: true });
  const home = new Home({ openPrepare: () => {} } as unknown as HomeHost);
  const el = <T extends HTMLElement>(q: string): T => home.el.querySelector<T>(q)!;
  const mode = el<HTMLSelectElement>('[name=mode]');
  const url = el<HTMLInputElement>('[name=url]');
  expect(mode.value).toBe('connect');
  expect([el('.repo-row').hidden, el('.key-row').hidden]).toEqual([true, false]); // 別の Mac：フォルダは要らず、合言葉が要る

  url.value = '127.0.0.1';
  url.dispatchEvent(new Event('input'));
  expect([el('.repo-row').hidden, el('.key-row').hidden]).toEqual([false, true]); // この Mac に常駐：合言葉はアプリが読む

  // この Mac で動かすように戻すと、別の Mac の URL は残さない
  url.value = 'http://mac-mini.local:8765';
  mode.value = 'child';
  mode.dispatchEvent(new Event('change'));
  expect(url.value).toBe('http://127.0.0.1:8765');
  expect([el('.repo-row').hidden, el('.key-row').hidden]).toEqual([false, true]);
});

const connected = (api: object): ServiceStatus => ({ mode: 'connected', message: '', api }) as ServiceStatus;

test('本体の様子の 1 行', () => {
  expect(serviceLine(connected({ host: 'mac-mini' }))).toBe('本体：mac-mini につながっています');
  expect(serviceLine(connected({}))).toBe('本体：つながっています');
  expect(serviceLine({ mode: 'disconnected', message: '', api: null })).toContain('つながりません');
  const wait = { host: 'mac-mini', storage: { ok: false, missing: ['RAID'], error: '' }, watch: { enabled: false, connected: false, reason: 'x', last_scan: null } };
  expect(serviceLine(connected(wait))).toContain('「RAID」');
  expect(serviceLine(connected(wait))).not.toContain('ビューア'); // 待っている間は、理由を 1 つだけ出す
  expect(storageNotice({})).toBeNull();
});

test('版が合わないときだけ知らせる', () => {
  expect(versionNotice(null)).toBeNull();
  expect(versionNotice({})).toBeNull(); // 前の serve
  expect(versionNotice({ schema: 2 })).toBeNull();
  expect(versionNotice({ schema: 1 })).toContain('本体（movie-editer）を更新');
  expect(versionNotice({ schema: 99 })).toContain('この studio を更新');
});

test('起動し直すボタン：つないだ本体は、合言葉で頼めるときだけ', () => {
  const home = new Home({ openPrepare: () => {} } as unknown as HomeHost);
  const btn = home.el.querySelector<HTMLButtonElement>('.restart')!;
  home.showService(connected({ outdated: true, restart: true }));
  expect(btn.hidden).toBe(false);
  home.showService(connected({ outdated: true, restart: false }));
  expect(btn.hidden).toBe(true);
  home.showService(connected({ outdated: false, restart: true }));
  expect(btn.hidden).toBe(true);
});
