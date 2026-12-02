import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { MODE_LABEL, MODES, type Mode } from './approval.js';
import { PROMPT_COLORS } from './command-list.js';
import type { CommandName } from './command-list.js';
import { finishTyping, type CommandCall, type CommandHandler, type CommandResult, type ReplContext } from './command-types.js';
import { asEffort, configDir, EFFORTS, loadConfig, resolveProfile, saveConfig, type ResolvedProfile } from './config.js';
import { rules } from './policy.js';
import { describeProfile } from './session-reports.js';
import { getSetting, SETTINGS, setLocalSetting, setUserSetting } from './settings.js';
import { findStyle } from './styles.js';
import { currentTheme, setTheme, themeNames } from './theme.js';
import { GLYPH, pc, theme } from './ui.js';
import { isRecord } from './values.js';
import { findRecorder, isVoiceMode, recorderHint, voiceModeOf } from './voice.js';
import { messageOf } from './error-text.js';

/** The commands that change how the session works: the model, the mode and rules, the settings, the look, the folder. */

const STATUSLINE_PROMPT = () =>
  'Set up a status line for brain: a small script that reads JSON on its standard input (fields: model.display_name, workspace.current_dir, ' +
  'context_window.used_percentage, cost, effort.level, session_name and more) and prints one short line, for instance the model, the folder ' +
  'and the Git branch. Base its look on my shell prompt if you can find out what it is. Save the script in the brain folder of my home ' +
  `(${configDir()}), and set it in ${join(configDir(), 'config.json')} as "statusLine": { "type": "command", "command": "<how to run it>" }.`;

/** The answer to a menu entry that is not a model: the user types the name. */
const OTHER_MODEL = '\u0000other';


/** Runs `change`, a change that is saved; when saving fails, it still holds for this session. */
function saveIfPossible(change: () => unknown): void {
  try {
    change();
  } catch {
    // it still holds for this session
  }
}

/** "on" and "off", as /yes and /tools take them. */
const onOff = (value: string): boolean | undefined => (value === 'on' ? true : value === 'off' ? false : undefined);

const isMode = (value: string): value is Mode => (MODES as string[]).includes(value);

/** A folder as typed: relative to the session's folder; "~" is the home folder. */
function folderOf(context: ReplContext, text: string): string {
  return resolve(context.agent.cwd, text.replace(/^~(?=$|[\\/])/, context.home ?? homedir()));
}

/** The folder typed for /add-dir or /cd, if it is one; otherwise it says why not. */
function existingFolder({ context, arg, say }: CommandCall): string | undefined {
  const dir = folderOf(context, arg);
  if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
  say(pc.yellow(`${dir} is not a folder.`));
  return undefined;
}

/** Shows a list of settings with their values. */
function showSettings({ term, settings = {} }: ReplContext): void {
  const pad = Math.max(...SETTINGS.map((setting) => setting.key.length));
  term.log(pc.bold('Settings'));
  for (const setting of SETTINGS) {
    const value = getSetting(settings, setting.key);
    const shown = value === undefined ? pc.dim(setting.fallback) : theme.tool(typeof value === 'object' ? JSON.stringify(value) : String(value));
    term.log(`  ${setting.key.padEnd(pad)}  ${shown}  ${pc.dim(setting.description)}`);
  }
  term.log();
  term.log(pc.dim(`  /config <setting> <value> changes one in ${join(configDir(), 'config.json')} ("default" takes it away).`));
  term.log(pc.dim('  Projects can set them in .brain/settings.json, and for you alone in .brain/settings.local.json.'));
}

