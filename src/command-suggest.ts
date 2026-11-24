import { COMMANDS, exactCommand } from './command-list.js';
import { promptUsage, type McpPromptInfo } from './mcp.js';
import { skillUsage, type Skill } from './skills.js';
import type { Suggestion } from './ui.js';

/** What skills and MCP servers add to the completions: skills and prompts to run, resources to mention. */
export interface McpSuggestions {
  resources: Array<{ mention: string; hint: string }>;
  prompts: McpPromptInfo[];
  skills?: Skill[];
}

/** The most "@" completions shown at once. */
const MAX_MENTIONS = 30;

/** Completions for a command name being typed: the session's commands, skills and prompts of MCP servers. */
function commandNames(typed: string, mcp: McpSuggestions | undefined): Suggestion[] {
  const commands = COMMANDS.filter((command) => command.name.startsWith(typed)).map((command) => ({
    value: `/${command.name}${command.args ? ' ' : ''}`,
    label: `/${command.name}${command.args ? ` ${command.args}` : ''}`,
    hint: command.description,
  }));
  const skills = (mcp?.skills ?? [])
    .filter((skill) => skill.userInvocable && skill.name.toLowerCase().startsWith(typed) && !exactCommand(skill.name.toLowerCase()))
    .map((skill) => ({ value: `/${skill.name}${skillUsage(skill).includes(' ') ? ' ' : ''}`, label: skillUsage(skill), hint: `${skill.description} (skill)` }));
  const prompts = (mcp?.prompts ?? [])
    .filter((prompt) => prompt.command.toLowerCase().startsWith(typed))
    .map((prompt) => ({ value: `/${prompt.command}${prompt.arguments.length ? ' ' : ''}`, label: promptUsage(prompt), hint: `${prompt.description ?? prompt.name} (MCP)` }));
  return [...commands, ...skills, ...prompts];
}

/** Completions for "@": files of the project and resources of MCP servers, the best matches first. */
function mentions(line: string, files: string[], mcp: McpSuggestions | undefined): Suggestion[] {
  if (!/(?:^|[\s(])@[^\s@"]*$/.test(line)) return [];
  // What follows the last "@": the line ends with the mention, which holds no "@" of its own.
  const word = line.slice(line.lastIndexOf('@') + 1);
  const typed = word.toLowerCase().replace(/\\/g, '/');
  const head = line.slice(0, line.length - word.length);
  const rank = (file: string) => {
    const lower = file.toLowerCase();
    if (lower.startsWith(typed)) return 0;
    if (lower.slice(lower.lastIndexOf('/') + 1).startsWith(typed)) return 1;
    return 2;
  };
  const hints = new Map((mcp?.resources ?? []).map((resource) => [resource.mention, resource.hint]));
  return [...files, ...hints.keys()]
    .filter((file) => file.toLowerCase().includes(typed))
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))
    .slice(0, MAX_MENTIONS)
    .map((file) => {
      const hint = hints.get(file);
      return { value: head + file, label: file, ...(hint !== undefined ? { hint } : {}) };
    });
}

/** Completions for the input line: slash commands, skills, their arguments, "@" file paths and MCP resources. */
export function suggestFor(line: string, files: string[], mcp?: McpSuggestions): Suggestion[] {
  if (!line.startsWith('/')) return mentions(line, files, mcp);
  const space = line.indexOf(' ');
  if (space < 0) return commandNames(line.slice(1).toLowerCase(), mcp);
  const command = COMMANDS.find((candidate) => candidate.name === line.slice(1, space));
  const typed = line.slice(space + 1);
  if (!command?.options || typed.includes(' ')) return [];
  return command
    .options()
    .filter((option) => option.startsWith(typed) && option !== typed)
    .map((option) => ({ value: `/${command.name} ${option}`, label: option }));
}
