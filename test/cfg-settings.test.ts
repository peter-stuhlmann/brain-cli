import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, saveConfig } from '../src/config.js';
import {
  getSetting,
  localSettingsFile,
  mergeSettings,
  overlay,
  parseSettingsFlag,
  parseSources,
  projectSettingsFile,
  readSettingsFile,
  readSettingValue,
  SETTINGS,
  SettingsError,
  setLocalSetting,
  setUserSetting,
} from '../src/settings.js';
import { useScratch } from './support/cfg-files.js';

const scratch = useScratch('brain-cfg-settings-');

const info = (key: string) => {
  const found = SETTINGS.find((setting) => setting.key === key);
  if (!found) throw new Error(`no setting ${key}`);
  return found;
};

describe('mergeSettings', () => {
  it('lets the later layer win, adds up lists, merges objects and skips missing layers', () => {
    const merged = mergeSettings(
      { model: 'a', permissions: { allow: ['edit'], deny: ['web'] }, env: { A: '1' } },
      undefined,
      { model: 'b', permissions: { allow: ['edit', 'shell'] }, env: { B: '2' }, verbose: true },
    );
    expect(merged).toEqual({ model: 'b', permissions: { allow: ['edit', 'shell'], deny: ['web'] }, env: { A: '1', B: '2' }, verbose: true });
  });

  it('leaves the hooks out, and keys without a value set nothing', () => {
    expect(mergeSettings({ hooks: { Stop: [] }, model: 'a' }, { model: undefined, theme: 'light' })).toEqual({ model: 'a', theme: 'light' });
    expect(mergeSettings()).toEqual({});
  });

  it('replaces a list by a value that is no list, and the other way round', () => {
    expect(overlay<unknown>([1], 'text')).toBe('text');
    expect(overlay<unknown>({ a: 1 }, [2])).toEqual([2]);
    expect(overlay<unknown>('kept', undefined)).toBe('kept');
  });
});

describe('readSettingsFile', () => {
  it('is undefined for a file that is not there', () => {
    expect(readSettingsFile(scratch.at('none.json'))).toBeUndefined();
  });

  it('reads a JSON object, also behind a byte order mark', () => {
    const file = scratch.write('s.json', '\uFEFF{"model":"m"}');
    expect(readSettingsFile(file)).toEqual({ model: 'm' });
  });

  it('says which file cannot be read, and why', () => {
    const broken = scratch.write('broken.json', '{');
    expect(() => readSettingsFile(broken)).toThrow(SettingsError);
    expect(() => readSettingsFile(broken)).toThrow(`The settings in ${broken} cannot be read:`);
    const list = scratch.write('list.json', '[1]');
    expect(() => readSettingsFile(list)).toThrow(`The settings in ${list} cannot be read: it is not a JSON object`);
  });
});

describe('parseSettingsFlag', () => {
  it('reads JSON text', () => {
    expect(parseSettingsFlag('  {"theme":"light"} ', scratch.root)).toEqual({ theme: 'light' });
    expect(() => parseSettingsFlag('{theme', scratch.root)).toThrow(/^--settings is not valid JSON:/);
  });

  it('reads a file, relative to the folder or absolute', () => {
    const file = scratch.write('conf/s.json', '{"verbose":true}');
    expect(parseSettingsFlag('conf/s.json', scratch.root)).toEqual({ verbose: true });
    expect(parseSettingsFlag(file, '/elsewhere')).toEqual({ verbose: true });
    expect(() => parseSettingsFlag('missing.json', scratch.root)).toThrow(`--settings names a file that does not exist: ${scratch.at('missing.json')}`);
  });
});

describe('parseSources', () => {
  it('counts every place without a list, and the places listed with one', () => {
    expect([...parseSources(undefined)]).toEqual(['user', 'project', 'local']);
    expect([...parseSources(' user, ,local ')]).toEqual(['user', 'local']);
    expect([...parseSources('')]).toEqual([]);
    expect(() => parseSources('user,team')).toThrow('--setting-sources: "team" is not one of user, project, local.');
  });
});

describe('the settings files of a project', () => {
  it('are in .brain', () => {
    expect(projectSettingsFile('/p')).toBe(join('/p', '.brain', 'settings.json'));
    expect(localSettingsFile('/p')).toBe(join('/p', '.brain', 'settings.local.json'));
  });
});

describe('getSetting', () => {
  it('follows the dots of a key', () => {
    const settings = { model: 'm', permissions: { defaultMode: 'plan' } };
    expect(getSetting(settings, 'model')).toBe('m');
    expect(getSetting(settings, 'permissions.defaultMode')).toBe('plan');
    expect(getSetting(settings, 'model.length')).toBeUndefined();
    expect(getSetting(settings, 'attribution.commit')).toBeUndefined();
  });
});

