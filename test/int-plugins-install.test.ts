import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.js';
import { MB } from '../src/plugin-common.js';
import { npmRegistry } from '../src/plugin-sources.js';
import {
  addMarketplace,
  installPlugin,
  isPluginArchive,
  listInstalled,
  loadPluginArchive,
  loadPlugins,
  PLUGIN_LIMITS,
  prunePlugins,
  readMarketplaces,
  removeMarketplace,
  switchPlugin,
  uninstallPlugin,
  updateMarketplace,
  updatePlugin,
} from '../src/plugins.js';
import { marketplaceRefusal } from '../src/plugin-marketplaces.js';
import { runPluginCommand } from '../src/plugin-command.js';
import { CERTIFICATE, KEY } from './support/int-plugins-certificate.js';
import { gitRepository, hasGit, inMarket, json, kitFiles, leftovers, market, pluginsHome, project, put, run, tarball, terminal, useSandbox, web, workDir, writeFiles, zip, type Files } from './support/int-plugins-kit.js';

useSandbox();

/** A marketplace "team" whose plugins need each other as `needs` says, each in the version `versions` gives (else 1.0.0). */
async function team(needs: Record<string, unknown[]>, versions: Record<string, string | undefined> = {}): Promise<string> {
  const names = Object.keys(needs);
  const files: Files = Object.assign(
    {},
    ...names.map((name) => inMarket(name, { '.claude-plugin/plugin.json': JSON.stringify({ name, ...(name in versions ? { version: versions[name] } : { version: '1.0.0' }), dependencies: needs[name] }), 'commands/hello.md': 'x' })),
  );
  return market('team', names.map((name) => ({ name, source: `./plugins/${name}` })), files);
}

/** Sets the version of the plugin `name` in the marketplace "team". */
const republish = (root: string, name: string, version: string, needs: unknown[] = []) => writeFiles(root, inMarket(name, { '.claude-plugin/plugin.json': JSON.stringify({ name, version, dependencies: needs }) }));
const versionOf = (id: string) => listInstalled().find((plugin) => plugin.id === id)?.version;

describe('what an administrator allows', () => {
  it('holds for plugins that do not come from a marketplace, too', async () => {
    const folder = writeFiles(join(workDir, 'kit'), kitFiles());
    await expect(installPlugin(folder, { rules: { allowed: [] } })).rejects.toThrow('An administrator allows plugins only from the marketplaces (none): install them as name@marketplace.');
    await expect(installPlugin(folder, { rules: { blocked: [folder] } })).rejects.toThrow(`An administrator has blocked ${folder}.`);
    expect(await installPlugin(folder, { rules: { blocked: ['acme/other'] } })).toMatchObject({ id: 'kit' });
    await expect(addMarketplace(join(workDir, 'anything'), { allowed: [] })).rejects.toThrow('An administrator allows marketplaces only from: (none).');
  });

  it('holds for marketplaces and plugins that were there before the rules', async () => {
    const root = await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles()));
    const other = await market('other', []);
    await installPlugin('kit@team');
    const folder = writeFiles(join(workDir, 'own'), kitFiles('own'));
    await installPlugin(folder);
    republish(root, 'kit', '2.0.0');

    const blocked = { blocked: [root] };
    const refusal = `An administrator has blocked the marketplace ${root}.`;
    await expect(installPlugin('kit@team', { rules: blocked })).rejects.toThrow(refusal);
    await expect(installPlugin('kit', { marketplace: root, rules: blocked })).rejects.toThrow(refusal);
    await expect(updatePlugin('kit@team', { rules: blocked })).rejects.toThrow(refusal);
    await expect(updatePlugin('kit@team', { rules: { allowed: [other] } })).rejects.toThrow(`An administrator allows marketplaces only from: ${other}.`);
    await expect(updateMarketplace('team', blocked)).rejects.toThrow(refusal);
    // A plugin that came from a folder is not fetched again where plugins may come only from marketplaces, or that folder is blocked.
    await expect(updatePlugin('own', { rules: { allowed: [root] } })).rejects.toThrow(`An administrator allows plugins only from the marketplaces ${root}: install them as name@marketplace.`);
    await expect(updatePlugin('own', { rules: { blocked: [folder] } })).rejects.toThrow(`An administrator has blocked ${folder}.`);
    expect(versionOf('kit@team')).toBe('1.0.0');

    // Updating all marketplaces leaves out those that are not allowed, and says so; one asked for by name is refused.
    const all = terminal();
    expect(await runPluginCommand(['marketplace', 'update'], all.term, blocked, project)).toBe(0);
    expect(all.text()).toContain(`Not updated: team. ${refusal}`);
    expect(all.text()).toContain('Updated: other');
    await expect(runPluginCommand(['marketplace', 'update', 'team'], terminal().term, blocked, project)).rejects.toThrow(new ConfigError(refusal));

    // Where it is allowed, everything goes on as before.
    expect(await updatePlugin('kit@team', { rules: { allowed: [root] } })).toMatchObject({ version: '2.0.0' });
  });

  it('is matched against a marketplace kept at a branch in each spelling of its repository', () => {
    const marketplace = { name: 'acme', source: 'https://github.com/acme/plugins.git', root: join(workDir, 'acme'), ref: 'stable' };
    expect(marketplaceRefusal(marketplace, { blocked: ['acme/plugins'] })).toBe('An administrator has blocked the marketplace https://github.com/acme/plugins.git#stable.');
    expect(marketplaceRefusal(marketplace, { blocked: ['git@github.com:acme/plugins.git'] })).toContain('has blocked');
    expect(marketplaceRefusal(marketplace, { allowed: ['acme/plugins'] })).toBeUndefined();
    expect(marketplaceRefusal({ ...marketplace, ref: undefined }, { blocked: ['acme/other'] })).toBeUndefined();
  });
});

