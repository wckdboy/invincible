import { AgentRole, type ThinkingEffort } from "@invincible/core";
import type { LedgerStore } from "@invincible/ledger";
import { providerRecord } from "./providers.ts";

/*
 * Models are hired by role, not by vendor. Each role is an ordered list of
 * `<provider>/<model>` refs; the first one that answers wins, the rest are
 * fallbacks. `<provider>/*` means "whatever that provider serves first"
 * (handy for local runtimes whose installed models vary per node).
 */

export type Effort = ThinkingEffort;

/**
 * How hard one call thinks: a level, or not at all (a quick model that answers first). Where a provider's models can't
 * be asked not to think, it is the least they take.
 */
export type CallEffort = Effort | "none";

/**
 * How hard a model thinks at each step of the work, where you haven't pinned its role (your word, 19 November 2026:
 * "never fixed, always adaptable, and smart/clever routing for optimized performance and low cost"). A loop's turn
 * thinks most after a failure, after work sent back or an audit's steer (`hard`), and less after a command that ran
 * clean (`routine`); its first turn, a plan and a review think as a careful person would; a look at running work, which
 * only asks whether it is on its task, little. A role's `effort` below is for a call that names no step: a talk with
 * you, a chore. On Claude each level is said inside the conversation, so its cached beginning stays (adapters.ts).
 */
export const STEP_EFFORT = { start: "high", routine: "medium", hard: "xhigh", plan: "high", review: "high", audit: "low" } as const satisfies Record<string, Effort>;

/**
 * Whether two model refs name one model: the part after the last "/", lowercased, with "." and "_" read as "-".
 * So `deepseek/deepseek-v4-pro`, `opencode-go/deepseek-v4-pro` and `cloudflare-ai/deepseek/deepseek-v4-pro` are
 * one model, and so are `anthropic/claude-opus-5-5` and `orcarouter/anthropic/claude-opus-5.5`;
 * `anthropic/claude-opus-5-5` and `anthropic/claude-sonnet-5-5` are not.
 */
export function sameModel(a: string, b: string): boolean {
  const modelOf = (ref: string): string => {
    const slash = ref.lastIndexOf("/");
    return ref.slice(slash + 1).toLowerCase().replace(/[._]/g, "-");
  };
  return modelOf(a) === modelOf(b);
}

/**
 * Whether a candidate is one a call is to be apart from: the same model (sameModel), or, for `family:<word>`, any model
 * whose name begins with that word (a vendor's own sign-in, which names no model: Claude Code's are claude-*).
 */
export function apartMatches(ref: string, from: string): boolean {
  if (!from.startsWith("family:")) return sameModel(ref, from);
  const word = from.slice("family:".length).toLowerCase();
  const slash = ref.lastIndexOf("/");
  return word.length > 0 && ref.slice(slash + 1).toLowerCase().replace(/[._]/g, "-").startsWith(word);
}

export interface RoleSpec {
  description: string;
  defaults: string[];
  effort: Effort;
}

/*
 * The work's defaults, the cheaper open models first (your word, 23 November 2026: "The primary should mainly use the
 * coding plans and the cheaper but still near frontier open models from china/or hosted in europe"): DeepSeek's and
 * Z.ai's from China, Mistral's from Europe; then the frontier closed ones, as fallbacks: Anthropic's, Claude through
 * the two routers, OpenAI's and xAI's, each as its own pages name it (read 21 November 2026: OpenAI's guide calls
 * gpt-6.2-astra "a strong default", xAI's examples use grok-4.7, Mistral's its -latest aliases). Whichever of these
 * providers your first key is for answers at once, with no roster to set (roleModels leaves out the defaults on a
 * provider you haven't set up); a name a vendor retires is a line here. Any other provider's key: `key add` says how
 * to hire one of its models.
 */
const WORK = ["deepseek/deepseek-v4-pro", "zai/glm-5.3", "mistral/mistral-large-latest", "anthropic/claude-opus-5-5", "openrouter/anthropic/claude-opus-5.5", "orcarouter/anthropic/claude-opus-5.5", "openai/gpt-6.2-astra", "xai/grok-4.7"];

