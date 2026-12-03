import type { Agent } from './agent.js';
import { splitArguments, type McpHub } from './mcp.js';
import type { PastedImage } from './mentions.js';
import type { Skill } from './skills.js';

/**
 * Lines that start with "/" and are not one of the session's own commands: a skill
 * ("/deploy staging") or a prompt of an MCP server ("/mcp__github__review 12"). They
 * work in a session and with `-p` alike.
 */

/** A slash command that names a skill or prompt which cannot be used the way it was called. The message is for the user. */
export class SlashCommandError extends Error {}

/** What such a line comes to: a message for the model, or nothing more to do because it ran by itself. */
export type Expanded = { send: string; images?: PastedImage[]; grant?: string[]; skill?: Skill } | { done: true };

/** The name after the slash and what follows it. */
export function slashName(line: string): { name: string; rest: string } | undefined {
  const match = /^\/(\S+)\s*([\s\S]*)$/.exec(line.trim());
  return match ? { name: match[1]!, rest: match[2]! } : undefined;
}

/** What `expandSlash` needs of the session: its skills and its hooks. */
export type SlashHost = Pick<Agent, 'findSkill' | 'hook' | 'useSkill'>;

/**
 * Returns undefined when the line names neither a skill nor a prompt. Throws a
 * `SlashCommandError` when it names one that cannot be used the way it was called.
 * `untyped`: the user did not type the line (a scheduled prompt the model made, the first prompt
 * of an agent file), so only a skill the model may start itself is used.
 */
export async function expandSlash(line: string, { agent, hub }: { agent: SlashHost; hub?: Pick<McpHub, 'prompts' | 'runPrompt'> }, signal: AbortSignal, untyped = false): Promise<Expanded | undefined> {
  const called = slashName(line);
  if (!called) return undefined;
  const skill = agent.findSkill(called.name);
  if (!skill && !called.name.startsWith('mcp__')) return undefined;
  if (skill && untyped && !skill.modelInvocable) throw new SlashCommandError(`/${called.name} was not run: it does not come from you, and only you can start this skill.`);

  // Hooks may stop the command, or add to what it becomes.
  const asked = await agent.hook('UserPromptExpansion', { command_name: called.name, command_args: called.rest, prompt: line, expansion_type: skill ? 'skill' : 'mcp_prompt' }, signal);
  if (asked.blocked) throw new SlashCommandError(`A hook stopped /${called.name}: ${asked.reason}`);
  const extend = (expanded: Expanded): Expanded => ('send' in expanded && asked.output ? { ...expanded, send: `${expanded.send}\n\n${asked.output}` } : expanded);

  if (skill) return extend(await agent.useSkill(skill, called.rest, signal));
  const known = (hub?.prompts() ?? []).map((item) => item.command);
  if (!hub || !known.includes(called.name)) {
    throw new SlashCommandError(`There is no MCP prompt /${called.name}.${known.length ? ` Known: ${known.map((command) => `/${command}`).join(', ')}` : ''}`);
  }
  const found = await hub.runPrompt(called.name, splitArguments(called.rest), signal);
  return extend({ send: found.text, images: found.images.map(({ image, name }) => ({ label: name, image })) });
}
