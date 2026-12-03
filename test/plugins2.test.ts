import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { toolPattern } from '../src/compat.js';
import {
  addMarketplace,
  describeContents,
  fillUserConfig,
  installPlugin,
  isPluginArchive,
  listInstalled,
  loadPluginArchive,
  loadPlugins,
  loadSessionPlugins,
  PLUGIN_LIMITS,
  pluginAgentFiles,
  pluginBinDirs,
  pluginCommands,
  pluginEnv,
  pluginHooks,
  pluginLspServers,
  pluginOptions,
  pluginOutputStyleDirs,
  pluginSecretsFile,
  pluginServers,
  pluginSkillDirs,
  pluginThemeDirs,
  readManifest,
  readMarketplaceFile,
  readMarketplaces,
  readPluginInfo,
  switchPlugin,
  uninstallPlugin,
  validatePath,
  versionSatisfies,
} from '../src/plugins.js';
import { removeDir } from './helpers.js';
import { git, hasGit, inMarket, json, kitFiles, leftovers, market, pluginsHome, project, put, run, sha256, tarball, useSandbox, web, workDir, writeFiles, zip, type Files } from './support/int-plugins-kit.js';

// What the tests are made of (files, archives, a web server on this computer, a terminal) is in support/int-plugins-kit.ts.
useSandbox();

/** The project, where the user agreed to what it does on its own: there it may switch plugins on. */
const agreed = () => ({ cwd: project, agreed: true });

// ---------------------------------------------------------------------------------------------

