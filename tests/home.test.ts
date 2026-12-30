import { beforeEach, expect, test } from 'vitest';
import { loadPlayerKind, loadScrubAudio, saveScrubAudio, saveSettings } from '../src/lib/settings';
import type { ServiceStatus } from '../src/lib/native';
import { Home, serviceLine, storageNotice, versionNotice, type HomeHost } from '../src/ui/home';

beforeEach(() => localStorage.clear());

test('設定：再生のやり方・つまみの音を選ぶとすぐ保存し、開くたびに読み直す', () => {
  const home = new Home({} as unknown as HomeHost);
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
  home.el.querySelector<HTMLButtonElement>('.toggle-conn')!.click();
  expect(scrub.checked).toBe(true);
});

test('設定：上の「設定」で専用の画面を開き、「一覧へ」・Esc で一覧に戻る', () => {
  const shown: boolean[] = [];
  const home = new Home({ panelShown: (p: string | null) => shown.push(p !== null) } as unknown as HomeHost);
  document.body.append(home.el);
  const conn = home.el.querySelector<HTMLElement>('.conn')!;
  const list = home.pages.body;
  expect([conn.hidden, list.hidden, home.panelOpen]).toEqual([true, false, false]); // 初めは一覧

  home.el.querySelector<HTMLButtonElement>('.toggle-conn')!.click();
  expect([conn.hidden, list.hidden, home.pages.crumb.hidden]).toEqual([false, true, true]); // 一覧・パンくずと入れ替わる
  home.el.querySelector<HTMLButtonElement>('.close-conn')!.click();
  expect([conn.hidden, list.hidden, home.pages.crumb.hidden]).toEqual([true, false, false]);

  home.openSettings();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(home.panelOpen).toBe(false);
  expect(shown).toEqual([true, false, true, false]);
  home.el.remove();
});

test('準備：上の「準備」で専用の画面を開き、設定と入れ替わる', () => {
  const shown: (string | null)[] = [];
  const home = new Home({ panelShown: (p: string | null) => shown.push(p) } as unknown as HomeHost);
  const prepare = home.prepare.el;
  const conn = home.el.querySelector<HTMLElement>('.conn')!;
  home.el.querySelector<HTMLButtonElement>('header .open-prepare')!.click();
  expect([prepare.hidden, conn.hidden, home.pages.body.hidden]).toEqual([false, true, true]);
  home.openSettings();
  expect([prepare.hidden, conn.hidden]).toEqual([true, false]);
  home.closePanels();
  expect([prepare.hidden, conn.hidden, home.pages.body.hidden]).toEqual([true, true, false]);
  expect(shown).toEqual(['prepare', 'settings', null]);
});

test('設定：本体の URL と合言葉だけ（movie-editer のフォルダ・動かし方は無い）', () => {
  saveSettings({ serveUrl: 'http://mac-mini.local:8765' });
  const home = new Home({} as unknown as HomeHost);
  expect(home.el.querySelector<HTMLInputElement>('[name=url]')!.value).toBe('http://mac-mini.local:8765');
  expect(home.el.querySelector<HTMLElement>('.key-row')!.hidden).toBe(false);
  expect(home.el.querySelector('[name=mode]')).toBeNull();
  expect(home.el.querySelector('[name=repo]')).toBeNull();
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
  const home = new Home({} as unknown as HomeHost);
  const btn = home.el.querySelector<HTMLButtonElement>('.restart')!;
  home.showService(connected({ outdated: true, restart: true }));
  expect(btn.hidden).toBe(false);
  home.showService(connected({ outdated: true, restart: false }));
  expect(btn.hidden).toBe(true);
  home.showService(connected({ outdated: false, restart: true }));
  expect(btn.hidden).toBe(true);
});