/** Applies a setting that was just changed to the running session, where it has an effect right away. */
function applySetting(context: ReplContext, key: string, value: unknown): void {
  const { agent, term, approver, styles = [] } = context;
  switch (key) {
    case 'theme':
      setTheme(typeof value === 'string' ? value : 'dark');
      break;
    case 'editorMode':
      term.vim = value === 'vim';
      break;
    case 'effortLevel':
      agent.effort = asEffort(value);
      break;
    case 'alwaysThinkingEnabled':
      agent.thinking = value === true ? true : undefined;
      break;
    case 'autoCompactEnabled':
      agent.autoCompact = value !== false;
      break;
    case 'verbose':
      agent.verbose = value === true;
      break;
    case 'respectGitignore':
      context.listProjectFiles?.(value !== false);
      break;
    case 'outputStyle':
      agent.style = findStyle(styles, typeof value === 'string' ? value : undefined);
      break;
    case 'voice.enabled':
    case 'voice.mode':
      if (context.voice) context.voice.mode = voiceModeOf({ ...context.settings?.voice, [key.slice('voice.'.length)]: value });
      break;
    case 'permissions.defaultMode':
      approver.mode = value === 'plan' ? 'plan' : value === 'acceptEdits' ? 'edits' : 'ask';
      approver.dontAsk = value === 'dontAsk';
      approver.autoApprove = value === 'bypassPermissions';
      break;
  }
}

/** Puts a value at a dotted key ("permissions.defaultMode") of the settings in force; undefined takes it away. */
function setInForce(settings: Record<string, unknown>, key: string, value: unknown): void {
  const dot = key.lastIndexOf('.');
  const parents = dot < 0 ? [] : key.slice(0, dot).split('.');
  const last = key.slice(dot + 1);
  let target = settings;
  for (const part of parents) {
    const next = target[part];
    target = isRecord(next) ? next : (target[part] = {});
  }
  if (value === undefined) delete target[last];
  else target[last] = value;
}

/** /config: the settings, or a change of one. */
function config({ context, words, say }: CommandCall): void {
  if (!words.length) return showSettings(context);
  const [key = '', ...value] = words;
  const info = SETTINGS.find((setting) => setting.key.toLowerCase() === key.toLowerCase());
  if (!info) return say(pc.yellow(`There is no setting "${key}". /config lists them.`));
  try {
    const stored = setUserSetting(info.key, value.join(' '));
    applySetting(context, info.key, stored);
    // The settings in force are a plain object read from JSON: its parts are objects too.
    if (context.settings) setInForce(context.settings as Record<string, unknown>, info.key, stored);
    say(stored === undefined ? `${info.key} is back to its default (${info.fallback}).` : `${info.key} is ${JSON.stringify(stored)} now.`);
    // A model for a size that cannot be used is said at once, not at its first request.
    if (info.key.startsWith('models.')) {
      for (const problem of context.agent.tiers.problems(context.agent.profile)) say(pc.yellow(problem));
      // A model for images brings the create_image tool along, or takes it away.
      context.agent.refreshTools();
    }
  } catch (err) {
    say(pc.yellow(messageOf(err)));
  }
}

/** The models to choose from: those the endpoint lists, those of the profiles, and the one in use. */
export async function knownModels(profile: ResolvedProfile): Promise<string[]> {
  const found = new Set<string>([profile.model]);
  if (profile.fallbackModel) found.add(profile.fallbackModel);
  for (const other of Object.values(loadConfig().profiles)) if (other.provider === profile.provider && other.baseURL === profile.baseURL) found.add(other.model);
  if ((profile.provider === 'openai-compatible' || profile.provider === 'openai') && profile.baseURL !== undefined) {
    try {
      const key = profile.apiKey?.startsWith('env:') ? process.env[profile.apiKey.slice(4)] : profile.apiKey;
      const response = await fetch(`${profile.baseURL.replace(/\/+$/, '')}/models`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...profile.headers }, signal: AbortSignal.timeout(4000) });
      const body: unknown = await response.json();
      const data: unknown[] = isRecord(body) && Array.isArray(body.data) ? body.data : [];
      for (const entry of data) if (isRecord(entry) && typeof entry.id === 'string' && entry.id) found.add(entry.id);
    } catch {
      // the endpoint does not list its models
    }
  }
  return [...found].slice(0, 40);
}

/**
 * Switches the model, asking the hooks first and telling them afterwards. Gives the reason of a
 * hook that keeps the model as it is; undefined once the model is switched.
 */
export async function switchModel(agent: ReplContext['agent'], next: ResolvedProfile, signal: AbortSignal): Promise<string | undefined> {
  const from = agent.profile.model;
  const asked = await agent.hook('PreModelSwitch', { from_model: from, to_model: next.model }, signal);
  if (asked.blocked) return asked.reason;
  agent.setProfile(next);
  const told = await agent.hook('PostModelSwitch', { from_model: from, to_model: next.model }, signal);
  if (told.output) agent.note(`Output of the user's hook after the switch of the model:\n${told.output}`);
  return undefined;
}