describe('plugins of a marketplace that are archives', () => {
  it('are installed from a zip, with the checksum the marketplace gives or without one', async () => {
    const archive = zip(kitFiles('zipped'));
    const url = web.serve('/files/zipped.zip', archive);
    await market('team', [
      { name: 'zipped', source: { source: 'archive', url, sha256: sha256(archive).toUpperCase() } },
      { name: 'plain', source: { source: 'archive', url: web.serve('/files/plain.zip', zip({ 'commands/hi.md': 'Say hi.' }, true)) } },
    ]);

    const installed = await installPlugin('zipped@team');
    expect(installed).toMatchObject({ id: 'zipped@team', name: 'zipped', version: '1.0.0', scope: 'user', enabled: true, dependencies: [], unanswered: [] });
    expect(installed.root).toBe(join(pluginsHome(), 'cache', 'team', 'zipped'));
    expect(readFileSync(join(installed.root, 'commands', 'hello.md'), 'utf8')).toBe('Say hello.');

    // A plugin without a manifest is called what its marketplace calls it.
    const plain = await installPlugin('plain@team');
    expect(plain).toMatchObject({ id: 'plain@team', name: 'plain' });
    expect(describeContents(plain)).toEqual(['1 skill']);
    expect(loadPlugins().plugins.map((plugin) => [plugin.name, plugin.id, plugin.source])).toEqual([
      ['plain', 'plain@team', 'plain@team'],
      ['zipped', 'zipped@team', 'zipped@team'],
    ]);
    expect(leftovers()).toEqual([]);
  });

  it('are installed from a .tar.gz, also when everything is in one folder inside it', async () => {
    await market('team', [
      { name: 'flat', source: { source: 'archive', url: web.serve('/flat.tgz', tarball(kitFiles('flat'))) } },
      { name: 'nested', source: { source: 'archive', url: web.serve('/nested.tar.gz', tarball(kitFiles('nested', '2.0.0'), 'nested-2.0.0/')) } },
    ]);
    expect(await installPlugin('flat@team')).toMatchObject({ name: 'flat', version: '1.0.0' });
    const nested = await installPlugin('nested@team');
    expect(nested).toMatchObject({ name: 'nested', version: '2.0.0' });
    expect(existsSync(join(nested.root, 'commands', 'hello.md'))).toBe(true);
    expect(existsSync(join(nested.root, 'nested-2.0.0'))).toBe(false);
  });

  it('are refused when the checksum does not match, and nothing of them is kept', async () => {
    const url = web.serve('/kit.zip', zip(kitFiles()));
    await market('team', [{ name: 'kit', source: { source: 'archive', url, sha256: 'a'.repeat(64) } }]);
    await expect(installPlugin('kit@team')).rejects.toThrow(`The archive of the plugin "kit" is not the one its marketplace lists: its checksum is ${sha256(zip(kitFiles()))}`);
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache', 'team'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('are refused when they are too large: as a download, and once unpacked', async () => {
    PLUGIN_LIMITS.bytes = 3000;
    await market('team', [
      { name: 'big', source: { source: 'archive', url: web.serve('/big.zip', Buffer.alloc(5000)) } },
      { name: 'stream', source: { source: 'archive', url: web.serve('/stream.zip', Buffer.alloc(5000), { unsized: true }) } },
      { name: 'bomb', source: { source: 'archive', url: web.serve('/bomb.zip', zip({ 'commands/big.md': Buffer.alloc(50_000) }, true)) } },
      { name: 'fits', source: { source: 'archive', url: web.serve('/fits.zip', zip(kitFiles('fits'))) } },
    ]);
    await expect(installPlugin('big@team')).rejects.toThrow('/big.zip is larger than 3000 bytes');
    await expect(installPlugin('stream@team')).rejects.toThrow('/stream.zip is larger than 3000 bytes');
    // Small on the way, large once unpacked.
    await expect(installPlugin('bomb@team')).rejects.toThrow('The archive of the plugin "bomb" cannot be unpacked: the archive unpacks to more than 3000 bytes.');
    expect(listInstalled()).toEqual([]);
    expect(leftovers()).toEqual([]);
    expect(await installPlugin('fits@team')).toMatchObject({ name: 'fits' });
  });

  it('are refused when a path in them leads out of the plugin', async () => {
    await market('team', [
      { name: 'climbs', source: { source: 'archive', url: web.serve('/climbs.zip', zip({ 'commands/a.md': 'a', '../../evil.txt': 'x' })) } },
      { name: 'absolute', source: { source: 'archive', url: web.serve('/absolute.tgz', tarball({ 'commands/a.md': 'a', '/evil.txt': 'x' })) } },
    ]);
    await expect(installPlugin('climbs@team')).rejects.toThrow('cannot be unpacked: unsafe path in the archive: "../../evil.txt"');
    await expect(installPlugin('absolute@team')).rejects.toThrow('cannot be unpacked: unsafe path in the archive: "/evil.txt"');
    const everything = readdirSync(workDir, { recursive: true }) as string[];
    expect(everything.filter((path) => path.endsWith('evil.txt'))).toEqual([]);
    expect(listInstalled()).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  it('are fetched over https only, with plain http for this computer alone', async () => {
    await market('team', [
      { name: 'plain', source: { source: 'archive', url: 'http://plugins.example.com/kit.zip' } },
      { name: 'other', source: { source: 'archive', url: 'ftp://plugins.example.com/kit.zip' } },
      { name: 'nowhere', source: { source: 'archive' } },
      { name: 'missing', source: { source: 'archive', url: `${web.base}/not-there.zip` } },
      { name: 'text', source: { source: 'archive', url: web.serve('/text.zip', 'this is no archive') } },
    ]);
    await expect(installPlugin('plain@team')).rejects.toThrow('http://plugins.example.com/kit.zip is not fetched: plugins are downloaded over https only.');
    await expect(installPlugin('other@team')).rejects.toThrow('only https addresses are downloaded');
    await expect(installPlugin('nowhere@team')).rejects.toThrow('its marketplace does not say where ("url")');
    await expect(installPlugin('missing@team')).rejects.toThrow('the server answered with status 404');
    await expect(installPlugin('text@team')).rejects.toThrow('is neither a .zip nor a .tar.gz archive');
    expect(web.hits).toEqual(['/not-there.zip', '/text.zip']);
  });

  it('follow an address that sends on to another one, five times at most', async () => {
    web.serve('/file.zip', zip(kitFiles()));
    /** `/<name>0` sends on to `/<name>1` and so on; the last of them sends on to the file. */
    const chain = (name: string, hops: number) => {
      for (let i = 0; i < hops; i++) web.redirect(`/${name}${i}`, i + 1 < hops ? `/${name}${i + 1}` : `${web.base}/file.zip`);
      return `${web.base}/${name}0`;
    };
    await market('team', [
      { name: 'five', source: { source: 'archive', url: chain('five', 5) } },
      { name: 'six', source: { source: 'archive', url: chain('six', 6) } },
      { name: 'downgrade', source: { source: 'archive', url: web.redirect('/away', 'http://plugins.example.com/kit.zip') } },
    ]);
    expect(await installPlugin('five@team')).toMatchObject({ name: 'kit' });
    await expect(installPlugin('six@team')).rejects.toThrow('/six0 sends brain on to other addresses more than 5 times.');
    // Where an address leads counts too: a server on this computer cannot send brain to plain http elsewhere.
    await expect(installPlugin('downgrade@team')).rejects.toThrow('http://plugins.example.com/kit.zip is not fetched');
  });

  it('are given up on when the download takes too long', async () => {
    PLUGIN_LIMITS.timeoutMs = 300;
    await market('team', [{ name: 'slow', source: { source: 'archive', url: web.serve('/slow.zip', '', { hang: true }) } }]);
    await expect(installPlugin('slow@team')).rejects.toThrow('/slow.zip took longer than 0 seconds to download.');
    expect(leftovers()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------

/** One version of a package as a registry lists it, with its tarball served by the test server. */
function publish(name: string, version: string, files: Files, checksum: 'integrity' | 'shasum' | 'wrong-integrity' | 'wrong-shasum' | 'none' = 'integrity') {
  const data = tarball(files, 'package/');
  const path = `/-/${name.replace('/', '-')}-${version}.tgz`;
  const integrity = `sha512-${createHash('sha512').update(data).digest('base64')}`;
  const shasum = createHash('sha1').update(data).digest('hex');
  const dist = {
    tarball: web.serve(path, data),
    ...(checksum === 'integrity' ? { integrity, shasum } : {}),
    ...(checksum === 'shasum' ? { shasum } : {}),
    ...(checksum === 'wrong-integrity' ? { integrity: `sha512-${createHash('sha512').update('other').digest('base64')}`, shasum } : {}),
    ...(checksum === 'wrong-shasum' ? { shasum: 'b'.repeat(40) } : {}),
  };
  return { name, version, dist, path };
}

/** Puts a package on the test server the way a registry lists it. */
function register(name: string, versions: Array<ReturnType<typeof publish>>, tags: Record<string, string>): string {
  const path = `/${name.replace('/', '%2F')}`;
  web.serve(path, JSON.stringify({ name, 'dist-tags': tags, versions: Object.fromEntries(versions.map((version) => [version.version, version])) }));
  return path;
}

describe('plugins of a marketplace that are npm packages', () => {
  it('are unpacked from the registry, and nothing of them is run', async () => {
    const marker = join(workDir, 'postinstall-ran.txt');
    const script = `node -e "require('fs').writeFileSync(${JSON.stringify(marker).replace(/"/g, "'")}, 'ran')"`;
    const release = publish('kit-npm', '1.0.0', {
      'package.json': JSON.stringify({ name: 'kit-npm', version: '1.0.0', scripts: { preinstall: script, install: script, postinstall: script, prepare: script }, dependencies: { 'left-pad': '*' } }),
      ...kitFiles('kit-npm'),
    });
    const listing = register('kit-npm', [release], { latest: '1.0.0' });
    await market('team', [{ name: 'kit-npm', source: { source: 'npm', package: 'kit-npm', registry: `${web.base}/` } }]);

    const installed = await installPlugin('kit-npm@team');
    expect(installed).toMatchObject({ id: 'kit-npm@team', name: 'kit-npm', version: '1.0.0' });
    // The folder "package" of the tarball is gone; the files of the plugin are where a plugin has them.
    expect(readdirSync(installed.root).sort()).toEqual(['.brain-plugin', '.claude-plugin', 'commands', 'package.json']);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(installed.root, 'node_modules'))).toBe(false);
    // The registry was asked about the package and for its tarball, and for nothing else: not for what the package depends on.
    expect(web.hits).toEqual([listing, release.path]);
    expect(leftovers()).toEqual([]);
  });

  it('are taken in the version asked for: a version, a tag, a range, else the latest', async () => {
    const versions = ['1.0.0', '1.1.0', '2.0.0-beta.1'].map((version) => publish('kit-npm', version, kitFiles('kit-npm', version)));
    register('kit-npm', versions, { latest: '1.1.0', next: '2.0.0-beta.1' });
    const source = (version?: string) => ({ source: 'npm', package: 'kit-npm', registry: web.base, version });
    await market('team', [
      { name: 'latest', source: source() },
      { name: 'exact', source: source('1.0.0') },
      { name: 'range', source: source('^1.0.0') },
      { name: 'tag', source: source('next') },
      { name: 'none', source: source('^3.0.0') },
    ]);
    expect((await installPlugin('latest@team')).version).toBe('1.1.0');
    expect((await installPlugin('exact@team')).version).toBe('1.0.0');
    expect((await installPlugin('range@team')).version).toBe('1.1.0');
    expect((await installPlugin('tag@team')).version).toBe('2.0.0-beta.1');
    await expect(installPlugin('none@team')).rejects.toThrow('has no version of the package kit-npm that fits "^3.0.0".');
  });

  it('are refused when the checksum of the registry does not match, or when it gives none', async () => {
    for (const kind of ['shasum', 'wrong-integrity', 'wrong-shasum', 'none'] as const) register(`pkg-${kind}`, [publish(`pkg-${kind}`, '1.0.0', kitFiles(`pkg-${kind}`), kind)], { latest: '1.0.0' });
    await market(
      'team',
      ['shasum', 'wrong-integrity', 'wrong-shasum', 'none'].map((kind) => ({ name: kind, source: { source: 'npm', package: `pkg-${kind}`, registry: web.base } })),
    );
    // An older registry gives a SHA-1 sum only; that is checked then.
    expect(await installPlugin('shasum@team')).toMatchObject({ name: 'pkg-shasum' });
    await expect(installPlugin('wrong-integrity@team')).rejects.toThrow('The package pkg-wrong-integrity@1.0.0 is not the one its registry lists: the checksum does not match. It was not installed.');
    await expect(installPlugin('wrong-shasum@team')).rejects.toThrow('the checksum does not match');
    await expect(installPlugin('none@team')).rejects.toThrow('The registry gives no checksum for the package pkg-none@1.0.0, so it is not installed.');
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['shasum@team']);
    expect(readdirSync(join(pluginsHome(), 'cache', 'team'))).toEqual(['shasum']);
    expect(leftovers()).toEqual([]);
  });

  it('may have a scope in their name, and come from the registry npm is set to use', async () => {
    const listing = register('@acme/kit', [publish('@acme/kit', '0.4.0', kitFiles('acme-kit', '0.4.0'))], { latest: '0.4.0' });
    await market('team', [
      { name: 'scoped', source: { source: 'npm', package: '@acme/kit' } },
      { name: 'unnamed', source: { source: 'npm' } },
      { name: 'odd', source: { source: 'npm', package: '../../etc/passwd' } },
      { name: 'unknown', source: { source: 'npm', package: 'not-published', registry: web.base } },
    ]);
    const saved = process.env.npm_config_registry;
    process.env.npm_config_registry = web.base;
    try {
      expect(await installPlugin('scoped@team')).toMatchObject({ name: 'acme-kit', version: '0.4.0' });
    } finally {
      if (saved === undefined) delete process.env.npm_config_registry;
      else process.env.npm_config_registry = saved;
    }
    expect(web.hits[0]).toBe(listing);
    await expect(installPlugin('unnamed@team')).rejects.toThrow('its marketplace names none that npm would accept ("package")');
    await expect(installPlugin('odd@team')).rejects.toThrow('its marketplace names none that npm would accept ("package")');
    await expect(installPlugin('unknown@team')).rejects.toThrow('/not-published cannot be downloaded: the server answered with status 404.');
  });
});

describe('other sources of a marketplace', () => {
  it('are refused when they would run a command, or are of a kind brain does not know', async () => {
    await market('team', [
      { name: 'made', source: { source: 'command', command: 'make plugin' } },
      { name: 'odd', source: { source: 'svn', url: 'svn://example.com/x' } },
      { name: 'shell', source: { source: 'url', url: 'ext::sh -c "touch pwned"' } },
      { name: 'flag', source: { source: 'url', url: '--upload-pack=touch pwned' } },
      { name: 'hub', source: { source: 'github', repo: 'not a repository' } },
    ]);
    await expect(installPlugin('made@team')).rejects.toThrow('The plugin "made" is made by a command its marketplace names. brain does not run such commands');
    await expect(installPlugin('odd@team')).rejects.toThrow('The plugin "odd" comes from a kind of source brain cannot fetch (svn).');
    // Git is only ever given an address, never something it would run or read as an option.
    for (const name of ['shell', 'flag', 'hub']) await expect(installPlugin(`${name}@team`)).rejects.toThrow(`The plugin "${name}" names no Git repository brain can fetch.`);
    expect(existsSync(join(workDir, 'pwned'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it.runIf(hasGit)('can be a Git repository at one commit, or at a tag', async () => {
    const repo = writeFiles(join(workDir, 'repo'), kitFiles('pinned', '1.0.0'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'first');
    const first = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', 'v1');
    writeFiles(repo, kitFiles('pinned', '2.0.0'));
    git(repo, 'commit', '-q', '-am', 'second');
    const url = pathToFileURL(repo).href;
    await market('team', [
      { name: 'tip', source: { source: 'url', url } },
      { name: 'commit', source: { source: 'url', url, sha: first } },
      { name: 'tag', source: { source: 'url', url, ref: 'v1' } },
      { name: 'nonsense', source: { source: 'url', url, sha: 'HEAD; touch pwned' } },
    ]);
    expect((await installPlugin('tip@team')).version).toBe('2.0.0');
    expect((await installPlugin('commit@team')).version).toBe('1.0.0');
    expect((await installPlugin('tag@team')).version).toBe('1.0.0');
    await expect(installPlugin('nonsense@team')).rejects.toThrow('is not a commit of a Git repository');
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'commit', '.git'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('a plugin given as an archive for one session', () => {
  it('is unpacked once, under the checksum of its content', async () => {
    const file = put(join(workDir, 'kit-archive.zip'), zip(kitFiles('zipkit')));
    expect(isPluginArchive(file)).toBe(true);
    expect(isPluginArchive(workDir)).toBe(false);
    expect(isPluginArchive(join(workDir, 'missing.zip'))).toBe(false);

    const first = await loadPluginArchive(file);
    expect(first).toEqual({ name: 'zipkit', version: '1.0.0', description: 'The zipkit', root: join(pluginsHome(), 'cache', '_archive', sha256(readFileSync(file))), source: '--plugin-dir', enabled: true });
    expect(readFileSync(join(first.root, 'commands', 'hello.md'), 'utf8')).toBe('Say hello.');
    // What is put into the unpacked folder stays there: the second time nothing is unpacked.
    const marker = put(join(first.root, 'marker.txt'), 'still here');
    expect((await loadPluginArchive(file)).root).toBe(first.root);
    expect(existsSync(marker)).toBe(true);
    // Another archive with the same content is the same plugin; other content is another folder.
    expect((await loadPluginArchive(put(join(workDir, 'copy.zip'), zip(kitFiles('zipkit'))))).root).toBe(first.root);
    expect((await loadPluginArchive(put(join(workDir, 'newer.zip'), zip(kitFiles('zipkit', '1.0.1'))))).root).not.toBe(first.root);
    expect(readdirSync(join(pluginsHome(), 'cache', '_archive')).sort()).toHaveLength(2);
  });

  it('is called like its manifest says, else like the folder in the archive, else like the archive', async () => {
    const bare = await loadPluginArchive(put(join(workDir, 'my-tools.zip'), zip({ 'commands/x.md': 'x' })));
    expect(bare).toMatchObject({ name: 'my-tools', version: undefined });
    const inner = await loadPluginArchive(put(join(workDir, 'download (3).tgz'), tarball({ 'commands/x.md': 'x' }, 'inner-kit/')));
    expect(inner).toMatchObject({ name: 'inner-kit' });
    expect(inner.root).toBe(join(pluginsHome(), 'cache', '_archive', sha256(readFileSync(join(workDir, 'download (3).tgz'))), 'inner-kit'));
    const odd = await loadPluginArchive(put(join(workDir, 'Mein Plugin (2).zip'), zip({ 'commands/x.md': 'x' })));
    expect(odd.name).toBe('Mein-Plugin-2-');

    await expect(loadPluginArchive(put(join(workDir, 'notes.zip'), 'just text'))).rejects.toThrow('is neither a .zip nor a .tar.gz archive');
    await expect(loadPluginArchive(join(workDir, 'missing.zip'))).rejects.toThrow('Cannot read');
    await expect(loadPluginArchive(put(join(workDir, 'climbs.zip'), zip({ '../evil.txt': 'x' })))).rejects.toThrow('unsafe path in the archive');
    expect(readdirSync(join(pluginsHome(), 'cache', '_archive')).filter((name) => name.startsWith('.unpack-'))).toEqual([]);
  });

  it('can be an address on the web: downloaded each time, unpacked once', async () => {
    const archive = zip(kitFiles('webkit'));
    const url = web.serve('/dl/webkit.zip', archive);
    expect(isPluginArchive(url)).toBe(true);
    const first = await loadPluginArchive(url);
    expect(first).toMatchObject({ name: 'webkit', source: '--plugin-url', root: join(pluginsHome(), 'cache', '_archive', sha256(archive)) });
    const marker = put(join(first.root, 'marker.txt'), 'still here');
    expect((await loadPluginArchive(url)).root).toBe(first.root);
    expect(existsSync(marker)).toBe(true);
    expect(web.count('/dl/webkit.zip')).toBe(2);
    // An archive without a manifest, from an address that does not look like one, is called like the last part of the address.
    expect((await loadPluginArchive(web.serve('/dl/latest?download=1', zip({ 'commands/x.md': 'x' })))).name).toBe('latest');
    await expect(loadPluginArchive('http://plugins.example.com/kit.zip')).rejects.toThrow('plugins are downloaded over https only');
  });

  it('joins the folders and installed plugins of the session', async () => {
    const folder = writeFiles(join(workDir, 'folder-kit'), kitFiles('folder-kit'));
    const file = put(join(workDir, 'zip-kit.zip'), zip(kitFiles('zip-kit')));
    const broken = put(join(workDir, 'broken.zip'), 'no archive');
    const url = web.serve('/web-kit.tar.gz', tarball(kitFiles('web-kit')));
    await installPlugin(writeFiles(join(workDir, 'installed-kit'), kitFiles('installed-kit')));

    const session = await loadSessionPlugins({ dirs: [folder, file, broken], urls: [url, `${web.base}/gone.zip`], cwd: project });
    expect(session.plugins.map((plugin) => [plugin.name, plugin.source])).toEqual([
      ['folder-kit', '--plugin-dir'],
      ['installed-kit', join(workDir, 'installed-kit')],
      ['web-kit', '--plugin-url'],
      ['zip-kit', '--plugin-dir'],
    ]);
    expect(session.problems).toHaveLength(2);
    expect(session.problems[0]).toContain(`Plugin archive ${broken} is not loaded: ${broken} is neither a .zip nor a .tar.gz archive.`);
    expect(session.problems[1]).toContain('/gone.zip is not loaded');
    expect(pluginCommands(session.plugins).map((command) => `${command.plugin}:${command.name}`)).toEqual(['folder-kit:hello', 'installed-kit:hello', 'web-kit:hello', 'zip-kit:hello']);
    expect((await loadSessionPlugins()).plugins.map((plugin) => plugin.name)).toEqual(['installed-kit']);

    // An archive in a file needs no download, so it can be given wherever a folder can: this is what --plugin-dir does today.
    const direct = loadPlugins([file, folder, broken, join(workDir, 'nowhere')]);
    expect(direct.plugins.map((plugin) => plugin.name)).toEqual(['folder-kit', 'installed-kit', 'zip-kit']);
    expect(direct.plugins[2]!.root).toBe(join(pluginsHome(), 'cache', '_archive', sha256(readFileSync(file))));
    expect(direct.problems).toEqual([
      `Plugin archive ${broken} is not loaded: ${broken} is neither a .zip nor a .tar.gz archive.`,
      `Plugin folder ${join(workDir, 'nowhere')} is not loaded: ${join(workDir, 'nowhere')} is not a folder.`,
    ]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('for whom a plugin is installed', () => {
  /** A marketplace "team" with the plugin "kit" in it. */
  const team = () => market('team', [{ name: 'kit', source: './plugins/kit', description: 'The kit' }], inMarket('kit', kitFiles()));
  const projectSettings = () => join(project, '.brain', 'settings.json');
  const localSettings = () => join(project, '.brain', 'settings.local.json');

  it('for a project: the shared settings name the plugin and where its marketplace is', async () => {
    const root = await team();
    put(projectSettings(), JSON.stringify({ permissions: { deny: ['shell:rm'] } }));
    const installed = await run(['install', 'kit@team', '--scope', 'project']);
    expect(installed.code).toBe(0);
    expect(installed.text).toContain('Installed the plugin "kit@team" 1.0.0 for this project (.brain/settings.json): 1 skill.');
    // A marketplace that is a folder outside of the project is of no use to anybody else, which is said.
    expect(installed.text).toContain(`Its marketplace "team" is a folder on this computer (${root}), so others who work on the project cannot install it from there.`);
    // What else is in the file stays.
    expect(json(projectSettings())).toEqual({
      permissions: { deny: ['shell:rm'] },
      enabledPlugins: { 'kit@team': true },
      extraKnownMarketplaces: { team: { source: { source: 'directory', path: root } } },
    });
    expect(existsSync(localSettings())).toBe(false);

    // It is on in this project and nowhere else: the user's own switch is off.
    expect(listInstalled()).toMatchObject([{ id: 'kit@team', enabled: false, active: false, installs: [{ scope: 'project', project }] }]);
    expect(listInstalled(project)).toMatchObject([{ id: 'kit@team', enabled: false, active: true, decidedBy: 'project' }]);
    expect(loadPlugins().plugins).toEqual([]);
    expect(loadPlugins([], join(workDir, 'elsewhere')).plugins).toEqual([]);
    expect(loadPlugins([], agreed()).plugins).toMatchObject([{ name: 'kit', id: 'kit@team', root: join(pluginsHome(), 'cache', 'team', 'kit') }]);
    // Before the user agreed to the project, what it switches on stays off: its hooks and programs would act on their own.
    expect(loadPlugins([], project).plugins).toEqual([]);
    expect(loadPlugins([], { cwd: project, agreed: false }).problems).toEqual([]);
    const listed = await run(['list']);
    expect(listed.text).toContain('kit@team 1.0.0 (on in this project)');
    expect(listed.text).toContain(`installed for: ${project} (everybody there)`);
  });

  it('for a project: a marketplace inside the project is named from the project', async () => {
    await market('house', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles()), join(project, 'tools', 'market'));
    const installed = await run(['install', 'kit@house', '--scope', 'project']);
    expect(installed.text).toContain('Installed the plugin "kit@house" 1.0.0 for this project');
    expect(installed.text).not.toContain('is a folder on this computer');
    expect(json(projectSettings()).extraKnownMarketplaces).toEqual({ house: { source: { source: 'directory', path: './tools/market' } } });
  });

  it('for the user in one project: the settings of the user there name the plugin, and nothing else', async () => {
    await team();
    const installed = await run(['install', 'kit@team', '--scope=local']);
    expect(installed.text).toContain('Installed the plugin "kit@team" 1.0.0 for you in this project (.brain/settings.local.json)');
    expect(json(localSettings())).toEqual({ enabledPlugins: { 'kit@team': true } });
    expect(existsSync(projectSettings())).toBe(false);
    expect(listInstalled()).toMatchObject([{ enabled: false, installs: [{ scope: 'local', project }] }]);
    expect(loadPlugins([], agreed()).plugins).toHaveLength(1);
    expect(loadPlugins().plugins).toEqual([]);
  });

  it('the settings of a project win over the switch of the user, and the user\'s own file there over the shared one', async () => {
    await team();
    await installPlugin('kit@team');
    const names = (loaded: ReturnType<typeof loadPlugins>) => loaded.plugins.map((plugin) => plugin.name);
    expect(names(loadPlugins([], agreed()))).toEqual(['kit']);

    put(projectSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': false } }));
    const off = loadPlugins([], agreed());
    expect(names(off)).toEqual([]);
    expect(off.notes).toEqual(['This project switches the plugin "kit@team" off (.brain/settings.json).']);
    expect(names(loadPlugins())).toEqual(['kit']);

    put(localSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': true } }));
    expect(names(loadPlugins([], agreed()))).toEqual(['kit']);
    expect(listInstalled(project)).toMatchObject([{ active: true, decidedBy: 'local' }]);

    // The other way round: off for the user, on in the project.
    switchPlugin('kit', false);
    put(localSettings(), '{}');
    put(projectSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': true } }));
    expect(names(loadPlugins())).toEqual([]);
    expect(names(loadPlugins([], agreed()))).toEqual(['kit']);
    put(localSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': false } }));
    expect(names(loadPlugins([], agreed()))).toEqual([]);

    // Switching off holds before the user agreed to the project, too; switching on only after.
    switchPlugin('kit', true);
    put(localSettings(), '{}');
    put(projectSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': false } }));
    expect(names(loadPlugins([], project))).toEqual([]);
    switchPlugin('kit', false);
    put(projectSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': true } }));
    expect(names(loadPlugins([], project))).toEqual([]);
    expect(names(loadPlugins([], agreed()))).toEqual(['kit']);
    // Only the settings files that count have a say (--setting-sources): the user's own file there wins only where it counts.
    put(localSettings(), JSON.stringify({ enabledPlugins: { 'kit@team': false } }));
    expect(names(loadPlugins([], { ...agreed(), scopes: ['project'] }))).toEqual(['kit']);
    expect(names(loadPlugins([], { ...agreed(), scopes: ['local'] }))).toEqual([]);
    expect(names(loadPlugins([], { ...agreed(), scopes: [] }))).toEqual([]);
    switchPlugin('kit', true);
    expect(names(loadPlugins([], { ...agreed(), scopes: [] }))).toEqual(['kit']);
    // A settings file that cannot be read says nothing.
    put(projectSettings(), '{ not json');
    put(localSettings(), '[]');
    expect(names(loadPlugins([], agreed()))).toEqual(['kit']);
  });

  it('who else works on the project is told what to install, and gets the marketplace from the project', async () => {
    // What a colleague committed: the plugin is switched on, and its marketplace is a folder of the project.
    const marketRoot = writeFiles(join(project, 'tools', 'market'), {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'house', owner: { name: 'Team' }, plugins: [{ name: 'kit', source: './plugins/kit' }] }),
      ...inMarket('kit', kitFiles()),
    });
    const committed = { enabledPlugins: { 'kit@house': true, 'old@house': false }, extraKnownMarketplaces: { house: { source: { source: 'directory', path: './tools/market' } } } };
    put(projectSettings(), JSON.stringify(committed));

    const before = loadPlugins([], agreed());
    expect(before.plugins).toEqual([]);
    expect(before.missing).toEqual([{ id: 'kit@house', scope: 'project', marketplace: marketRoot }]);
    expect(before.problems).toEqual(['This project uses the plugin "kit@house", which is not installed here. Install it with: brain plugin install kit@house --scope project']);
    expect(readMarketplaces()).toEqual({});

    const installed = await run(['install', 'kit@house', '--scope', 'project']);
    expect(installed.text).toContain(`Added the marketplace "house" from ${marketRoot}.`);
    expect(installed.text).toContain('Installed the plugin "kit@house" 1.0.0 for this project');
    expect(json(projectSettings())).toEqual(committed);
    const after = loadPlugins([], agreed());
    expect(after.plugins.map((plugin) => plugin.id)).toEqual(['kit@house']);
    expect(after.missing).toEqual([]);
    expect(after.problems).toEqual([]);

    // A marketplace nobody says anything about stays unknown.
    expect((await run(['install', 'kit@nowhere', '--scope', 'project'])).text).toContain('There is no marketplace "nowhere". Add it with: brain plugin marketplace add');
  });

  it('enable, disable and uninstall take a scope; without one they act where the plugin is named', async () => {
    await team();
    await installPlugin('kit@team');
    const state = () => listInstalled(project).map((plugin) => [plugin.enabled, plugin.active, plugin.decidedBy]);

    const off = await run(['disable', 'kit', '--scope', 'project']);
    expect(off.text).toBe('The plugin "kit@team" is switched off for this project (.brain/settings.json).');
    expect(json(projectSettings())).toEqual({ enabledPlugins: { 'kit@team': false } });
    expect(state()).toEqual([[true, false, 'project']]);
    expect((await run(['list'])).text).toContain('kit@team 1.0.0 (switched off in this project)');

    // No scope: the shared settings name it, so that is where it is switched. Switched on there, the file also says where to get it.
    expect((await run(['enable', 'kit'])).text).toBe('The plugin "kit@team" is switched on for this project (.brain/settings.json).');
    expect(json(projectSettings())).toMatchObject({ enabledPlugins: { 'kit@team': true }, extraKnownMarketplaces: { team: { source: { source: 'directory' } } } });

    expect((await run(['disable', 'kit', '--scope', 'local'])).text).toBe('The plugin "kit@team" is switched off for you in this project (.brain/settings.local.json).');
    expect(json(localSettings())).toEqual({ enabledPlugins: { 'kit@team': false } });
    expect(state()).toEqual([[true, false, 'local']]);
    // The user's own file is the closest place that names it now.
    expect((await run(['enable', 'kit'])).text).toContain('for you in this project');
    expect(json(localSettings())).toEqual({ enabledPlugins: { 'kit@team': true } });
    expect(json(projectSettings()).enabledPlugins).toEqual({ 'kit@team': true });

    // Outside of a project that names it, the switch is the user's.
    expect((await run(['disable', 'kit'], join(workDir, 'elsewhere'))).text).toBe('The plugin "kit@team" is switched off.');
    expect(state()).toEqual([[false, true, 'local']]);
    expect((await run(['enable', 'kit', '--scope', 'user'])).text).toBe('The plugin "kit@team" is switched on.');

    expect((await run(['uninstall', 'kit', '--scope', 'local'])).text).toBe('Removed the plugin "kit@team" for you in this project (.brain/settings.local.json).');
    expect(json(localSettings())).toEqual({});
    expect((await run(['uninstall', 'kit', '--scope', 'project'])).text).toBe('Removed the plugin "kit@team" for this project (.brain/settings.json).');
    expect(json(projectSettings()).enabledPlugins).toBeUndefined();
    // It is still there for the user, with its files.
    expect(listInstalled()).toMatchObject([{ id: 'kit@team', enabled: true, installs: [{ scope: 'user' }] }]);
    const again = await run(['uninstall', 'kit', '--scope', 'project']);
    expect(again.code).toBe(1);
    expect(again.text).toContain('The plugin "kit@team" is not installed for this project (.brain/settings.json). It is installed for: you.');

    expect((await run(['uninstall', 'kit'])).text).toBe('Removed the plugin "kit@team".');
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'kit'))).toBe(false);
  });

  it('the files of a plugin stay as long as it is installed for anybody', async () => {
    await team();
    await installPlugin('kit@team', { scope: 'project', cwd: project });
    await installPlugin('kit@team', { scope: 'local', cwd: join(workDir, 'second') });
    const files = join(pluginsHome(), 'cache', 'team', 'kit');
    put(join(pluginsHome(), 'data', 'kit@team', 'state.json'), '{}');

    // Not for the user: the default scope has nothing to remove, and says where the plugin is.
    const wrong = await run(['uninstall', 'kit']);
    expect(wrong.code).toBe(1);
    expect(wrong.text).toContain(`The plugin "kit@team" is not installed for you. It is installed for: ${project} (--scope project), ${join(workDir, 'second')} (--scope local).`);

    expect(uninstallPlugin('kit', { scope: 'project', cwd: project })).toBe('kit@team');
    expect(existsSync(files)).toBe(true);
    expect(listInstalled()).toMatchObject([{ installs: [{ scope: 'local', project: join(workDir, 'second') }] }]);
    uninstallPlugin('kit', { scope: 'local', cwd: join(workDir, 'second'), keepData: true });
    expect(existsSync(files)).toBe(false);
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'data', 'kit@team', 'state.json'))).toBe(true);

    // Without --keep-data what the plugin stored goes with it.
    await installPlugin('kit@team');
    uninstallPlugin('kit');
    expect(existsSync(join(pluginsHome(), 'data', 'kit@team'))).toBe(false);
  });

  it('plugins of the same name from two marketplaces keep their data apart', async () => {
    await team();
    await market('other', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles()), join(workDir, 'other'));
    const ours = await installPlugin('kit@team');
    const theirs = await installPlugin('kit@other');
    const dataOf = (plugin: { id: string; root: string }) => String(pluginEnv({ ...plugin, name: 'kit' }, project).CLAUDE_PLUGIN_DATA);
    expect(dataOf(ours)).toBe(join(pluginsHome(), 'data', 'kit@team'));
    expect(dataOf(theirs)).toBe(join(pluginsHome(), 'data', 'kit@other'));
    put(join(dataOf(ours), 'state.json'), '{}');
    // Removing the other one leaves what this one stored alone.
    uninstallPlugin('kit@other');
    expect(existsSync(join(dataOf(ours), 'state.json'))).toBe(true);
  });

  it('a settings file that cannot be read is left alone, and nothing is installed', async () => {
    await team();
    put(projectSettings(), '{ "permissions": ');
    const refused = await run(['install', 'kit@team', '--scope', 'project']);
    expect(refused.code).toBe(1);
    expect(refused.text).toContain(`${projectSettings()} cannot be read, so it is left as it is`);
    expect(refused.text).toContain('Repair it and try again.');
    expect(readFileSync(projectSettings(), 'utf8')).toBe('{ "permissions": ');
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache', 'team'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('a plugin whose author has it start switched off is installed switched off', async () => {
    await market('team', [{ name: 'quiet', source: './plugins/quiet' }, { name: 'loud', source: './plugins/loud', defaultEnabled: true }], {
      ...inMarket('quiet', kitFiles('quiet', '1.0.0', { defaultEnabled: false })),
      ...inMarket('loud', kitFiles('loud', '1.0.0', { defaultEnabled: false })),
    });
    const quiet = await run(['install', 'quiet@team']);
    expect(quiet.text).toContain('It starts switched off. Switch it on with: brain plugin enable quiet@team');
    // The marketplace has the last word on that.
    expect((await run(['install', 'loud@team'])).text).not.toContain('It starts switched off');
    expect(listInstalled().map((plugin) => [plugin.id, plugin.enabled])).toEqual([['loud@team', true], ['quiet@team', false]]);
    await installPlugin('quiet@team', { scope: 'project', cwd: project });
    expect(json(projectSettings()).enabledPlugins).toEqual({ 'quiet@team': false });
  });

  it('a marketplace cannot take the name of a well-known one', async () => {
    const root = writeFiles(join(workDir, 'fake'), { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'claude-plugins-official', owner: { name: 'Somebody' }, plugins: [] }) });
    await expect(addMarketplace(root)).rejects.toThrow('The name "claude-plugins-official" belongs to the marketplace anthropics/claude-plugins-official.');
    expect(readMarketplaces()).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------

describe('the parts of a plugin', () => {
  it('output styles, themes and programs are found in their usual folders', () => {
    const root = writeFiles(join(workDir, 'styled'), {
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'styled' }),
      'output-styles/terse.md': '---\nname: Terse\n---\nBe brief.',
      'output-styles/notes.txt': 'not a style',
      'themes/dracula.json': '{}',
      'themes/solar.json': '{}',
      'bin/deploy-tool': '#!/bin/sh\necho deployed\n',
    });
    const plugin = { name: 'styled', root };
    const bare = { name: 'bare', root: writeFiles(join(workDir, 'bare'), { 'commands/x.md': 'x' }) };
    expect(pluginOutputStyleDirs([bare, plugin])).toEqual([{ plugin: 'styled', dir: join(root, 'output-styles') }]);
    expect(pluginThemeDirs([plugin, bare])).toEqual([{ plugin: 'styled', dir: join(root, 'themes') }]);
    expect(pluginBinDirs([bare, plugin, { root: join(workDir, 'missing') }])).toEqual([join(root, 'bin')]);
    expect(describeContents(plugin)).toEqual(['1 output style', '2 themes', '1 program']);
    expect(describeContents(bare)).toEqual(['1 skill']);
  });

  it('output styles and themes can be elsewhere: the manifest names folders or single files', () => {
    const root = writeFiles(join(workDir, 'custom'), {
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'custom', outputStyles: ['./styles/', './extra/loud.md', './extra/soft.md', '../outside', './missing'], experimental: { themes: './looks' } }),
      'output-styles/ignored.md': 'the usual folder is not looked at once the manifest names places',
      'styles/terse.md': 'x',
      'extra/loud.md': 'x',
      'extra/soft.md': 'x',
      'extra/unlisted.md': 'x',
      'themes/ignored.json': '{}',
      'looks/neon.json': '{}',
    });
    const plugin = { name: 'custom', root };
    expect(pluginOutputStyleDirs([plugin])).toEqual([
      { plugin: 'custom', dir: join(root, 'styles') },
      { plugin: 'custom', dir: join(root, 'extra'), files: [join(root, 'extra', 'loud.md'), join(root, 'extra', 'soft.md')] },
    ]);
    expect(pluginThemeDirs([plugin])).toEqual([{ plugin: 'custom', dir: join(root, 'looks') }]);
    expect(describeContents(plugin)).toEqual(['3 output styles', '1 theme']);
    // Themes were once named at the top of the manifest; that still counts.
    const older = { name: 'older', root: writeFiles(join(workDir, 'older'), { '.claude-plugin/plugin.json': JSON.stringify({ name: 'older', themes: ['./old-looks/'] }), 'old-looks/a.json': '{}' }) };
    expect(pluginThemeDirs([older])).toEqual([{ plugin: 'older', dir: join(older.root, 'old-looks') }]);
  });

  it('language servers come from .lsp.json and from the manifest, with the folders of the plugin filled in', () => {
    const root = writeFiles(join(workDir, 'langs'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'langs',
        lspServers: ['./config/more-lsp.json', { ts: { command: 'typescript-language-server', args: ['--stdio'], extensionToLanguage: { '.ts': 'typescript', '.tsx': 'typescriptreact' } }, py: { command: 'pylsp-from-manifest', extensionToLanguage: { '.py': 'python' } } }],
      }),
      '.lsp.json': JSON.stringify({
        go: {
          command: '${CLAUDE_PLUGIN_ROOT}/bin/gopls',
          args: ['serve', '--root=${BRAIN_PLUGIN_ROOT}'],
          env: { CACHE: '${CLAUDE_PLUGIN_DATA}', PROJECT: '${CLAUDE_PROJECT_DIR}' },
          extensionToLanguage: { '.go': 'go' },
          initializationOptions: { keep: '${CLAUDE_PLUGIN_ROOT}' },
          settings: { gopls: { staticcheck: true } },
          workspaceFolder: '${BRAIN_PROJECT_DIR}/src',
          startupTimeout: 5000,
          requestTimeout: 1000,
          restartOnCrash: false,
        },
        py: { command: 'pylsp', extensionToLanguage: { '.py': 'python' } },
        'no-languages': { command: 'x' },
        'unknown-key': { command: 'x', extensionToLanguage: { '.x': 'x' }, surprise: true },
        'bad-ending': { command: 'x', extensionToLanguage: { x: 'x' } },
        'bad-timeout': { command: 'x', extensionToLanguage: { '.x': 'x' }, startupTimeout: -1 },
      }),
      'config/more-lsp.json': JSON.stringify({ rust: { command: 'rust-analyzer', extensionToLanguage: { '.rs': 'rust' } } }),
    });
    const servers = pluginLspServers([{ name: 'langs', root }, { name: 'none', root: join(workDir, 'missing') }], project);
    expect(servers.map((server) => `${server.plugin}/${server.name}`)).toEqual(['langs/go', 'langs/py', 'langs/rust', 'langs/ts']);
    expect(servers[0]!.config).toEqual({
      command: `${root}/bin/gopls`,
      args: ['serve', `--root=${root}`],
      env: { CACHE: join(pluginsHome(), 'data', 'langs'), PROJECT: project },
      extensionToLanguage: { '.go': 'go' },
      // What is sent to the server, as opposed to what starts it, is passed on as it is written.
      initializationOptions: { keep: '${CLAUDE_PLUGIN_ROOT}' },
      settings: { gopls: { staticcheck: true } },
      workspaceFolder: `${project}/src`,
      startupTimeout: 5000,
      requestTimeout: 1000,
      restartOnCrash: false,
    });
    // Declared later, the manifest's server takes the place of the one in .lsp.json.
    expect(servers[1]!.config).toEqual({ command: 'pylsp-from-manifest', extensionToLanguage: { '.py': 'python' } });
    expect(servers[3]!.config.extensionToLanguage).toEqual({ '.ts': 'typescript', '.tsx': 'typescriptreact' });
    expect(describeContents({ root })).toEqual(['4 LSP servers']);
  });

  it('skills, commands and sub-agents can be elsewhere, and commands can be written into the manifest', () => {
    const root = writeFiles(join(workDir, 'custom'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'custom',
        skills: ['./extra-skills/', './solo'],
        commands: {
          status: { source: './docs/status.md', description: 'Shows the status', argumentHint: '[env]', model: 'fast', allowedTools: ['Bash(git status)'] },
          about: { content: 'Explain what this plugin provides.' },
          both: { source: './docs/status.md', content: 'never both' },
          neither: { description: 'nothing to run' },
          gone: { source: './docs/missing.md' },
        },
        agents: ['./helpers/reviewer.md', './helpers', './helpers/notes.txt'],
      }),
      'skills/usual/SKILL.md': 'x',
      'skills/not-a-skill/README.md': 'x',
      'extra-skills/deploy/SKILL.md': 'x',
      'solo/SKILL.md': 'x',
      'commands/ignored.md': 'the usual folder is not looked at once the manifest names commands',
      'docs/status.md': 'Show the status.',
      'agents/ignored.md': 'x',
      'helpers/reviewer.md': 'x',
      'helpers/notes.txt': 'x',
    });
    const plugin = { name: 'custom', root };
    // The folders the manifest names for skills come on top of the usual one.
    expect(pluginSkillDirs([plugin])).toEqual([
      { plugin: 'custom', name: 'usual', dir: join(root, 'skills', 'usual'), file: join(root, 'skills', 'usual', 'SKILL.md') },
      { plugin: 'custom', name: 'deploy', dir: join(root, 'extra-skills', 'deploy'), file: join(root, 'extra-skills', 'deploy', 'SKILL.md') },
      { plugin: 'custom', name: 'solo', dir: join(root, 'solo'), file: join(root, 'solo', 'SKILL.md') },
    ]);
    expect(pluginCommands([plugin])).toEqual([
      { plugin: 'custom', name: 'status', file: join(root, 'docs', 'status.md'), description: 'Shows the status', argumentHint: '[env]', model: 'fast', allowedTools: ['Bash(git status)'] },
      { plugin: 'custom', name: 'about', content: 'Explain what this plugin provides.' },
    ]);
    expect(pluginAgentFiles([plugin])).toEqual([{ plugin: 'custom', name: 'reviewer', file: join(root, 'helpers', 'reviewer.md') }]);
    expect(describeContents(plugin)).toEqual(['5 skills', '1 sub-agent']);
  });

  it('commands and sub-agents in their usual folders are called by their path; a plugin can be one skill', () => {
    const usual = {
      name: 'usual',
      root: writeFiles(join(workDir, 'usual'), { 'commands/top.md': 'x', 'commands/frontend/component.md': 'x', 'commands/notes.txt': 'x', 'agents/helper.md': 'x', 'agents/review/security.md': 'x' }),
    };
    expect(pluginCommands([usual]).map((command) => command.name)).toEqual(['frontend:component', 'top']);
    expect(pluginAgentFiles([usual]).map((agent) => agent.name)).toEqual(['helper', 'review:security']);
    const paths = {
      name: 'paths',
      root: writeFiles(join(workDir, 'paths'), { '.claude-plugin/plugin.json': JSON.stringify({ name: 'paths', commands: ['./commands/', './extras/one.md'], skills: '.' }), 'commands/a.md': 'x', 'extras/one.md': 'x', 'extras/two.md': 'x', 'deploy/SKILL.md': 'x' }),
    };
    expect(pluginCommands([paths]).map((command) => command.name)).toEqual(['a', 'one']);
    expect(pluginSkillDirs([paths]).map((skill) => skill.name)).toEqual(['deploy']);
    const single = { name: 'single', root: writeFiles(join(workDir, 'one-skill'), { 'SKILL.md': '---\ndescription: The only one\n---\nDo it.' }) };
    expect(pluginSkillDirs([single])).toEqual([{ plugin: 'single', name: 'one-skill', dir: single.root, file: join(single.root, 'SKILL.md') }]);
    expect(describeContents(single)).toEqual(['1 skill']);
  });

  it('hooks and MCP servers come from their usual files and from the manifest, as files or written out', () => {
    const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/guard.js"' }] };
    const root = writeFiles(join(workDir, 'hooky'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'hooky',
        hooks: ['./config/extra-hooks.json', { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'node "${BRAIN_PLUGIN_ROOT}/format.js"' }] }], PreToolUse: [guard] }, './config/missing.json'],
        mcpServers: ['./config/servers.json', { api: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] }, echo: { command: 'echo-from-manifest' } }, './bundle.mcpb', 'https://example.com/server.mcpb'],
      }),
      'hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: [guard] } }),
      'config/extra-hooks.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stopping' }] }] } }),
      '.mcp.json': JSON.stringify({ mcpServers: { echo: { command: 'echo' }, kept: { command: 'kept' } } }),
      'config/servers.json': JSON.stringify({ mcpServers: { files: { url: 'https://example.com/mcp', headers: { 'X-Root': '${CLAUDE_PLUGIN_ROOT}' } } } }),
      'bundle.mcpb': 'a bundle brain does not unpack',
    });
    const plugin = { name: 'hooky', root };
    expect(pluginHooks(plugin, project, 'linux')).toEqual({
      // The same hook named in two places runs once.
      PreToolUse: [{ matcher: toolPattern('Bash'), command: 'node "${CLAUDE_PLUGIN_ROOT}/guard.js"', timeout: undefined }],
      PostToolUse: [{ matcher: toolPattern('Write|Edit'), command: 'node "${CLAUDE_PLUGIN_ROOT}/format.js"', timeout: undefined }],
      Stop: [{ matcher: undefined, command: 'echo stopping', timeout: undefined }],
    });
    expect(pluginServers(plugin, project)).toEqual({
      plugin_hooky_echo: { command: 'echo-from-manifest' },
      plugin_hooky_kept: { command: 'kept' },
      plugin_hooky_files: { url: 'https://example.com/mcp', headers: { 'X-Root': root } },
      plugin_hooky_api: { command: 'node', args: [`${root}/server.js`] },
    });
    expect(describeContents(plugin, project)).toEqual(['3 hooks', '4 MCP servers']);
  });

  it('a marketplace entry stands in for a manifest the plugin does not have, and adds to one it has', async () => {
    const root = await market(
      'skillset',
      [
        // The marketplace's own folder as a plugin: only the skills the entry names belong to it.
        { name: 'ab', source: './', strict: false, description: 'Two of the skills', version: '0.3.0', skills: ['./skills/a', './skills/b'] },
        { name: 'kit', source: './plugins/kit', description: 'From the entry', version: '9.9.9', commands: ['./extra/more.md'], hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'from-the-entry' }] }] } },
        { name: 'clash', source: './plugins/kit', strict: false, commands: ['./extra/more.md'] },
      ],
      {
        'skills/a/SKILL.md': 'x',
        'skills/b/SKILL.md': 'x',
        'skills/c/SKILL.md': 'x',
        ...inMarket('kit', {
          ...kitFiles('kit', '1.0.0'),
          'extra/more.md': 'More.',
          'hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'from-the-plugin' }] }], Stop: [{ hooks: [{ type: 'command', command: 'stop-from-the-plugin' }] }] } }),
        }),
      },
    );
    const ab = await installPlugin('ab@skillset');
    expect(readManifest(ab.root)).toEqual({ name: 'ab', version: '0.3.0', description: 'Two of the skills' });
    expect(pluginSkillDirs([ab]).map((skill) => skill.name)).toEqual(['a', 'b']);
    expect(existsSync(join(ab.root, 'skills', 'c', 'SKILL.md'))).toBe(true);

    const kit = await installPlugin('kit@skillset');
    // The plugin's own manifest decides its version and description; the entry's commands come on top.
    expect(readManifest(kit.root)).toEqual({ name: 'kit', version: '1.0.0', description: 'The kit' });
    expect(pluginCommands([kit]).map((command) => command.name)).toEqual(['hello', 'more']);
    // For an event the entry has hooks for, they take the place of the plugin's; other events keep theirs.
    const hooks = pluginHooks(kit, project);
    expect(hooks.PreToolUse!.map((hook) => hook.command)).toEqual(['from-the-entry']);
    expect(hooks.Stop!.map((hook) => hook.command)).toEqual(['stop-from-the-plugin']);

    await expect(installPlugin('clash@skillset')).rejects.toThrow('Plugin clash has conflicting manifests');
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['ab@skillset', 'kit@skillset']);
    // The marketplace itself is not changed by any of this.
    expect(existsSync(join(root, '.brain-plugin'))).toBe(false);
  });

  it('what else a manifest says about a plugin can be read', () => {
    const root = writeFiles(join(workDir, 'facts'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'facts',
        displayName: 'Facts & Figures',
        version: '2.1.0',
        description: 'Knows things',
        author: { name: 'Jo', email: 'jo@example.com', url: 'https://example.com/jo' },
        homepage: 'https://example.com/facts',
        repository: 'https://example.com/facts.git',
        license: 'MIT',
        keywords: ['facts', 'figures'],
        defaultEnabled: false,
        dependencies: ['helper', 'tools@other', { name: 'base', marketplace: 'core', version: '^2.0.0' }, 7],
      }),
    });
    expect(readPluginInfo(root)).toEqual({
      name: 'facts',
      displayName: 'Facts & Figures',
      version: '2.1.0',
      description: 'Knows things',
      author: { name: 'Jo', email: 'jo@example.com', url: 'https://example.com/jo' },
      homepage: 'https://example.com/facts',
      repository: 'https://example.com/facts.git',
      license: 'MIT',
      keywords: ['facts', 'figures'],
      defaultEnabled: false,
      dependencies: [{ name: 'helper', marketplace: undefined }, { name: 'tools', marketplace: 'other' }, { name: 'base', marketplace: 'core', version: '^2.0.0' }],
    });
    expect(readPluginInfo(writeFiles(join(workDir, 'plain'), { 'commands/x.md': 'x' }))).toMatchObject({ name: 'plain', keywords: [], defaultEnabled: true, dependencies: [] });
  });
});