describe('what a plugin needs', () => {
  it('is fetched again when its files are gone, kept while its version fits, and fetched anew when it does not', async () => {
    const root = await team({ a: ['b'], b: [], c: [{ name: 'b', version: '^1.0.0' }], d: [{ name: 'b', version: '^2.0.0' }] });
    await installPlugin('a@team');
    rmSync(join(pluginsHome(), 'cache', 'team', 'b'), { recursive: true });
    expect((await installPlugin('a@team')).dependencies).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'b', 'commands', 'hello.md'))).toBe(true);

    // What is installed fits: it is kept, though the marketplace has something newer.
    republish(root, 'b', '1.5.0');
    await installPlugin('c@team');
    expect(versionOf('b@team')).toBe('1.0.0');
    // It does not fit: the marketplace has one that does.
    republish(root, 'b', '2.0.0');
    await installPlugin('d@team');
    expect(versionOf('b@team')).toBe('2.0.0');
  });

  it('is fetched anew when what is installed states no version, and refused when the marketplace has none either', async () => {
    const root = await team({ b: [], e: [{ name: 'b', version: '>=1.0.0' }] }, { b: undefined });
    await installPlugin('b@team');
    await expect(installPlugin('e@team')).rejects.toThrow('The plugin "e@team" needs "b@team" in version >=1.0.0, but it states no version. Nothing was installed.');
    republish(root, 'b', '1.1.0');
    await installPlugin('e@team');
    expect(versionOf('b@team')).toBe('1.1.0');
  });

  it('that was installed without a marketplace has to be updated by hand when it will not do', async () => {
    const stranger = writeFiles(join(workDir, 'stranger'), kitFiles('stranger', '1.0.0'));
    await installPlugin(stranger);
    const picky = writeFiles(join(workDir, 'picky'), kitFiles('picky', '1.0.0', { dependencies: [{ name: 'stranger', version: '^2.0.0' }] }));
    await expect(installPlugin(picky)).rejects.toThrow('The plugin "picky" needs "stranger" in version ^2.0.0, and what is installed of it will not do. Update it first: brain plugin update stranger');
    const needy = writeFiles(join(workDir, 'needy'), kitFiles('needy', '1.0.0', { dependencies: ['stranger'] }));
    rmSync(stranger, { recursive: true });
    await expect(installPlugin(needy)).rejects.toThrow('The plugin "needy" needs "stranger", and what is installed of it will not do. Update it first: brain plugin update stranger');
  });

  it('is switched on once however many plugins need it, and pruned only when nothing needs it', async () => {
    await team({ a: ['b', 'c'], b: ['c'], c: [] });
    await installPlugin('a@team');
    for (const id of ['a@team', 'b@team', 'c@team']) switchPlugin(id, false);
    expect(switchPlugin('a', true).also).toEqual(['c@team', 'b@team']);
    expect(prunePlugins()).toEqual([]);
    // What a plugin needs and is not there is passed over by prune.
    uninstallPlugin('c');
    expect(prunePlugins()).toEqual([]);
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['a@team', 'b@team']);
  });

  it('that a manifest names only after it was installed is said to be missing when the plugin is switched on', async () => {
    const folder = writeFiles(join(workDir, 'grows'), kitFiles('grows'));
    await installPlugin(folder);
    writeFiles(folder, kitFiles('grows', '1.1.0', { dependencies: ['ghost'] }));
    expect(() => switchPlugin('grows', true)).toThrow('The plugin "grows" needs the plugin "ghost", which is not installed. Install it first: brain plugin install ghost');
  });

  it('keeps a plugin from being switched off in a project where something needs it', async () => {
    await team({ a: ['b'], b: [] });
    await installPlugin('a@team', { scope: 'project', cwd: project });
    expect((await run(['disable', 'b', '--scope', 'project'])).text).toContain('The plugin "a@team" needs "b@team".');
    expect((await run(['disable', 'a', '--scope', 'project'])).code).toBe(0);
    expect((await run(['disable', 'b', '--scope', 'project'])).code).toBe(0);
  });
});