/** Switches the model for /model and /profile; a hook that keeps it says why. */
async function switchModelSaying({ agent, term }: ReplContext, next: ResolvedProfile, signal: AbortSignal): Promise<void> {
  const kept = await switchModel(agent, next, signal);
  if (kept !== undefined) term.log(`  ${pc.yellow(`A hook keeps the model as it is: ${kept}`)}`);
}

/** /model: the name given, or one chosen from those the endpoint and the profiles know. */
async function model({ context, arg, signal, say }: CommandCall): Promise<CommandResult | void> {
  const { agent, term } = context;
  let name = arg;
  if (!name) {
    term.startSpinner('Asking for the models');
    const models = await knownModels(agent.profile);
    term.stopSpinner();
    const picked = await term.select(
      'Which model?',
      [...models.map((value) => ({ label: value, hint: value === agent.profile.model ? 'in use' : undefined, value })), { label: 'Another one: type its name', value: OTHER_MODEL }],
      Math.max(0, models.indexOf(agent.profile.model)),
      '  ',
    );
    if (!picked) return;
    if (picked === OTHER_MODEL) return finishTyping(say, '/model', 'its name');
    name = picked;
  }
  if (name !== agent.profile.model) await switchModelSaying(context, { ...agent.profile, model: name }, signal);
  say(describeProfile(agent.profile));
}

/** /profile: the profiles, or a switch to one. */
async function profile({ context, arg, signal, say }: CommandCall): Promise<void> {
  const { agent } = context;
  const saved = loadConfig();
  if (!arg) {
    const names = Object.keys(saved.profiles);
    if (!names.length) say(pc.dim('No profiles yet. Run `brain config` to create one.'));
    const pad = Math.max(0, ...names.map((name) => name.length));
    for (const [name, other] of Object.entries(saved.profiles)) {
      const active = name === agent.profile.name;
      say(`${active ? theme.accent(GLYPH.bullet) : ' '} ${active ? pc.bold(name.padEnd(pad)) : name.padEnd(pad)}  ${pc.dim(`${other.model} · ${other.provider}`)}`);
    }
    return;
  }
  try {
    // Ignore BRAIN_* overrides here: the user asked for exactly this profile.
    await switchModelSaying(context, resolveProfile(saved, { profile: arg }, {}), signal);
  } catch (err) {
    say(pc.yellow(messageOf(err)));
    return;
  }
  say(describeProfile(agent.profile));
}

/** Chooses from a menu where nothing was typed; resolves with null when the user chose nothing. */
async function typedOrChosen(call: CommandCall, question: string, choices: Array<{ label: string; hint?: string; value: string }>, current: number): Promise<string | null> {
  return call.arg || call.context.term.select(question, choices, Math.max(0, current), '  ');
}

/** /output-style: how answers are written; saved for the project. */
async function outputStyle(call: CommandCall): Promise<void> {
  const { context, say } = call;
  const { agent } = context;
  const styles = context.styles ?? [];
  const current = agent.style?.name ?? 'default';
  const name = await typedOrChosen(
    call,
    'How should answers be written?',
    styles.map((style) => ({ label: style.name, hint: `${style.description}${style.name === current ? ' (in use)' : ''}`, value: style.name })),
    styles.findIndex((style) => style.name === current),
  );
  if (!name) return;
  const style = findStyle(styles, name);
  if (!style) return say(pc.yellow(`There is no output style "${name}". The styles: ${styles.map((item) => item.name).join(', ')}.`));
  agent.style = style.name === 'default' ? undefined : style;
  saveIfPossible(() => setLocalSetting(agent.cwd, 'outputStyle', style.name === 'default' ? undefined : style.name));
  say(`Output style: ${style.name}. ${pc.dim('Saved for this project in .brain/settings.local.json.')}`);
}