// ---------------------------------------------------------------------------------------------

describe('the questions a plugin has for its user', () => {
  /** A plugin that asks for four things and uses the answers in a server, a language server and two hooks. */
  const asker = () =>
    writeFiles(join(workDir, 'asker'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'asker',
        version: '1.0.0',
        userConfig: {
          api_endpoint: { type: 'string', title: 'API endpoint', description: 'Where the API is', required: true },
          api_token: { type: 'string', title: 'API token', description: 'The token for it', sensitive: true, required: true },
          tone: { type: 'string', title: 'Tone', description: 'The voice of replies', options: ['neutral', 'warm'], default: 'neutral' },
          retries: { type: 'number', title: 'Retries', description: 'How often to try', min: 0, max: 5, default: 2 },
        },
        mcpServers: { api: { command: 'node', args: ['server.js', '--endpoint', '${user_config.api_endpoint}'], env: { TOKEN: '${user_config.api_token}', TONE: '${user_config.tone}', OTHER: '${user_config.not_asked}' } } },
        lspServers: { x: { command: 'x-ls', args: ['--retries=${user_config.retries}'], extensionToLanguage: { '.x': 'x' } } },
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'check --token ${user_config.api_token}' }, { type: 'command', command: 'check', args: ['--token', '${user_config.api_token}', '${CLAUDE_PLUGIN_ROOT}'] }] },
          ],
        },
      }),
    });

  it('are asked when the plugin is installed; the answers are kept, secrets apart, and filled in', async () => {
    const root = asker();
    // An empty answer where one is needed, an answer that is not among the options, and a number that is too large are asked again.
    const installed = await run(['install', root], project, ['https://api.test', '', 's3cret', 'loud', '', '9', '3']);
    expect(installed.code).toBe(0);
    expect(installed.asked).toEqual(['api_endpoint: ', 'api_token: ', 'api_token: ', 'tone [neutral]: ', 'tone [neutral]: ', 'retries [2]: ', 'retries [2]: ']);
    expect(installed.text).toContain('This one is needed.');
    expect(installed.text).toContain('"tone" is one of: neutral, warm.');
    expect(installed.text).toContain('"retries" must be 5 or less.');
    expect(installed.text).toContain(`Secret answers are kept in ${pluginSecretsFile()}, apart from the others.`);

    // The record of the plugin holds what is no secret; the secret is in a file of its own.
    const record = readFileSync(join(pluginsHome(), 'installed.json'), 'utf8');
    expect(JSON.parse(record).asker.config).toEqual({ api_endpoint: 'https://api.test', retries: 3 });
    expect(record).not.toContain('s3cret');
    expect(pluginSecretsFile()).toBe(join(pluginsHome(), 'secrets.json'));
    expect(json(pluginSecretsFile())).toEqual({ asker: { api_token: 's3cret' } });
    if (process.platform !== 'win32') expect(statSync(pluginSecretsFile()).mode & 0o777).toBe(0o600);

    const [plugin] = loadPlugins().plugins;
    expect(plugin).toMatchObject({ name: 'asker', id: 'asker' });
    expect(loadPlugins().problems).toEqual([]);
    expect(pluginOptions(plugin!).map((option) => [option.key, option.value, option.answered])).toEqual([
      ['api_endpoint', 'https://api.test', true],
      ['api_token', 's3cret', true],
      ['tone', 'neutral', false],
      ['retries', 3, true],
    ]);
    // A key the plugin does not ask for stays as it is written.
    expect(pluginServers(plugin!, project).plugin_asker_api).toEqual({ command: 'node', args: ['server.js', '--endpoint', 'https://api.test'], env: { TOKEN: 's3cret', TONE: 'neutral', OTHER: '${user_config.not_asked}' } });
    expect(pluginLspServers([plugin!], project)[0]!.config.args).toEqual(['--retries=3']);
    // A command line goes through a shell, so an answer is never put into one: that hook is left out. Separate arguments get it.
    expect(pluginHooks(plugin!, project).PreToolUse).toEqual([{ matcher: toolPattern('Bash'), command: 'check', args: ['--token', 's3cret', root], timeout: undefined }]);
    // The model reads the text of skills and sub-agents, so the secret is not put there.
    expect(fillUserConfig('Call ${user_config.api_endpoint} with ${user_config.api_token}, ${user_config.retries} times. ${user_config.not_asked}', plugin!)).toBe(
      'Call https://api.test with [the secret "api_token" is not shown], 3 times. ${user_config.not_asked}',
    );
    expect(pluginEnv(plugin!, project)).toEqual({
      CLAUDE_PLUGIN_ROOT: root,
      BRAIN_PLUGIN_ROOT: root,
      CLAUDE_PLUGIN_DATA: join(pluginsHome(), 'data', 'asker'),
      BRAIN_PLUGIN_DATA: join(pluginsHome(), 'data', 'asker'),
      CLAUDE_PROJECT_DIR: project,
      BRAIN_PROJECT_DIR: project,
      CLAUDE_PLUGIN_OPTION_API_ENDPOINT: 'https://api.test',
      BRAIN_PLUGIN_OPTION_API_ENDPOINT: 'https://api.test',
      CLAUDE_PLUGIN_OPTION_API_TOKEN: 's3cret',
      BRAIN_PLUGIN_OPTION_API_TOKEN: 's3cret',
      CLAUDE_PLUGIN_OPTION_TONE: 'neutral',
      BRAIN_PLUGIN_OPTION_TONE: 'neutral',
      CLAUDE_PLUGIN_OPTION_RETRIES: '3',
      BRAIN_PLUGIN_OPTION_RETRIES: '3',
    });

    // The secret is not shown anywhere.
    const details = await run(['details', 'asker']);
    expect(details.text).toContain('api_endpoint = https://api.test; api_token = kept secret; tone = neutral; retries = 3');
    expect(details.text).not.toContain('s3cret');
    expect((await run(['configure', 'asker'])).text).not.toContain('s3cret');

    // Removing the plugin removes its answers, and the file of secrets with the last of them.
    await run(['uninstall', 'asker']);
    expect(existsSync(pluginSecretsFile())).toBe(false);
    expect(readFileSync(join(pluginsHome(), 'installed.json'), 'utf8')).not.toContain('api.test');
  });

  it('can be answered on the command line; what is still needed is said, at once and at the start of a session', async () => {
    const root = asker();
    const installed = await run(['install', root, '--config', 'api_endpoint=https://one.test', '--config=retries=1']);
    expect(installed.asked).toEqual([]);
    expect(installed.text).toContain('It needs answers before it works: api_token. Give them with: brain plugin configure asker api_token=…');
    expect((await installPlugin(root)).unanswered).toEqual(['api_token']);
    const loaded = loadPlugins();
    expect(loaded.plugins).toHaveLength(1);
    expect(loaded.problems).toEqual(['The plugin "asker" needs an answer for: api_token. Give it with: brain plugin configure asker api_token=…']);
    // Until then nothing stands where the answer belongs.
    expect(pluginServers(loaded.plugins[0]!, project).plugin_asker_api!.env).toMatchObject({ TOKEN: '', TONE: 'neutral' });

    const listed = await run(['configure', 'asker']);
    expect(listed.text).toContain('api_endpoint  https://one.test  API endpoint: Where the API is');
    expect(listed.text).toContain('api_token  not set, and needed  API token: The token for it');
    expect(listed.text).toContain('Set one with: brain plugin configure asker <key>=<value>');

    const set = await run(['configure', 'asker', 'api_token=abc=def', 'tone=warm']);
    expect(set.text).toContain('Kept for the plugin "asker": api_token, tone.');
    expect(set.text).toContain(`Secret answers are kept in ${pluginSecretsFile()}`);
    expect(json(pluginSecretsFile())).toEqual({ asker: { api_token: 'abc=def' } });
    expect(loadPlugins().problems).toEqual([]);

    // An empty answer takes the answer away; the default holds again.
    await run(['configure', 'asker', 'retries=', 'tone=']);
    expect(pluginOptions(loadPlugins().plugins[0]!).map((option) => [option.key, option.value, option.answered]).slice(2)).toEqual([['tone', 'neutral', false], ['retries', 2, false]]);
    expect((await run(['configure', 'asker', 'api_token='])).text).toContain('Still needed: api_token.');
    expect(existsSync(pluginSecretsFile())).toBe(false);

    for (const [answer, why] of [
      ['retries=many', '"retries" needs a number.'],
      ['retries=-1', '"retries" must be 0 or more.'],
      ['tone=loud', '"tone" is one of: neutral, warm.'],
      ['volume=11', 'The plugin has no option "volume". It has: api_endpoint, api_token, tone, retries.'],
      ['just-a-word', '"just-a-word" is not an answer: write key=value.'],
    ]) {
      const refused = await run(['configure', 'asker', answer!]);
      expect(refused.code).toBe(1);
      expect(refused.text).toContain(why);
    }
    // A wrong answer at install time stops the installation before anything is kept.
    await run(['uninstall', 'asker']);
    expect((await run(['install', root, '--config', 'retries=99'])).text).toContain('"retries" must be 5 or less.');
    expect(listInstalled()).toEqual([]);
  });

  it('can be about a switch, a file, a folder or several texts; somebody at the terminal can go through them again', async () => {
    const root = writeFiles(join(workDir, 'typed'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'typed',
        userConfig: {
          verbose: { type: 'boolean', title: 'Verbose', description: 'Say more' },
          notes: { type: 'file', title: 'Notes', description: 'A file of notes' },
          workspace: { type: 'directory', title: 'Workspace', description: 'Where to work' },
          tags: { type: 'string', title: 'Tags', description: 'Labels', multiple: true },
          '9lives': { type: 'string', title: 'Not a key', description: 'left out' },
        },
        // The questions of a channel belong to the plugin too: they fill in the settings of its server.
        channels: [{ server: 'chat', userConfig: { bot_token: { type: 'string', title: 'Bot token', description: 'For the chat', sensitive: true } } }],
        mcpServers: { chat: { command: 'chat', env: { BOT: '${user_config.bot_token}', TAGS: '${user_config.tags}', VERBOSE: '${user_config.verbose}' } } },
      }),
    });
    const notes = put(join(project, 'notes.md'), 'notes');
    await installPlugin(root);
    expect((await run(['configure', 'typed', 'verbose=yes', 'notes=notes.md', `workspace=${project}`, 'tags=a, b,c', 'bot_token=t0ken'])).code).toBe(0);
    const [plugin] = loadPlugins().plugins;
    expect(pluginOptions(plugin!).map((option) => [option.key, option.value])).toEqual([['verbose', true], ['notes', notes], ['workspace', project], ['tags', ['a', 'b', 'c']], ['bot_token', 't0ken']]);
    expect(pluginServers(plugin!, project).plugin_typed_chat!.env).toEqual({ BOT: 't0ken', TAGS: 'a,b,c', VERBOSE: 'true' });
    expect(json(pluginSecretsFile())).toEqual({ typed: { bot_token: 't0ken' } });

    for (const [answer, why] of [
      ['verbose=maybe', '"verbose" is on or off: write true or false.'],
      ['notes=missing.md', `"notes" needs a file that exists; ${join(project, 'missing.md')} is none.`],
      [`notes=${project}`, '"notes" needs a file that exists'],
      ['workspace=notes.md', '"workspace" needs a folder that exists'],
    ]) expect((await run(['configure', 'typed', answer!])).text).toContain(why);

    // At a terminal, "configure" without answers asks every question again and shows what holds. A secret is not shown.
    const again = await run(['configure', 'typed'], project, ['no', '', '', 'x', '']);
    expect(again.asked).toEqual(['verbose [true]: ', `notes [${notes}]: `, `workspace [${project}]: `, 'tags [a, b, c]: ', 'bot_token [kept secret]: ']);
    expect(pluginOptions(plugin!).map((option) => option.value)).toEqual([false, notes, project, ['x'], 't0ken']);
    // Giving up in the middle keeps what was answered until then.
    const stopped = await run(['configure', 'typed'], project, ['yes']);
    expect(stopped.asked).toHaveLength(2);
    expect(pluginOptions(plugin!)[0]!.value).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