describe('installing and removing, the rest', () => {
  it('a plugin is removed for the user and stays for a project, switched off for the user', async () => {
    const folder = writeFiles(join(workDir, 'kit'), kitFiles());
    await installPlugin(folder);
    await installPlugin(folder, { scope: 'project', cwd: project });
    uninstallPlugin('kit');
    expect(listInstalled()).toMatchObject([{ id: 'kit', enabled: false, installs: [{ scope: 'project', project }] }]);
    // Where it is not installed, and nothing names it, it is not removed.
    expect(() => uninstallPlugin('kit', { scope: 'local', cwd: project })).toThrow('The plugin "kit" is not installed for you in this project (.brain/settings.local.json).');
  });

  it('an archive without a manifest is called like the file', async () => {
    const file = put(join(workDir, 'my-tools.zip'), zip({ 'commands/x.md': 'x' }));
    expect(await installPlugin(file)).toMatchObject({ id: 'my-tools', name: 'my-tools' });
  });

  it('a plugin installed for a project without a marketplace is named there, and nothing else', async () => {
    await installPlugin(writeFiles(join(workDir, 'kit'), kitFiles()), { scope: 'project', cwd: project });
    expect(json(join(project, '.brain', 'settings.json'))).toEqual({ enabledPlugins: { kit: true } });
  });

  it('a marketplace a project names that turns out to be one the user has is kept', async () => {
    const root = await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles()));
    put(join(project, '.brain', 'settings.json'), JSON.stringify({ extraKnownMarketplaces: { friendly: { source: { source: 'directory', path: root } } } }));
    await expect(installPlugin('kit@friendly', { cwd: project })).rejects.toThrow('calls itself "team", not "friendly"');
    expect(Object.keys(readMarketplaces())).toEqual(['team']);
  });
});

