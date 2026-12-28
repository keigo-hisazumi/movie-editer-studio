import { afterEach, expect, test, vi } from 'vitest';
import { Editor, type KeyPress } from '../src/editor/editor';
import { FakeDialogs, FakePlayer, FakeServe, TOPIC } from './fake';

let open: Editor[] = [];
afterEach(() => {
  open.forEach((e) => e.destroy());
  open = [];
});

function make(fake = new FakeServe(), opts: { premiereWaitMs?: number; jobPollMs?: number } = {}) {
  const dialogs = new FakeDialogs();
  const player = new FakePlayer();
  const e = new Editor(fake.api(), '20261017', 2, structuredClone(TOPIC), { fps: 30, peaks: new Array(900).fill(100) }, { player, dialogs, premierePollMs: 1, premiereWaitMs: opts.premiereWaitMs ?? 50, jobPollMs: opts.jobPollMs ?? 1 });
  document.body.append(e.el);
  e.timeline.resize(1100, 240);
  open.push(e);
  return { e, fake, dialogs, player };
}

const press = (e: Editor, key: string, mods: Omit<KeyPress, 'key'> = {}) => e.key({ key, ...mods });

test('B：いまの位置で区間と字幕を分ける。⌘Z で戻す', () => {
  const { e } = make();
  e.seek(315);
  expect(press(e, 'b')).toBe(true);
  expect(e.keeps).toEqual([
    { start: 300, end: 315 },
    { start: 315, end: 360 },
    { start: 600, end: 630 },
  ]);
  expect(e.captions.slice(0, 2).map((c) => [c.start, c.end])).toEqual([
    [300, 315],
    [315, 330],
  ]);
  expect(e.dirty).toBe(true);
  expect(e.el.querySelector('.rev')!.textContent).toContain('未保存');
  press(e, 'z', { metaKey: true });
  expect(e.keeps).toEqual(TOPIC.edit.keeps);
  expect(e.captions.length).toBe(2);
  expect(e.dirty).toBe(false);
  e.seek(300);
  press(e, 'b'); // 区間の頭では分けない（字幕も頭）
  expect(e.keeps).toEqual(TOPIC.edit.keeps);
});

test('Return で頭へ、Shift+Z で全体', () => {
  const { e } = make();
  e.seek(610);
  press(e, 'Enter');
  expect(e.src).toBe(300);
  e.setMode('source');
  e.timeline.setPpf(6);
  press(e, 'Z', { shiftKey: true });
  expect(e.timeline.fit).toBe(true);
  press(e, 'Enter');
  expect(e.src).toBe(150); // 元動画の表示ではトピックの区間の頭（5 秒）
});

test('フレーム送りと区間の端', () => {
  const { e, player } = make();
  expect(e.src).toBe(300);
  press(e, 'ArrowLeft');
  expect(e.src).toBe(300); // ショートの頭より前には行かない
  press(e, 'ArrowRight', { shiftKey: true });
  expect(e.src).toBe(310);
  expect(player.time).toBeCloseTo(310.5 / 30); // フレームの真ん中に合わせる
  press(e, '['); // いまの位置を区間の頭に
  expect(e.keeps[0]).toEqual({ start: 310, end: 360 });
  e.seek(355);
  press(e, 'ArrowRight', { shiftKey: true }); // ショートでは次の区間へ飛ぶ
  expect(e.src).toBe(605);
  press(e, 'Tab');
  expect(e.mode).toBe('source');
});

test('字幕：分ける・足す・消す・文字を直す', () => {
  const { e } = make();
  expect(e.el.querySelectorAll('tbody tr').length).toBe(2);
  e.clickCap(0);
  e.seek(310);
  e.caret = [0, 2];
  press(e, '/'); // カーソルの位置で分ける
  expect(e.captions.slice(0, 2).map((c) => c.text)).toEqual(['えっ', '待って']);
  expect(e.captions[1].start).toBe(310);
  e.cap = -1;
  e.seek(340);
  press(e, 'n'); // 字幕の無い所に足す（そのまま文字を直し始める）
  expect([e.captions[2].start, e.captions[2].end]).toEqual([340, 370]);
  expect(e.editingText()).toBe(true);
  e.finishEdit(true);
  press(e, 'Delete'); // 選んだ字幕（足した字幕）を消す
  expect(e.captions.length).toBe(3);
  e.startEdit(1);
  const input = e.el.querySelectorAll('tbody tr')[1].querySelector<HTMLInputElement>('.cap-input')!;
  input.value = '待ってよ';
  input.dispatchEvent(new Event('input'));
  expect(e.captions[1].text).toBe('待ってよ');
  expect(e.el.querySelectorAll('tbody tr')[1].querySelector('.count')!.textContent).toBe('4');
  expect(e.subText).toBe(''); // 340 には字幕が無い
  e.finishEdit(true);
  e.seek(315);
  expect(e.subText).toBe('待ってよ');
});