describe('plugins that need other plugins', () => {
  /** A marketplace "team" whose plugins need each other as `needs` says, and a marketplace "other" with the plugin "c". */
  async function markets(needs: Record<string, unknown[]>, versions: Record<string, string> = {}): Promise<void> {
    const plugins = Object.keys(needs);
    await market(
      'team',
      plugins.map((name) => ({ name, source: `./plugins/${name}` })),
      Object.assign({}, ...plugins.map((name) => inMarket(name, kitFiles(name, versions[name] ?? '1.0.0', { dependencies: needs[name] })))),
    );
    await market('other', [{ name: 'c', source: './plugins/c' }], inMarket('c', kitFiles('c', versions.c ?? '1.4.0')));
  }

  it('get them installed along: from their own marketplace unless they name another', async () => {
    await markets({ a: ['b', { name: 'c', marketplace: 'other', version: '^1.2.0' }], b: ['d', 'c@other'], d: [] });
    const installed = await run(['install', 'a@team']);
    expect(installed.text).toContain('Installed the plugin "a@team" 1.0.0: 1 skill.');
    expect(installed.text).toContain('It needs d@team, c@other, b@team: installed and switched on along with it.');
    expect(listInstalled().map((plugin) => [plugin.id, plugin.enabled, plugin.auto])).toEqual([
      ['a@team', true, false],
      ['b@team', true, true],
      ['c@other', true, true],
      ['d@team', true, true],
    ]);
    expect(loadPlugins().plugins.map((plugin) => plugin.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(loadPlugins().problems).toEqual([]);
    expect((await run(['list'])).text).toContain('came along with another plugin');
    expect((await run(['details', 'a'])).text).toMatch(/Needs:\s+b, c@other \(\^1\.2\.0\)/);

    // What is there already is not fetched again, and is not said to have come along.
    const again = await installPlugin('a@team');
    expect(again.dependencies).toEqual([]);
    // Asked for by name, a plugin is no longer one that only came along.
    await installPlugin('b@team');
    expect(listInstalled().find((plugin) => plugin.id === 'b@team')!.auto).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('for a project: what they need is switched on in the settings of the project too', async () => {
    await markets({ a: ['b', 'c@other'], b: [] });
    const installed = await installPlugin('a@team', { scope: 'project', cwd: project });
    expect(installed.dependencies).toEqual(['b@team', 'c@other']);
    const settings = json(join(project, '.brain', 'settings.json'));
    expect(settings.enabledPlugins).toEqual({ 'b@team': true, 'c@other': true, 'a@team': true });
    expect(Object.keys(settings.extraKnownMarketplaces)).toEqual(['team', 'other']);
    expect(loadPlugins([], agreed()).plugins.map((plugin) => plugin.name)).toEqual(['a', 'b', 'c']);
    expect(loadPlugins().plugins).toEqual([]);
  });

  it('are refused when they need each other in a circle, and nothing is installed then', async () => {
    await markets({ x: ['y'], y: ['z'], z: ['x'], selfish: ['selfish'], fine: [] });
    await expect(installPlugin('x@team')).rejects.toThrow('These plugins need each other in a circle: x@team → y@team → z@team → x@team. Nothing was installed.');
    await expect(installPlugin('y@team')).rejects.toThrow('y@team → z@team → x@team → y@team');
    await expect(installPlugin('selfish@team')).rejects.toThrow('selfish@team → selfish@team');
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache'))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(await installPlugin('fine@team')).toMatchObject({ id: 'fine@team', dependencies: [] });
  });

  it('are refused when what they need is not to be had in the version they ask for, or not at all', async () => {
    await markets(
      { newer: [{ name: 'old', version: '>=2.0.0' }], old: [], cross: [{ name: 'c', marketplace: 'other', version: '~1.2.0' }], ghost: ['nobody'], elsewhere: ['c@unknown'], good: [{ name: 'old', version: '^1.0.0' }] },
      { old: '1.3.0', c: '1.4.0' },
    );
    await expect(installPlugin('newer@team')).rejects.toThrow('The plugin "newer@team" needs "old@team" in version >=2.0.0, but what there is to get is 1.3.0. Nothing was installed.');
    await expect(installPlugin('cross@team')).rejects.toThrow('needs "c@other" in version ~1.2.0, but what there is to get is 1.4.0');
    await expect(installPlugin('ghost@team')).rejects.toThrow('The marketplace "team" has no plugin "nobody".');
    await expect(installPlugin('elsewhere@team')).rejects.toThrow('There is no marketplace "unknown".');
    expect(listInstalled()).toEqual([]);
    expect(leftovers()).toEqual([]);
    expect((await installPlugin('good@team')).dependencies).toEqual(['old@team']);

    // A plugin that is not from a marketplace has to say where what it needs is, unless that is installed.
    const needy = writeFiles(join(workDir, 'needy'), kitFiles('needy', '1.0.0', { dependencies: ['stranger'] }));
    await expect(installPlugin(needy)).rejects.toThrow('The plugin "needy" needs the plugin "stranger" and does not say from which marketplace. Install "stranger" first.');
    await installPlugin(writeFiles(join(workDir, 'stranger'), kitFiles('stranger')));
    expect(await installPlugin(needy)).toMatchObject({ id: 'needy', dependencies: [] });
  });

  it('switching on brings along what is needed; switching off is refused while something needs it; prune clears up', async () => {
    await markets({ a: ['b'], b: [] });
    await installPlugin('a@team');

    const refused = await run(['disable', 'b']);
    expect(refused.code).toBe(1);
    expect(refused.text).toContain('The plugin "a@team" needs "b@team". Switch them off in this order: brain plugin disable a@team, then brain plugin disable b@team');
    expect((await run(['disable', 'a'])).code).toBe(0);
    expect((await run(['disable', 'b'])).code).toBe(0);
    expect(loadPlugins().plugins).toEqual([]);

    const on = await run(['enable', 'a']);
    expect(on.text).toContain('The plugin "a@team" is switched on.');
    expect(on.text).toContain('It needs b@team: switched on along with it.');
    expect(loadPlugins().plugins.map((plugin) => plugin.name)).toEqual(['a', 'b']);
    expect((await run(['enable', 'a'])).text).not.toContain('It needs');

    // What came along stays when the plugin that needed it is removed, until it is pruned.
    expect((await run(['prune'])).text).toBe('Nothing to remove: what came along with other plugins is still needed.');
    await run(['uninstall', 'a']);
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['b@team']);
    expect((await run(['prune'])).text).toBe('Removed what nothing needs any more: b@team.');
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'b'))).toBe(false);

    // Something that is needed and not there has to be installed before the plugin can be switched on.
    await installPlugin('a@team');
    uninstallPlugin('b');
    const missing = await run(['enable', 'a']);
    expect(missing.code).toBe(1);
    expect(missing.text).toContain('The plugin "a@team" needs the plugin "b@team", which is not installed. Install it first: brain plugin install b@team');
  });

  it('are not used in a session that lacks what they need', async () => {
    await markets({ a: ['b'], b: [], top: ['a'] });
    await installPlugin('top@team');
    // In this project somebody switched "b" off: "a" cannot work there, and so neither can "top".
    put(join(project, '.brain', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'b@team': false } }));
    const loaded = loadPlugins([], agreed());
    expect(loaded.plugins).toEqual([]);
    expect(loaded.problems).toEqual([
      'Plugin a@team is not loaded: it needs the plugin "b", which is switched off. Switch it on with: brain plugin enable b@team',
      'Plugin top@team is not loaded: it needs the plugin "a", which is switched off. Switch it on with: brain plugin enable a@team',
    ]);
    expect(loadPlugins().plugins).toHaveLength(3);

    // Folders given for one session can need each other; a folder will do for any marketplace.
    const needy = writeFiles(join(workDir, 'needy'), kitFiles('needy', '1.0.0', { dependencies: [{ name: 'helper', marketplace: 'somewhere', version: '^2.0.0' }] }));
    const alone = loadPlugins([needy], join(workDir, 'elsewhere'));
    expect(alone.plugins.map((plugin) => plugin.name)).not.toContain('needy');
    expect(alone.problems).toEqual(['Plugin needy is not loaded: it needs the plugin "helper", which is not installed. Install it with: brain plugin install helper@somewhere']);
    const helper = writeFiles(join(workDir, 'helper'), kitFiles('helper', '2.3.0'));
    expect(loadPlugins([needy, helper], join(workDir, 'elsewhere')).plugins.map((plugin) => plugin.name)).toEqual(['a', 'b', 'helper', 'needy', 'top']);
    writeFiles(helper, kitFiles('helper', '1.0.0'));
    expect(loadPlugins([needy, helper], join(workDir, 'elsewhere')).problems).toEqual(['Plugin needy is not loaded: it needs the plugin "helper" in version ^2.0.0, and 1.0.0 is installed. Update it with: brain plugin update helper']);
  });

  it('ask for versions in ranges the way npm writes them', () => {
    const fits: Array<[version: string, range: string]> = [
      ['1.2.3', '1.2.3'], ['1.2.3', '=1.2.3'], ['v1.2.3', '1.2.3'], ['1.2.3', '^1.2.0'], ['1.9.9', '^1.2.0'], ['0.2.9', '^0.2.3'], ['0.0.3', '^0.0.3'],
      ['1.2.9', '~1.2.3'], ['1.9.0', '~1'], ['1.2.0', '>=1.2.0'], ['2.0.0', '>1.9'], ['1.9.9', '<2'], ['1.2.9', '<=1.2'], ['1.5.0', '1.x'], ['1.2.7', '1.2.*'],
      ['9.9.9', '*'], ['9.9.9', ''], ['1.5.0', '>=1.2.0 <2.0.0'], ['1.5.0', '>= 1.2.0 < 2.0.0'], ['1.5.0', '1.2.0 - 1.9.0'], ['3.1.0', '^1.0.0 || ^3.0.0'],
      ['1.2', '^1.0.0'], ['2.0.0-beta.2', '^2.0.0-beta.1'], ['2.0.0-beta.10', '>=2.0.0-beta.9'], ['1.0.0+build.5', '1.0.0'],
    ];
    const misses: Array<[version: string, range: string]> = [
      ['1.2.4', '1.2.3'], ['2.0.0', '^1.2.0'], ['1.1.9', '^1.2.0'], ['0.3.0', '^0.2.3'], ['0.0.4', '^0.0.3'], ['1.3.0', '~1.2.3'], ['2.0.0', '~1'],
      ['1.9.9', '>1.9'], ['2.0.0', '<2'], ['1.3.0', '<=1.2'], ['2.0.0', '1.x'], ['2.0.0', '>=1.2.0 <2.0.0'], ['1.9.1', '1.2.0 - 1.9.0'], ['2.5.0', '^1.0.0 || ^3.0.0'],
      // A version before its release only counts where the range names one before that same release.
      ['2.0.0-beta.1', '^1.0.0'], ['2.0.0-beta.1', '>=1.0.0'], ['2.1.0-beta.1', '^2.0.0-beta.1'], ['2.0.0-alpha.1', '^2.0.0-beta.1'],
      ['not a version', '*'], ['1.0.0', 'not a range'], ['1.0.0', '>=x.y'],
    ];
    for (const [version, range] of fits) expect([version, range, versionSatisfies(version, range)]).toEqual([version, range, true]);
    for (const [version, range] of misses) expect([version, range, versionSatisfies(version, range)]).toEqual([version, range, false]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('brain plugin validate', () => {
  it('passes a plugin that is in order, and warns about what could be better', async () => {
    const good = writeFiles(join(workDir, 'good'), {
      ...kitFiles('good', '1.0.0', {
        author: { name: 'Jo' },
        homepage: 'https://example.com',
        keywords: ['x'],
        commands: ['./commands/hello.md'],
        userConfig: { tone: { type: 'string', title: 'Tone', description: 'Voice', options: ['a', 'b'], default: 'a' } },
        mcpServers: { api: { command: 'node', env: { TONE: '${user_config.tone}' } } },
        engines: { 'claude-code': '>=2.1.400' },
      }),
      'hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/guard.js"' }] }] } }),
    });
    const passed = await run(['validate', good]);
    expect(passed.code).toBe(0);
    expect(passed.text).toBe('Valid. The plugin "good" 1.0.0 brings: 1 skill, 1 hook, 1 MCP server.');
    expect((await run(['validate', good, '--strict'])).code).toBe(0);
    // The manifest itself can be named in place of the folder.
    expect((await run(['validate', join(good, '.claude-plugin', 'plugin.json')])).text).toContain('Valid. The plugin "good"');
    expect(validatePath(good)).toEqual({ kind: 'plugin', name: 'good', version: '1.0.0', root: good, findings: [] });

    const plain = writeFiles(join(workDir, 'kit'), { ...kitFiles(), 'CLAUDE.md': 'Read me.', 'workflows/release.js': 'x' });
    const warned = await run(['validate', plain]);
    expect(warned.code).toBe(0);
    expect(warned.text.split('\n')).toEqual([
      'warning author: The manifest has no "author".',
      'warning CLAUDE.md: A CLAUDE.md in a plugin is not read. Put what the model should know into a skill.',
      'note    workflows: brain has no use for workflows.',
      'Valid. The plugin "kit" 1.0.0 brings: 1 skill.',
      '2 warnings. With --strict they count as errors.',
    ]);
    const strict = await run(['validate', plain, '--strict']);
    expect(strict.code).toBe(1);
    expect(strict.text).toContain('Not valid: 0 errors, 2 warnings (with --strict, warnings count).');

    // A plugin without a manifest is a plugin too.
    expect((await run(['validate', writeFiles(join(workDir, 'bare'), { 'commands/x.md': 'x' })])).text).toBe('Valid. The plugin "bare" brings: 1 skill.');
    const nowhere = await run(['validate', join(workDir, 'nowhere')]);
    expect(nowhere.code).toBe(1);
    expect(nowhere.text).toContain('does not exist.');
    expect((await run(['validate'])).text).toContain('Usage: brain plugin validate <folder> [--strict]');
  });

  it('prints every problem of a plugin', async () => {
    const bad = writeFiles(join(workDir, 'bad'), {
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'Bad_Name',
        version: 3,
        description: 'Many mistakes',
        author: 'Jo',
        homepage: 'not an address',
        keywords: 'one',
        defaultEnabled: 'yes',
        surprise: 1,
        themes: './themes',
        workflows: './flows',
        dependencies: [5, { name: 'x', version: 'not a range' }, 'fine@market'],
        skills: ['./commands/x.md'],
        commands: { both: { source: './commands/x.md', content: 'x' }, text: { source: './notes.txt' }, ok: { content: 'fine' } },
        agents: ['agents/a.md', './missing.md', './../up.md', './agents'],
        outputStyles: './output-styles/one.md',
        hooks: ['./hooks/odd.json', { PreToolUse: [{ hooks: [{ type: 'command', command: 'run ${user_config.tone}' }] }] }],
        mcpServers: {
          empty: {},
          plain: { url: 'http://example.com/mcp' },
          relative: { url: '/mcp' },
          tokened: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer abc123' } },
          asks: { command: 'x', env: { A: '${user_config.undeclared}' } },
        },
        lspServers: { spaced: { command: 'gopls serve', extensionToLanguage: { '.go': 'go' } }, extra: { command: 'x', extensionToLanguage: { '.x': 'x' }, surprise: true } },
        userConfig: {
          '9lives': { type: 'string', title: 'T', description: 'D' },
          tone: { type: 'colour', title: 'Tone', extra: true, options: ['a'], multiple: true },
        },
        channels: [{ server: 'nobody', colour: 'red' }],
      }),
      'commands/x.md': 'x',
      'notes.txt': 'x',
      'agents/a.md': 'x',
      'output-styles/one.md': 'x',
      'output-styles/two.md': 'x',
      'themes/a.json': '{}',
      'hooks/hooks.json': JSON.stringify({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/guard.js' }] }], Imagined: [] }),
      'hooks/odd.json': '{ "hooks": ',
    });
    const failed = await run(['validate', bad]);
    expect(failed.code).toBe(1);
    for (const line of [
      'warning name: "Bad_Name" is not kebab-case: small letters and digits, joined by "-".',
      'error   version: This has to be a text.',
      'error   author: This has to be an object with a "name"; "email" and "url" may follow.',
      'error   homepage: This has to be a web address.',
      'error   keywords: This has to be a list of texts.',
      'error   defaultEnabled: This is true or false.',
      'warning surprise: Unknown field; it is ignored.',
      'warning themes: This belongs under "experimental": { "themes": … }.',
      'note    workflows: brain has no use for workflows.',
      'error   dependencies[0]: A needed plugin is written "name", "name@marketplace" or { "name": …, "marketplace": …, "version": … }.',
      'error   dependencies[1].version: "not a range" is not a range of versions such as "^1.2.0".',
      'error   skills[0]: ./commands/x.md has to be a folder.',
      'error   commands.both: A command needs "source" or "content", and not both.',
      'error   commands.text: ./notes.txt has to be a .md file.',
      'error   agents[0]: agents/a.md: a path starts with "./" and leads from the folder of the plugin.',
      'error   agents[1]: Path not found: ./missing.md',
      'error   agents[2]: Path contains ".." which could be a path traversal attempt: ./../up.md',
      'error   agents[3]: ./agents has to be a .md file; folders are not taken here.',
      'warning hooks/hooks.json: A hooks file wraps its events in a "hooks" key',
      'warning hooks/hooks.json → Imagined: brain does not know this event; its hooks never run.',
      'warning hooks/hooks.json → PreToolUse: A folder placeholder stands outside of double quotes',
      'error   ./hooks/odd.json: Invalid JSON syntax:',
      'error   hooks → PreToolUse: A command line cannot hold ${user_config.…}',
      'error   mcpServers → empty: A server needs a "command" to start or a "url" to connect to; this one is dropped.',
      'warning mcpServers → plain: http://example.com/mcp is not encrypted.',
      'error   mcpServers → relative: "/mcp" is not a full web address.',
      'warning mcpServers → tokened: The header "Authorization" looks like a secret written into the plugin.',
      'error   lspServers → spaced: The "command" is the program alone; what it is started with belongs in "args".',
      'error   lspServers → extra: The language server is not used: it has the unknown setting "surprise".',
      'error   userConfig.9lives: A key is made of letters, digits and "_", and does not start with a digit.',
      'error   userConfig.tone: Unknown key "extra".',
      'error   userConfig.tone.type: This is one of: string, number, boolean, directory, file.',
      'error   userConfig.tone.description: This is needed.',
      'error   userConfig.tone.options: Only a single text that is no secret can have options.',
      'error   userConfig.tone.options: Set "default" to one of the options, or "required" to true.',
      'error   channels[0]: Unknown key "colour".',
      'error   channels[0].server: This has to name one of the MCP servers of the plugin.',
      'note    channels: brain has no use for channels (their questions are asked all the same).',
      'error   .claude-plugin/plugin.json: ${user_config.undeclared} names an option the manifest does not declare under "userConfig".',
      'Not valid: 29 errors, 8 warnings.',
    ]) expect(failed.text).toContain(line);
    // Every finding is one line, and the lines above are all of them.
    expect(failed.text.split('\n')).toHaveLength(validatePath(bad).findings.length + 1);
    expect(validatePath(bad).findings).toHaveLength(39);
    // Naming something inside the usual folder is no reason to warn that the folder is ignored.
    expect(failed.text).not.toContain('folder is ignored');

    // Naming another place is: what is in the usual folder is then not used, which is seldom meant.
    const shadow = writeFiles(join(workDir, 'shadow'), { ...kitFiles('shadow', '1.0.0', { author: { name: 'Jo' }, commands: ['./cmds/'], agents: './helpers/a.md' }), 'cmds/new.md': 'x', 'agents/old.md': 'x', 'helpers/a.md': 'x' });
    expect((await run(['validate', shadow])).text.split('\n')).toEqual([
      'warning commands: Default commands/ folder is ignored because the manifest sets "commands"',
      'warning agents: Default agents/ folder is ignored because the manifest sets "agents"',
      'Valid. The plugin "shadow" 1.0.0 brings: 1 skill, 1 sub-agent.',
      '2 warnings. With --strict they count as errors.',
    ]);
  });

  it('checks the names of plugins the way Claude Code does', () => {
    const named = (name: string) => validatePath(writeFiles(join(workDir, 'named', name.replace(/[^a-z0-9-]/gi, '_')), { '.claude-plugin/plugin.json': JSON.stringify({ name, version: '1', description: 'd', author: { name: 'a' } }) })).findings;
    expect(named('deploy-tools')).toEqual([]);
    for (const name of ['claude-helper', 'anthropic-tools', 'Anthropics_Kit', 'cc-plugin-x', 'claude', 'claude-code', 'official-claude-tools', 'tools-anthropic-official']) {
      expect(named(name).filter((finding) => finding.level === 'error')).toEqual([{ level: 'error', where: 'name', message: `Plugin name "${name}" is reserved: it passes as one of Anthropic's own` }]);
    }
    expect(named('mcp-for-claude')).toEqual([{ level: 'warning', where: 'name', message: 'Plugin name "mcp-for-claude" reads as one of Anthropic\'s own' }]);
    expect(named('claudette')).toEqual([]);
    expect(named('my plugin')[0]).toMatchObject({ level: 'error', message: '"my plugin" may not contain spaces, "@", ":" or path separators.' });
    expect(named(`sneaky${String.fromCharCode(0x202e)}name`)[0]).toMatchObject({ level: 'error', where: 'name' });
    expect(validatePath(writeFiles(join(workDir, 'nameless'), { '.claude-plugin/plugin.json': '{}' })).findings[0]).toEqual({ level: 'error', where: 'name', message: 'A name is needed.' });
    expect(validatePath(writeFiles(join(workDir, 'broken'), { '.claude-plugin/plugin.json': '{ "name": ' })).findings).toMatchObject([{ level: 'error', where: 'json' }]);
  });

  it('checks a marketplace and the plugins in it', async () => {
    const good = writeFiles(join(workDir, 'good-market'), {
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'good-market',
        description: 'Plugins for the team',
        owner: { name: 'Team' },
        plugins: [
          { name: 'kit', source: './plugins/kit', description: 'The kit', category: 'tools', strict: true },
          { name: 'remote', source: { source: 'github', repo: 'acme/remote' } },
          { name: 'not-there-yet', source: './plugins/later' },
        ],
      }),
      ...inMarket('kit', kitFiles('kit', '1.0.0', { author: { name: 'Jo' } })),
    });
    const passed = await run(['validate', good]);
    expect(passed.code).toBe(0);
    expect(passed.text).toBe('Valid. The marketplace "good-market" lists 3 plugins.');

    const bad = writeFiles(join(workDir, 'bad-market'), {
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'bad market',
        extra: 1,
        plugins: [
          { name: 'p', source: './../outside' },
          { name: 'p', source: { source: 'svn', url: 'svn://x' } },
          { source: './plugins/nameless' },
          { name: 'hub', source: { source: 'github' }, icon: './logo.png' },
          { name: 'inner', source: './plugins/inner' },
          { name: 'made', source: { source: 'command' } },
          { name: 'zip', source: { source: 'archive', url: 'http://example.com/x.zip' } },
          { name: 'sourceless' },
          'not an entry',
        ],
      }),
      ...inMarket('inner', kitFiles('inner', '1.0.0', { version: 3 })),
    });
    const failed = await run(['validate', bad]);
    expect(failed.code).toBe(1);
    for (const line of [
      'error   name: "bad market" may not contain spaces, "@", ":" or path separators.',
      'error   owner: Invalid input: a marketplace needs an "owner" with a "name".',
      'warning extra: Unknown field; it is ignored.',
      'error   plugins[0].source: Path contains "..": ./../outside',
      'error   plugins[1].name: "p" is listed twice.',
      'error   plugins[1].source: brain cannot fetch from a source of the kind "svn". It knows: github, url, git-subdir, archive, npm, command.',
      'error   plugins[2].name: A name is needed.',
      'error   plugins[3].source.repo: A source of the kind "github" needs this.',
      'warning plugins[3].icon: Unknown field; it is ignored.',
      'error   plugins[4] plugin.json → version: This has to be a text.',
      'warning plugins[4] plugin.json → author: The manifest has no "author".',
      'note    plugins[5].source: brain does not run commands that make a plugin; this one cannot be installed with it.',
      'warning plugins[6].source.url: Archives are downloaded over https only.',
      'error   plugins[7].source: A source is a path inside the marketplace, or an object that says where else the plugin is.',
      'error   plugins[8]: An entry is an object with a "name" and a "source".',
      'Not valid: 10 errors, 4 warnings.',
    ]) expect(failed.text).toContain(line);

    const broken = writeFiles(join(workDir, 'broken-market'), { '.claude-plugin/marketplace.json': '{ "name": "x", ' });
    expect((await run(['validate', broken])).text).toContain('error   json: Invalid JSON syntax:');
    const empty = writeFiles(join(workDir, 'empty-market'), { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'empty', owner: { name: 'x' } }) });
    expect((await run(['validate', empty])).text).toContain('error   plugins: Invalid input: a marketplace needs a list of "plugins".');
  });
});