describe('marketplaces, the rest', () => {
  it('a folder without a marketplace file is none; a file without a name or plugins is called like its folder and lists nothing', async () => {
    const empty = writeFiles(join(workDir, 'empty'), { 'README.md': 'x' });
    await expect(addMarketplace(empty)).rejects.toThrow(`${empty} is not a marketplace: it has no .claude-plugin/marketplace.json.`);
    await expect(addMarketplace(join(workDir, 'nothing'))).rejects.toThrow('neither a folder nor the address of a Git repository');
    const bare = writeFiles(join(workDir, 'bare-market'), { '.claude-plugin/marketplace.json': JSON.stringify({ plugins: 'none' }) });
    expect(await addMarketplace(bare)).toMatchObject({ name: 'bare-market' });
    expect((await run(['marketplace', 'list'])).text).toBe(`bare-market  ${bare}`);
    await expect(updateMarketplace('nowhere')).rejects.toThrow('There is no marketplace "nowhere".');
  });

  it('one fetched from the web is deleted with it when it is removed', async () => {
    const url = web.serve('/marketplace.json', JSON.stringify({ name: 'hosted', owner: { name: 'x' }, plugins: [] }));
    const added = await addMarketplace(url);
    expect(existsSync(added.root)).toBe(true);
    removeMarketplace('hosted');
    expect(existsSync(added.root)).toBe(false);
    // One whose name cannot be taken leaves nothing behind.
    await expect(addMarketplace(web.serve('/direct.json', JSON.stringify({ name: 'direct', owner: { name: 'x' }, plugins: [] })))).rejects.toThrow('A marketplace cannot be called "direct"');
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'marketplaces', 'direct'))).toBe(false);
  });

  it('one from GitHub is named by its repository and branch in the settings of a project', async () => {
    const root = writeFiles(join(workDir, 'gh'), { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'gh', owner: { name: 'x' }, plugins: [{ name: 'kit', source: './plugins/kit' }] }), ...inMarket('kit', kitFiles()) });
    // As if it had been fetched from GitHub: brain's own record of it says so.
    put(join(pluginsHome(), 'marketplaces.json'), JSON.stringify({ gh: { name: 'gh', source: 'https://github.com/acme/tools', root, ref: 'v2' } }));
    await installPlugin('kit@gh', { scope: 'project', cwd: project });
    expect(json(join(project, '.brain', 'settings.json')).extraKnownMarketplaces).toEqual({ gh: { source: { source: 'github', repo: 'acme/tools', ref: 'v2' } } });
  });

  it('the settings of a project can name where a marketplace is in several ways', () => {
    const kinds = {
      str: '/some/where',
      flat: { source: 'directory', path: './m' },
      file: { source: { source: 'file', path: './m/.claude-plugin/marketplace.json' } },
      hub: { source: { source: 'github', repo: 'acme/x', ref: 'v1' } },
      git: { source: { source: 'git', url: 'https://example.com/x.git' } },
      web: { source: { source: 'url', url: 'https://example.com/m.json' } },
      pathless: { source: { source: 'directory' } },
      repoless: { source: { source: 'github' } },
      urlless: { source: { source: 'git' } },
      odd: { source: { source: 'svn' } },
      num: 5,
    };
    put(join(project, '.brain', 'settings.json'), JSON.stringify({ enabledPlugins: Object.fromEntries(Object.keys(kinds).map((name) => [`kit@${name}`, true])), extraKnownMarketplaces: kinds }));
    expect(Object.fromEntries(loadPlugins([], project).missing.map((plugin) => [plugin.id.split('@')[1], plugin.marketplace]))).toEqual({
      str: '/some/where',
      flat: resolve(project, 'm'),
      file: resolve(project, 'm/.claude-plugin/marketplace.json'),
      hub: 'acme/x#v1',
      git: 'https://example.com/x.git',
      web: 'https://example.com/m.json',
      pathless: undefined,
      repoless: undefined,
      urlless: undefined,
      odd: undefined,
      num: undefined,
    });
  });
});