/** /theme: the colours; saved for the user. */
async function themeCommand(call: CommandCall): Promise<void> {
  const names = themeNames();
  const name = await typedOrChosen(call, 'Which colours?', names.map((value) => ({ label: value, hint: value === currentTheme() ? 'in use' : undefined, value })), names.indexOf(currentTheme()));
  if (!name) return;
  if (!setTheme(name)) return call.say(pc.yellow(`There is no theme "${name}". The themes: ${themeNames().join(', ')}.`));
  saveIfPossible(() => setUserSetting('theme', name));
  call.say(`Theme: ${name}.`);
}

/** /effort: how hard the model is asked to think. */
async function effort(call: CommandCall): Promise<void> {
  const { agent } = call.context;
  const choices = [...EFFORTS, 'auto'].map((value) => ({ label: value, hint: value === 'auto' ? 'the model decides' : undefined, value }));
  const level = (await typedOrChosen(call, 'How hard should the model think?', choices, choices.findIndex((choice) => choice.value === (agent.effort ?? 'auto'))))?.toLowerCase();
  if (!level) return;
  const chosen = asEffort(level);
  if (level !== 'auto' && !chosen) return call.say(pc.yellow(`Choose one of: ${[...EFFORTS, 'auto'].join(', ')}.`));
  agent.effort = chosen;
  call.say(`Effort: ${agent.effort ?? 'auto (the model decides)'}. Not every model knows every level; the provider uses the nearest it has.`);
}

/** /permissions: the rules, or one more for this session. */
function permissions({ context: { approver, term }, words, say }: CommandCall): void {
  const [kind, ...rest] = words;
  if (kind === 'allow' || kind === 'ask' || kind === 'deny') {
    const rule = rest.join(' ');
    if (!rule) return say(pc.yellow(`Give the rule: /permissions ${kind} <rule>, e.g. "shell:npm test" or "web:example.com"`));
    // Written the way Claude Code writes rules ("Bash(npm test)") or brain's way ("shell:npm test").
    const translated = rules([rule], kind !== 'allow');
    if (!translated.length) return say(pc.yellow(`"${rule}" is no rule brain knows, or one that needs no rule (reading and searching in the project are always allowed).`));
    approver.add(kind, translated);
    say(`Added "${rule}" to the rules that ${kind === 'allow' ? 'allow' : kind === 'ask' ? 'always ask' : 'forbid'}, for this session.`);
    return;
  }
  const { deny, ask } = approver.limits;
  term.log(pc.bold('Permission rules'));
  say(`${pc.green('allow')}  ${approver.rules.join(', ') || pc.dim('none')}`);
  say(`${pc.yellow('ask')}    ${ask.join(', ') || pc.dim('none')}`);
  say(`${pc.red('deny')}   ${deny.join(', ') || pc.dim('none')}`);
  say(pc.dim(`Mode: ${approver.autoApprove ? 'everything is allowed' : approver.dontAsk ? "don't ask (what is not allowed is refused)" : MODE_LABEL[approver.mode]}`));
  say(pc.dim('/permissions allow|ask|deny <rule> adds one for this session; "permissions" in the config keeps them.'));
}

/** /statusline: a prompt to set one up, a command to run, or none. */
function statusline({ context, arg, say }: CommandCall): { send: string } | void {
  if (!arg) return { send: STATUSLINE_PROMPT() };
  const saved = loadConfig();
  const off = /^(off|none|clear)$/i.test(arg);
  if (off) delete saved.statusLine;
  else saved.statusLine = { type: 'command', command: arg };
  saveConfig(saved);
  context.setStatusLine?.(off ? undefined : arg);
  say(off ? 'The status line command is switched off.' : `The status line runs "${arg}" from now on.`);
}

