import { exactCommand, resolveCommand, type CommandName } from './command-list.js';
import type { CommandHandler, CommandResult, ReplContext } from './command-types.js';
import { CONVERSATION_COMMANDS } from './commands-conversation.js';
import { INFO_COMMANDS } from './commands-info.js';
import { SETTING_COMMANDS } from './commands-settings.js';
import { expandSlash } from './slash.js';
import { pc } from './ui.js';
import { messageOf } from './error-text.js';

/**
 * Runs the commands of the interactive session: lines that start with "/". The commands are
 * listed in command-list.ts and done in commands-conversation.ts, commands-settings.ts and
 * commands-info.ts; a name that is none of them runs a skill or a prompt of an MCP server.
 */

export { ALIASES, COMMANDS, exactCommand, type Command, type CommandName } from './command-list.js';
export { suggestFor, type McpSuggestions } from './command-suggest.js';
export type { CommandResult, ReplContext } from './command-types.js';
export { chooseSession, describeEndpoint, describeProfile, recap, statusLine, transcriptText, usageReport } from './session-reports.js';

/** What each command does, by its name. */
export const HANDLERS: Record<CommandName, CommandHandler> = { ...CONVERSATION_COMMANDS, ...SETTING_COMMANDS, ...INFO_COMMANDS };

/** `onlyPrompts`: the user did not type the line, so only a skill or a prompt of an MCP server may run. */
export async function runCommand(line: string, context: ReplContext, signal: AbortSignal, onlyPrompts = false): Promise<CommandResult> {
  const { agent, term, hub } = context;
  const text = line.slice(1).trim();
  const [typed = '', ...words] = text.split(/\s+/);
  const say = (message: string) => term.log(`  ${message}`);

  // A skill, or a prompt of an MCP server, unless the name is one of the session's own commands.
  if (!exactCommand(typed.toLowerCase())) {
    try {
      const expanded = await expandSlash(line, { agent, hub }, signal, onlyPrompts);
      if (expanded) return 'done' in expanded ? {} : expanded;
    } catch (err) {
      term.stopSpinner();
      say(pc.yellow(messageOf(err)));
      return {};
    }
  }

  if (onlyPrompts) {
    say(pc.yellow(`/${typed} was not run: it does not come from you, and only skills and prompts of MCP servers run that way.`));
    return {};
  }
  const command = resolveCommand(typed.toLowerCase());
  if (typeof command === 'string') {
    say(pc.yellow(command));
    return {};
  }
  return (await HANDLERS[command.name]({ context, arg: text.slice(typed.length).trim(), words, signal, say })) ?? {};
}