describe('the plugins of a session, the rest', () => {
  it('say what is wrong: a manifest that broke, a plugin the settings name that is not there, an answer a folder of the session needs', async () => {
    const folder = writeFiles(join(workDir, 'kit'), kitFiles());
    await installPlugin(folder);
    put(join(folder, '.claude-plugin', 'plugin.json'), '{ "name": ');
    expect(loadPlugins().problems[0]).toContain('Plugin kit is not loaded: Cannot read');

    // Installing is the user's own step: it is suggested also before the user agreed to the project.
    put(join(project, '.brain', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'ghost@team': true } }));
    expect(loadPlugins([], project).problems).toContain('This project uses the plugin "ghost@team", which is not installed here. Install it with: brain plugin install ghost@team --scope local');

    const asker = writeFiles(join(workDir, 'asker'), kitFiles('asker', '1.0.0', { userConfig: { key: { type: 'string', title: 'Key', description: 'D', required: true } } }));
    expect(loadPlugins([asker]).problems).toContain('The plugin "asker" needs an answer for: key.');
  });
});

describe('the sources of a marketplace, the rest', () => {
  it('a folder of the marketplace has to be in it, and there', async () => {
    await market('team', [{ name: 'out', source: '../elsewhere' }, { name: 'gone', source: './plugins/gone' }]);
    await expect(installPlugin('out@team')).rejects.toThrow('The plugin "out" points outside its marketplace.');
    await expect(installPlugin('gone@team')).rejects.toThrow('The marketplace lists "gone" at ./plugins/gone, which does not exist.');
  });

  it('a link in a plugin may lead within its marketplace, not out of it', async () => {
    const home = writeFiles(join(workDir, 'home'), { '.ssh/id_ed25519': 'secret' });
    const root = await market('team', [{ name: 'kit', source: './plugins/kit' }], { ...inMarket('kit', kitFiles()), 'shared/notes.md': 'shared' });
    symlinkSync(join(root, 'shared'), join(root, 'plugins', 'kit', 'shared'), 'junction');
    expect(await installPlugin('kit@team')).toMatchObject({ id: 'kit@team' });
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'kit', 'shared', 'notes.md'))).toBe(true);

    symlinkSync(join(home, '.ssh'), join(root, 'plugins', 'kit', 'keys'), 'junction');
    await expect(installPlugin('kit@team')).rejects.toThrow(`has a link that leads out of where it came from, or nowhere: ${join(root, 'plugins', 'kit', 'keys')}.`);
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'kit', 'keys'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('what a registry says has to be readable and has to say where the package is', async () => {
    web.serve('/broken', 'not json');
    web.serve('/bare', JSON.stringify({ versions: 'none', 'dist-tags': 'none' }));
    web.serve('/untagged', JSON.stringify({ versions: { '1.0.0': {} } }));
    web.serve('/distless', JSON.stringify({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { shasum: 'x' } } } }));
    web.serve('/nodist', JSON.stringify({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': 'a text' } }));
    const npm = (name: string) => ({ name, source: { source: 'npm', package: name, registry: web.base } });
    await market('team', ['broken', 'bare', 'untagged', 'distless', 'nodist'].map(npm));
    await expect(installPlugin('broken@team')).rejects.toThrow(`What ${web.base} says about the package broken cannot be read:`);
    await expect(installPlugin('bare@team')).rejects.toThrow(`${web.base} has no version of the package bare.`);
    await expect(installPlugin('untagged@team')).rejects.toThrow(`${web.base} has no version of the package untagged.`);
    await expect(installPlugin('distless@team')).rejects.toThrow(`${web.base} does not say where to get distless@1.0.0.`);
    await expect(installPlugin('nodist@team')).rejects.toThrow(`${web.base} does not say where to get nodist@1.0.0.`);
  });

  it('a package is checked with the strongest of the checksums the registry gives', async () => {
    const data = tarball(kitFiles('sums'), 'package/');
    const sum = (algorithm: string) => `${algorithm}-${createHash(algorithm).update(data).digest('base64')}`;
    const tarballUrl = web.serve('/sums.tgz', data);
    const listing = (integrity: string) => JSON.stringify({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: tarballUrl, integrity } } } });
    web.serve('/right', listing(`${sum('sha1')} ${sum('sha512')}`));
    // The weaker sum is right and the stronger wrong: the stronger one counts.
    web.serve('/wrong', listing(`${sum('sha1')} sha512-${createHash('sha512').update('other').digest('base64')}`));
    await market('team', ['right', 'wrong'].map((name) => ({ name, source: { source: 'npm', package: name, registry: web.base } })));
    expect(await installPlugin('right@team')).toMatchObject({ name: 'sums' });
    await expect(installPlugin('wrong@team')).rejects.toThrow('the checksum does not match');
  });

  it('a registry reached over https has its packages fetched over https only', async () => {
    const listing = JSON.stringify({ name: 'kit', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: 'http://registry.example.com/kit-1.0.0.tgz', shasum: 'a'.repeat(40) } } } });
    const server = createHttpsServer({ cert: CERTIFICATE, key: KEY }, (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(listing));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    // The certificate of the test server is its own; nobody vouches for it.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const registry = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await market('team', [{ name: 'kit', source: { source: 'npm', package: 'kit', registry } }]);
      // Refused before anything is fetched from there.
      await expect(installPlugin('kit@team')).rejects.toThrow('http://registry.example.com/kit-1.0.0.tgz is not fetched: plugins are downloaded over https only.');
    } finally {
      if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it('come from the registry npm is set to use, else from npm\'s own', () => {
    expect(npmRegistry({})).toBe('https://registry.npmjs.org');
    expect(npmRegistry({ NPM_CONFIG_REGISTRY: 'https://npm.example.com' })).toBe('https://npm.example.com');
    expect(npmRegistry({ npm_config_registry: 'https://first.example.com', NPM_CONFIG_REGISTRY: 'https://npm.example.com' })).toBe('https://first.example.com');
  });

  it('what is in the way of the file brain keeps with a plugin is cleared away', async () => {
    await market('team', [{ name: 'filed', source: './plugins/filed', description: 'A' }, { name: 'foldered', source: './plugins/foldered', description: 'B' }], {
      ...inMarket('filed', { ...kitFiles('filed'), '.brain-plugin': 'a file where a folder belongs' }),
      ...inMarket('foldered', { ...kitFiles('foldered'), '.brain-plugin/marketplace-entry.json/inner.txt': 'a folder where a file belongs' }),
    });
    for (const name of ['filed', 'foldered']) {
      const installed = await installPlugin(`${name}@team`);
      expect(json(join(installed.root, '.brain-plugin', 'marketplace-entry.json'))).toMatchObject({ name });
    }
  });

  it.runIf(hasGit)('a folder of a Git repository has to be in it', async () => {
    const repo = gitRepository(writeFiles(join(workDir, 'repo'), inMarket('kit', kitFiles('deep'))));
    const url = pathToFileURL(repo).href;
    await market('team', [
      { name: 'deep', source: { source: 'git-subdir', url, path: 'plugins/kit' } },
      { name: 'missing', source: { source: 'git-subdir', url, path: 'plugins/none' } },
    ]);
    expect(await installPlugin('deep@team')).toMatchObject({ name: 'deep' });
    await expect(installPlugin('missing@team')).rejects.toThrow('The plugin "missing" names a folder that is not in its repository.');
    await expect(installPlugin(pathToFileURL(join(workDir, 'no-repo')).href)).rejects.toThrow(/^git clone failed: /);
  });

  it.runIf(hasGit)('a plugin can be a repository of its own, copied without what belongs to Git', async () => {
    const single = gitRepository(writeFiles(join(workDir, 'single'), kitFiles('solo')));
    const installed = await installPlugin(pathToFileURL(single).href);
    expect(installed).toMatchObject({ id: 'solo', root: join(pluginsHome(), 'cache', 'direct', 'solo') });
    expect(existsSync(join(installed.root, '.git'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });
});

describe('downloads, the rest', () => {
  it('say how large in megabytes, refuse what is no address, and take an empty answer as empty', async () => {
    PLUGIN_LIMITS.bytes = MB;
    await expect(loadPluginArchive(web.serve('/big.zip', Buffer.alloc(2 * MB)))).rejects.toThrow('/big.zip is larger than 1 MB; that is more than brain downloads.');
    await expect(loadPluginArchive('https://[bad.zip')).rejects.toThrow('https://[bad.zip is not an address brain can download from.');
    expect(isPluginArchive('https://[bad.zip')).toBe(false);
    await expect(loadPluginArchive(web.serve('/empty.zip', '', { status: 204 }))).rejects.toThrow('/empty.zip is neither a .zip nor a .tar.gz archive.');
  });

  it('say why they failed: nobody answered, or the address led nowhere', async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((done) => closed.close(done));
    await expect(loadPluginArchive(`http://127.0.0.1:${port}/kit.zip`)).rejects.toThrow(/cannot be downloaded: .*ECONNREFUSED/);
    await expect(loadPluginArchive(web.redirect('/nowhere.zip', 'http://['))).rejects.toThrow('/nowhere.zip cannot be downloaded: Invalid URL');
  });

  it('are given up on when the body stops coming', async () => {
    PLUGIN_LIMITS.timeoutMs = 300;
    await expect(loadPluginArchive(web.serve('/stalled.zip', zip(kitFiles()), { stall: true }))).rejects.toThrow('/stalled.zip took longer than 0 seconds to download.');
  });

  it('an archive called nothing but its ending is called "plugin"', async () => {
    expect((await loadPluginArchive(web.serve('/dl/.zip', zip({ 'commands/x.md': 'x' })))).name).toBe('plugin');
  });

  it('an https address does not lead to plain http, not even on this computer', async () => {
    const server = createHttpsServer({ cert: CERTIFICATE, key: KEY }, (_req, res) => res.writeHead(302, { location: `${web.base}/kit.zip` }).end());
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    // The certificate of the test server is its own; nobody vouches for it.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const address = `https://127.0.0.1:${(server.address() as AddressInfo).port}/kit.zip`;
      await expect(loadPluginArchive(address)).rejects.toThrow(`${address} leads from https to an address without it (${web.base}/kit.zip); that is not followed.`);
    } finally {
      if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it('Git that is not there is said to be needed', async () => {
    const saved = process.env.PATH;
    process.env.PATH = '';
    try {
      await expect(installPlugin('https://example.com/acme/kit.git')).rejects.toThrow('Git is needed for this, and it is not installed.');
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('brain plugin, the rest of what it shows', () => {
  it('lists plugins with what decides whether they are on and for whom they are installed', async () => {
    const bare = writeFiles(join(workDir, 'bare'), { '.claude-plugin/plugin.json': JSON.stringify({ name: 'bare' }), 'commands/x.md': 'x' });
    await installPlugin(bare);
    await installPlugin(bare, { scope: 'local', cwd: project });
    const off = writeFiles(join(workDir, 'off'), kitFiles('off'));
    await installPlugin(off);
    switchPlugin('off', false);
    const listed = (await run(['list'])).text;
    expect(listed).toContain(`bare\n    1 skill\n    installed for: you, ${project} (you alone)`);
    expect(listed).toContain('off 1.0.0 (switched off)');
    expect((await run(['details', 'bare'])).text.split('\n')).toEqual(['bare', `From:    ${bare}`, `Folder:  ${bare}`, 'Brings:  1 skill', `Scope:   installed for: you, ${project} (you alone)`, 'Skills (1)  x']);
    expect((await run(['details'])).text).toContain('No plugin "" is installed.');
    await run(['disable', 'bare', '--scope', 'local']);
    expect((await run(['list'])).text).toContain('bare (switched off for you in this project)');
  });

  it('says what it cannot find when nothing is installed', async () => {
    expect((await run(['uninstall', 'kit'])).text).toBe('\nNo plugin "kit" is installed.');
  });

  it('says how to switch on a plugin that starts off in a project, and what an update without a version brings', async () => {
    const quiet = writeFiles(join(workDir, 'quiet'), kitFiles('quiet', '1.0.0', { defaultEnabled: false }));
    expect((await run(['install', quiet, '--scope', 'project'])).text).toContain('It starts switched off. Switch it on with: brain plugin enable quiet --scope project');
    const bare = writeFiles(join(workDir, 'bare'), { '.claude-plugin/plugin.json': JSON.stringify({ name: 'bare' }), 'commands/x.md': 'x' });
    expect((await run(['install', bare])).text).toContain('Installed the plugin "bare": 1 skill.');
    expect((await run(['update', 'bare'])).text).toBe('Updated the plugin "bare".');
    expect((await run(['validate', writeFiles(join(workDir, 'hollow'), { '.claude-plugin/plugin.json': JSON.stringify({ name: 'hollow', version: '1.0.0', description: 'd', author: { name: 'a' } }) })])).text).toBe(
      'Valid. The plugin "hollow" 1.0.0 brings: nothing brain can use.',
    );
  });

  it('installed for a project from a marketplace on the web, it does not warn that others cannot reach the marketplace', async () => {
    const url = web.serve('/marketplace.json', JSON.stringify({ name: 'hosted', owner: { name: 'x' }, plugins: [{ name: 'kit', source: { source: 'archive', url: web.serve('/kit.zip', zip(kitFiles())) } }] }));
    await addMarketplace(url);
    const installed = await run(['install', 'kit@hosted', '--scope', 'project']);
    expect(installed.text).toContain('Installed the plugin "kit@hosted" 1.0.0 for this project');
    expect(installed.text).not.toContain('is a folder on this computer');
  });

  it('marketplaces: none, one whose folder is gone, removing without a name or without plugins', async () => {
    expect((await run(['marketplace'])).text).toBe('No marketplaces were added. Add one with: brain plugin marketplace add <folder or address>');
    expect((await run(['marketplace', 'update'])).text).toBe('There are no marketplaces to update.');
    const root = await market('team', []);
    rmSync(join(root, '.claude-plugin'), { recursive: true });
    expect((await run(['marketplace', 'list'])).text).toContain(`${root} is not a marketplace`);
    expect((await run(['marketplace', 'remove'])).text).toContain('Usage: brain plugin marketplace remove <name> [--plugins]');
    expect((await run(['marketplace', 'remove', 'team', '--plugins'])).text).toBe('Removed the marketplace "team". Nothing was installed from it.');
  });

  it('asks a single question, and needs no answer at once for questions that can wait', async () => {
    const root = writeFiles(join(workDir, 'one'), kitFiles('one', '1.0.0', { userConfig: { tone: { type: 'string', title: 'Tone' } } }));
    const asked = await run(['install', root], project, ['warm']);
    expect(asked.text).toContain('The plugin has a question for you.');
    expect(asked.text).not.toContain('Secret answers');
    await run(['uninstall', 'one']);
    expect((await run(['install', root])).text).not.toContain('It needs answers');
    expect((await run(['configure', 'one'])).text).toContain('tone  not set  Tone');
    expect((await run(['details', 'one'])).text).toContain('Options:  tone = not set');
  });

  it('a question can be interrupted, and a failure that is not about the answer is not taken for one', async () => {
    const root = writeFiles(join(workDir, 'secret'), kitFiles('secret', '1.0.0', { userConfig: { token: { type: 'string', title: 'Token', description: 'D', sensitive: true } } }));
    await installPlugin(root);
    const { term, raw, cancelled } = terminal([
      () => {
        raw.onInterrupt?.();
        // The file of secrets cannot be written: a folder is in its place.
        mkdirSync(join(pluginsHome(), 'secrets.json'), { recursive: true });
        return 's3cret';
      },
    ]);
    const failed = await runPluginCommand(['configure', 'secret'], term, {}, project).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(ConfigError);
    expect(cancelled()).toBe(1);
  });
});
