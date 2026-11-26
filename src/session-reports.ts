import type { ModelMessage } from 'ai';
import type { Agent } from './agent.js';
import type { Approver, Mode } from './approval.js';
import { SUMMARY_INTRO } from './compact.js';
import type { ResolvedProfile } from './config.js';
import { withoutContext } from './context.js';
import { ago, listSessions, type Session } from './session.js';
import { truncate } from './text.js';
import { GLYPH, pc, type Terminal } from './ui.js';
import { formatCost } from './prices.js';
import { formatTokens, loadUsageStore, localDay, PERIODS, usageIn, usageTable, type Period, type Spent, type Usage, type UsageStore } from './usage.js';

/** What the session shows about itself: the endpoint, the tokens used, the line under the input, a resumed conversation. */

export function describeEndpoint(profile: ResolvedProfile): string {
  return `${profile.provider} · ${profile.baseURL ?? profile.resourceName ?? profile.region ?? 'default endpoint'}`;
}

export function describeProfile(profile: ResolvedProfile): string {
  return `${profile.name ? `${profile.name}: ` : ''}${profile.model} (${describeEndpoint(profile)})`;
}

const PERIOD_LABEL: Record<Period, string> = { today: 'Today', week: 'This week', month: 'This month', all: 'All time' };

/** What was used in all, of all time: the costs are only known since they are counted per day. */
function allTime(store: UsageStore, now: Date): Spent {
  const counted = usageIn(store, 'all', now).total;
  return { usage: store.total, cost: counted.cost, unpriced: counted.unpriced || store.total.requests > counted.usage.requests };
}

/**
 * The report of `/usage` and `brain usage`: tokens and costs of this session (with an agent),
 * today, this week, this month and of all time. For one span of time (`period`) it shows each model.
 */
export function usageReport(agent?: Agent, period?: Period, now = new Date()): string {
  const store = loadUsageStore();
  const rows: Array<[string, Usage, Spent]> = [];
  const unpriced = new Set<string>();
  if (period) {
    const { total, models } = usageIn(store, period, now);
    const all = period === 'all' ? allTime(store, now) : total;
    rows.push([PERIOD_LABEL[period], all.usage, all]);
    for (const [name, spent] of Object.entries(models).sort((a, b) => b[1].cost - a[1].cost || b[1].usage.input - a[1].usage.input)) {
      rows.push([`  ${name}`, spent.usage, spent]);
      if (spent.unpriced) unpriced.add(name);
    }
  } else {
    if (agent) {
      rows.push(['This session', agent.usage, { usage: agent.usage, cost: agent.cost, unpriced: agent.unpriced.size > 0 }]);
      for (const name of agent.unpriced) unpriced.add(name);
    }
    for (const span of PERIODS) {
      const spent = span === 'all' ? allTime(store, now) : usageIn(store, span, now).total;
      rows.push([PERIOD_LABEL[span], spent.usage, spent]);
    }
    for (const [name, spent] of Object.entries(usageIn(store, 'month', now).models)) if (spent.unpriced) unpriced.add(name);
  }

  const [header = '', ...body] = usageTable(rows);
  const lines = [pc.bold(period ? `Usage: ${PERIOD_LABEL[period].toLowerCase()}` : 'Usage'), `  ${pc.dim(header)}`, ...body.map((row) => `  ${row}`)];
  if (agent && !period) {
    const share = Math.round(agent.contextShare() * 100);
    lines.push('', `  Context in use: ${formatTokens(agent.contextTokens)} of ${formatTokens(agent.window)} tokens (${share}%)`);
  }
  lines.push('', pc.dim('  Cached is the part of the input that the provider read from its cache; not every provider reports it.'));
  lines.push(pc.dim('  Costs are in US dollars, from the public price list of LiteLLM and the "prices" of your config; models in your local network cost nothing.'));
  if (unpriced.size) lines.push(pc.dim(`  * or ?: no price is known for ${[...unpriced].sort().join(', ')}. Set one in the config: "prices": { "<model>": { "input": …, "output": … } } (dollars per million tokens).`));
  lines.push(pc.dim(`  Tokens are counted since ${store.since.slice(0, 10)}, costs per day since ${Object.keys(store.days).sort()[0] ?? localDay(now)}.${period ? '' : ' /usage today|week|month|all shows each model.'}`));
  return lines.join('\n');
}

const MODE_SHORT: Record<Mode, string> = { ask: 'asks first', edits: 'auto-edit', plan: 'plan mode' };

/**
 * The line under the input: what is active right now. In a narrow terminal the
 * less important parts are left out rather than cut off in the middle.
 */
