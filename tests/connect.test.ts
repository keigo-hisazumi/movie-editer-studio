import { beforeEach, expect, test, vi } from 'vitest';
import type { DoctorReport, SetupState } from 'movie-editer-schema';

const setups: unknown[][] = [];
let report: DoctorReport;
let state: SetupState;

vi.mock('../src/lib/native', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native')>()),
  inTauri: () => true,
  bodyDoctor: async () => report,
  bodySetupState: async () => state,
  bodySetup: async (...a: unknown[]) => {
    setups.push(a);
    const task = { id: 't1', item: String(a[0]), status: 'ok', lines: ['できた'], message: '', started: '', finished: '', restart: false };
    state = { task } as SetupState;
    return task;
  },
  appUpdateCheck: async () => null,
  serviceStatus: async () => null,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => undefined }));

const { Prepare } = await import('../src/ui/prepare');
const { FolderSettingsView } = await import('../src/ui/folders');
const { saveSettings } = await import('../src/lib/settings');

beforeEach(() => {
  localStorage.clear();
  setups.length = 0;
  state = { task: null } as SetupState;
  report = {
    ok: false, quick: false, checking: false, checked: null, error: '',
    items: [{ id: 'venv', title: '仮想環境', status: 'missing', required: true, detail: '', fix: { kind: 'auto', setup: 'venv' } }],
  } as unknown as DoctorReport;
});

test('準備：本体が確かめた結果を出し、直すのは本体に頼む', async () => {
  const reconnect = vi.fn(async () => true);
  const p = new Prepare({ api: () => ({ base: 'http://mac-mini.local:8765' }) as never, reconnect });
  await p.load();
  const btn = [...p.el.querySelectorAll<HTMLButtonElement>('.items button')].find((b) => b.textContent === '直す')!;
  expect(btn).toBeTruthy();
  btn.click();
  await vi.waitFor(() => expect(setups).toEqual([['venv', []]]));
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
  saveSettings({ serveUrl: 'http://127.0.0.1:8765' });
  const here = await view('http://127.0.0.1:8765');
  expect([...here.querySelectorAll('button')].some((b) => b.disabled)).toBe(false);
});