/** /voice: speech input on (by holding or tapping Space) or off. Without a word it switches. */
function voiceCommand({ context, arg, say }: CommandCall): void {
  const { voice, agent, settings } = context;
  if (!voice) return say(pc.yellow('Speech input works in an interactive session only.'));
  const wanted = arg.trim().toLowerCase() || (voice.mode === 'off' ? (settings?.voice?.mode === 'tap' ? 'tap' : 'hold') : 'off');
  if (wanted !== 'off' && !isVoiceMode(wanted)) return say(pc.yellow('/voice takes hold, tap or off.'));
  voice.mode = wanted;
  const kept = { ...settings?.voice, enabled: wanted !== 'off', ...(wanted === 'off' ? {} : { mode: wanted }) };
  saveIfPossible(() => {
    setUserSetting('voice.enabled', String(kept.enabled));
    if (wanted !== 'off') setUserSetting('voice.mode', wanted);
  });
  if (settings) settings.voice = kept;
  if (wanted === 'off') return say('Speech input is off.');
  say(wanted === 'hold' ? 'Speech input is on: hold Space on an empty input line while you talk, and let go to stop.' : 'Speech input is on: tap Space on an empty input line to start, and again to stop.');
  if (!agent.transcriber) say(pc.yellow('But there is no model that writes down speech: set one with /config models.voice <model> (e.g. whisper-1), or check the model again with brain config check.'));
  if (!(context.recorder ?? findRecorder)()) say(pc.yellow(`But nothing on this system can record from the microphone. ${recorderHint(process.platform)}`));
}

export const SETTING_COMMANDS = {
  config,
  voice: voiceCommand,
  effort,
  model,
  profile,
  'output-style': outputStyle,
  theme: themeCommand,
  permissions,
  statusline,
  vim: ({ context: { term }, say }) => {
    term.vim = !term.vim;
    saveIfPossible(() => setUserSetting('editorMode', term.vim ? 'vim' : 'normal'));
    say(term.vim ? 'Vim keys are on: Esc for normal mode, i for insert mode.' : 'Vim keys are off.');
  },
  color: ({ context: { term }, arg, say }) => {
    const name = arg.toLowerCase();
    if (name && name !== 'default' && !PROMPT_COLORS.includes(name)) return say(pc.yellow(`Choose one of: ${PROMPT_COLORS.join(', ')}, or default.`));
    term.promptColor = name && name !== 'default' ? name : undefined;
    say(`The input line is ${term.promptColor ?? 'in the usual colour'} for this session.`);
  },
  mode: ({ context: { approver }, arg, say }) => {
    if (arg && isMode(arg)) approver.mode = arg;
    else if (arg) say(pc.yellow(`Unknown mode "${arg}". Use one of: ${MODES.join(', ')}.`));
    say(`Mode: ${pc.bold(approver.mode)} ${pc.dim(`(${MODE_LABEL[approver.mode]})`)}`);
  },
  plan: ({ context: { approver }, arg, say }) => {
    approver.mode = 'plan';
    say(`Mode: ${pc.bold('plan')} ${pc.dim(`(${MODE_LABEL.plan})`)}`);
    return arg ? { send: `Work out a plan for this, and present it with exit_plan_mode when it is ready: ${arg}` } : {};
  },
  yes: ({ context: { approver }, arg, say }) => {
    const value = onOff(arg);
    if (value !== undefined) approver.autoApprove = value;
    if (value && approver.noYes) say(pc.yellow('The administrator of this computer has switched this off.'));
    say(approver.autoApprove ? 'Everything is allowed without asking.' : 'brain asks before changes again.');
  },
  tools: ({ context: { agent }, arg, say }) => {
    const value = onOff(arg);
    if (value !== undefined) agent.toolsEnabled = value;
    const note = agent.toolsEnabled && !agent.usesTools ? ' (the profile has "tools": false)' : '';
    say(`Tools are ${agent.usesTools ? 'on' : 'off'}${note}.`);
  },
  'add-dir': async (call) => {
    const { agent } = call.context;
    if (!call.arg) return call.say(agent.directories.length ? `Further folders of the project: ${agent.directories.join(', ')}` : pc.dim('No further folders. /add-dir <folder> adds one.'));
    const dir = existingFolder(call);
    if (!dir) return;
    await agent.addDirectory(dir);
    call.say(`${dir} counts as part of the project now: reading there needs no approval.`);
  },
  cd: async (call) => {
    const { agent, standing } = call.context;
    if (!call.arg) return call.say(agent.cwd);
    const dir = existingFolder(call);
    if (!dir) return;
    await agent.changeDirectory(dir);
    standing?.reload(dir);
    call.say(`The session works in ${dir} now.`);
  },
} satisfies Partial<Record<CommandName, CommandHandler>>;
