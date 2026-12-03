import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFolder, fetchRepository } from '../src/plugin-fetch.js';
import { PluginError } from '../src/plugin-common.js';

/** Where a plugin may come from over Git. */

describe('fetchRepository', () => {
  it('fetches nothing over the network without encryption: a plugin runs programs', async () => {
    for (const address of ['http://example.com/plugin.git', 'git://example.com/plugin', 'HTTP://localhost.example.com/x.git']) {
      await expect(fetchRepository(address)).rejects.toThrow(new PluginError(`${address} would be fetched without encryption, and a plugin runs programs. Use its https:// or ssh address.`));
    }
  });

  it('lets plain http through for this computer: there it goes over no network', async () => {
    // Nothing listens on port 1, so Git itself fails, after the check.
    await expect(fetchRepository('http://127.0.0.1:1/plugin.git')).rejects.toThrow(/^git clone failed/);
  });
});

/** The links in a plugin that is copied into place. Folders are linked as junctions, which Windows allows everybody. */
describe('copyFolder', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brain-copy-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const link = (target: string, path: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(join(dir, target), join(dir, path), 'junction');
  };
  const market = () => join(dir, 'market');
  const kit = () => join(dir, 'market', 'plugins', 'kit');
  const copy = () => join(dir, 'copy');
  const refusal = (shown: string) => new PluginError(`The plugin at ${kit()} has a link that leads out of where it came from, or nowhere: ${shown}. Nothing was installed.`);

  it('copies what a link within the marketplace leads to, so that the copy stands on its own', () => {
    put('market/shared/notes.md', 'shared');
    put('market/plugins/kit/commands/hello.md', 'hello');
    link('market/shared', 'market/plugins/kit/shared');
    copyFolder(kit(), copy(), market());
    expect(lstatSync(join(copy(), 'shared')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(copy(), 'shared', 'notes.md'), 'utf8')).toBe('shared');
    expect(readFileSync(join(copy(), 'commands', 'hello.md'), 'utf8')).toBe('hello');

    // Without a marketplace around it, the plugin's own folder is the bounds.
    expect(() => copyFolder(kit(), copy())).toThrow(refusal(join(kit(), 'shared')));
  });

  it('refuses a link out of the marketplace, one that leads nowhere, and one that leads back up', () => {
    put('home/.ssh/id_ed25519', 'secret');
    put('market/plugins/kit/commands/hello.md', 'hello');
    link('home/.ssh', 'market/plugins/kit/skills/keys');
    expect(() => copyFolder(kit(), copy(), market())).toThrow(refusal(join(kit(), 'skills', 'keys')));
    expect(existsSync(copy())).toBe(false);

    rmSync(join(kit(), 'skills'), { recursive: true });
    link('market/gone', 'market/plugins/kit/nowhere');
    expect(() => copyFolder(kit(), copy(), market())).toThrow(refusal(join(kit(), 'nowhere')));

    rmSync(join(kit(), 'nowhere'));
    link('market/plugins', 'market/plugins/kit/deep/up');
    expect(() => copyFolder(kit(), copy(), market())).toThrow(refusal(join(kit(), 'deep', 'up')));
  });

  it('refuses a plugin folder that is itself a link out of the marketplace, or not there', () => {
    put('elsewhere/commands/hello.md', 'hello');
    mkdirSync(join(market(), 'plugins'), { recursive: true });
    link('elsewhere', 'market/plugins/kit');
    expect(() => copyFolder(kit(), copy(), market())).toThrow(refusal(kit()));
    rmSync(kit());
    expect(() => copyFolder(kit(), copy(), market())).toThrow(refusal(kit()));
  });

  it('leaves version control and installed packages behind, links in them too', () => {
    put('home/secret', 'secret');
    put('market/plugins/kit/commands/hello.md', 'hello');
    put('market/plugins/kit/.git/HEAD', 'ref');
    link('home', 'market/plugins/kit/node_modules/home');
    copyFolder(kit(), copy(), market());
    expect(existsSync(join(copy(), 'commands', 'hello.md'))).toBe(true);
    expect(existsSync(join(copy(), '.git'))).toBe(false);
    expect(existsSync(join(copy(), 'node_modules'))).toBe(false);
  });
});
