import { resolve } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Approver } from './approval.js';
import { debug } from './debug.js';
import { findIdes, IdeLink, renderDiagnostics, type IdeInfo, type IdeSelection } from './ide.js';
import { truncate } from './text.js';
import { pc } from './ui.js';
import { messageOf } from './error-text.js';

/** What a session needs of the link to the editor. */
export type EditorLink = Pick<IdeLink, 'info' | 'watchSelection' | 'showDiff' | 'diagnostics' | 'close'>;

export interface IdeSessionOptions {
  cwd: string;
  approver: Approver;
  /** Called when something the session shows changed: the selection. */
  refresh: () => void;
  /** Called once connected, with the tools that are there while the editor is. */
  addTools: (tools: ToolSet) => void;
  /** The editors open for a folder; `findIdes` by default. */
  find?: (cwd: string) => IdeInfo[];
  /** Connects to one; `IdeLink.connect` by default. */
  connect?: (info: IdeInfo) => Promise<EditorLink>;
}

/** The longest selection the model is told about with every message. */
const SELECTION_CHARS = 4000;

/**
 * The editor this terminal runs in, if it has the brain extension: the model sees what is
 * selected there, gets the problems the editor reports, and file changes are shown there.
 */
export class IdeSession {
  /** What is selected in the editor, as of its last report. */
  selection?: IdeSelection;
  private link?: EditorLink;
  private stopWatching?: () => void;

  constructor(private opts: IdeSessionOptions) {}

  /** The name of the editor while connected. */
  get name(): string | undefined {
    return this.link?.info.ideName;
  }

  /** Connects, unless connected already; returns what to tell the user. */
  async connect(): Promise<string> {
    if (this.link) return `Connected to ${this.link.info.ideName}.`;
    // IdeLink.connect does not use `this`: it can be called on its own.
    const { cwd, approver, find = findIdes, connect = IdeLink.connect } = this.opts;
    const found = find(cwd);
    if (!found.length) return 'No editor with the brain extension is open for this folder. Install it from vscode-extension/ (VS Code) or jetbrains-plugin/ (JetBrains IDEs), see their READMEs, and open the folder there.';
    let link: EditorLink | undefined;
    for (const info of found) {
      try {
        link = await connect(info);
        break;
      } catch (err) {
        debug('ide', `${info.ideName} on port ${info.port}: ${messageOf(err)}`);
      }
    }
    if (!link) return 'The editor does not answer.';
    const connected = link;
    this.link = connected;
    this.stopWatching = connected.watchSelection((next) => {
      this.selection = next;
      this.opts.refresh();
    });
    approver.reviewInEditor = async (file, proposed, signal) => {
      const answer = await connected.showDiff(file, proposed, { title: `brain: ${file.split(/[\\/]/).pop()}`, signal }).catch(() => undefined);
      return answer?.outcome === 'accepted' || answer?.outcome === 'rejected' ? answer.outcome : undefined;
    };
    this.opts.addTools(this.tools(connected));
    return `Connected to ${connected.info.ideName}: the model sees what you select there, gets the problems the editor reports, and file changes are shown there for you to accept.`;
  }

  /** The tool for the problems the editor sees, which is there once the editor is connected. */
  private tools(link: EditorLink): ToolSet {
    return {
      ide_diagnostics: tool({
        description: 'The problems (errors, warnings) the editor of the user reports, for one file or all open files. Only while brain is connected to the editor.',
        inputSchema: z.object({ path: z.string().optional().describe('An absolute or project-relative path; without it all files') }),
        execute: async ({ path }) => {
          return renderDiagnostics(await link.diagnostics(path ? resolve(this.opts.cwd, path) : undefined), this.opts.cwd) || 'No problems.';
        },
      }),
    };
  }

  /** What goes with each message: the file open in the editor, and what is selected in it. */
  context(): string[] {
    const selection = this.selection;
    if (!selection?.file) return [];
    if (!selection.text) return [`In the editor the user has the file ${selection.file} open.`];
    return [`In the editor the user has selected lines ${selection.startLine}-${selection.endLine} of ${selection.file}:\n${truncate(selection.text, SELECTION_CHARS)}`];
  }

  /** The line under the input that tells how much is selected. */
  statusLines(): string[] {
    const selection = this.selection;
    if (!selection?.text || !selection.file) return [];
    return [pc.dim(`  ⧉ ${(selection.endLine ?? 0) - (selection.startLine ?? 0) + 1} lines selected in ${selection.file.split(/[\\/]/).pop()}`)];
  }

  close(): void {
    this.stopWatching?.();
    this.link?.close();
  }
}