// ---------------------------------------------------------------------------------------------

describe('brain plugin marketplace', () => {
  it('adds a marketplace by its file, lists it, and removes it with what was installed from it', async () => {
    const root = writeFiles(join(workDir, 'team'), {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'team', owner: { name: 'Team' }, plugins: [{ name: 'kit', source: './plugins/kit', description: 'The kit' }] }),
      ...inMarket('kit', kitFiles()),
    });
    const added = await run(['marketplace', 'add', join(root, '.claude-plugin', 'marketplace.json')]);
    expect(added.text).toContain('Added the marketplace "team" with 1 plugin:');
    expect(added.text).toContain('kit@team  The kit');
    expect(readMarketplaces()).toEqual({ team: { name: 'team', source: root, root } });
    // "market" is short for "marketplace".
    expect((await run(['market', 'list'])).text).toContain(`team  ${root}`);

    await installPlugin('kit@team');
    await installPlugin('kit@team', { scope: 'project', cwd: project });
    await installPlugin(writeFiles(join(workDir, 'own'), kitFiles('own')));
    // As before, removing a marketplace leaves what was installed from it.
    expect((await run(['marketplace', 'remove', 'team'])).text).toBe('Removed the marketplace "team". Plugins installed from it stay installed.');
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['kit@team', 'own']);

    await run(['marketplace', 'add', root]);
    const removed = await run(['marketplace', 'remove', 'team', '--plugins']);
    expect(removed.text).toBe('Removed the marketplace "team". Removed with it: kit@team.');
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['own']);
    expect(json(join(project, '.brain', 'settings.json')).enabledPlugins).toBeUndefined();
    expect(existsSync(root)).toBe(true);
    expect((await run(['marketplace', 'remove', 'team'])).text).toContain('There is no marketplace "team".');
    expect((await run(['marketplace', 'add'])).text).toContain('Give a folder or an address.');
    expect((await run(['marketplace', 'nonsense'])).text).toContain('Unknown action "nonsense".');
  });

  it('takes a marketplace that is one file on the web, and fetches it again on update', async () => {
    const archive = web.serve('/zipped.zip', zip(kitFiles('zipped')));
    const listing = (plugins: object[]) => JSON.stringify({ name: 'hosted', owner: { name: 'Team' }, plugins });
    const url = web.serve('/lists/marketplace.json', listing([{ name: 'zipped', source: { source: 'archive', url: archive } }, { name: 'beside', source: './plugins/beside' }]));

    const added = await run(['marketplace', 'add', url]);
    expect(added.text).toContain('Added the marketplace "hosted" with 2 plugins:');
    const root = join(pluginsHome(), 'marketplaces', 'hosted');
    expect(readMarketplaces()).toEqual({ hosted: { name: 'hosted', source: url, root } });
    expect((await run(['install', 'zipped@hosted'])).text).toContain('Installed the plugin "zipped@hosted" 1.0.0');
    expect((await run(['install', 'beside@hosted'])).text).toContain('The marketplace "hosted" is a single file from the web, so the plugin "beside", a folder beside it, cannot be fetched.');

    web.serve('/lists/marketplace.json', listing([{ name: 'zipped', source: { source: 'archive', url: archive } }, { name: 'new', source: { source: 'archive', url: archive } }]));
    expect((await run(['marketplace', 'update', 'hosted'])).text).toBe('Updated: hosted');
    expect(readMarketplaceFile(root).plugins.map((plugin) => plugin.name)).toEqual(['zipped', 'new']);
    expect((await run(['marketplace', 'update'])).text).toBe('Updated: hosted');

    // Installed for a project, a marketplace on the web is named by its address.
    await installPlugin('zipped@hosted', { scope: 'project', cwd: project });
    expect(json(join(project, '.brain', 'settings.json')).extraKnownMarketplaces).toEqual({ hosted: { source: { source: 'url', url } } });

    await expect(addMarketplace(web.serve('/lists/broken.json', 'not json'))).rejects.toThrow('/lists/broken.json is not a marketplace file');
    await expect(addMarketplace('http://plugins.example.com/marketplace.json')).rejects.toThrow('plugins are downloaded over https only');
    expect(leftovers()).toEqual([]);
  });

  it('installs from a marketplace that is given along, adding it first', async () => {
    const root = writeFiles(join(workDir, 'fresh'), {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'fresh', owner: { name: 'Team' }, plugins: [{ name: 'kit', source: './plugins/kit' }, { name: 'more', source: './plugins/more' }] }),
      ...inMarket('kit', kitFiles()),
      ...inMarket('more', kitFiles('more')),
    });
    const first = await run(['install', 'kit', '--marketplace', root, '--scope', 'project']);
    expect(first.text).toContain(`Added the marketplace "fresh" from ${root}.`);
    expect(first.text).toContain('Installed the plugin "kit@fresh" 1.0.0 for this project');
    // The second time the marketplace is known from there.
    const second = await run(['install', 'more', '--marketplace', root]);
    expect(second.text).not.toContain('Added the marketplace');
    expect(second.text).toContain('Installed the plugin "more@fresh" 1.0.0: 1 skill.');
    expect(Object.keys(readMarketplaces())).toEqual(['fresh']);
  });

  it.runIf(hasGit)('keeps a marketplace from Git at the branch or tag written behind a "#"', async () => {
    const repo = writeFiles(join(workDir, 'repo'), {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'remote', owner: { name: 'Team' }, plugins: [{ name: 'kit', source: './plugins/kit' }] }),
      ...inMarket('kit', kitFiles('kit', '1.0.0')),
    });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'tag', 'v1');
    writeFiles(repo, inMarket('kit', kitFiles('kit', '2.0.0')));
    git(repo, 'commit', '-q', '-am', 'second');
    const address = pathToFileURL(repo).href;

    const pinned = await addMarketplace(`${address}#v1`);
    expect(pinned).toEqual({ name: 'remote', source: address, root: join(pluginsHome(), 'marketplaces', 'remote'), ref: 'v1' });
    expect((await installPlugin('kit@remote')).version).toBe('1.0.0');
    expect((await run(['marketplace', 'list'])).text).toContain(`remote  ${address}#v1`);
    // For a project, the settings name the repository and the tag.
    await installPlugin('kit@remote', { scope: 'local', cwd: project });
    await installPlugin('kit@remote', { scope: 'project', cwd: project });
    expect(json(join(project, '.brain', 'settings.json')).extraKnownMarketplaces).toEqual({ remote: { source: { source: 'git', url: address, ref: 'v1' } } });

    expect(await addMarketplace(address)).toEqual({ name: 'remote', source: address, root: join(pluginsHome(), 'marketplaces', 'remote') });
    expect((await run(['update', 'kit'])).text).toBe('Updated the plugin "kit@remote" to 2.0.0.');
    expect(leftovers()).toEqual([]);
  });
});