describe('readSettingValue', () => {
  it('takes the setting away for nothing, "default" and "unset", unless that is one of the choices', () => {
    expect(readSettingValue(info('verbose'), '  ')).toBeUndefined();
    expect(readSettingValue(info('verbose'), 'unset')).toBeUndefined();
    expect(readSettingValue(info('effortLevel'), 'default')).toBeUndefined();
    expect(readSettingValue(info('permissions.defaultMode'), 'default')).toBe('default');
    expect(readSettingValue({ key: 'x', type: 'choice', description: '', fallback: '' }, 'default')).toBeUndefined();
  });

  it('reads on and off in many words', () => {
    for (const word of ['true', 'ON', 'yes', '1']) expect(readSettingValue(info('verbose'), word)).toBe(true);
    for (const word of ['false', 'Off', 'no', '0']) expect(readSettingValue(info('verbose'), word)).toBe(false);
    expect(() => readSettingValue(info('verbose'), 'maybe')).toThrow('verbose is on or off: write true or false.');
  });

  it('reads numbers that are not negative', () => {
    expect(readSettingValue(info('cleanupPeriodDays'), ' 7 ')).toBe(7);
    expect(() => readSettingValue(info('cleanupPeriodDays'), '-1')).toThrow('cleanupPeriodDays needs a number.');
    expect(() => readSettingValue(info('cleanupPeriodDays'), 'soon')).toThrow('cleanupPeriodDays needs a number.');
  });

  it('checks choices and takes text as it is', () => {
    expect(readSettingValue(info('editorMode'), 'vim')).toBe('vim');
    expect(() => readSettingValue(info('editorMode'), 'emacs')).toThrow('editorMode is one of: normal, vim.');
    expect(() => readSettingValue({ key: 'x', type: 'choice', description: '', fallback: '' }, 'a')).toThrow('x is one of: .');
    expect(readSettingValue(info('language'), ' German ')).toBe('German');
  });
});

describe('setLocalSetting', () => {
  it('stores a setting for this project and user, and takes it away again', () => {
    const file = localSettingsFile(scratch.root);
    setLocalSetting(scratch.root, 'outputStyle', 'concise');
    setLocalSetting(scratch.root, 'verbose', true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ outputStyle: 'concise', verbose: true });
    setLocalSetting(scratch.root, 'outputStyle', undefined);
    expect(readFileSync(file, 'utf8')).toBe('{\n  "verbose": true\n}\n');
  });
});

describe('setUserSetting', () => {
  it('stores a setting in the config, keeping everything else', () => {
    saveConfig({ default: 'p', profiles: { p: { provider: 'openai', model: 'm' } }, theme: 'dark' });
    expect(setUserSetting('VERBOSE', 'on')).toBe(true);
    expect(loadConfig()).toEqual({ default: 'p', profiles: { p: { provider: 'openai', model: 'm' } }, theme: 'dark', verbose: true });
  });

  it('follows the dots of a key, making the objects on the way', () => {
    expect(setUserSetting('permissions.defaultMode', 'plan')).toBe('plan');
    expect(setUserSetting('attribution.commit', 'by brain')).toBe('by brain');
    expect(loadConfig()).toEqual({ profiles: {}, permissions: { defaultMode: 'plan' }, attribution: { commit: 'by brain' } });
  });

  it('keeps what an object on the way of a key with dots holds', () => {
    saveConfig({ profiles: {}, permissions: { allow: ['edit'] } });
    setUserSetting('permissions.defaultMode', 'acceptEdits');
    expect(loadConfig()).toEqual({ profiles: {}, permissions: { allow: ['edit'], defaultMode: 'acceptEdits' } });
  });

  it('replaces a value that is in the way of a key with dots', () => {
    saveConfig({ profiles: {}, attribution: 'old' as never });
    setUserSetting('attribution.pr', 'from brain');
    expect(loadConfig()).toEqual({ profiles: {}, attribution: { pr: 'from brain' } });
  });

  it('takes a setting away', () => {
    setUserSetting('theme', 'light');
    expect(setUserSetting('theme', 'default')).toBeUndefined();
    expect(loadConfig()).toEqual({ profiles: {} });
  });

  it('refuses settings that do not exist and values that do not fit', () => {
    expect(() => setUserSetting('colour', 'red')).toThrow('There is no setting "colour". /config lists them.');
    expect(() => setUserSetting('verbose', 'perhaps')).toThrow(SettingsError);
  });
});
