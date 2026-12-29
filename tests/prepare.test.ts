import { describe, expect, it } from 'vitest';
import type { EnvItem } from '../src/lib/native';
import { upkeepNotice } from '../src/ui/home';
import { doctorNotice, fixLabel } from '../src/ui/prepare';

const item = (id: string, status: EnvItem['status'], required: boolean, fix: EnvItem['fix']): EnvItem => ({
  id,
  title: id,
  status,
  required,
  detail: '',
  fix,
});

describe('準備', () => {
  it('直し方ごとのボタンの文', () => {
    expect(fixLabel(item('venv', 'missing', true, { kind: 'auto', setup: 'venv' }))).toBe('直す');
    expect(fixLabel(item('update', 'warn', false, { kind: 'auto', setup: 'update' }))).toBe('更新する');
    expect(fixLabel(item('app-update', 'warn', false, { kind: 'app' }))).toBe('更新する');
    expect(fixLabel(item('video_dir', 'missing', true, { kind: 'pick_folder', setup: 'config', arg: '--video-dir' }))).toBe('選ぶ');
    expect(fixLabel(item('claude', 'missing', false, { kind: 'manual', help: 'x' }))).toBe('やり方');
    expect(fixLabel(item('venv', 'ok', true, { kind: 'auto', setup: 'venv' }))).toBeNull();
    expect(fixLabel(item('output', 'ok', true, { kind: 'pick_folder', setup: 'config', arg: '--output-root' }))).toBe('変える');
    expect(fixLabel(item('firebase', 'ok', false, { kind: 'pick_file', setup: 'config', arg: '--firebase-key' }))).toBe('変える');
    expect(fixLabel(item('x', 'skip', false, { kind: 'auto', setup: 'venv' }))).toBeNull();
  });

  it('本体の確かめの結果の知らせ', () => {
    const update = item('update', 'warn', false, { kind: 'auto', setup: 'update' });
    expect(doctorNotice(null)).toBeNull();
    expect(doctorNotice({ ok: null, items: [] })).toBeNull(); // まだ確かめていない
    expect(doctorNotice({ ok: false, items: [] })).toContain('足りない');
    expect(doctorNotice({ ok: true, items: [update] })).toContain('更新があります');
    expect(doctorNotice({ ok: true, items: [item('voice', 'missing', false, null)] })).toBeNull();
  });

  it('一覧の上の知らせ（本体の状態の upkeep と、studio 自身の更新）', () => {
    const up = (u: object) => ({ upkeep: { ok: true, update: false, checking: false, setup: null, ...u } });
    expect(upkeepNotice(null)).toBeNull();
    expect(upkeepNotice({})).toBeNull(); // 前の本体
    expect(upkeepNotice(up({}))).toBeNull();
    expect(upkeepNotice(up({ ok: false }))).toContain('足りない');
    expect(upkeepNotice(up({ update: true }))).toContain('更新があります');
    expect(upkeepNotice(up({ setup: 'update' }))).toContain('setup update');
    expect(upkeepNotice(up({}), true)).toContain('studio');
  });
});