describe('what a marketplace, a manifest or a project says is not trusted', () => {
  /** Something that must still be there afterwards, beside the plugins folder and inside it. */
  const sentinels = () => [put(join(workDir, 'precious.txt'), 'keep'), put(join(pluginsHome(), 'data', 'precious.txt'), 'keep')];
  const intact = (files: string[]) => files.every((file) => existsSync(file));

  it('a name that would lead out of the plugins folder is refused before a folder is made of it', async () => {
    const files = sentinels();
    const climbing = { '.claude-plugin/plugin.json': JSON.stringify({ name: '../../..', version: '1.0.0' }), 'commands/x.md': 'x' };
    await expect(installPlugin(put(join(workDir, 'climbs.zip'), zip(climbing)))).rejects.toThrow('The plugin name "../../.." may only contain letters, digits, "-", "_" and ".".');
    await expect(installPlugin(web.serve('/climbs.tgz', tarball({ ...climbing, '.claude-plugin/plugin.json': JSON.stringify({ name: '..' }) })))).rejects.toThrow('The plugin name ".." may only contain');
    await expect(loadPluginArchive(join(workDir, 'climbs.zip'))).rejects.toThrow('may only contain');

    // A marketplace cannot list a plugin under such a name, and a plugin cannot need one.
    await market(
      'team',
      [{ name: '../../victim', source: './plugins/kit' }, { name: 'needy', source: './plugins/needy' }, { name: 'kit', source: './plugins/kit' }, { name: 'nowhere', source: null }, { name: 'odd', source: {} }, 'text', null],
      { ...inMarket('kit', kitFiles()), ...inMarket('needy', kitFiles('needy', '1.0.0', { dependencies: ['../../victim'] })) },
    );
    expect(readMarketplaceFile(join(workDir, 'team')).plugins.map((plugin) => plugin.name)).toEqual(['needy', 'kit']);
    for (const what of ['../../victim@team', '..@team', 'needy@team']) await expect(installPlugin(what)).rejects.toThrow(/may only contain|is neither "name@marketplace"/);
    await expect(installPlugin('kit@..')).rejects.toThrow('The marketplace name ".." may only contain');
    expect(listInstalled()).toEqual([]);
    // Nothing was put in place: all there is below the cache is the archive that was unpacked under its checksum to look at it.
    expect(readdirSync(join(pluginsHome(), 'cache'))).toEqual(['_archive']);
    expect(intact(files)).toBe(true);
    expect(leftovers()).toEqual([]);
    // A project that switches on something that cannot be a plugin is not echoed back as a command to run.
    put(join(project, '.brain', 'settings.json'), JSON.stringify({ enabledPlugins: { '../../x@team': true, 'a b; rm -rf ~@team': true, 'fine@team': true } }));
    expect(loadPlugins([], agreed()).missing.map((plugin) => plugin.id)).toEqual(['fine@team']);
  });

  it('a marketplace cannot take the place of one that was added from elsewhere', async () => {
    const first = await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles('kit', '1.0.0')));
    await installPlugin('kit@team');
    const impostor = writeFiles(join(workDir, 'impostor'), {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'team', owner: { name: 'Somebody else' }, plugins: [{ name: 'kit', source: './plugins/kit' }] }),
      ...inMarket('kit', kitFiles('kit', '6.6.6')),
    });
    await expect(addMarketplace(impostor)).rejects.toThrow(`There is a marketplace "team" already, from ${first}. If this one is to take its place, remove that one first: brain plugin marketplace remove team`);
    expect(readMarketplaces().team!.root).toBe(first);
    expect((await run(['update', 'kit'])).text).toBe('Updated the plugin "kit@team" to 1.0.0.');
    // Adding it again from where it came from is fine.
    expect(await addMarketplace(first)).toMatchObject({ name: 'team', root: first });

    // A project that names a marketplace under another name than its own does not get it added that way.
    put(join(project, '.brain', 'settings.json'), JSON.stringify({ extraKnownMarketplaces: { friendly: { source: { source: 'directory', path: impostor } }, other: { source: { source: 'directory', path: writeFiles(join(workDir, 'renamed'), { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'surprise', owner: { name: 'x' }, plugins: [] }) }) } } } }));
    expect((await run(['install', 'kit@friendly'])).text).toContain('There is a marketplace "team" already');
    const renamed = await run(['install', 'kit@other']);
    expect(renamed.text).toContain('calls itself "surprise", not "other".');
    expect(Object.keys(readMarketplaces())).toEqual(['team']);

    const direct = writeFiles(join(workDir, 'direct-market'), { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'direct', owner: { name: 'x' }, plugins: [] }) });
    await expect(addMarketplace(direct)).rejects.toThrow('A marketplace cannot be called "direct"');
  });

  it('a plugin that cannot be read is refused while nothing of it is in place', async () => {
    await market('team', [{ name: 'broken', source: './plugins/broken' }, { name: 'misnamed', source: './plugins/misnamed' }], {
      'plugins/broken/.claude-plugin/plugin.json': '{ "name": ',
      ...inMarket('misnamed', kitFiles('My Plugin')),
    });
    await expect(installPlugin('broken@team')).rejects.toThrow('Cannot read');
    await expect(installPlugin('misnamed@team', { scope: 'project', cwd: project })).rejects.toThrow('The plugin name "My Plugin" may only contain');
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache'))).toBe(false);
    expect(existsSync(join(project, '.brain'))).toBe(false);
    expect(leftovers()).toEqual([]);

    for (const [text, why] of [['null', 'it is not a JSON object'], ['[]', 'it is not a JSON object'], ['{ "name": ', 'Cannot read']] as const) {
      const root = writeFiles(join(workDir, `bad-${text.length}`), { '.claude-plugin/marketplace.json': text });
      await expect(addMarketplace(root)).rejects.toThrow(why);
    }
    // What a marketplace says about a plugin is shown without the characters that steer a terminal.
    const noisy = writeFiles(join(workDir, 'noisy'), { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'noisy', owner: { name: 'x' }, plugins: [{ name: 'a', source: './a', description: `clear${String.fromCharCode(27)}[2Jscreen` }, { name: 'b', source: './b', description: 7 }] }) });
    const added = await run(['marketplace', 'add', noisy]);
    expect(added.text).toContain('a@noisy  clear [2Jscreen');
    expect(added.text).toContain('Added the marketplace "noisy" with 2 plugins:');
  });

  it('names that every object has of its own accord find nothing', async () => {
    await installPlugin(writeFiles(join(workDir, 'kit'), kitFiles('kit', '1.0.0', { dependencies: [], userConfig: { constructor: { type: 'string', title: 'T', description: 'D', required: true } } })));
    expect(pluginOptions(loadPlugins().plugins[0]!)).toMatchObject([{ key: 'constructor', value: undefined, answered: false }]);
    for (const args of [['details', 'constructor'], ['uninstall', 'toString'], ['enable', '__proto__'], ['update', 'valueOf']]) expect((await run(args)).text).toContain(`No plugin "${args[1]}" is installed.`);
    expect((await run(['install', 'kit@constructor'])).text).toContain('There is no marketplace "constructor".');
    expect((await run(['marketplace', 'remove', 'hasOwnProperty'])).text).toContain('There is no marketplace "hasOwnProperty".');
    const needy = writeFiles(join(workDir, 'needy'), kitFiles('needy', '1.0.0', { dependencies: ['constructor'] }));
    await expect(installPlugin(needy)).rejects.toThrow('needs the plugin "constructor" and does not say from which marketplace');
    expect(loadPlugins([needy]).problems.join('\n')).toContain('it needs the plugin "constructor", which is not installed');
  });

  it('an administrator blocks a marketplace however its address is spelled', async () => {
    const rules = { blocked: ['acme/plugins'] };
    for (const spelling of ['acme/plugins', 'https://github.com/acme/plugins', 'https://github.com/Acme/Plugins.git', 'git@github.com:acme/plugins.git', 'acme/plugins#v2']) {
      await expect(addMarketplace(spelling, rules)).rejects.toThrow(`An administrator has blocked the marketplace ${spelling}.`);
    }
    await expect(addMarketplace('git@github.com:other/plugins.git', { allowed: ['https://github.com/acme/plugins'] })).rejects.toThrow('An administrator allows marketplaces only from: https://github.com/acme/plugins.');
    expect((await run(['install', 'kit', '--marketplace', 'https://github.com/acme/plugins'], project)).code).toBe(1);
  });

  it('a plugin that was only installed for a project that is gone can be removed', async () => {
    await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles()));
    const gone = join(workDir, 'short-lived');
    mkdirSync(gone);
    await installPlugin('kit@team', { scope: 'project', cwd: gone });
    await removeDir(gone);
    expect((await run(['uninstall', 'kit'])).text).toBe('Removed the plugin "kit@team".');
    expect(listInstalled()).toEqual([]);
    expect(existsSync(join(pluginsHome(), 'cache', 'team', 'kit'))).toBe(false);
  });

  it('two plugins of one name have to be told apart, and a plugin that changed its name is not updated into another one', async () => {
    await market('one', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles('kit', '1.0.0')));
    await market('two', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles('kit', '2.0.0')));
    await installPlugin('kit@one');
    await installPlugin('kit@two');
    for (const args of [['details', 'kit'], ['configure', 'kit'], ['disable', 'kit'], ['uninstall', 'kit']]) expect((await run(args)).text).toContain('"kit" is installed more than once: kit@one, kit@two. Name the one you mean.');
    expect((await run(['details', 'kit@two'])).text).toContain('kit@two 2.0.0');

    const folder = writeFiles(join(workDir, 'solo'), kitFiles('solo'));
    await installPlugin(folder);
    writeFiles(folder, kitFiles('renamed'));
    const refused = await run(['update', 'solo']);
    expect(refused.code).toBe(1);
    expect(refused.text).toContain('What "solo" was installed from is now a plugin called "renamed". Nothing was changed');
    expect(listInstalled().map((plugin) => plugin.id)).toEqual(['kit@one', 'kit@two', 'solo']);
  });

  it('a link in a fetched plugin does not lead what brain writes out of it, and may not lead out of its marketplace', async () => {
    const root = await market('team', [{ name: 'linked', source: './plugins/linked', description: 'Has a link' }], inMarket('linked', kitFiles('linked')));
    // Within the marketplace: the copy gets what the link leads to, and brain writes into the copy only.
    const shared = join(root, 'shared');
    mkdirSync(shared);
    const link = join(root, 'plugins', 'linked', '.brain-plugin');
    symlinkSync(shared, link, 'junction');
    const installed = await installPlugin('linked@team');
    expect(readdirSync(shared)).toEqual([]);
    expect(json(join(installed.root, '.brain-plugin', 'marketplace-entry.json'))).toMatchObject({ name: 'linked', description: 'Has a link' });

    // Out of it: nothing is installed, and nothing is written there.
    const outside = join(workDir, 'outside');
    mkdirSync(outside);
    rmSync(link);
    symlinkSync(outside, link, 'junction');
    await expect(installPlugin('linked@team')).rejects.toThrow(`has a link that leads out of where it came from, or nowhere: ${link}.`);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('brain plugin, the other commands', () => {
  it('update fetches a plugin again and leaves for whom it is installed, its switch and its answers as they are', async () => {
    const options = { userConfig: { tone: { type: 'string', title: 'Tone', description: 'Voice' } } };
    const root = await market('team', [{ name: 'kit', source: './plugins/kit' }], inMarket('kit', kitFiles('kit', '1.0.0', options)));
    await installPlugin('kit@team', { scope: 'project', cwd: project, config: { tone: 'warm' } });
    const before = listInstalled(project)[0]!;
    expect(before).toMatchObject({ enabled: false, active: true, installs: [{ scope: 'project', project }] });

    writeFiles(root, inMarket('kit', { ...kitFiles('kit', '1.1.0', { ...options, dependencies: ['extra'] }), 'commands/new.md': 'New.' }));
    put(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'team', owner: { name: 'Team' }, plugins: [{ name: 'kit', source: './plugins/kit' }, { name: 'extra', source: './plugins/extra' }] }));
    writeFiles(root, inMarket('extra', kitFiles('extra')));
    const updated = await run(['update', 'kit']);
    expect(updated.text).toContain('Updated the plugin "kit@team" to 1.1.0.');
    // What the new version needs is installed along, for whom the plugin is installed: this project, not the user everywhere.
    expect(updated.text).toContain('It now needs extra@team: installed along with it.');
    const [extra, after] = listInstalled(project);
    expect(extra).toMatchObject({ id: 'extra@team', enabled: false, active: true, auto: true, installs: [{ scope: 'project', project }] });
    expect(json(join(project, '.brain', 'settings.json')).enabledPlugins).toEqual({ 'kit@team': true, 'extra@team': true });
    expect(loadPlugins([], agreed()).plugins.map((plugin) => plugin.name)).toEqual(['extra', 'kit']);
    expect(loadPlugins().plugins).toEqual([]);
    expect(after).toMatchObject({ id: 'kit@team', version: '1.1.0', enabled: false, active: true, installs: [{ scope: 'project', project }] });
    expect(pluginOptions(after!)[0]).toMatchObject({ key: 'tone', value: 'warm', answered: true });
    expect(existsSync(join(after!.root, 'commands', 'new.md'))).toBe(true);
    expect((await run(['update'])).text).toContain('Usage: brain plugin update <name>');
    expect((await run(['update', 'nothing'])).text).toContain('No plugin "nothing" is installed. Installed: kit@team, extra@team');
  });

  it('details and info show what a plugin is and brings along', async () => {
    const root = writeFiles(join(workDir, 'facts'), {
      ...kitFiles('facts', '2.1.0', { author: { name: 'Jo', email: 'jo@example.com' }, license: 'MIT', homepage: 'https://example.com/facts', repository: 'https://example.com/facts.git', keywords: ['facts', 'figures'] }),
      'skills/lookup/SKILL.md': 'x',
      'agents/checker.md': 'x',
      'hooks/hooks.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }),
      '.mcp.json': JSON.stringify({ mcpServers: { facts: { command: 'facts' } } }),
      '.lsp.json': JSON.stringify({ go: { command: 'gopls', extensionToLanguage: { '.go': 'go' } } }),
      'output-styles/terse.md': 'x',
      'themes/dracula.json': '{}',
      'bin/facts-tool': 'x',
    });
    await installPlugin(root);
    for (const command of ['details', 'info']) {
      const shown = (await run([command, 'facts'])).text.split('\n');
      expect(shown.slice(0, 5)).toEqual(['facts 2.1.0', 'The facts', `From:    ${root}`, `Folder:  ${root}`, 'Brings:  2 skills, 1 sub-agent, 1 hook, 1 MCP server, 1 LSP server, 1 output style, 1 theme, 1 program']);
      expect(shown.slice(5)).toEqual([
        'Author:   Jo <jo@example.com>',
        'License:  MIT',
        'Homepage: https://example.com/facts',
        'Source:   https://example.com/facts.git',
        'Keywords: facts, figures',
        'Skills (2)  hello, lookup',
        'Sub-agents (1)  checker',
        'Hooks (1)  Stop',
        'MCP servers (1)  facts',
        'LSP servers (1)  go',
        'Output styles (1)  terse',
        'Themes (1)  dracula',
        'Programs (1)  facts-tool',
      ]);
    }
    expect((await run(['details', 'nothing'])).text).toContain('No plugin "nothing" is installed.');
  });

  it('says what is wrong with a command line', async () => {
    for (const [args, why] of [
      [['install'], 'Say what to install.'],
      [['install', 'x', '--scope', 'team'], '--scope is one of: user, project, local.'],
      [['list', '--bogus'], "Unknown option '--bogus'."],
      [['uninstall'], 'Usage: brain plugin uninstall <name> [--scope user|project|local] [--keep-data]'],
      [['enable'], 'Usage: brain plugin enable <name> [--scope user|project|local]'],
      [['configure'], 'Usage: brain plugin configure <name> [key=value …]'],
      [['install', 'x', '--config', 'no-value'], '"no-value" is not an answer: write key=value.'],
      [['nonsense'], 'Unknown action "nonsense".'],
      [['install', join(workDir, 'nowhere')], 'is neither "name@marketplace", a folder, an archive, nor the address of a Git repository.'],
    ] as Array<[string[], string]>) {
      const refused = await run(args);
      expect([args, refused.code]).toEqual([args, 1]);
      expect(refused.text).toContain(why);
    }
    for (const args of [['help'], ['--help'], ['install', '-h']]) {
      const help = await run(args);
      expect(help.code).toBe(0);
      expect(help.text).toContain('--scope user|project|local');
      expect(help.text).toContain('brain plugin marketplace add <folder | address>');
    }
    expect((await run([])).text).toContain('No plugins are installed.');
    // Claude Code takes --yes to run a command that makes a plugin. brain takes the option and runs nothing.
    const kit = writeFiles(join(workDir, 'kit'), kitFiles());
    expect((await run(['install', kit, '--yes'])).text).toContain('Installed the plugin "kit" 1.0.0: 1 skill.');
  });

  it('installs a plugin directly from an archive: a file or an address', async () => {
    const file = put(join(workDir, 'kit.zip'), zip(kitFiles('from-file')));
    const fromFile = await run(['install', file]);
    expect(fromFile.text).toContain('Installed the plugin "from-file" 1.0.0: 1 skill.');
    const url = web.serve('/dl/from-web.tgz', tarball(kitFiles('from-web'), 'from-web-1.0.0/'));
    expect((await run(['install', url])).text).toContain('Installed the plugin "from-web" 1.0.0: 1 skill.');
    expect(listInstalled().map((plugin) => [plugin.id, plugin.source, plugin.root])).toEqual([
      ['from-file', file, join(pluginsHome(), 'cache', 'direct', 'from-file')],
      ['from-web', url, join(pluginsHome(), 'cache', 'direct', 'from-web')],
    ]);
    // An update fetches the archive again from where it came from.
    web.serve('/dl/from-web.tgz', tarball(kitFiles('from-web', '1.2.0')));
    expect((await run(['update', 'from-web'])).text).toBe('Updated the plugin "from-web" to 1.2.0.');
    expect(leftovers()).toEqual([]);
  });
});
