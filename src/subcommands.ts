import { ConfigError } from './config.js';
import { runConfigCommand } from './configure.js';
import { purge, purgeTargets, renderChecks, runChecks } from './doctor.js';
import type { AppIO } from './main-io.js';
import { runMcpCommand } from './mcp-command.js';
import { runPluginCommand } from './plugin-command.js';
import type { Policy } from './policy.js';
import { usageReport } from './session-reports.js';
import { pc, type Terminal } from './ui.js';
import { isPeriod, PERIODS } from './usage.js';

/** The commands of `brain` that are no session: `config`, `mcp`, `plugin`, `usage`, `doctor` and `purge`. */

export const SUBCOMMANDS = ['config', 'mcp', 'plugin', 'plugins', 'usage', 'doctor', 'purge'] as const;
export type Subcommand = (typeof SUBCOMMANDS)[number];

export const isSubcommand = (word: string | undefined): word is Subcommand => (SUBCOMMANDS as readonly (string | undefined)[]).includes(word);

/** `brain purge`: removes what brain keeps about past sessions, after asking. */
async function runPurge(args: string[], term: Terminal): Promise<number> {
  const targets = purgeTargets(args.includes('--all'));
  if (!targets.length) {
    term.log('There is nothing to remove.');
    return 0;
  }
  term.log('This removes:');
  for (const target of targets) term.log(`  ${target}`);
  term.log(pc.dim('The config with its profiles, the installed plugins and the notes of instruction files stay.'));
  if (!args.includes('--yes') && !args.includes('-y')) {
    if (!term.interactive) {
      term.log(pc.yellow('Nothing removed: pass --yes to remove it without a question.'));
      return 1;
    }
    term.open();
    const answer = await term.select('Remove it? This cannot be undone.', [
      { label: 'No', value: false, key: 'n' },
      { label: 'Yes, remove it', value: true, key: 'y' },
    ], 0);
    if (answer !== true) {
      term.log('Nothing removed.');
      return 0;
    }
  }
  const failed = purge(targets);
  for (const line of failed) term.log(pc.yellow(`Not removed: ${line}`));
  term.log(failed.length ? 'Removed the rest.' : 'Removed.');
  return failed.length ? 1 : 0;
}

/** Runs a subcommand with the words after it; returns the exit code. */
export async function runSubcommand(name: Subcommand, args: string[], app: AppIO, term: Terminal, policy: Policy | undefined, version: string): Promise<number> {
  const print = (text: string) => void app.stdout.write(`${text}\n`);
  switch (name) {
    case 'config':
      await runConfigCommand(args, term, { env: app.env, print });
      return 0;
    case 'mcp':
      return runMcpCommand(args, term, { cwd: app.cwd, env: app.env, ...(policy ? { policy } : {}) });
    case 'plugin':
    case 'plugins':
      return runPluginCommand(args, term, { allowed: policy?.strictKnownMarketplaces, blocked: policy?.blockedMarketplaces }, app.cwd);
    case 'usage': {
      const [period] = args;
      if (period === undefined) print(usageReport());
      else if (isPeriod(period)) print(usageReport(undefined, period));
      else throw new ConfigError(`Usage: brain usage [${PERIODS.join('|')}]`);
      return 0;
    }
    case 'doctor': {
      term.startSpinner('Checking');
      const checks = await runChecks({ cwd: app.cwd });
      term.stopSpinner();
      print(`brain doctor ${version}\n${renderChecks(checks)}`);
      return checks.some((check) => check.state === 'fail') ? 1 : 0;
    }
    case 'purge':
      return runPurge(args, term);
  }
}