test('文字を直している間に Esc：直す前に戻す', () => {
  const { e } = make();
  e.startEdit(0);
  const input = e.el.querySelector<HTMLInputElement>('.cap-input')!;
  input.value = 'ちがう';
  input.dispatchEvent(new Event('input'));
  expect(e.dirty).toBe(true);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(e.captions[0].text).toBe('えっ待って');
  expect(e.dirty).toBe(false);
  expect(e.undo.length).toBe(0);
});

test('保存：字幕だけなら captions、カットも直したら cut', async () => {
  const { e, fake } = make();
  e.setCapText(0, 'えっ待ってよ');
  expect(await e.save('字幕だけ')).toBe(true);
  const body = fake.saved[0];
  expect(body.base_revision).toBe(1);
  expect(body.doc).toMatchObject({ by: 'human', step: 'captions', note: '字幕だけ' });
  expect(body.doc.captions[0].text).toBe('えっ待ってよ');
  expect(e.base).toBe(2);
  expect(e.dirty).toBe(false);
  e.deleteClip('keep', 1);
  expect(await e.save()).toBe(true);
  expect(fake.saved[1].doc.step).toBe('cut');
  expect('note' in fake.saved[1].doc).toBe(false);
});

test('形が違えば保存しない（schema で止める）', async () => {
  const { e, fake, dialogs } = make();
  (e.doc as unknown as Record<string, unknown>).fps = '30';
  e.dirty = true;
  expect(await e.save('')).toBe(false);
  expect(fake.saved.length).toBe(0);
  expect(dialogs.shown[0][2]).toContain('fps');
});

test('保存ボタンで、メモを聞かずに保存する', async () => {
  const { e, fake } = make();
  e.deleteClip('keep', 1);
  e.el.querySelector<HTMLButtonElement>('button.primary')!.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(fake.saved.length).toBe(1);
  expect('note' in fake.saved[0].doc).toBe(false);
});

test('ほかで保存されていたら知らせる（409）', async () => {
  const { e, fake, dialogs } = make();
  fake.revision = 5;
  e.deleteClip('keep', 1);
  expect(await e.save()).toBe(false);
  expect(dialogs.shown[0][2]).toContain('ほかで保存された版があります');
});

test('Space は再生・停止、T で拡大・R で縮小', () => {
  const { e } = make();
  let toggled = 0;
  e.toggle = () => {
    toggled += 1;
  };
  press(e, ' ');
  press(e, '　'); // 日本語入力の全角の空白
  expect(toggled).toBe(2);
  e.setMode('source'); // 拡大・縮小できる長さにする
  e.timeline.setPpf(4);
  const p = e.timeline.ppf;
  press(e, 't');
  expect(e.timeline.ppf).toBeGreaterThan(p);
  press(e, 'r');
  press(e, 'r');
  expect(e.timeline.ppf).toBeLessThan(p);
});

test('文字の入力中はキーを編集画面に回さない', () => {
  const { e } = make();
  e.startEdit(0);
  const input = e.el.querySelector<HTMLInputElement>('.cap-input')!;
  const ev = new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true });
  input.dispatchEvent(ev);
  expect(e.keeps.length).toBe(2);
  expect(ev.defaultPrevented).toBe(false);
});