export function statusLine(agent: Agent, approver: Approver, columns = process.stderr.columns || 80): string {
  const mode = !agent.usesTools ? 'chat only' : approver.autoApprove ? 'allows everything' : approver.dontAsk ? "doesn't ask" : MODE_SHORT[approver.mode];
  const context = agent.contextTokens ? `${Math.round(agent.contextShare() * 100)}% context` : '';
  const tokens = agent.usage.requests ? `${formatTokens(agent.usage.input)} in · ${formatTokens(agent.usage.output)} out` : '';
  const effort = agent.effort ? `effort ${agent.effort}` : agent.thinking ? 'thinking on' : '';
  const goal = agent.goal ? 'goal set' : '';
  // What the session cost, once it cost anything; "*" when the price of some model is not known.
  const cost = agent.cost > 0 ? `${formatCost(agent.cost)}${agent.unpriced.size ? '*' : ''}` : '';
  // Each entry leaves out one more part, from the least important on; the last one always fits.
  const variants = [
    [agent.profile.model, mode, effort, goal, context, tokens, cost, '/help'],
    [agent.profile.model, mode, effort, goal, context, tokens, cost],
    [agent.profile.model, mode, effort, context, cost],
    [agent.profile.model, mode, context],
    [agent.profile.model, mode],
  ].map((parts) => parts.filter(Boolean).join(' · '));
  return variants.find((line) => line.length <= columns - 4) ?? mode;
}

/** The text of a message, without what is not text. */
export function textOf(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content;
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** What the user wrote in a message, without what brain added: the context and the content of what it mentions. */
function ownWords(text: string): string {
  return withoutContext(text).split('\n\nContent of what the message mentions', 1).join('');
}

/**
 * Shows where a resumed conversation stopped: the last request and the last answer.
 * Only on a terminal (`answersOnScreen`): into a pipe it would mix with the answer.
 */
export function recap(agent: Agent, term: Terminal, answersOnScreen = Boolean(process.stdout.isTTY)): void {
  if (!answersOnScreen) return;
  const latestFirst = [...agent.messages].reverse();
  const lastUser = latestFirst.find((message) => message.role === 'user');
  const lastAnswer = latestFirst.find((message) => message.role === 'assistant' && textOf(message).trim());
  if (lastUser && textOf(lastUser).startsWith(SUMMARY_INTRO)) {
    // Nothing was said since the conversation was summarized: show the summary itself.
    term.section();
    term.log(pc.dim('  The earlier messages were summarized:'));
    term.out(textOf(lastUser).slice(SUMMARY_INTRO.length).trim());
    term.endLine();
    return;
  }
  if (lastUser) {
    const text = ownWords(textOf(lastUser)).trim();
    const lines = text.split('\n');
    term.section();
    term.userMessage(lines.length > 4 ? `${lines.slice(0, 4).join('\n')}\n…` : text);
  }
  if (lastAnswer) {
    term.out(textOf(lastAnswer).trim());
    term.endLine();
  }
}

/** A quoted message of the user, for the transcript. */
const quoted = (text: string) => `> ${text.trim().replace(/\n/g, '\n> ')}`;

/** The conversation as plain text, for /export. */
export function transcriptText(messages: ModelMessage[]): string {
  const out: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const fromUser = message.role === 'user';
    if (typeof message.content === 'string') {
      const text = fromUser ? ownWords(message.content) : message.content;
      if (text.trim()) out.push(fromUser ? quoted(text) : text.trim());
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text' && part.text.trim()) out.push(fromUser ? quoted(withoutContext(part.text)) : part.text.trim());
      else if (part.type === 'tool-call') out.push(`${GLYPH.bullet} ${part.toolName}(${truncate(JSON.stringify(part.input ?? {}), 200)})`);
      else if (part.type === 'tool-result') {
        const shown = 'value' in part.output ? part.output.value : undefined;
        const value = typeof shown === 'string' ? shown : JSON.stringify(shown ?? '');
        out.push(`  ${GLYPH.corner} ${truncate(value.replace(/\s+/g, ' '), 300)}`);
      }
    }
  }
  return `${out.join('\n\n')}\n`;
}

/** Lets the user choose one of the conversations saved for `cwd`. 'none' when there is none; null when the user chose none. */
export async function chooseSession(cwd: string, term: Terminal, exclude?: string): Promise<Session | null | 'none'> {
  const sessions = listSessions(cwd, 9).filter((session) => session.id !== exclude);
  if (!sessions.length) return 'none';
  return term.select(
    'Continue which conversation?',
    sessions.map((session) => ({
      label: truncate(session.name ? `${session.name}: ${session.title}` : session.title, 60),
      hint: `${ago(session.updated)} · ${session.messages.length} messages`,
      value: session,
    })),
  );
}
