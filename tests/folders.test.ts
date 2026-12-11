import { expect, test } from 'vitest';
import type { FolderSettings } from '../src/lib/api';
import { checkedFolders, folderSettingsHtml } from '../src/ui/folders';

const settings: FolderSettings = {
  folders: [
    { key: 'bgm_dir', arg: '--bgm-dir', title: 'BGM のフォルダ', path: '/m/bgm', exists: true },
    { key: 'se_dir', arg: '--se-dir', title: '効果音のフォルダ', path: '', exists: false },
    { key: 'image_dir', arg: '--image-dir', title: '画像のフォルダ', path: '/m/img', exists: false },
  ],
  image_folders: { selected: ['いらすとや'], choices: ['いらすとや', 'いらすとや/人', 'スクショ'], arg: '--image-folders' },
};

test('素材のフォルダ：未設定は「使わない」を出さず、見つからないフォルダは知らせる', () => {
  const el = document.createElement('div');
  el.innerHTML = folderSettingsHtml(settings);
  const rows = [...el.querySelectorAll<HTMLElement>('.row.folder')];
  expect(rows.map((r) => r.dataset.key)).toEqual(['bgm_dir', 'se_dir', 'image_dir']);
  expect(rows[1].querySelector('.clear-folder')).toBeNull();
  expect(rows[1].textContent).toContain('未設定');
  expect(rows[2].textContent).toContain('見つかりません');
  expect(rows[0].querySelector<HTMLButtonElement>('.pick-folder')!.dataset.arg).toBe('--bgm-dir');
});

test('使う画像のフォルダ：選んだものを返し、親を選べばその下は書かない', () => {
  const el = document.createElement('div');
  el.innerHTML = folderSettingsHtml(settings);
  expect(checkedFolders(el)).toEqual(['いらすとや']);
  const boxes = el.querySelectorAll<HTMLInputElement>('input[name=image-folder]');
  boxes[1].checked = true;
  boxes[2].checked = true;
  expect(checkedFolders(el)).toEqual(['いらすとや', 'スクショ']);
});