test('タイムラインのクリップの端をドラッグして、区間・字幕の長さを変える（離すまで直さない）', () => {
  const { e } = make();
  const tv = e.timeline;
  tv.setPpf(8);
  tv.left = 40;
  tv.syncBar();
  const rows = tv.rows();
  const drag = (y: number, x0: number, x1: number) => {
    tv.press(x0, y);
    tv.move(x1);
    tv.release(x1);
  };
  // 映像の 1 つめのクリップ（元動画 300〜360、ショート 0〜60）の終わりを 10 フレーム右へ
  let y = rows.video.y + rows.video.h / 2;
  // 隣り合う境目：左側なら左のクリップの終わり、右側なら右のクリップの頭
  expect(tv.edgeAt(tv.x(60) - 2, y)).toEqual(['keep', 0, 'end']);
  expect(tv.edgeAt(tv.x(60) + 2, y)).toEqual(['keep', 1, 'start']);
  tv.press(tv.x(60) - 2, y);
  tv.move(tv.x(60) - 2 + 10 * tv.ppf);
  expect(e.keeps[0]).toEqual({ start: 300, end: 360 }); // ドラッグ中はまだ直さない
  tv.release(tv.x(60) - 2 + 10 * tv.ppf);
  expect(e.keeps[0]).toEqual({ start: 300, end: 370 });
  expect(e.dirty).toBe(true);
  // 字幕の 1 つめ（300〜330）の終わりを 5 フレーム左へ
  y = rows.cap.y + rows.cap.h / 2;
  expect(tv.edgeAt(tv.x(30) - 2, y)).toEqual(['cap', 0, 'end']);
  drag(y, tv.x(30) - 2, tv.x(30) - 2 - 5 * tv.ppf);
  expect(e.captions[0].end).toBe(325);
  e.doUndo();
  expect(e.captions[0].end).toBe(330);
  expect(e.keeps[0].end).toBe(370);
});

test('クリップをダブルクリックで選び、Delete で消す（映像・音声は残す区間、字幕は字幕）', () => {
  const { e } = make();
  const tv = e.timeline;
  const rows = tv.rows();
  // 2 つめの区間（元動画 600〜630、ショート 60〜90）をダブルクリック
  tv.doubleClick([tv.x(75), rows.audio.y + rows.audio.h / 2]);
  expect(tv.selection()).toEqual({ keeps: [1], caps: [] });
  press(e, 'Delete');
  expect(e.keeps).toEqual([{ start: 300, end: 360 }]);
  expect(tv.hasSelection()).toBe(false);
  e.cap = -1;
  press(e, 'Delete'); // 何も選んでいなければ何も消さない
  expect([e.keeps.length, e.captions.length]).toEqual([1, 2]);
  tv.selectClip(['keep', 0]);
  press(e, 'Delete'); // 最後の 1 つの区間は消さない
  expect(e.keeps.length).toBe(1);
  // 字幕をダブルクリック → 右上の一覧でその字幕の文字を直し始める
  tv.doubleClick([tv.x(10), rows.cap.y + rows.cap.h / 2]);
  expect(e.cap).toBe(0);
  expect(e.editingRow).toBe(0);
});

test('ドラッグで囲んだ区間と字幕を Delete でまとめて消す（取り消し 1 回で戻る）', () => {
  const { e } = make();
  const tv = e.timeline;
  const rows = tv.rows();
  // ショートの 65〜80 を、字幕の行から音声の行まで囲む：区間 1 と字幕 1
  tv.press(tv.x(65), rows.cap.y + 5);
  tv.release(tv.x(80), rows.audio.y + 10);
  expect(tv.selection()).toEqual({ keeps: [1], caps: [1] });
  press(e, 'Delete');
  expect(e.keeps).toEqual([{ start: 300, end: 360 }]);
  expect(e.captions.map((c) => c.text)).toEqual(['えっ待って']);
  expect(tv.hasSelection()).toBe(false);
  e.doUndo();
  expect(e.keeps.length).toBe(2);
  expect(e.captions.length).toBe(2);
  // 区間を全部選んだら消さない（字幕も消さない）
  tv.press(tv.x(1), rows.video.y + 5);
  tv.release(tv.x(89), rows.cap.y + 5);
  expect(tv.selection()).toEqual({ keeps: [0, 1], caps: [0, 1] });
  press(e, 'Delete');
  expect([e.keeps.length, e.captions.length]).toEqual([2, 2]);
  expect(e.message).toContain('全部は消せません');
});

