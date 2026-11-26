import type { LanguageModel } from 'ai';
import { ConfigError, loadConfig, resolveProfile, type ResolvedProfile } from './config.js';
import { createModel } from './providers.js';
import { isRecord } from './values.js';

/**
 * Models for work of three sizes, set in the settings under "models":
 *
 *   small   quick jobs on the side: the guess at the next message, /btw, the check of a goal,
 *           hooks that ask the model, and the sub-agent "explore"
 *   medium  summaries of the conversation, and the result as data (--json-schema)
 *   large   the sub-agent "plan"
 *
 * The conversation itself runs on the model of the profile (or of --model, /model). Each size
 * that is not set uses that model too, so without "models" everything runs on one model.
 * Sub-agents and skills can ask for a size with "model: small" (or Claude Code's names:
 * haiku, sonnet, opus).
 *
 * Two more models are set in the same way: "image" makes images (the create_image tool), and
 * "voice" writes down what is said (speech input, /voice). Without them the model of the
 * conversation does that work if it can (see capabilities.ts); otherwise there is none.
 */

export const TIERS = ['small', 'medium', 'large'] as const;
export type Tier = (typeof TIERS)[number];
/** The work a model can be set for: the sizes, making images, and writing down speech. */
export const ROLES = [...TIERS, 'image', 'voice'] as const;
export type Role = (typeof ROLES)[number];

/** What the work of a role is called for the user. */
export const ROLE_LABEL: Record<Role, string> = { small: 'small work', medium: 'medium work', large: 'large work', image: 'creating images', voice: 'speech input' };

/** A model as the settings give it: a model of the session's profile, "@profile", "@profile model", or { profile, model }. */
export type TierSetting = string | { profile?: string; model?: string };
export type TierSettings = Partial<Record<Role, TierSetting>>;

/** A model to ask, with the profile it is made from. */
export interface ModelChoice {
  model: LanguageModel;
  profile: ResolvedProfile;
}

/** The label under which the usage of a model is counted. */
export const modelKeyOf = (profile: Pick<ResolvedProfile, 'model' | 'provider'>): string => `${profile.model} (${profile.provider})`;

const ALIASES: Record<string, Tier | 'inherit'> = {
  inherit: 'inherit',
  small: 'small',
  haiku: 'small',
  medium: 'medium',
  sonnet: 'medium',
  large: 'large',
  opus: 'large',
  fable: 'large',
};

/**
 * What the "model" field of a sub-agent or a skill asks for: a size, the model of the session
 * ("inherit"), or else (undefined) the name of a model.
 */
export function tierOf(name: string): Tier | 'inherit' | undefined {
  return ALIASES[name.trim().toLowerCase()];
}

/** Reads a size as the settings give it; undefined when it is not set. Throws when it is written wrongly. */
export function readTierSetting(tier: Role, value: unknown): { profile?: string; model?: string } | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return undefined;
    if (!text.startsWith('@')) return { model: text };
    const [profile = '', ...rest] = text.slice(1).split(/\s+/);
    if (!profile) throw new ConfigError(`models.${tier}: write "@" followed by the name of a profile, e.g. "@local" or "@local qwen3:4b".`);
    const model = rest.join(' ');
    return model ? { profile, model } : { profile };
  }
  if (isRecord(value)) {
    const { profile, model } = value;
    if ((profile !== undefined && typeof profile !== 'string') || (model !== undefined && typeof model !== 'string') || (!profile && !model)) {
      throw new ConfigError(`models.${tier} needs "profile" or "model", each as text.`);
    }
    return { ...(profile ? { profile } : {}), ...(model ? { model } : {}) };
  }
  throw new ConfigError(`models.${tier} is the name of a model, "@profile", or { "profile": …, "model": … }.`);
}

/** A profile of the config file by its name, as a size names it. Variables such as BRAIN_MODEL do not change it. */
export function profileFromConfig(name: string): ResolvedProfile {
  return resolveProfile(loadConfig(), { profile: name }, {});
}

/** The models of the three sizes for a session. They are made when first asked for, and kept. */
export class ModelTiers {
  private made = new Map<string, ModelChoice>();

  /**
   * `settings` is read at every request, so a change with /config holds at once. `profileNamed`
   * resolves a profile of the config by its name; `make` turns a profile into a model.
   */
  constructor(
    private settings: () => unknown,
    private profileNamed: (name: string) => ResolvedProfile,
    private make: (profile: ResolvedProfile) => LanguageModel = createModel,
  ) {}

  /** The profile for the work of a role; undefined when none is set and the session's model does it. */
  profileFor(tier: Role, session: ResolvedProfile): ResolvedProfile | undefined {
    const all = this.settings();
    const wanted = readTierSetting(tier, isRecord(all) ? all[tier] : undefined);
    if (!wanted) return undefined;
    const base = wanted.profile ? this.profileNamed(wanted.profile) : session;
    return wanted.model ? { ...base, model: wanted.model } : base;
  }

  /** The model for work of a size: the one the settings name, or else the one of the session. */
  pick(tier: Tier, session: ModelChoice): ModelChoice {
    const profile = this.profileFor(tier, session.profile);
    return profile ? this.modelOf(profile) : session;
  }

  /** The model a sub-agent, a skill or a hook names: a size, "inherit" (the session's), or the name of a model of the session's profile. */
  named(name: string, session: ModelChoice): ModelChoice {
    const tier = tierOf(name);
    if (tier === 'inherit') return session;
    if (tier) return this.pick(tier, session);
    return name === session.profile.model ? session : this.modelOf({ ...session.profile, model: name });
  }

  /** The model of a profile, made once. */
  private modelOf(profile: ResolvedProfile): ModelChoice {
    const key = JSON.stringify(profile);
    let choice = this.made.get(key);
    if (!choice) {
      choice = { model: this.make(profile), profile };
      this.made.set(key, choice);
    }
    return choice;
  }

  /** Checks the models of all roles; returns what is wrong with each, as text for the user. */
  problems(session: ResolvedProfile): string[] {
    const all = this.settings();
    if (all !== undefined && !isRecord(all)) return ['The setting "models" is not used: it must be an object with "small", "medium" and "large".'];
    const found: string[] = [];
    for (const role of ROLES) {
      try {
        this.profileFor(role, session);
      } catch (err) {
        found.push(`The model for ${ROLE_LABEL[role]} is not used: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      }
    }
    return found;
  }

  /** The roles that have a model of their own, with its profile. One that cannot be used is left out, as it is not used. */
  profiles(session: ResolvedProfile): Array<[role: Role, profile: ResolvedProfile]> {
    const found: Array<[Role, ResolvedProfile]> = [];
    for (const role of ROLES) {
      try {
        const profile = this.profileFor(role, session);
        if (profile) found.push([role, profile]);
      } catch {
        // said by `problems`
      }
    }
    return found;
  }

  /** For the user: the roles that have a model of their own, and that model. */
  own(session: ResolvedProfile): Array<[role: Role, model: string]> {
    return this.profiles(session).map(([tier, profile]) => [tier, `${profile.model}${profile.name && profile.name !== session.name ? ` (profile ${profile.name})` : ''}`]);
  }
}