/**
 * The orchestrator's defaults, the strongest first (your word, 28 November 2026: "orchestrator (big beefy models),
 * workers/builders/subagents (fast cheaper models)"): it plans, reviews, decides who does what and talks with you, few
 * calls where being right is worth the most. The frontier closed models first: Claude Opus 5.5, the one this system's
 * own measurements ran its orchestrator roles on (and the desktop's toolset), then OpenAI's, Claude through the two
 * routers, and xAI's; the open models after them, as fallbacks. The work's defaults stay the cheaper ones first (WORK,
 * PLANS), so a key for both gives the ladder a rung (run.ts escalate): work stuck on the engineer's model goes to another.
 */
const LEAD = ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra", "openrouter/anthropic/claude-opus-5.5", "orcarouter/anthropic/claude-opus-5.5", "xai/grok-4.7", "deepseek/deepseek-v4-pro", "zai/glm-5.3", "mistral/mistral-large-latest"];

/**
 * The coding plans' models, first for the engineer's work once you add a plan's key: its allowance is paid for already.
 * Each is asked only what its vendor's terms allow (providers.ts CodingPlan.allows): OpenCode Go its own coding and the
 * coding tools', Z.ai's and MiMo's the coding tools' alone, and never its talk with you.
 */
const PLANS = ["opencode-go/deepseek-v4-pro", "opencode-go/glm-5.3", "zai-coding/glm-5.3", "mimo-token/mimo-v2.6-pro"];

export const ROLES: Record<string, RoleSpec> = {
  planner: {
    description: "decomposes runs, makes judgment calls, talks to you",
    defaults: LEAD,
    effort: "high",
  },
  engineer: { description: "writes and changes code", defaults: [...PLANS, ...WORK], effort: "xhigh" },
  reviewer: {
    description: "independent check, ideally a different model family than the author",
    defaults: LEAD,
    effort: "high",
  },
  swift: {
    description: "cheap and fast: routing, classification, summaries; local first",
    defaults: ["ollama/*", "llamacpp/*", "deepseek/deepseek-flash", "zai/glm-5.3-flash", "mistral/mistral-small-latest", "anthropic/claude-haiku-5-5", "openai/gpt-6.1-terra"],
    effort: "low",
  },
  decider: {
    description: "typed decisions (yes/no, a choice, a score) with calibrated probabilities, from a decision model such as TypeSafe's Jev",
    defaults: [],
    effort: "low",
  },
  // An agent's eyes (Computer Use): the model its desktop's `look` puts a screenshot and a question to, through the
  // gateway, from the agent's own VM. None until you name one: it must take images. The places it answers are taken
  // from the coordinate space its check measured it answering in to the screen's pixels (checks.ts; EVALS.md).
  eyes: {
    description: "looks at an agent's screen: says what is on it, and where, in pixels (Computer Use)",
    defaults: [],
    effort: "low",
  },
  // The archive's search by meaning. None until you hire one: a local model (deploy --embedder) keeps
  // the archive on your machines. Its first model is the archive's model (vectors can't be mixed).
  embedder: {
    description: "turns text into vectors for the archive's search by meaning; local first, so the archive never leaves your machines",
    defaults: [],
    effort: "low",
  },
};

/** The chores that run on a role of their own once you hire models for one (choreRole), and what each does. */
export const CHORES: Record<string, string> = {
  chat: "answers you first, quickly and without thinking, and hands over to the planner what needs more; the swift role does it until you hire models for this (the planner's own first model here: the planner answers everything itself)",
  fold: "sums up a long chat, or a room's conversation, into its story; the swift role does it until you hire models for this",
  audit: "looks at an agent's running task every 20 commands or 15 minutes: is it on its task? the reviewer's role does it until you hire models for this",
};

/** The role that does a chore until you hire models for it: a fold, swift's; an audit, the reviewer's. */
const CHORE_FALLBACK: Record<string, string> = { audit: "reviewer" };

/** Built-in roles that aren't an agent's to work on: the independent check of its work, and the tools'. */
const NOT_FOR_AGENTS = new Set(["reviewer", "decider", "eyes", "embedder"]);

/**
 * The role an agent's work runs on (its tasks, its harness): its own, unless that is the reviewer's or a tool's, when
 * it is the engineer's. An agent may talk on the reviewer's models; the reviewer never does the work it checks.
 */