test('一覧の字幕はいつも入力欄。クリック 1 回で選んで直し始め、ほかの行へ移れる', () => {
  const { e } = make();
  const rows = () => e.el.querySelectorAll('tbody tr');
  expect(rows()[0].querySelector<HTMLInputElement>('.cap-input')!.value).toBe('えっ待って');
  // 入力欄の外（文字数）をクリック：選ぶだけ
  rows()[1].querySelector('.count')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  expect(e.cap).toBe(1);
  expect(e.editingText()).toBe(false);
  // 入力欄をクリック：選んで直し始める
  const input = rows()[1].querySelector<HTMLInputElement>('.cap-input')!;
  input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  input.focus();
  expect(e.cap).toBe(1);
  expect(e.editingRow).toBe(1);
  input.value = '待ってよ';
  input.dispatchEvent(new Event('input'));
  // 別の行の入力欄をクリック：前の行を確定し、その行を直し始める（一覧は作り直さない）
  const other = rows()[0].querySelector<HTMLInputElement>('.cap-input')!;
  other.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  other.focus();
  expect(e.captions[1].text).toBe('待ってよ');
  expect(e.editingRow).toBe(0);
  expect(other.isConnected).toBe(true);
  expect(document.activeElement).toBe(other);
});

test('選んである字幕の入力欄をクリックしても、位置は字幕の頭へ動かさない', () => {
  const { e } = make();
  e.clickCap(1);
  const start = e.captions[1].start;
  e.seek(start + 5);
  const input = e.el.querySelectorAll('tbody tr')[1].querySelector<HTMLInputElement>('.cap-input')!;
  input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  input.focus();
  expect(e.editingRow).toBe(1);
  expect(e.src).toBe(start + 5);
  // 選んでいない字幕なら、その字幕の頭へ
  const other = e.el.querySelectorAll('tbody tr')[0].querySelector<HTMLInputElement>('.cap-input')!;
  other.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  expect(e.src).toBe(e.captions[0].start);
});

test('「ショートを作る」：前の serve（ショートの API が無い）では、movie-editer を新しくするよう知らせる', async () => {
  const fake = new FakeServe();
  const orig = fake.transport;
  fake.transport = async (url, method, body, t) =>
    url.endsWith('/short') ? { status: 404, body: JSON.stringify({ error: '見つかりません' }) } : orig(url, method, body, t);
  const { e, dialogs } = make(fake);
  expect(await e.makeShort()).toBe(false);
  expect(dialogs.shown.at(-1)!.slice(0, 2)).toEqual(['warn', 'ショートを作れませんでした']);
  expect(dialogs.shown.at(-1)![2]).toContain('movie-editer を新しく');
});

test('「ショートを作る」：保存してからショートを作り、パネルがプロジェクトを作り終えるまで待って知らせる', async () => {
  const fake = new FakeServe();
  fake.premiere = ['queued', 'running', 'done'];
  fake.premiereMessage = 'プロジェクトを作りました: 20261017_topic_02_short_r0002.prproj';
  const { e, dialogs } = make(fake);
  e.deleteClip('keep', 1);
  expect(await e.makeShort()).toBe(true);
  expect(fake.saved.length).toBe(1);
  expect(fake.shorts).toEqual([2]);
  const [kind, title, msg] = dialogs.shown.at(-1)!;
  expect([kind, title]).toEqual(['info', 'Premiere のプロジェクトを作りました']);
  expect(msg).toContain('41.3 秒');
  expect(msg).toContain('short_r0002.prproj');
  const btn = [...e.el.querySelectorAll('button')].find((b) => b.title.includes('overlay.prproj'))!;
  expect(btn.disabled).toBe(false);
  expect(btn.textContent).toBe('ショートを作り直す'); // 作ったので、次からは作り直す
  expect(dialogs.shown.some(([k]) => k === 'confirm')).toBe(false); // 初めて作るときは確かめない
});

test('作成済みなら「ショートを開く」と赤い「ショートを作り直す」を出し、作り直す前に確かめる', async () => {
  const fake = new FakeServe();
  fake.premiere = ['done'];
  const dialogs = new FakeDialogs();
  const opened: string[] = [];
  const project = '/out/20261017/topic_02/20261017_topic_02_short_r0001.prproj';
  const topic = { ...structuredClone(TOPIC), short: { revision: 1, project } };
  const e = new Editor(fake.api(), '20261017', 2, topic, { fps: 30, peaks: new Array(900).fill(100) }, {
    player: new FakePlayer(), dialogs, premierePollMs: 1, premiereWaitMs: 50, openFile: async (p) => void opened.push(p),
  });
  const buttons = [...e.el.querySelectorAll('button')];
  const remake = buttons.find((b) => b.title.includes('overlay.prproj'))!;
  const open = buttons.find((b) => b.textContent === 'ショートを開く')!;
  expect(remake.textContent).toBe('ショートを作り直す');
  expect(remake.classList.contains('danger')).toBe(true);
  expect(open.hidden).toBe(false);
  expect(open.disabled).toBe(false);
  open.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(opened).toEqual([project]);
  dialogs.ok = false;
  expect(await e.makeShort()).toBe(false);
  expect(fake.shorts).toEqual([]);
  expect(dialogs.shown.at(-1)![0]).toBe('confirm');
  expect(dialogs.shown.at(-1)![2]).toContain('20261017_topic_02_short_r0001.prproj');
  dialogs.ok = true;
  expect(await e.makeShort()).toBe(true);
  expect(fake.shorts).toEqual([1]);
  expect(remake.textContent).toBe('ショートを作り直す');
  e.destroy();
});

