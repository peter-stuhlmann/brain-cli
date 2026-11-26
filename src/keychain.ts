import { spawnSync } from 'node:child_process';
import { onPath } from './sandbox.js';

/**
 * API keys in the keychain of the system instead of the config file: the Credential Manager of
 * Windows, the keychain of macOS, or the Secret Service of Linux desktops (GNOME Keyring, KWallet).
 * A profile then says `"apiKey": "keychain:<name>"`, and the key itself is nowhere on disk in
 * plain text. A key is read once per session and kept in memory.
 *
 * The key is handed to the programs on their input, never as an argument, so it does not show
 * in the list of processes.
 */

/** Where brain keeps keys in the keychain: the service (or resource) it files them under. */
const SERVICE = 'brain-cli';

/** A keychain of the system. */
export interface Keychain {
  /** What it is called for the user, e.g. "the Windows Credential Manager". */
  label: string;
  get(account: string): string | undefined;
  set(account: string, secret: string): void;
  remove(account: string): void;
}

/** What a program gave back. */
export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a program with `input` on its standard input; replaced in tests. */
export type Runner = (file: string, args: string[], input?: string) => Ran;

const realRun: Runner = (file, args, input) => {
  const result = spawnSync(file, args, { input, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  // Without its output the program could not be started: then the error says why.
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? String(result.error) };
};

/** A program that failed: its own words, or its exit code. */
class KeychainError extends Error {}
const failed = (label: string, ran: Ran) => new KeychainError(`${label} did not take the key: ${ran.stderr.trim().split('\n')[0] || `exit code ${ran.status}`}`);

/** PowerShell with the password vault of Windows, which keeps its entries in the Credential Manager. */
function windowsKeychain(run: Runner): Keychain {
  const vault = "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]; $vault = New-Object Windows.Security.Credentials.PasswordVault";
  // The name of the entry comes on the input as well; PowerShell reads all of it as lines.
  const powershell = (script: string, input: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; $in = @([Console]::In.ReadToEnd() -split "\`n"); ${vault}; ${script}`], input);
  const label = 'the Windows Credential Manager';
  return {
    label,
    get: (account) => {
      const ran = powershell(`try { $entry = $vault.Retrieve('${SERVICE}', $in[0].Trim()); $entry.RetrievePassword(); [Console]::Out.Write($entry.Password) } catch { exit 3 }`, account);
      return ran.status === 0 && ran.stdout ? ran.stdout : undefined;
    },
    set: (account, secret) => {
      const ran = powershell(`$vault.Add((New-Object Windows.Security.Credentials.PasswordCredential('${SERVICE}', $in[0].Trim(), $in[1])))`, `${account}\n${secret}`);
      if (ran.status !== 0) throw failed(label, ran);
    },
    remove: (account) => void powershell(`try { $vault.Remove($vault.Retrieve('${SERVICE}', $in[0].Trim())) } catch { }`, account),
  };
}

/** `security`, the keychain tool of macOS; in its interactive mode the key comes on its input. */
function macKeychain(run: Runner): Keychain {
  const label = 'the macOS keychain';
  const quoted = (text: string) => `"${text.replace(/(["\\])/g, '\\$1')}"`;
  return {
    label,
    get: (account) => {
      const ran = run('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w']);
      return ran.status === 0 ? ran.stdout.replace(/\r?\n$/, '') || undefined : undefined;
    },
    set: (account, secret) => {
      const ran = run('security', ['-i'], `add-generic-password -U -s ${SERVICE} -a ${quoted(account)} -w ${quoted(secret)}\n`);
      if (ran.status !== 0) throw failed(label, ran);
    },
    remove: (account) => void run('security', ['delete-generic-password', '-s', SERVICE, '-a', account]),
  };
}

/** `secret-tool` of libsecret, for the Secret Service of Linux desktops; it reads the key on its input. */
function linuxKeychain(run: Runner): Keychain {
  const label = 'the Secret Service (GNOME Keyring, KWallet)';
  return {
    label,
    get: (account) => {
      const ran = run('secret-tool', ['lookup', 'service', SERVICE, 'account', account]);
      return ran.status === 0 ? ran.stdout.replace(/\r?\n$/, '') || undefined : undefined;
    },
    set: (account, secret) => {
      const ran = run('secret-tool', ['store', `--label=brain: ${account}`, 'service', SERVICE, 'account', account], secret);
      if (ran.status !== 0) throw failed(label, ran);
    },
    remove: (account) => void run('secret-tool', ['clear', 'service', SERVICE, 'account', account]),
  };
}

/** The keychain of this system; undefined where there is none brain can use. */
export function systemKeychain(platform: NodeJS.Platform = process.platform, exists: (program: string) => boolean = (program) => onPath(program, platform), run: Runner = realRun): Keychain | undefined {
  if (platform === 'win32') return windowsKeychain(run);
  if (platform === 'darwin') return exists('security') ? macKeychain(run) : undefined;
  return exists('secret-tool') ? linuxKeychain(run) : undefined;
}

/** What a key looks like in a profile that keeps it in the keychain. */
export const KEYCHAIN_PREFIX = 'keychain:';

let active: Keychain | undefined | null;
const read = new Map<string, string | undefined>();

/** The keychain in use: the system's (`find` looks for it, once), or the one a test put in its place. */
export function currentKeychain(find: () => Keychain | undefined = systemKeychain): Keychain | undefined {
  if (active === undefined) active = find() ?? null;
  return active ?? undefined;
}

/** Forgets which keychain is in use, so that it is looked for again. */
export function forgetKeychain(): void {
  active = undefined;
  read.clear();
}

/** Puts a keychain in place of the system's, e.g. in tests; null for none. Returns the one before. */
export function useKeychain(keychain: Keychain | null): Keychain | undefined {
  const before = currentKeychain();
  active = keychain;
  read.clear();
  return before;
}

/** The key filed under `account`; read once per session. */
export function keyFromKeychain(account: string): string | undefined {
  if (!read.has(account)) read.set(account, currentKeychain()?.get(account));
  return read.get(account);
}

/** Files a key; it is known to this session at once. */
export function keepInKeychain(account: string, secret: string): string {
  const keychain = currentKeychain();
  if (!keychain) throw new KeychainError('This system has no keychain brain can use.');
  keychain.set(account, secret);
  read.set(account, secret);
  return `${KEYCHAIN_PREFIX}${account}`;
}

/** Takes a key out of the keychain, when a profile that kept it there is removed. */
export function dropFromKeychain(account: string): void {
  currentKeychain()?.remove(account);
  read.delete(account);
}
