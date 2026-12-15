import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError } from './config.js';
import { messageOf } from './error-text.js';

/** The options of `brain` and how `brain --help` explains them. */

export const USAGE = `brain - terminal AI agent for any model

Usage:
  brain [options] [prompt]        start an interactive session (optionally with a first prompt)
  brain -p "prompt" [options]     answer once and exit (stdin is added to the prompt when piped)
  brain config                    create a profile
  brain config list|path|check [name]|keychain|search|default <name>|remove <name>
  brain mcp list|add|login|logout|remove
                                  manage MCP servers (see: brain mcp help)
  brain plugin list|install|…     manage plugins (see: brain plugin help)
  brain doctor                    check that everything brain needs works
  brain purge [--all] [--yes]     remove saved conversations and input history (--all: also token counts and agreements)
  brain usage [today|week|month|all]
                                  show the tokens used and what they cost

Model:
      --profile <name>             profile from the config file
      --provider <id>              openai-compatible | openai | anthropic | google | azure | bedrock
  -m, --model <name>               model name
      --base-url <url>             API base URL, e.g. http://localhost:11434/v1
      --api-key <key>              API key, or env:NAME
      --context-window <n>         how many tokens the model can take in (default 128000)
      --effort <level>             none | minimal | low | medium | high | xhigh | max
      --fallback-model <name>      switch to this model when the model is overloaded or not there

Conversation:
  -c, --continue                   continue the latest conversation from this folder
  -r, --resume [id or name]        continue an earlier conversation (without a value: choose one)
      --fork-session               with --continue or --resume: go on in a copy, the original stays
      --session-id <id>            the id of the new conversation
  -n, --name <name>                name the conversation
      --no-session-persistence     do not save the conversation

What may happen:
      --mode <mode>                ask (default) | edits | plan
      --permission-mode <mode>     default | acceptEdits | plan | dontAsk | bypassPermissions
      --allow <rules>              allow without asking, comma separated: edit, web, shell, mcp,
                                   "shell:git status", web:example.com, mcp:<server>
      --allowedTools <list>        the same, written the way Claude Code writes it: "Bash(git *)" Edit
      --disallowedTools <list>     tools the model is not given
      --tools <list>               only these tools ("" for none, "default" for all)
  -y, --yes, --dangerously-skip-permissions
                                   allow everything without asking
      --permission-prompt-tool <mcp tool>
                                   let an MCP tool answer the questions for approval (headless)
      --no-tools                   plain chat without tools
      --sandbox                    run shell commands in a sandbox (macOS, Linux)
      --add-dir <folder>           a further folder that counts as part of the project (repeatable)

Instructions and setup:
      --system-prompt <text>       replace brain's own instructions (--system-prompt-file <file>)
      --append-system-prompt <text> add to them (--append-system-prompt-file <file>; --system too)
      --agent <name>               run the session as this sub-agent
      --agents <json>              further sub-agents: {"name": {"description": "…", "prompt": "…"}}
      --settings <file or json>    further settings, over those of the user and the project
      --setting-sources <list>     which settings count: user,project,local (default all)
      --mcp-config <file or json>  MCP servers for this session (repeatable)
      --strict-mcp-config          only the servers of --mcp-config
      --no-mcp                     do not connect to MCP servers
      --plugin-dir <dir or .zip>   load a plugin for this session (repeatable)
      --plugin-url <address>       load a plugin archive from the web for this session (repeatable)
      --disable-slash-commands     no skills and no commands from files
      --bare                       nothing that is found by itself: no hooks, plugins, skills,
                                   instruction files, notes, project settings, LSP; MCP only from --mcp-config
      --safe-mode                  nothing of the project or of plugins that runs by itself
  -w, --worktree [name]            work in a Git worktree of its own
      --ide                        connect to the editor this terminal runs in
      --init | --init-only | --maintenance
                                   run the hooks for "Setup" (--init-only: and exit)

One-shot output:
  -p, --print <prompt>             print the answer to stdout and exit
      --output-format <format>     text (default) | json | stream-json
      --input-format <format>      text (default) | stream-json (one user message per line)
      --include-partial-messages   stream-json: also the answer as it arrives
      --remote-questions           stream-json: put approvals and other questions on the stream
                                   (control_request) and read the answers from the input stream
      --json-schema <schema>       give the result as JSON of this schema (structured_output)
      --max-turns <n>, --max-steps <n>
                                   maximum model/tool rounds per message (default 50)
      --verbose                    show the whole output of tools (stream-json needs it too)
      --debug [categories]         log what happens behind the scenes ("hooks,mcp", "!statusline")
      --debug-file <file>          write that log to a file

  -h, --help                       show this help
  -v, --version                    show the version

Environment: BRAIN_PROFILE, BRAIN_PROVIDER, BRAIN_MODEL, BRAIN_BASE_URL, BRAIN_API_KEY
Precedence:  option > environment variable > settings > profile`;