test('まだ作っていなければ「ショートを作る」だけを出し、開けなかったら知らせる', async () => {
  const { e, dialogs } = make();
  const buttons = [...e.el.querySelectorAll('button')];
  const make1 = buttons.find((b) => b.title.includes('overlay.prproj'))!;
  expect(make1.textContent).toBe('ショートを作る');
  expect(make1.classList.contains('danger')).toBe(false);
  expect(buttons.find((b) => b.textContent === 'ショートを開く')!.hidden).toBe(true);
  e.data.short = { revision: 1, project: '/x/a_short_r0001.prproj' };
  // 既定は OS で開く（テストでは Tauri が無いので失敗する）→ 知らせる
  expect(await e.openShort()).toBe(false);
  expect(dialogs.shown.at(-1)!.slice(0, 2)).toEqual(['warn', 'ショートを開けませんでした']);
});

test('「ショートを作る」：効果音・画像を決める間は serve の依頼になり、終わるのを待ってから Premiere を待つ', async () => {
  const fake = new FakeServe();
  fake.shortJob = ['running', 'done'];
  fake.premiere = ['done'];
  fake.premiereMessage = 'プロジェクトを作りました';
  const { e, dialogs } = make(fake, { jobPollMs: 1 });
  expect(await e.makeShort()).toBe(true);
  const [kind, title, msg] = dialogs.shown.at(-1)!;
  expect([kind, title]).toEqual(['info', 'Premiere のプロジェクトを作りました']);
  expect(msg).toContain('Claude Code が決めました');

  const bad = new FakeServe();
  bad.shortJob = ['error'];
  const r = make(bad, { jobPollMs: 1 });
  expect(await r.e.makeShort()).toBe(false);
  expect(r.dialogs.shown.at(-1)!.slice(0, 3)).toEqual(['warn', 'ショートを作れませんでした', 'Claude Code が失敗しました']);
});

test('「ショートを作る」：作れなかった・Premiere が開いていないときも知らせる', async () => {
  const fake = new FakeServe();
  fake.premiere = ['running', 'error'];
  fake.premiereMessage = 'XML を読み込めませんでした';
  let { e, dialogs } = make(fake);
  await e.makeShort();
  expect(dialogs.shown.at(-1)!.slice(0, 2)).toEqual(['warn', 'Premiere のプロジェクトを作れませんでした']);
  expect(dialogs.shown.at(-1)![2]).toContain('XML を読み込めませんでした');

  const idle = new FakeServe();
  idle.premiere = ['queued'];
  ({ e, dialogs } = make(idle, { premiereWaitMs: 5 }));
  await e.makeShort();
  expect(dialogs.shown.at(-1)!.slice(0, 2)).toEqual(['info', 'ショートの XML と字幕を作りました']);
  expect(dialogs.shown.at(-1)![2]).toContain('20261017_topic_02_short_r0001.prproj');
});

test('再生中・フレーム送り・タイムラインのクリックで、字幕の一覧の選択がいまの位置の字幕に付いていく', () => {
  const { e } = make();
  e.cap = -1;
  e.render();
  e.seekClick(605); // タイムラインのクリック
  expect(e.cap).toBe(1);
  expect(e.el.querySelectorAll('tbody tr')[1].classList.contains('sel')).toBe(true);
  press(e, 'Enter'); // 頭へ（字幕 0 の所）
  press(e, 'ArrowRight');
  expect(e.cap).toBe(0);
  // 再生中は位置が届くたびに付いていく
  e.playing = true;
  e.seek(610, true);
  expect(e.cap).toBe(1);
  // 字幕の無い所では前に選んだ字幕のまま
  e.setMode('source');
  e.seek(450, true);
  expect(e.cap).toBe(1);
  e.playing = false;
  // 位置を動かすだけ（seek）では付いていかない（一覧の行をクリックして選んだ字幕を保つ）
  e.clickCap(0);
  e.seek(610);
  expect(e.cap).toBe(0);
});

