import { beforeEach, expect, test, vi } from 'vitest';
import type { EnvResult } from '../src/lib/native';

const calls: unknown[][] = [];
const connectRes: EnvResult = {
  ok: true, repo: '', quick: true, connect: true,
  items: [{ id: 'connect', title: 'つなぐ本体', status: 'ok', required: false, detail: '', fix: null }],
};
const childRes: EnvResult = {
  ok: false, repo: '', quick: true,
  items: [{ id: 'brew', title: 'Homebrew', status: 'missing', required: true, detail: '', fix: null }],
};

vi.mock('../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native')>()),
  inTauri: () => true,
  setService: async (...a: unknown[]) => void calls.push(a),
  envCheck: async () => connectRes,
  serviceStatus: async () => null,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => undefined }));

const { Prepare } = await import('../src/ui/prepare');
const { FolderSettingsView } = await import('../src/ui/folders');
const { loadSettings, saveSettings } = await import('../src/lib/settings');

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
});

test('準備：何も入っていない Mac でも、別の Mac の本体につなぐだけで一覧に進める', async () => {
  const done = vi.fn();
  const p = new Prepare({ done });
  p.show(childRes);
  const form = p.el.querySelector<HTMLFormElement>('.connect')!;
  expect(form.hidden).toBe(false);
  expect(p.el.querySelector<HTMLButtonElement>('.go')!.hidden).toBe(true);

  await p.connect(' ');
  expect(done).not.toHaveBeenCalled();
  expect(calls).toEqual([]);

  await p.connect('mac-mini.local');
  expect(calls).toEqual([['', 8765, true, 'http://mac-mini.local:8765']]);
  expect(loadSettings()).toEqual({ serveUrl: 'http://mac-mini.local:8765', repo: '', connect: true });
  expect(done).toHaveBeenCalledOnce();
  expect(form.hidden).toBe(true);
  expect(p.el.querySelector('.msg')!.textContent).toContain('つなぐだけ');
});

test('素材のフォルダ：別の Mac の本体なら見るだけ', async () => {
  const folderSettings = async () => ({
    folders: [{ key: 'bgm_dir', arg: '--bgm-dir', title: 'BGM', path: '/m', exists: true }],
    image_folders: { selected: [], choices: ['a'], arg: '--image-folders' },
  });
  const view = async (base: string) => {
    const v = new FolderSettingsView(() => ({ base, folderSettings }) as never, async () => undefined);
    await v.load();
    return v.el;
  };
  const remote = await view('http://mac-mini.local:8765');
  expect([...remote.querySelectorAll('button')].every((b) => b.disabled)).toBe(true);
  expect(remote.textContent).toContain('本体のある Mac');
  saveSettings({ serveUrl: 'http://127.0.0.1:8765', repo: '/x', connect: true });
  const here = await view('http://127.0.0.1:8765');
  expect([...here.querySelectorAll('button')].some((b) => b.disabled)).toBe(false);
});