const OPTIONS = {
  print: { type: 'string', short: 'p' },
  continue: { type: 'boolean', short: 'c' },
  resume: { type: 'string', short: 'r' },
  'fork-session': { type: 'boolean' },
  'session-id': { type: 'string' },
  name: { type: 'string', short: 'n' },
  'no-session-persistence': { type: 'boolean' },
  profile: { type: 'string' },
  provider: { type: 'string' },
  model: { type: 'string', short: 'm' },
  'base-url': { type: 'string' },
  'api-key': { type: 'string' },
  'context-window': { type: 'string' },
  effort: { type: 'string' },
  'fallback-model': { type: 'string' },
  mode: { type: 'string' },
  'permission-mode': { type: 'string' },
  allow: { type: 'string', multiple: true },
  allowedTools: { type: 'string', multiple: true },
  'allowed-tools': { type: 'string', multiple: true },
  disallowedTools: { type: 'string', multiple: true },
  'disallowed-tools': { type: 'string', multiple: true },
  tools: { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  'dangerously-skip-permissions': { type: 'boolean' },
  'permission-prompt-tool': { type: 'string' },
  'no-tools': { type: 'boolean' },
  'no-mcp': { type: 'boolean' },
  sandbox: { type: 'boolean' },
  'add-dir': { type: 'string', multiple: true },
  system: { type: 'string' },
  'system-prompt': { type: 'string' },
  'system-prompt-file': { type: 'string' },
  'append-system-prompt': { type: 'string' },
  'append-system-prompt-file': { type: 'string' },
  agent: { type: 'string' },
  agents: { type: 'string' },
  settings: { type: 'string' },
  'setting-sources': { type: 'string' },
  'mcp-config': { type: 'string', multiple: true },
  'strict-mcp-config': { type: 'boolean' },
  'plugin-dir': { type: 'string', multiple: true },
  'plugin-url': { type: 'string', multiple: true },
  'disable-slash-commands': { type: 'boolean' },
  bare: { type: 'boolean' },
  'safe-mode': { type: 'boolean' },
  worktree: { type: 'string', short: 'w' },
  ide: { type: 'boolean' },
  init: { type: 'boolean' },
  'init-only': { type: 'boolean' },
  maintenance: { type: 'boolean' },
  'output-format': { type: 'string' },
  'input-format': { type: 'string' },
  'include-partial-messages': { type: 'boolean' },
  'remote-questions': { type: 'boolean' },
  'json-schema': { type: 'string' },
  'max-steps': { type: 'string' },
  'max-turns': { type: 'string' },
  verbose: { type: 'boolean' },
  debug: { type: 'string' },
  'debug-file': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

/** The options as they were given, by their long names. */
export type Options = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

/** What was given on the command line: the options, and the words of a first prompt. */
export interface CommandLine {
  values: Options;
  /** The words that are not options, joined: the first message. */
  prompt: string;
}

/** Options that may stand without a value. The option parser wants one, so an empty one is put in. */
const OPTIONAL_VALUES = new Set(['--worktree', '-w', '--resume', '-r', '--debug']);

function withOptionalValues(argv: string[]): string[] {
  return argv.flatMap((arg, i) => {
    const next = argv[i + 1];
    return OPTIONAL_VALUES.has(arg) && (next === undefined || next.startsWith('-')) ? [arg, ''] : [arg];
  });
}

/** Reads the command line. Throws the errors of `node:util`'s parseArgs (codes ERR_PARSE_ARGS_…) for what it cannot read. */
export function parseCommandLine(argv: string[]): CommandLine {
  const { values, positionals } = parseArgs({ args: withOptionalValues(argv), allowPositionals: true, options: OPTIONS });
  return { values, prompt: positionals.join(' ').trim() };
}

/** True for an error of `parseArgs`: an unknown option, a missing value and the like. */
export function isParseError(err: unknown): err is Error {
  return err instanceof Error && 'code' in err && String(err.code).startsWith('ERR_PARSE_ARGS');
}

/** A whole number above zero, or `fallback` when none was given. */
export function positiveInteger(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new ConfigError(`${name} must be a positive whole number.`);
  return number;
}

/** A value given as text or as a file, relative to `cwd`: the file wins. */
export function textOrFile(text: string | undefined, file: string | undefined, name: string, cwd: string): string | undefined {
  if (file === undefined) return text;
  try {
    return readFileSync(resolve(cwd, file), 'utf8');
  } catch (err) {
    throw new ConfigError(`${name} cannot be read: ${messageOf(err)}`);
  }
}

/** Lists given as several options, or separated by commas or spaces outside brackets: `Bash(git status) Edit,Read`. */
export function listOption(values: string[] | undefined): string[] {
  return (values ?? []).flatMap((value) => value.match(/[^\s,(]+(?:\([^)]*\))?/g) ?? []);
}