test('字幕の文字を入力している間は、選択を動かさない', () => {
  const { e } = make();
  e.editCaption(0);
  expect(e.editingText()).toBe(true);
  e.playing = true;
  e.seek(610, true);
  expect(e.cap).toBe(0);
  e.playing = false;
});

test('ショートの再生：いまの位置からの並び（区間の順。隣り合う区間はまとめる）を Player に渡し、最後で止まる', () => {
  const { e, player } = make();
  e.data.media.video = '/media/20261017/video';
  e.doc.keeps = [
    { start: 300, end: 360 },
    { start: 360, end: 400 },
    { start: 600, end: 630 },
  ];
  e.seek(330);
  e.play();
  expect(player.playing).toBe(true);
  const plan = player.plans.at(-1)!;
  expect(plan.map((g) => [g.s * 30, g.e * 30].map(Math.round))).toEqual([
    [330, 400],
    [600, 630],
  ]);
  e.tick(370.2 / 30);
  expect(e.src).toBe(370);
  expect(e.playKeep).toBe(1);
  e.tick(605 / 30);
  expect([e.src, e.playKeep]).toEqual([605, 2]);
  // 再生中に区間を直したら、いまの位置から並びを作り直す
  e.change([{ start: 600, end: 700 }]);
  expect(player.plans.at(-1)!.map((g) => [g.s * 30, g.e * 30].map(Math.round))).toEqual([[605, 700]]);
  player.onEnded?.();
  expect(e.playing).toBe(false);
  expect(e.src).toBe(699);
});

test('元動画の表示の再生は、いまの位置からトピックの範囲の終わりまで。終わりにいれば範囲の頭から', () => {
  const { e, player } = make();
  e.data.media.video = '/media/20261017/video';
  e.setMode('source');
  e.seek(450);
  e.play();
  expect(player.plans.at(-1)).toEqual([{ s: 15, e: 25 }]);
  player.onEnded?.();
  expect(e.playing).toBe(false);
  e.seek(750);
  e.play();
  expect(player.plans.at(-1)).toEqual([{ s: 5, e: 25 }]);
});

test('区間の音声（serve の /audio）を読んで Player に渡す', async () => {
  const fake = new FakeServe();
  const player = new FakePlayer();
  const data = structuredClone(TOPIC);
  data.media.video = '/media/20261017/video';
  data.media.audio = '/api/v/20261017/t/2/audio';
  open.push(new Editor(fake.api(), '20261017', 2, data, null, { player, dialogs: new FakeDialogs() }));
  await vi.waitFor(() => expect(player.audio).not.toBeNull());
  expect(player.audio![1]).toBe(5);
  expect(fake.bytesUrls).toEqual(['http://127.0.0.1:8765/api/v/20261017/t/2/audio?start=5.000&end=25.000']);
});

test('音声を読めなければ読み直し、それでも読めなければ次に再生したときに読み直す', async () => {
  const fake = new FakeServe();
  fake.bytesFail = 4; // 最初の 3 回（開いたとき）と、再生したときの 1 回目
  const player = new FakePlayer();
  const data = structuredClone(TOPIC);
  data.media.video = '/media/20261017/video';
  data.media.audio = '/api/v/20261017/t/2/audio';
  const e = new Editor(fake.api(), '20261017', 2, data, null, { player, dialogs: new FakeDialogs(), audioRetryMs: [0, 1, 1] });
  open.push(e);
  await vi.waitFor(() => expect(player.statuses).toEqual(['loading', 'failed']));
  expect(fake.bytesUrls.length).toBe(3);
  expect(player.audio).toBeNull();
  e.play();
  expect(player.plans.length).toBe(1); // 音声を待たずに再生し始める
  await vi.waitFor(() => expect(player.audio).not.toBeNull());
  expect(fake.bytesUrls.length).toBe(5);
  expect(player.statuses).toEqual(['loading', 'failed', 'loading']);
  e.pause();
  e.play();
  expect(fake.bytesUrls.length).toBe(5); // 読めた後は読み直さない
});