export const workRole = (role: string): string => (NOT_FOR_AGENTS.has(role) ? "engineer" : role);

/**
 * The role a chore runs on (`chat`: the first, quick answer to you; `fold`: a long chat or a room's conversation summed up into its story; `audit`: a look at an
 * agent's running task): the role named after the chore once you hire models for it (`invincible roster set fold
 * <provider/model> …`), until then the role that does it (CHORE_FALLBACK: swift's, or for an audit the reviewer's). What
 * a chore costs is yours to choose, apart from what answers you, and the reviewer's strongest models answer for its
 * review, not for every look at running work.
 */
export function choreRole(store: LedgerStore, chore: string): string {
  return store.lww<string[]>(`roster:${chore}`)?.value?.length ? chore : (CHORE_FALLBACK[chore] ?? "swift");
}

export function roleModels(store: LedgerStore, role: string): string[] {
  const configured = store.lww<string[]>(`roster:${role}`)?.value;
  if (configured?.length) return configured;
  if (ROLES[role]) return setUp(store, ROLES[role].defaults);
  // A role nobody hired (an agent made with a role of its own, or one you since removed): the engineer's models as
  // you set them. (Its built-in default would be a model you may hold no key for.)
  return roleModels(store, "engineer");
}

/**
 * A role's defaults as it runs on them: the ones on a provider this fleet has set up, so the key you added answers and
 * the rest aren't passed over in every answer; with none set up, every one, so what can't answer says what to add.
 */
function setUp(store: LedgerStore, defaults: string[]): string[] {
  const usable = defaults.filter((ref) => ref.indexOf("/") > 0 && providerRecord(store, ref.slice(0, ref.indexOf("/"))) !== null);
  return usable.length ? usable : defaults;
}

export interface RosterRole {
  models: string[];
  configured: boolean;
  description: string;
  /** How hard its models think: `auto`, by the step (STEP_EFFORT), or the level you pinned it to. */
  effort: Effort | "auto";
  /** A role you made (not built in, not a chore's): yours to remove. */
  custom: boolean;
  /** An agent may work on it: the planner, engineer and swift roles, and the roles you made. */
  forAgents: boolean;
}

export function roster(store: LedgerStore): Record<string, RosterRole> {
  const names = new Set([...Object.keys(ROLES), ...store.lwwPrefix("roster:").map((e) => e.key.slice("roster:".length))]);
  return Object.fromEntries(
    [...names].flatMap((role) => {
      const configured = store.lww<string[]>(`roster:${role}`)?.value;
      const builtIn = Boolean(ROLES[role]);
      // A role you made and then emptied is gone; a built-in one goes back to its defaults.
      if (!builtIn && !configured?.length) return [];
      const chore = CHORES[role];
      return [
        [
          role,
          {
            models: configured?.length ? configured : ROLES[role] ? setUp(store, ROLES[role].defaults) : [],
            configured: !!configured?.length,
            description: ROLES[role]?.description ?? chore ?? "a role you made",
            effort: pinnedEffort(store, role) ?? "auto",
            custom: !builtIn && !chore,
            forAgents: !chore && !NOT_FOR_AGENTS.has(role) && AgentRole.safeParse(role).success,
          },
        ],
      ];
    }),
  );
}

export function parseRef(ref: string): { provider: string; model: string } {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) throw new Error(`model ref must be <provider>/<model>: ${ref}`);
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

export const effortFor = (role: string | undefined): Effort => ROLES[role ?? "planner"]?.effort ?? "high";

/** The level you pinned a role's models to think at (roster.effort), whatever the step; null: by the step (`auto`). */
export function pinnedEffort(store: LedgerStore, role: string): Effort | null {
  const pinned = store.lww<string>(`effort:${role}`)?.value;
  return pinned && pinned !== "auto" ? (pinned as Effort) : null;
}

/** A role's models, starting at another one for each attempt (the rest stay as fallbacks, in order). */
export function rotated<T>(models: readonly T[], by: number): T[] {
  if (models.length < 2) return [...models];
  const k = ((Math.floor(by) % models.length) + models.length) % models.length;
  return [...models.slice(k), ...models.slice(0, k)];
}
