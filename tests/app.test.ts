import { beforeEach, expect, test, vi } from 'vitest';

// 本体（serve）への HTTP：開けるカットだけ 200、ほかは 404
const calls: string[] = [];
let hubOpened = 0;
vi.mock('../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native')>()),
  httpRequest: async (url: string) => {
    calls.push(url);
    if (url.endsWith('/api/v/20261017/t/2')) return { status: 200, body: JSON.stringify({ edit: {}, range: [0, 1] }) };
    return { status: 404, body: JSON.stringify({ error: 'ありません' }) };
  },
  openHub: async () => {
    hubOpened++;
  },
  appUpdateCheck: async () => ({ id: 'app-update', title: 'studio', status: 'warn', detail: '新しい版 0.3.1 があります' }),
}));
// 編集画面は中身を作らない（開いたかだけを見る）
vi.mock('../src/editor/editor', () => ({
  Editor: class {
    el = Object.assign(document.createElement('div'), { className: 'editor-stub' });
    dirty = false;
    editingRow = null;
    constructor(readonly api: unknown, readonly name: string, readonly topic: number) {}
    destroy() {
      this.el.remove();
    }
  },
}));

const { App } = await import('../src/app');
const { saveLastCut, loadLastCut } = await import('../src/lib/link');
const { loadSettings } = await import('../src/lib/settings');

let root: HTMLElement;
beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  hubOpened = 0;
  document.body.innerHTML = '<div id="app"></div>';
  root = document.getElementById('app')!;
});

test('前に開いたカットが無ければ「ME Hub からカットを開いてください」と ME Hub を開くボタン', async () => {
  const app = new App(root);
  await app.openLast();
  expect(app.start.hidden).toBe(false);
  expect(app.start.textContent).toContain('ME Hub からカットを開いてください');
  expect(calls).toEqual([]);
  app.start.querySelector<HTMLButtonElement>('[data-hub]')!.click();
  await Promise.resolve();
  expect(hubOpened).toBe(1);
});

test('前に開いたカットを、その本体から開く', async () => {
  saveLastCut({ video: '20261017', topic: 2, serve: 'http://mac-mini.local:8765' });
  const app = new App(root);
  await app.openLast();
  expect(calls[0]).toBe('http://mac-mini.local:8765/api/v/20261017/t/2');
  expect(app.editor).not.toBeNull();
  expect(app.start.hidden).toBe(true);
  expect(root.querySelector('.editor-stub')).not.toBeNull();
  expect(loadSettings().serveUrl).toBe('http://mac-mini.local:8765');
});

test('前に開いたカットが開けなければ、理由と ME Hub を開くボタン（知らせのダイアログは出さない）', async () => {
  saveLastCut({ video: '20261017', topic: 5, serve: 'http://127.0.0.1:8765' });
  const app = new App(root);
  await app.openLast();
  expect(app.editor).toBeNull();
  expect(app.start.textContent).toContain('前に開いたカットを開けませんでした');
  expect(app.start.textContent).toContain('ありません');
  expect(app.start.querySelector('[data-hub]')).not.toBeNull();
  expect(document.querySelector('.modal-back')).toBeNull();
});

test('ME Hub からのリンク：まだ本体を覚えていなければ、聞かずにその本体で開いて覚える', async () => {
  const app = new App(root);
  await app.openLink('mestudio://open?video=20261017&topic=2&serve=http%3A%2F%2F192.168.1.5%3A8765');
  expect(document.querySelector('.modal-back')).toBeNull();
  expect(calls[0]).toBe('http://192.168.1.5:8765/api/v/20261017/t/2');
  expect(app.editor).not.toBeNull();
  expect(loadSettings().serveUrl).toBe('http://192.168.1.5:8765');
  expect(loadLastCut()).toEqual({ video: '20261017', topic: 2, serve: 'http://192.168.1.5:8765' });
});

test('ME Hub からのリンク：覚えた本体と違えば、変えてよいか聞く', async () => {
  const app = new App(root);
  app.useServe('http://127.0.0.1:8765');
  const opening = app.openLink('mestudio://open?video=20261017&topic=2&serve=http%3A%2F%2F192.168.1.5%3A8765');
  await vi.waitFor(() => expect(document.querySelector('.modal-back')).not.toBeNull());
  expect(document.querySelector('.modal-msg')!.textContent).toContain('http://127.0.0.1:8765 から http://192.168.1.5:8765');
  [...document.querySelectorAll<HTMLButtonElement>('.modal-buttons button')].find((b) => b.textContent === 'キャンセル')!.click();
  await opening;
  expect(calls).toEqual([]);
  expect(loadSettings().serveUrl).toBe('http://127.0.0.1:8765');
});

test('studio の新しい版があれば、上に 1 行出す（「あとで」で消える）', async () => {
  const app = new App(root);
  await app.checkUpdate();
  const bar = root.querySelector('.update-bar')!;
  expect(bar.textContent).toContain('新しい版 0.3.1 があります');
  expect(root.classList.contains('with-update')).toBe(true);
  bar.querySelector<HTMLButtonElement>('[data-later]')!.click();
  expect(root.querySelector('.update-bar')).toBeNull();
});