test('動画の場所：確認用の動画があればそちら、無ければ元動画。どちらも無ければ知らせる', () => {
  const fake = new FakeServe();
  const player = new FakePlayer();
  const data = structuredClone(TOPIC);
  data.media = { video: '/media/朝/video', 'proxy.mp4': null, 'peaks.json': null };
  open.push(new Editor(fake.api(), '朝', 2, data, null, { player, dialogs: new FakeDialogs() }));
  expect(player.source).toBe('http://127.0.0.1:8765/media/%E6%9C%9D/video');
  const { e } = make();
  expect(e.message).toContain('元動画が見つかりません');
});

test('字幕を直している間に「分ける」：入力欄のカーソルの所で文字を左右に分ける（位置が字幕の頭でも）', () => {
  const { e } = make();
  const c = e.captions[0];
  const input = e.el.querySelectorAll('tbody tr')[0].querySelector<HTMLInputElement>('.cap-input')!;
  input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); // 字幕の頭へ動く
  input.focus();
  expect(e.src).toBe(c.start);
  input.setSelectionRange(2, 2);
  input.dispatchEvent(new Event('keyup'));
  const btn = e.el.querySelectorAll('tbody tr')[0].querySelector<HTMLButtonElement>('.ops button')!;
  btn.click();
  expect(e.captions.slice(0, 2).map((x) => x.text)).toEqual(['えっ', '待って']);
  expect(e.captions[0].start).toBe(c.start);
  expect(e.captions[1].start).toBeGreaterThan(c.start);
  expect(e.captions[1].end).toBe(c.end);
});

