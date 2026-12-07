import { describe, expect, it } from 'vitest';
import type { EnvItem, EnvResult } from '../src/lib/native';
import { envNotice } from '../src/ui/home';
import { autoFixOrder, fixLabel } from '../src/ui/prepare';

const item = (id: string, status: EnvItem['status'], required: boolean, fix: EnvItem['fix']): EnvItem => ({
  id,
  title: id,
  status,
  required,
  detail: '',
  fix,
});

describe('準備の画面', () => {
  it('直し方ごとのボタンの文', () => {
    expect(fixLabel(item('python', 'missing', true, { kind: 'brew', packages: ['python@3.12'] }))).toBe('入れる');
    expect(fixLabel(item('repo', 'missing', true, { kind: 'clone', dest: '~/Developer/movie-editer', label: '使う' }))).toBe('使う');
    expect(fixLabel(item('venv', 'missing', true, { kind: 'auto', setup: 'venv' }))).toBe('直す');
    expect(fixLabel(item('update', 'warn', false, { kind: 'auto', setup: 'update' }))).toBe('更新する');
    expect(fixLabel(item('app-update', 'warn', false, { kind: 'app' }))).toBe('更新する');
    expect(fixLabel(item('video_dir', 'missing', true, { kind: 'pick_folder', setup: 'config', arg: '--video-dir' }))).toBe('選ぶ');
    expect(fixLabel(item('claude', 'missing', false, { kind: 'manual', help: 'x' }))).toBe('やり方');
    expect(fixLabel(item('venv', 'ok', true, { kind: 'auto', setup: 'venv' }))).toBeNull();
    expect(fixLabel(item('output', 'ok', true, { kind: 'pick_folder', setup: 'config', arg: '--output-root' }))).toBe('変える');
    expect(fixLabel(item('firebase', 'ok', false, { kind: 'pick_file', setup: 'config', arg: '--firebase-key' }))).toBe('変える');
  });

  it('すべて直す順番：Homebrew → movie-editer → shorts setup（更新・選ぶ・手では除く）', () => {
    const items = [
      item('venv', 'missing', true, { kind: 'auto', setup: 'venv' }),
      item('update', 'warn', false, { kind: 'auto', setup: 'update' }),
      item('repo', 'missing', true, { kind: 'clone', dest: '~/Developer/movie-editer' }),
      item('claude', 'missing', false, { kind: 'manual' }),
      item('python', 'missing', true, { kind: 'brew', packages: ['python@3.12'] }),
      item('video_dir', 'missing', true, { kind: 'pick_folder' }),
      item('app-update', 'warn', false, { kind: 'app' }),
    ];
    expect(autoFixOrder(items).map((i) => i.id)).toEqual(['python', 'repo', 'venv']);
  });

  it('一覧の上の知らせ', () => {
    const r = (ok: boolean, items: EnvItem[]): EnvResult => ({ ok, repo: '', quick: true, items });
    expect(envNotice(null)).toBeNull();
    expect(envNotice(r(false, []))).toContain('直すまで serve は起動しません');
    expect(envNotice(r(true, [item('update', 'warn', false, { kind: 'auto', setup: 'update' })]))).toContain('更新があります');
    expect(envNotice(r(true, [item('voice', 'missing', false, { kind: 'auto', setup: 'voice' })]))).toContain('任意：voice');
    expect(envNotice(r(true, [item('voice', 'ok', false, null), item('overlay', 'skip', false, null)]))).toBeNull();
  });
});
