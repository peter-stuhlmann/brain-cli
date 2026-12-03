import { describe, expect, it } from 'vitest';
import type { HookOutcome } from '../src/hooks.js';
import type { McpPromptInfo } from '../src/mcp.js';
import type { Skill } from '../src/skills.js';
import { expandSlash, slashName, SlashCommandError, type SlashHost } from '../src/slash.js';

/** Slash lines that name a skill or an MCP prompt, with a session and MCP hub made of plain functions. */

const signal = new AbortController().signal;
const passing: HookOutcome = { blocked: false, reason: '', output: '', warnings: [] };
const skill = { name: 'deploy' } as Skill;

function host(outcome: HookOutcome = passing, expansion: Awaited<ReturnType<SlashHost['useSkill']>> = { send: 'deploy now', grant: [], skill }) {
  const hooked: Array<Record<string, unknown>> = [];
  const used: string[] = [];
  const agent: SlashHost = {
    findSkill: (name) => (name === 'deploy' ? skill : undefined),
    hook: async (_event, details) => {
      hooked.push(details);
      return outcome;
    },
    useSkill: async (_skill, args) => {
      used.push(args);
      return expansion;
    },
  };
  return { agent, hooked, used };
}

const prompt = (command: string): McpPromptInfo => ({ command, name: command, arguments: [] });
const hub = (commands: string[]) => {
  const ran: Array<{ command: string; words: string[] }> = [];
  return {
    ran,
    hub: {
      prompts: () => commands.map(prompt),
      runPrompt: async (command: string, words: string[]) => {
        ran.push({ command, words });
        return { text: `prompt ${command}`, images: [{ name: 'shot', image: { mediaType: 'image/png', data: 'AAAA' } }] };
      },
    },
  };
};

describe('slashName', () => {
  it('splits the name from what follows', () => {
    expect(slashName('  /deploy staging now ')).toEqual({ name: 'deploy', rest: 'staging now' });
    expect(slashName('/review')).toEqual({ name: 'review', rest: '' });
  });

  it('is undefined for a line without a leading slash', () => {
    expect(slashName('deploy')).toBeUndefined();
    expect(slashName('/')).toBeUndefined();
  });
});

describe('expandSlash', () => {
  it('leaves lines alone that name neither a skill nor a prompt', async () => {
    const { agent, hooked } = host();
    expect(await expandSlash('just text', { agent }, signal)).toBeUndefined();
    expect(await expandSlash('/unknown thing', { agent }, signal)).toBeUndefined();
    expect(hooked).toEqual([]);
  });

  it('runs a skill with its arguments and tells the hooks', async () => {
    const { agent, hooked, used } = host();
    expect(await expandSlash('/deploy staging', { agent }, signal)).toEqual({ send: 'deploy now', grant: [], skill });
    expect(used).toEqual(['staging']);
    expect(hooked[0]).toEqual({ command_name: 'deploy', command_args: 'staging', prompt: '/deploy staging', expansion_type: 'skill' });
  });

  it('uses a skill only the user may start only where the user typed the line', async () => {
    const userOnly = { ...skill, modelInvocable: false };
    const { agent, used, hooked } = host();
    agent.findSkill = () => userOnly;
    await expect(expandSlash('/deploy prod', { agent }, signal, true)).rejects.toThrow(new SlashCommandError('/deploy was not run: it does not come from you, and only you can start this skill.'));
    expect(used).toEqual([]);
    expect(hooked).toEqual([]);
    expect(await expandSlash('/deploy prod', { agent }, signal)).toMatchObject({ send: 'deploy now' });
    // One the model may start itself runs either way.
    agent.findSkill = () => ({ ...skill, modelInvocable: true });
    expect(await expandSlash('/deploy prod', { agent }, signal, true)).toMatchObject({ send: 'deploy now' });
  });

  it('adds what a hook printed to the message', async () => {
    const { agent } = host({ ...passing, output: 'from the hook' });
    expect(await expandSlash('/deploy', { agent }, signal)).toMatchObject({ send: 'deploy now\n\nfrom the hook' });
  });

  it('adds nothing to a skill that ran by itself', async () => {
    const { agent } = host({ ...passing, output: 'from the hook' }, { done: true });
    expect(await expandSlash('/deploy', { agent }, signal)).toEqual({ done: true });
  });

  it('throws when a hook stops the command', async () => {
    const { agent } = host({ ...passing, blocked: true, reason: 'not today' });
    await expect(expandSlash('/deploy', { agent }, signal)).rejects.toThrow(new SlashCommandError('A hook stopped /deploy: not today'));
  });

  it('runs an MCP prompt with its words and passes its images on', async () => {
    const { agent, hooked } = host();
    const { hub: mcp, ran } = hub(['mcp__gh__review']);
    const expanded = await expandSlash('/mcp__gh__review 12 "two words"', { agent, hub: mcp }, signal);
    expect(expanded).toEqual({ send: 'prompt mcp__gh__review', images: [{ label: 'shot', image: { mediaType: 'image/png', data: 'AAAA' } }] });
    expect(ran).toEqual([{ command: 'mcp__gh__review', words: ['12', 'two words'] }]);
    expect(hooked[0]).toMatchObject({ expansion_type: 'mcp_prompt' });
  });

  it('names the known prompts when the one called does not exist', async () => {
    const { agent } = host();
    await expect(expandSlash('/mcp__gh__nope', { agent, hub: hub(['mcp__gh__review', 'mcp__gh__triage']).hub }, signal)).rejects.toThrow(
      'There is no MCP prompt /mcp__gh__nope. Known: /mcp__gh__review, /mcp__gh__triage',
    );
  });

  it('says only that there is no such prompt when no server offers any', async () => {
    const { agent } = host();
    await expect(expandSlash('/mcp__gh__nope', { agent }, signal)).rejects.toThrow(/^There is no MCP prompt \/mcp__gh__nope\.$/);
    await expect(expandSlash('/mcp__gh__nope', { agent, hub: hub([]).hub }, signal)).rejects.toBeInstanceOf(SlashCommandError);
  });
});