test('日本語入力の変換を確定する Enter では直し終えない（次の Enter で終える）', async () => {
  const { e } = make();
  e.startEdit(0);
  const input = e.el.querySelectorAll('tbody tr')[0].querySelector<HTMLInputElement>('.cap-input')!;
  input.dispatchEvent(new CompositionEvent('compositionstart'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
  expect(e.editingRow).toBe(0);
  // Safari・WebView：compositionend の後に isComposing=false・keyCode 229 の Enter が届く
  input.dispatchEvent(new CompositionEvent('compositionend'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229 }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); // 変換を終えた直後（同じタスクの中）
  expect(e.editingRow).toBe(0);
  await new Promise((r) => setTimeout(r, 0));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  expect(e.editingRow).toBe(null);
});

test('再生を止めたら、その再生の記録を 1 行で出す', () => {
  const { e, player } = make();
  const stats = e.el.querySelector('.play-stats') as HTMLElement;
  expect(stats.hidden).toBe(false); // 出る前から 1 行分を空けておく（レイアウトがずれないように）
  expect(stats.textContent).toBe('');
  player.onStats?.({ startMs: 120, seconds: 10, shown: 300, fps: 29.9, maxGapMs: 180, stalls: 2, dropped: 4, hardSeeks: 0, holds: 1, misses: 3, audioStalls: 0, skips: 0 });
  expect(stats.textContent).toContain('止まって見えた 2 回（最長 180 ms）');
  expect(stats.title).toContain('裏の用意が間に合わずシーク 3 回');
});

test('つまみの音：1 コマずつ動かす・タイムラインで動かすと、その所の音を少し鳴らす（Shift+S で切り替え）', () => {
  localStorage.removeItem('movie-editer-studio:scrub-audio');
  const { e, player } = make();
  e.seek(310);
  e.step(1);
  expect(player.scrubs.at(-1)![0]).toBeCloseTo(e.src / 30);
  expect(player.scrubs.at(-1)![1]).toBeCloseTo(2 / 30);
  e.seekClick(320);
  expect(player.scrubs).toHaveLength(2);
  e.seekClick(320); // 動いていなければ鳴らさない
  expect(player.scrubs).toHaveLength(2);
  e.key({ key: 'S', shiftKey: true, ctrlKey: false, metaKey: false });
  e.step(1);
  expect(player.scrubs).toHaveLength(2);
  e.key({ key: 'S', shiftKey: true, ctrlKey: false, metaKey: false });
  e.step(1);
  expect(player.scrubs).toHaveLength(3);
});

test('H：字幕を冒頭に置く。ショートの頭から再生すると一言から流れ、保存で hook を書く。もう一度押すと外す', async () => {
  const { e, player, fake } = make();
  e.data.media.video = '/media/20261017/video';
  e.seek(610); // 2 つ目の字幕（600〜630）
  expect(press(e, 'h')).toBe(true);
  expect(e.hook).toEqual({ start: 600, end: 630 });
  expect(e.el.querySelector('.hook-line')!.textContent).toContain('冒頭に置く');
  expect(e.el.querySelectorAll('tr.cap-hook').length).toBe(1);
  expect(e.timeline.hookRanges()).toEqual([[60, 90]]); // ショートの表示では、残している所の軸の位置
  // ショートの頭から再生：冒頭に置く一言 → 頭から（一言は元の場所では流さない）
  press(e, 'Enter');
  e.play();
  expect(player.plans.at(-1)!.map((g) => [g.s * 30, g.e * 30].map(Math.round))).toEqual([
    [600, 630],
    [300, 360],
  ]);
  player.onEnded?.();
  expect(e.src).toBe(359); // でき上がるショートの最後（元の場所の一言は流さない）
  expect(await e.save()).toBe(true);
  expect(fake.saved[0].doc).toMatchObject({ step: 'cut', hook: { start: 600, end: 630 } });
  // 印の字幕でもう一度押すと外す。取り消しで戻る
  e.seek(610);
  press(e, 'h');
  expect(e.hook).toBeNull();
  expect(e.el.querySelector('.hook-line')!.textContent).toBe(''); // 外しても行は残す（字幕の一覧が上下しないように）
  press(e, 'z', { metaKey: true });
  expect(e.hook).toEqual({ start: 600, end: 630 });
});

test('タイムラインで字幕を複数選んで H・「冒頭に置く」：まとめて 1 つの印にする（もう一度で外す）', () => {
  const { e } = make();
  const tv = e.timeline;
  const rows = tv.rows();
  // 字幕の行をドラッグして、2 つの字幕（300〜330・600〜630）を囲む
  tv.press(tv.x(5), rows.cap.y + 5);
  tv.release(tv.x(85), rows.cap.y + 20);
  expect(tv.selection().caps).toEqual([0, 1]);
  e.el.querySelector<HTMLButtonElement>('.hook-btn')!.click();
  expect(e.hook).toEqual({ start: 300, end: 630 });
  expect(e.el.querySelectorAll('tr.cap-hook').length).toBe(2);
  expect(tv.selection().caps).toEqual([0, 1]); // 選んだまま（もう一度押すと外せる）
  press(e, 'h');
  expect(e.hook).toBeNull();
  press(e, 'z', { metaKey: true });
  expect(e.hook).toEqual({ start: 300, end: 630 });
});

test('冒頭に置く一言をカットで外したら、印も外す（取り消しで戻る）', () => {
  const { e } = make();
  e.seek(610);
  press(e, 'h');
  e.deleteClip('keep', 1);
  expect(e.hook).toBeNull();
  expect(e.message).toContain('冒頭の印も外しました');
  press(e, 'z', { metaKey: true });
  expect(e.hook).toEqual({ start: 600, end: 630 });
  expect(e.keeps.length).toBe(2);
});

test('字幕が無い所で H を押しても印は付けない', () => {
  const { e } = make();
  e.seek(345); // 字幕の無い所（1 つ目の字幕は 300〜330）
  press(e, 'h');
  expect(e.hook).toBeNull();
  expect(e.message).toContain('字幕を選んでから');
});

test('本体が別の Mac にあるとき：ショートのプロジェクトは本体の Mac で開くよう案内する', async () => {
  const fake = new FakeServe();
  fake.premiere = ['queued'];
  const dialogs = new FakeDialogs();
  const opts = { player: new FakePlayer(), dialogs, premierePollMs: 1, premiereWaitMs: 5, jobPollMs: 1 };
  const e = new Editor(fake.api('http://mac-mini.local:8765'), '20261017', 2, structuredClone(TOPIC), null, opts);
  open.push(e);
  e.data.short = { revision: 1, project: '/Volumes/RAID/a_short_r0001.prproj' };
  expect(await e.openShort()).toBe(false);
  expect(dialogs.shown.at(-1)![1]).toBe('この Mac では開けません');
  expect(dialogs.shown.at(-1)![2]).toContain('本体のある Mac の Premiere');
  await e.makeShort();
  expect(dialogs.shown.at(-1)![2]).toContain('本体のある Mac で Premiere を開くと');
});
