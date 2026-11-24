import { runShell } from './tools/shell.js';

/**
 * A status line of the user's own: a command whose output is shown under the input line, as
 * in Claude Code. It gets the state of the session as JSON on its standard input, and each
 * line it prints becomes a line under the input. It runs again when something changes (at
 * most every 300 ms), and every `refreshInterval` seconds if that is set.
 *
 *     "statusLine": { "type": "command", "command": "~/.brain/statusline.sh", "padding": 0 }
 */

export interface StatusLineConfig {
  type?: string;
  command?: string;
  padding?: number;
  /** Seconds between runs even when nothing changed. */
  refreshInterval?: number;
}

/** What the command is told, with the names Claude Code uses so that its scripts work. */
export interface StatusInput {
  session_id: string;
  session_name?: string;
  transcript_path: string;
  cwd: string;
  model: { id: string; display_name: string };
  workspace: { current_dir: string; project_dir: string; added_dirs: string[] };
  version: string;
  output_style: { name: string };
  cost: { total_cost_usd: number; total_duration_ms: number; total_api_duration_ms: number; total_lines_added: number; total_lines_removed: number };
  context_window: {
    total_input_tokens: number;
    total_output_tokens: number;
    context_window_size: number;
    used_percentage: number;
    remaining_percentage: number;
    current_usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number } | null;
  };
  effort?: { level: string };
  vim?: { mode: string };
  agent?: { name: string };
  worktree?: { name: string; path: string; branch: string; original_cwd: string };
  exceeds_200k_tokens: boolean;
}

const DEBOUNCE_MS = 300;
const TIMEOUT_MS = 5000;
const MAX_LINES = 5;

/** Runs the command in the shell with `input` on its standard input; replaced in tests. */
export type StatusCommandRunner = (command: string, cwd: string, input: string) => Promise<{ stdout: string }>;

/** Runs the command in the shell of the session, for at most five seconds. */
const runInShell: StatusCommandRunner = (command, cwd, input) => runShell(command, cwd, TIMEOUT_MS, undefined, { input });

/** Runs the status line command and keeps its last output. */
export class StatusLine {
  private lines: string[] = [];
  private timer?: NodeJS.Timeout;
  private interval?: NodeJS.Timeout;
  private running = false;
  private again = false;
  private lastInput = '';

  constructor(
    private config: StatusLineConfig,
    private cwd: string,
    /** The state of the session, read whenever the command runs. */
    private state: () => StatusInput,
    /** Called when the output changed, to redraw. */
    private changed: () => void,
    private runCommand: StatusCommandRunner = runInShell,
  ) {
    const every = Number(config.refreshInterval);
    if (every >= 1) {
      this.interval = setInterval(() => this.update(true), every * 1000);
      this.interval.unref();
    }
  }

  /** True when there is a command to run. */
  static usable(config: StatusLineConfig | undefined): config is StatusLineConfig {
    return Boolean(config?.command?.trim()) && (config?.type === undefined || config.type === 'command');
  }

  /** The lines to show, indented by the padding. */
  get output(): string[] {
    const pad = ' '.repeat(Math.max(0, Math.min(20, Number(this.config.padding) || 0)));
    return this.lines.map((line) => pad + line);
  }

  /** Asks for a run soon; several requests within a short time come to one run. `force` runs even when the state is the same. */
  update(force = false): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(force), DEBOUNCE_MS);
    this.timer.unref();
  }

  private async run(force: boolean): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    const input = JSON.stringify(this.state());
    if (!force && input === this.lastInput) return;
    this.lastInput = input;
    this.running = true;
    try {
      const result = await this.runCommand(this.config.command ?? '', this.cwd, input);
      // What the command printed is shown, also when it failed; a command that failed without a word shows nothing.
      const lines = result.stdout.replace(/\r/g, '').split('\n').filter((line) => line.trim()).slice(0, MAX_LINES);
      if (lines.join('\n') !== this.lines.join('\n')) {
        this.lines = lines;
        this.changed();
      }
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.update();
      }
    }
  }

  /** Runs the command no more. */
  stop(): void {
    clearTimeout(this.timer);
    clearInterval(this.interval);
  }
}
