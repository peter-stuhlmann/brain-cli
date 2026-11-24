import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installPlugin, listInstalled, loadPluginArchive, updatePlugin } from '../src/plugins.js';
import { inMarket, kitFiles, market, pluginsHome, put, useSandbox, workDir, writeFiles, zip } from './support/int-plugins-kit.js';

/**
 * What brain does when the file system refuses to move a folder: across drives a folder
 * cannot be moved, only copied; a folder that is in use cannot be moved at all.
 */

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync), cpSync: vi.fn(actual.cpSync) };
});

const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
const refused = (code: string) => Object.assign(new Error(`${code}: the file system refuses`), { code });

/** Makes `renameSync` refuse what `when` picks; everything else is moved as usual. */
function refuseRename(when: (from: string, to: string) => boolean, code = 'EXDEV'): void {
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    if (when(String(from), String(to))) throw refused(code);
    actual.renameSync(from, to);
  });
}

useSandbox();
afterEach(() => {
  vi.mocked(fs.renameSync).mockImplementation(actual.renameSync);
  vi.mocked(fs.cpSync).mockImplementation(actual.cpSync);
});

describe('moving folders', () => {
  it('copies a folder that cannot be moved, and leaves nothing behind', async () => {
    refuseRename((from) => basename(from).startsWith('.unpack-'));
    const plugin = await loadPluginArchive(put(join(workDir, 'kit.zip'), zip(kitFiles('copied'))));
    expect(plugin).toMatchObject({ name: 'copied' });
    expect(fs.readFileSync(join(plugin.root, 'commands', 'hello.md'), 'utf8')).toBe('Say hello.');
    expect(fs.readdirSync(join(pluginsHome(), 'cache', '_archive')).filter((name) => name.startsWith('.unpack-'))).toEqual([]);
  });

  it('replaces a folder in use where it is', async () => {
    const root = await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles('kit', '1.0.0')));
    const { root: installed } = await installPlugin('kit@team');
    writeFiles(root, inMarket('kit', kitFiles('kit', '2.0.0')));
    // The installed folder cannot be set aside.
    refuseRename((from) => from === installed, 'EBUSY');
    expect((await updatePlugin('kit')).version).toBe('2.0.0');
    expect(fs.existsSync(join(pluginsHome(), 'cache', 'team', '.kit.replaced'))).toBe(false);
  });

  it('installs nothing when the folder of a new plugin cannot be put in its place', async () => {
    await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles()));
    const target = join(pluginsHome(), 'cache', 'team', 'kit');
    refuseRename((_from, to) => to === target);
    vi.mocked(fs.cpSync).mockImplementation((from, to, options) => {
      if (String(to) === target) throw refused('ENOSPC');
      actual.cpSync(from, to, options);
    });
    await expect(installPlugin('kit@team')).rejects.toThrow('ENOSPC');
    expect(listInstalled()).toEqual([]);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('puts back what was there when the new folder cannot be put in its place', async () => {
    const root = await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles('kit', '1.0.0')));
    const { root: installed } = await installPlugin('kit@team');
    writeFiles(root, inMarket('kit', kitFiles('kit', '2.0.0')));
    // Neither moved nor copied: the new files do not get there.
    refuseRename((from, to) => to === installed && from !== join(pluginsHome(), 'cache', 'team', '.kit.replaced'));
    vi.mocked(fs.cpSync).mockImplementation((from, to, options) => {
      if (String(to) === installed) throw refused('ENOSPC');
      actual.cpSync(from, to, options);
    });
    await expect(updatePlugin('kit')).rejects.toThrow('ENOSPC');
    expect(listInstalled()).toMatchObject([{ id: 'kit@team', version: '1.0.0' }]);
    expect(fs.readFileSync(join(installed, '.claude-plugin', 'plugin.json'), 'utf8')).toContain('"1.0.0"');
  });
});
