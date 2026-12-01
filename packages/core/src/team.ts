import { z } from "zod";
import { TEAM_LIMITS } from "./team-limits.ts";
import { sha256Bytes } from "./crypto.ts";
import { utf8 } from "./bytes.ts";
import type { OrbProfile } from "./avatar.ts";
import { MARK_FORMS, MARK_PALETTE, type MarkProfile } from "./agent-mark.ts";
import { GLASS_SHAPE_COUNT, type GlassProfile } from "./glass.ts";
import { hasUndrawn, oneScript, readAlike } from "./lookalike.ts";
import { SpendLines } from "./usage.ts";
import { ATTACHMENT_LIMITS } from "./attachments.ts";
import { AttachmentRef } from "./attachment-ref.ts";
export { TEAM_LIMITS, capLabel } from "./team-limits.ts";
import type { InterventionKind, NorthStar } from "./interventions.ts";
export { INTERVENTIONS, type InterventionKind, interventionWords, type NorthStar, northStar } from "./interventions.ts";

/* Named agents and their conversations live on one controller node. Their VM
 * workspaces may live on other fleet nodes; no team chat is put in the shared mind. */

/** Who else speaks in a room, makes a worker or writes its job: you, and the primary itself in your own
 * conversation with it. Neither is ever a worker's handle (nor is "system"). */
export const TEAM_OWNER = "owner";
export const TEAM_PRIMARY = "primary";
/** Who speaks in a room with words that are not yours, nor any agent's: what came through a device others speak through (outsideWords). */
export const TEAM_OUTSIDE = "outside";
export const AgentId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "a lowercase name of at most 32 letters, digits or hyphens").refine((id) => id !== TEAM_OWNER && id !== "system" && id !== TEAM_PRIMARY && id !== TEAM_OUTSIDE, "that name is reserved");
export const TeamRoomId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const TeamTaskId = z.string().regex(/^task-[a-z0-9_-]{12}$/);
/** An outcome the primary owns (PLAN #43): its id is its room's too. */
export const TeamOutcomeId = z.string().regex(/^out-[a-z0-9_-]{12}$/);
/**
 * `claude`, `codex` and `antigravity` are the vendors' own tools (Claude Code, Codex, Google's Antigravity CLI), which
 * the owner signs in in the agent's VM or on a seat; `acp`, any agent that speaks the Agent Client Protocol, started by
 * the command you name (`acp`).
 */
export const TeamHarness = z.enum(["native", "opencode", "hermes", "claude", "codex", "antigravity", "acp"]);
export type TeamHarness = z.infer<typeof TeamHarness>;
/**
 * A key of yours an agent may use but never see (PLAN #17): a secret in the vault, pinned to its API's address, that the
 * gateway puts into the agent's calls there and nowhere else. `header`: where it goes (authorization, as "Bearer
 * <key>"; or the API's own x-… header, the key as it is). `write`: whether calls that change something (POST, PUT, PATCH,
 * DELETE) may go too; without it, reads alone.
 */
export const TeamKeyGrant = z.strictObject({
  secret: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "a secret's name, as the vault keeps it"),
  header: z.string().regex(/^(authorization|api-key|x-[a-z0-9-]{1,60})$/, "authorization, api-key, or an x-… header").default("authorization"),
  write: z.boolean().default(false),
});
export type TeamKeyGrant = z.infer<typeof TeamKeyGrant>;
/** An ACP agent you name to an agent (harness `acp`): the command that starts it in its ACP mode in its VM, as plain words. */
export const TeamAcpCommand = z.string().trim().max(300).regex(/^[A-Za-z0-9._\/:=@+,-]+( [A-Za-z0-9._\/:=@+,-]+){0,15}$/, "the command that starts it in its ACP mode, as plain words: no quotes, no shell");
export const TeamWorkspaceRun = z.string().regex(/^arm\.team\.[a-f0-9]{10}\.[a-z][a-z0-9-]{0,31}$/);
/** Controller-local identities must not accidentally share a VM on a fleet host. */
export function teamArmLabel(controller: string, agent: string): string {
  const tag = [...sha256Bytes(utf8(controller)).slice(0, 5)].map((b) => b.toString(16).padStart(2, "0")).join("");
  // (The primary's own computer goes under its reserved handle, which no agent can ever take.)
  return `team.${tag}.${agent === TEAM_PRIMARY ? TEAM_PRIMARY : AgentId.parse(agent)}`;
}

const AvatarColor = z.string().regex(/^#[0-9a-f]{6}$/i, "a six-digit hex color").transform((color) => color.toLowerCase());
/** A colour you pick for an agent, as the apps already out send it: snapped by its node to the nearest of the eight its
 * glass is drawn in (glass.ts), its shape kept. */
export const AvatarProfileSchema = z.strictObject({ v: z.literal(2), color: AvatarColor });
/** An agent's mark as nodes before the glass gave it (agent-mark.ts), and today's apps send it back: its colour, one of
 * the eight as its light form, and its Grille's form. Its colour is kept, its shape too. */
export const MarkProfileSchema = z.strictObject({
  v: z.literal(3),
  color: z.enum(MARK_PALETTE.map((hue) => hue.light) as [string, ...string[]]),
  form: z.number().int().min(0).max(MARK_FORMS - 1),
});
/** An agent's glass (glass.ts): its colour, one of the eight as its light form, and its shape. */
export const GlassProfileSchema = z.strictObject({
  v: z.literal(4),
  color: z.enum(MARK_PALETTE.map((hue) => hue.light) as [string, ...string[]]),
  shape: z.number().int().min(0).max(GLASS_SHAPE_COUNT - 1),
});

/** The model role an agent works on: one of the roster's, built in or one you made. */
export const AgentRole = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
/**
 * The models an agent's own work runs on, in order, in place of its role's: `provider/model` as the roster names them,
 * a local runtime's on whichever node of the fleet serves it (never a wildcard), eight at most.
 */
export const AgentModels = z.array(z.string().trim().min(3).max(256).regex(/^[A-Za-z0-9._-]+\/[^\s*]+$/, "provider/model, as the roster names it")).max(8);

/**
 * Sensitive mode: the models an agent's work is held to, when it is on (an agent in sensitive mode, held to its own;
 * a task that names its own). Every call of that work goes to them and to no other model, not a role's, not a
 * fallback: its plan, its work, its audits and its review; a conversation's turns and the story it is told; the primary's
 * look at its backlog; the work it gives another agent, and the agents it makes; its coding tool's, through a lease
 * of its VM good for them alone. It saves nothing to the memory every agent shares, no skill is learned from its
 * work, and the archive keeps none of what it kept (SENSITIVE_WORK). When none of them answers, the work fails: it never goes elsewhere. A task of an agent in sensitive mode may
 * be held to some of its models, never to others. Null: not on, and its calls go where they always have.
 */
/** How kept work of a task in sensitive mode ends its label: the archive keeps none of it (its summaries and vectors are other models'). */
export const SENSITIVE_WORK = " · sensitive mode";

export function heldModels(agent: Pick<Agent, "name" | "models" | "sensitive">, task?: { models?: readonly string[] }): readonly string[] | null {
  // (The store never keeps an agent so; one that was would do nothing, never something elsewhere.)
  if (agent.sensitive && !agent.models?.length) throw new Error(`${agent.name} is in sensitive mode with no models of its own: it does no work until you choose some`);
  const own = agent.sensitive ? agent.models! : null;
  const named = task?.models?.length ? task.models : null;
  const outside = own && named ? named.filter((ref) => !own.includes(ref)) : [];
  if (outside.length) throw new Error(`${agent.name} is in sensitive mode, held to its own models (${own!.join(", ")}): a task held to ${outside.join(", ")} is never its`);
  return named ?? own;
}

export const AgentInput = z.strictObject({
  id: AgentId,
  name: z.string().trim().min(1).max(80),
  instructions: z.string().max(8000).optional(),
  role: AgentRole.optional(),
  /** Omitted: kept as they were; null or none: its role's again. */
  models: AgentModels.nullable().optional(),
  /** Sensitive mode: every call of its work held to its own models (`models`), none elsewhere (heldModels). Omitted: kept as it was. */
  sensitive: z.boolean().optional(),
  /** Where its own tasks' gates run (Agent.rounds): `off`, in its VM; `shadow`; `on`. Omitted: kept as it was. */
  rounds: z.enum(["off", "shadow", "on"]).optional(),
  harness: TeamHarness.optional(),
  /** Its ACP agent's command (harness `acp`), e.g. `goose acp`. Omitted: kept as it was; null: none. */
  acp: TeamAcpCommand.nullable().optional(),
  /** Keys of yours it may use but never see (TeamKeyGrant), each once. Omitted: kept as they were; null or none: none. */
  keys: z.array(TeamKeyGrant).max(16).refine((keys) => new Set(keys.map((k) => k.secret)).size === keys.length, "each key once").nullable().optional(),
  enabled: z.boolean().optional(),
  dailyTurns: z.number().int().min(0).max(1000).optional(),
  repository: z.string().trim().max(300).regex(/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*\/?$/, "an HTTPS GitHub repository without credentials, query or fragment").transform((url) => url.replace(/\/$/, "").replace(/\.git$/, "")).nullable().optional(),
  /** Its glass (glass.ts). Omitted: kept as it is. A glass (v 4): kept as sent (one you chose, an app saving something
   * else, an import from another node). A colour an app picks, its shape kept: a mark's (v 3) as it is, any other
   * (v 2) snapped to the eight. Null: the glass it would be given now. */
  avatar: z.union([AvatarProfileSchema, MarkProfileSchema, GlassProfileSchema]).nullable().optional(),
});
export type AgentInput = z.infer<typeof AgentInput>;

/** The name of a worker the primary makes: a model chose it and every briefing that worker is given reads it, so it is
 * one plain word (letters, digits, hyphens and apostrophes, in their ordinary forms), written in one script, and
 * nobody else's name: not yours, the primary's (its handle, or Invincible, its name until you give it one) or the
 * system's, however it is spelled (lookalike.ts). That it isn't another
 * worker's either is for the store to say, which knows them. */
const RESERVED_NAMES = ["you", "owner", "system", "primary", "invincible"];
/** Each reserved name as it is written alone and at the start of a sentence: a capital I is drawn as an l, so
 * "Invincible" has other shapes than "invincible", and a name spelled with an I for its l reads as the first. */
const isReserved = (name: string): boolean => RESERVED_NAMES.some((reserved) => readAlike(name, reserved) || readAlike(name, reserved[0]!.toUpperCase() + reserved.slice(1)));
const RecruitName = z.string().trim().transform((name) => name.normalize("NFKC")).pipe(
  z.string().max(24).regex(/^[\p{L}\p{N}][\p{L}\p{N}'’-]*$/u, "one plain word: letters, digits, hyphens and apostrophes")
    .refine((name) => !hasUndrawn(name), "one plain word: nothing in it that isn't drawn")
    .refine(oneScript, "one plain word, written in one script")
    .refine((name) => !isReserved(name), "that name is reserved"),
);

/** What the primary itself (or a worker of its, for its own room) may say of a worker it makes: its handle, its name,
 * its job, and which of your model roles answers for it. Everything else starts at the defaults and stays yours to
 * set: its allowance, its state, its look, its harness, and above all its repository, which is cloned into its VM
 * with your own GitHub access. */
export const TeamRecruitInput = z.strictObject({
  id: AgentId,
  name: RecruitName,
  instructions: z.string().trim().min(1).max(8000),
  role: AgentRole.optional(),
});
export type TeamRecruitInput = z.infer<typeof TeamRecruitInput>;

export const TeamWorkspace = z.strictObject({ node: z.string().min(1).max(200), id: z.string().regex(/^[a-f0-9]{10}$/) });
export type TeamWorkspace = z.infer<typeof TeamWorkspace>;

export const TeamRoomInput = z.strictObject({
  id: TeamRoomId.optional(),
  name: z.string().trim().min(1).max(100),
  members: z.array(AgentId).min(1).max(TEAM_LIMITS.agents).refine((ids) => new Set(ids).size === ids.length, "members must be distinct"),
  direct: z.boolean().optional(),
  turnBudget: z.number().int().min(1).max(64).optional(),
});
export type TeamRoomInput = z.infer<typeof TeamRoomInput>;

export const TeamPostInput = z
  .strictObject({
    room: TeamRoomId,
    /** Its words: none only for a message of yours that carries files. */
    text: z.string().trim().max(TEAM_LIMITS.message),
    /** Your files with it, kept on the node first (uploadAttachment), as a chat message's are. */
    attachments: z.array(AttachmentRef).min(1).max(ATTACHMENT_LIMITS.perMessage).optional(),
  })
  .refine((m) => m.text.length > 0 || !!m.attachments, "a message has words, or files it carries");
export type TeamPostInput = z.infer<typeof TeamPostInput>;
/** The primary's own words into Team: to one worker (in that worker's direct conversation with you) or to a room. */
export const TeamSayInput = z.strictObject({ agent: AgentId.optional(), room: TeamRoomId.optional(), text: z.string().trim().min(1).max(TEAM_LIMITS.message) })
  .refine((input) => Boolean(input.agent) !== Boolean(input.room), "choose one agent or one room");
export type TeamSayInput = z.infer<typeof TeamSayInput>;
/**
 * A step of an agent's task to start another from (PLAN #15): its repository workspace as it stood after that command,
 * kept as a checkpoint in the agent's VM. Steps are counted from 1, the task's first command.
 */
export const TeamTaskFrom = z.strictObject({ task: TeamTaskId, step: z.number().int().min(1).max(1_000_000) });
export type TeamTaskFrom = z.infer<typeof TeamTaskFrom>;

/** One step of a task that can be started from: the command it ran, and the commit its workspace was kept as after it. */
export interface TeamCheckpoint {
  step: number;
  /** The commit object, under refs/invincible/checkpoints/<task>/<step> in the agent's repository. */
  commit: string;
  command: string;
  at: number;
}

export const TeamTaskInput = z.strictObject({
  room: TeamRoomId,
  assignee: AgentId,
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(8000),
  dependsOn: z.array(TeamTaskId).max(32).refine((ids) => new Set(ids).size === ids.length, "dependencies must be distinct").optional(),
  gates: z.array(z.string().trim().min(1).max(1000)).max(16).optional(),
  /** Money its model calls may spend, in US dollars at your prices: told what is spent at each step, it stops when spent. */
  budgetUsd: z.number().positive().max(100).optional(),
  /** The task this one gives again (Give again): your stepping in, counted on this one (#28). */
  again: TeamTaskId.optional(),
  /** The connected app whose work that was, by its grant (TeamTask.app): said back by whoever gives it again, as TeamControlInput.app. */
  app: z.string().min(1).max(64).optional(),
  /** The outcome it is a step of (PLAN #43): its spend counts against that outcome's budget. */
  outcome: TeamOutcomeId.optional(),
  /** Sensitive mode for this task alone: the models every call of its work is held to, none elsewhere (heldModels); absent: its agent's. Yours to name: no agent or the primary does. */
  models: AgentModels.min(1).optional(),
  /** Started from a step of another task of the same agent's: its workspace as it stood then (TeamTaskFrom). Yours to give. */
  from: TeamTaskFrom.optional(),
});
export type TeamTaskInput = z.infer<typeof TeamTaskInput>;

/**
 * A task given to the agents rather than to an agent: the agent best suited to it takes it (agents.ts says
 * who and why), in that agent's direct conversation with you. `needs`: what it requires of that agent.
 */
export const TeamGiveInput = z.strictObject({
  goal: z.string().trim().min(1).max(8000),
  title: z.string().trim().min(1).max(200).optional(),
  gates: z.array(z.string().trim().min(1).max(1000)).max(16).optional(),
  /** Money its model calls may spend, in US dollars at your prices: told what is spent at each step, it stops when spent. */
  budgetUsd: z.number().positive().max(100).optional(),
  needs: z
    .strictObject({
      desktop: z.boolean().optional(),
      repository: z.string().trim().min(1).max(300).optional(),
      /** The node the work runs on, by its name or its id (a start of it will do): only an agent whose VM is there takes it. */
      node: z.string().min(1).max(100).regex(/^[A-Za-z0-9._:-]+$/).optional(),
    })
    .optional(),
});
export type TeamGiveInput = z.infer<typeof TeamGiveInput>;

/**
 * An outcome you give the primary to own for days or weeks (PLAN #43; Devin Bots' core): it plans it in a room of its own,
 * gives tasks to the agents you name for it on its own within its budget (your ruling of 18 November), judges what
 * comes back (each task still gated and reviewed), reports once a day and asks you there when a decision is yours.
 * Shipping, and anything outward, still asks you on a card.
 */
export const TeamOutcomeInput = z.strictObject({
  title: z.string().trim().min(1).max(120),
  goal: z.string().trim().min(1).max(4000),
  /** How you'll both know it's done, in a few lines (optional: it proposes it, and asks). */
  done: z.string().trim().min(1).max(1000).optional(),
  agents: z.array(AgentId).min(1).max(8).refine((ids) => new Set(ids).size === ids.length, "each agent once"),
  /** What it may spend in all, in US dollars at your prices: its tasks, and its own looks at it. */
  budgetUsd: z.number().min(0.5).max(1000),
  /** The hour of its daily report, in your time zone (default 9). */
  reportHour: z.number().int().min(0).max(23).optional(),
  tz: z.string().max(64).optional(),
});
export type TeamOutcomeInput = z.infer<typeof TeamOutcomeInput>;
export const TeamOutcomeControlInput = z.union([
  z.strictObject({ id: TeamOutcomeId, action: z.enum(["pause", "resume", "stop"]) }),
  /** Its budget, raised (or lowered, never below what it has spent and holds): one that had spent what it may goes on. */
  z.strictObject({ id: TeamOutcomeId, action: z.literal("budget"), budgetUsd: z.number().min(0.5).max(1000) }),
]);
export type TeamOutcomeControlInput = z.infer<typeof TeamOutcomeControlInput>;

export type TeamOutcomeStatus = "active" | "paused" | "done" | "stopped" | "spent";

export interface TeamOutcome {
  id: string;
  /** Its room: its tasks, its reports, and your words to it about it. */
  room: string;
  title: string;
  goal: string;
  done: string | null;
  agents: string[];
  budgetUsd: number;
  /** What its tasks and its looks have cost, at your prices (models with no price of yours count nothing). */
  spentUsd: number;
  /** Reserved by tasks still to run or running: what their budgets may still spend. */
  committedUsd: number;
  status: TeamOutcomeStatus;
  /** Its plan, as it keeps it: what's done, what's next, what's in the way. */
  notes: string;
  tasks: { total: number; queued: number; running: number; done: number; failed: number };
  /** How often you stepped in on this outcome's own tasks, per one done and verified, since it began (#43). */
  northStar: NorthStar;
  reportHour: number;
  tz: string;
  lastLookAt: number | null;
  lastReportAt: number | null;
  /** When it ended, how it said it ended (done) or why (stopped, spent). */
  ended: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Words to a running task (a steer): yours, or your agent's. Its run takes them at its next safe point (a command that's
 * running finishes first, and a coding tool takes them in its own session), its trail says them where they were taken,
 * and its reviewer judges the work against its goal and every steer, in order. `task` names the task; `agent`, the task
 * that agent is running now (one only: an agent works one thing at a time). A task takes TEAM_LIMITS.steers in all.
 */
const STEER_WORDS = { task: TeamTaskId.optional(), agent: AgentId.optional(), text: z.string().trim().min(1).max(TEAM_LIMITS.steer) };
const oneSteered = (input: { task?: string; agent?: string }): boolean => Boolean(input.task) !== Boolean(input.agent);
const ONE_STEERED = "name the task, or the agent whose running task it is (one of them)";
/** Yours: `app`, the connected app whose task it is (its grant), where its answer goes back to it: said back, as TeamControlInput.app. */
export const TeamSteerInput = z.strictObject({ ...STEER_WORDS, app: z.string().min(1).max(64).optional() }).refine(oneSteered, ONE_STEERED);
export type TeamSteerInput = z.infer<typeof TeamSteerInput>;
/** Your agent's: never of a task whose answer goes back to an app, so it names none. */
export const PrimarySteerInput = z.strictObject(STEER_WORDS).refine(oneSteered, ONE_STEERED);

/** A steer as a task keeps it: whose words (you, or your agent), when, and when its run took them, at which step. */
export interface TeamSteer {
  by: typeof TEAM_OWNER | typeof TEAM_PRIMARY;
  text: string;
  at: number;
  /** When its run took it, and the step it had reached (the commands it had run). Absent: not yet; and on a task that has ended, never. */
  taken?: { at: number; step: number };
}

/** An agent's page (its conversation with you and its tasks), or a room, looked at by you. */
export const TeamSeenInput = z.union([z.strictObject({ agent: AgentId }), z.strictObject({ room: TeamRoomId })]);
export type TeamSeenInput = z.infer<typeof TeamSeenInput>;

/** `approve`: a task an agent proposed starts (a task only); `stop` declines one. */
export const TeamControlInput = z.strictObject({
  room: TeamRoomId.optional(),
  agent: AgentId.optional(),
  task: TeamTaskId.optional(),
  action: z.enum(["pause", "resume", "stop", "approve"]),
  /** The connected app whose task it is, by its grant (TeamTask.app): said back by whoever approves one, so what was shown named it. */
  app: z.string().min(1).max(64).optional(),
}).refine((input) => [input.room, input.agent, input.task].filter(Boolean).length === 1, "choose exactly one room, agent or task")
  .refine((input) => input.action !== "approve" || Boolean(input.task), "only a task is approved");
export type TeamControlInput = z.infer<typeof TeamControlInput>;

/** Removing a worker, which is yours alone. A worker that has a VM is removed only together with it, and only
 * when you say so here: everything in its workspace goes with the VM. */
export const TeamRemoveInput = z.strictObject({ id: z.string().min(1).max(32), destroyWorkspace: z.boolean().optional() });
export type TeamRemoveInput = z.infer<typeof TeamRemoveInput>;

/** The VMs' notes store (Engram: docs/AGENTS.md): one switch for all of a node's agents, yours alone to turn, and
 * on until you turn it off. Nothing else of the store is anyone's to set: its version is the image's, its place and its
 * tools are the code's, and an agent's project is its repository's name or its own handle. */
export const TeamEngramInput = z.strictObject({ on: z.boolean() });
export type TeamEngramInput = z.infer<typeof TeamEngramInput>;
/** Whether a pull request's failing checks go back to the agent whose work it was when no outcome gives them back (PLAN #29). */
export const TeamCiInput = z.strictObject({ on: z.boolean() });
/** Whether the primary writes first in a chat of yours when a task it gave there ends (on until you turn it off). */
export const TeamFirstInput = z.strictObject({ on: z.boolean() });
/** Whether the primary offers idle agents work from your backlog (on until you turn it off). */
export const TeamBacklogInput = z.strictObject({ on: z.boolean() });
/** What the primary may commit on its own word in a day while you set no usage budget: the budgets of the tasks it gives,
 * and of the proposals it approves itself (TEAM_LIMITS.ownDailyUsd until you set another; 0: none, all of them yours). */
export const TeamOwnDailyInput = z.strictObject({ usd: z.number().min(0).max(1000) });
export type TeamOwnDailyInput = z.infer<typeof TeamOwnDailyInput>;
/**
 * The repository a merge switch names, as GitHub names it, whatever its case and with no .git: the switch is keyed by it,
 * so one that can never match a repository is refused (null) rather than kept (the review of 27 November, N10).
 */
export function mergeRepository(raw: string): string | null {
  const named = raw.trim().replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/.test(named) && !/\/\.{1,2}$/.test(named) ? named : null;
}
/** Your switch for the primary's own merging of its agents' proven work in a repository you gave an agent (`owner/repo`):
 * on until you turn it off there (your word, 27 November 2026). */
export const TeamMergeInput = z.strictObject({
  repository: z.string().max(200).transform((raw, ctx) => mergeRepository(raw) ?? (ctx.addIssue({ code: "custom", message: "a repository as owner/repo" }), z.NEVER)),
  on: z.boolean(),
});
export type TeamMergeInput = z.infer<typeof TeamMergeInput>;

/** A repository you gave an agent, or one where you turned merging off, and whether the primary merges its agents' proven work there itself. */
export interface TeamMergeView {
  repository: string;
  on: boolean;
}
/**
 * Where the primary's own merging stands (TeamSnapshot.merging): each repository you gave an agent, by its clone URL's
 * owner/repo as the switch names it, and each where you turned merging off, once each, in order (the review of 27
 * November, N9: every surface shows it and lets you turn it off or on).
 */
export function mergingOf(agents: readonly { repository?: string | null }[], off: readonly string[]): TeamMergeView[] {
  const given = agents.flatMap((agent) => {
    const path = /^https:\/\/github\.com\/([^/]+\/[^/]+?)\/?$/.exec(agent.repository ?? "")?.[1];
    const named = path ? mergeRepository(path) : null;
    return named ? [named] : [];
  });
  return [...new Set([...given, ...off])].sort().map((repository) => ({ repository, on: !off.includes(repository) }));
}

/** What an agent's Workspace is told of the notes store: the node's switch, and whether this VM has the pinned binary. */
export interface TeamEngramStatus {
  on: boolean;
  /** The version the agents' image pins. */
  pinned: string;
  /** This VM has it, at that version. Absent: not asked (no running VM, or the agent is at work). */
  present?: boolean;
  /** When it hasn't: why, in words. */
  reason?: string;
}

export interface Agent {
  id: string;
  name: string;
  instructions: string;
  role: string;
  /**
   * The models its own work runs on, in order, in place of its role's (absent: its role's): its conversations, its
   * tasks' work and its harness. A task's plan and its independent review stay the planner's and the reviewer's,
   * unless it is in sensitive mode.
   */
  models?: string[];
  /** Sensitive mode: every call of its work goes to its own models, and none elsewhere (heldModels). Absent: off. */
  sensitive?: boolean;
  /**
   * Where its own tasks' gates run (own-task gates, step 3). Absent: in its VM, as its user (off). `shadow`: there still,
   * deciding, and in rounds of their own beside it too, each gate as a user of its own on a copy of the tree they began
   * on, as another node's task's are: what they found is kept with the task's record and said in its trail, and nothing of
   * theirs decides or ships. `on`: in those rounds alone, which decide, and what is kept of its work is made in its last.
   * Another node's task's always run in rounds. Yours to set, never the primary's.
   */
  rounds?: "shadow" | "on";
  harness: TeamHarness;
  /** The command that starts its ACP agent in its VM (harness `acp`); absent: none. */
  acp?: string;
  /** Keys of yours it may use but never see (TeamKeyGrant); absent: none. */
  keys?: TeamKeyGrant[];
  enabled: boolean;
  dailyTurns: number;
  turnsToday: number;
  repository: string | null;
  /** Host selected before provisioning; survives a crash before the VM id is bound. */
  workspaceNode: string | null;
  workspace: TeamWorkspace | null;
  memory: string;
  /** Its glass (v 4: glass.ts), which its node gives it as it joins and every app draws; from a node before the glass,
   * its mark (v 3), the colour chosen for its orb (v 2), or nothing. Drawn with core's glassOf(id, avatar). */
  avatar?: GlassProfile | MarkProfile | OrbProfile;
  /** Who made this worker, and whose words its instructions are: TEAM_OWNER (you: also what an older
   * snapshot without them means), TEAM_PRIMARY (itself, in your conversation) or the worker that made it.
   * Instructions you save are yours from then on. */
  createdBy?: string;
  instructionsBy?: string;
  createdAt: number;
  updatedAt: number;
  /** When you removed it. A removed worker is in no list and does no work; its record is kept, so what it said
   * stays its own and its handle is never anyone else's. */
  removedAt?: number;
}

/** A model you may set an agent to work on (`GET /api/team/models`): its ref, and the nodes that serve it, when a local runtime does. */
export interface TeamModelChoice {
  ref: string;
  on: string[];
}

export interface TeamRoom {
  id: string;
  name: string;
  members: string[];
  direct: boolean;
  turnBudget: number;
  paused: boolean;
  createdAt: number;
  updatedAt: number;
  /** Whose words come in here, where they are not yours (outsideWords): a conversation of those words' own. Absent: yours. */
  outside?: OutsideRoom;
}

export interface TeamMessage {
  id: string;
  room: string;
  /** TEAM_OWNER, TEAM_PRIMARY or a worker's id. */
  speaker: string;
  speakerName: string;
  text: string;
  createdAt: number;
  chainId: string;
  /** The files a message of yours carried (absent: none). */
  attachments?: AttachmentRef[];
}

/** `proposed`: a task an agent wrote, waiting for your approval before it may run. */
export type TeamWorkStatus = "proposed" | "queued" | "running" | "done" | "failed" | "stopped" | "interrupted";

export interface TeamDelivery {
  id: string;
  room: string;
  agent: string;
  trigger: string;
  chainId: string;
  status: TeamWorkStatus;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * What a task's run came to, as the runner counted it (never the agent's own account): when the agent began on
 * it and when it ended, how its run ended, its commands, how often the work was sent back, and its model calls by
 * role and model as the providers reported them (counts only). A coding harness's own calls are in `spent` under the
 * role "tool": through the gateway as the gateway counted them, and on its own sign-in as its tool said them, under
 * `own sign-in/<model>` (spend.ts OWN_SIGN_IN_TALLY), which costs no money: its plan's (`plan`).
 */
/**
 * What proves a task, as the runner saw it (never the agent's own account): each gate's exit before any work (`before`,
 * in order; empty when none ran first) and in the last round (`after`), the reviewer's last verdict (null: none came),
 * and whether that review was by the model that did the work. A gate that failed before and passes after shows the work
 * was done; one that passed before shows nothing about it. Kept on the record so a list can say a task is proven
 * without reading its trail.
 */
export const TeamTaskProof = z.strictObject({
  before: z.array(z.number().int()).max(64),
  after: z.array(z.number().int()).max(64),
  review: z.enum(["pass", "revise"]).nullable(),
  sameModel: z.boolean(),
});
export type TeamTaskProof = z.infer<typeof TeamTaskProof>;

/**
 * What a task's work took of a plan of yours (I15 step 10), when its coding tool ran on one: a seat (its id) or its tool's
 * own sign-in in its agent's VM (null), of that kind (seats.ts SeatKind); the share of each of the plan's windows it took,
 * as its tool said them (the points the window's used share grew by, from its first word in this run to its last); and
 * what its calls would have cost at API prices, which the plan covers (`usd`: its tool's own count where it keeps one,
 * Claude Code's; else its tokens at your price for that model's API; null: neither was said). `sessionUsd`: its tool's
 * own count for its session as this run ended, for the next run on that session to be counted from.
 * (Its seat's id and kinds are seats.ts's, said again here, where team.ts can't import them: core's tests hold them equal.)
 */
export const TeamTaskPlan = z.strictObject({
  seat: z.string().regex(/^st_[A-Za-z0-9_-]{22}$/).nullable(),
  kind: z.enum(["claude-subscription", "chatgpt-codex", "chatgpt-siwc", "mistral-vibe", "google-antigravity", "plan", "api"]),
  windows: z.array(z.strictObject({ window: z.string().regex(/^[a-z0-9][a-z0-9_]{0,31}$/), share: z.number().int().min(0).max(100) })).max(8),
  usd: z.number().min(0).max(1_000_000).nullable(),
  sessionUsd: z.number().min(0).max(1_000_000).optional(),
});
export type TeamTaskPlan = z.infer<typeof TeamTaskPlan>;

/**
 * Whose models did a task's work (smart routing: the engineer's, cheap; the planner's, the strongest): the role it
 * `began` on, and why when that was the planner's (its `plan` said the work needs the strongest models, or the agent's
 * last tasks did: `memory`); and why it `moved` up the ladder, when it did (agents' run.ts EscalationWhy, said again here:
 * core's tests hold them equal). Read by the next task of the same agent, to begin where its work has been done.
 */
export const TeamTaskRouting = z.strictObject({
  began: z.enum(["engineer", "planner"]),
  /** Why it began where it did: its plan, the memory of its kind, or a try of the engineer's after the planner's (routing.ts). */
  because: z.enum(["plan", "memory", "probe"]).optional(),
  moved: z.enum(["gate", "review", "stall", "rereads"]).optional(),
  /** Its kind (routing.ts TASK_KINDS, said again here: core's tests hold them equal); absent: a record from before kinds were kept. */
  kind: z.enum(["fix", "desktop", "code", "task"]).optional(),
  /** It went round on both tiers, and you were told (run.ts `round`, routing.ts roundNotice); absent: it didn't, or a record from before. */
  round: z.literal(true).optional(),
});
export type TeamTaskRouting = z.infer<typeof TeamTaskRouting>;

/**
 * What an own task's gates' rounds found, its agent's in shadow (Agent.rounds: own-task gates, step 3), beside its gates
 * in its VM, which decided, and nothing of which shipped: each gate's exit in its round, before any work and in the last
 * run of them (as TeamTaskProof's are in its VM); whether every run of them there, and the node's checks of what they
 * judged, came out as its VM's did (a gate passing or failing alike; the tests they run read alike); the tree its last
 * round judged, where what rounds would keep of its work was made from it there, and whether what was kept of it, from
 * its worktree, isn't that tree (`moved`: absent where either isn't known); the seconds its rounds took, all of them,
 * the price of switching them on; and why any part of them couldn't be had, in words.
 */
export const TeamTaskShadow = z.strictObject({
  before: z.array(z.number().int()).max(64),
  after: z.array(z.number().int()).max(64),
  same: z.boolean(),
  tree: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/).optional(),
  moved: z.boolean().optional(),
  seconds: z.number().min(0).max(1_000_000),
  why: z.string().max(300).optional(),
});
export type TeamTaskShadow = z.infer<typeof TeamTaskShadow>;

export const TeamTaskRecord = z.strictObject({
  startedAt: z.number().int().min(0),
  endedAt: z.number().int().min(0),
  ended: z.enum(["done", "unverified", "gave-up", "stopped"]),
  commands: z.number().int().min(0).max(1_000_000),
  revisions: z.number().int().min(0).max(1000),
  spent: SpendLines,
  /** What proves it (absent: a record from before proof was kept, or a run that never reached a gate or a review). */
  proof: TeamTaskProof.optional(),
  /** The plan of yours its coding tool ran on, and what it took of it (absent: none, or a record from before the meter). */
  plan: TeamTaskPlan.optional(),
  /** Whose models did its work, and whether it moved up (absent: a coding tool's run, or a record from before routing was kept). */
  routing: TeamTaskRouting.optional(),
  /**
   * Where its gates ran, on a node that gives an agent's own tasks rounds of their own (own-task gates, step 2): in its
   * agent's VM, or in rounds of their own beside it. Absent: its node gives none (its switch off), another node's task
   * (always in rounds), no gate ran, or a record from before.
   */
  gatesIn: z.enum(["vm", "rounds"]).optional(),
  /**
   * Why its agent's setting asked for rounds (`on`) and its node had none for it (its VM's host makes none, or its VM is
   * on another node): its gates then ran in its VM, and what is kept of it was read there, as off does (the review of
   * own-gates-3's OG3-6). Absent: it had rounds, its setting isn't `on`, or a record from before.
   */
  roundsNone: z.string().max(300).optional(),
  /**
   * Of a task whose answer goes back to an app (TeamTaskApp.answered): whose words are kept of it as said, its agent's, as
   * it ended its work, or this node's of how it ended, which go to nobody. Absent: no such task's.
   */
  said: z.enum(["agent", "node"]).optional(),
  /** What its gates' rounds found beside them, its agent's in shadow (TeamTaskShadow). Absent: not in shadow, no gate ran, or a record from before. */
  shadow: TeamTaskShadow.optional(),
});
export type TeamTaskRecord = z.infer<typeof TeamTaskRecord>;

/**
 * What a task in a repository changed, kept on the node that hosts the agent's VM: the artifact that holds the
 * patch and the shipment (`invincible ship` turns it into a pull request, on your word), how many files, and the
 * commit the work began from.
 */
export const TeamTaskChanges = z.strictObject({
  artifact: z.string().regex(/^art_[A-Za-z0-9_-]{22}$/),
  files: z.number().int().min(1).max(1_000_000),
  base: z.string().regex(/^[0-9a-f]{40}$/),
});
export type TeamTaskChanges = z.infer<typeof TeamTaskChanges>;

export interface TeamTask {
  id: string;
  room: string;
  assignee: string;
  title: string;
  goal: string;
  dependsOn: string[];
  gates: string[];
  /** Its budget in US dollars at your prices (absent: none). */
  budgetUsd?: number;
  status: TeamWorkStatus;
  verified: boolean;
  progress: string;
  output: string;
  error: string | null;
  chainId: string;
  createdAt: number;
  updatedAt: number;
  /** What its run came to, once it has ended in the agent's hands (absent: not run yet, stopped before it began, or from before records were kept). */
  record?: TeamTaskRecord;
  /** What it changed in its repository, where that was kept (absent: no repository, nothing changed, or it could not be kept). */
  changes?: TeamTaskChanges;
  /** Who gave it to the agents rather than to an agent by name (TEAM_OWNER or TEAM_PRIMARY); absent: given to an agent by name. */
  givenBy?: string;
  /** The agent that wrote it, in a conversation: it was proposed to you, and ran only once you approved it. Absent: you
   * or the primary gave it. */
  proposedBy?: string;
  /** The connected app whose words it began with, its own ask or any that followed from one (TeamTaskApp); absent: none's. */
  app?: TeamTaskApp;
  /** The device others speak through, or the agent you connected, whose words it is made of (TEAM_SCOPE), by its id (outsideWords). Absent: none's. */
  through?: string;
  /** Its name, as it is said (taskCameThrough): its node's as the task is read, kept in no record. Absent with `through`. */
  throughName?: string;
  /** When the work it gives again or fixes was first made; absent: it is neither. */
  since?: number;
  /** Each time you stepped in on it, by how (absent: never). */
  interventions?: Partial<Record<InterventionKind, number>>;
  /** The outcome it is a step of (PLAN #43); absent: none. */
  outcome?: string;
  /** Sensitive mode for this task alone: the models it is held to (heldModels); absent: its agent's, as its agent's mode says. */
  models?: string[];
  /** The step of another task it was started from (PLAN #15), with that step's commit and command; absent: its repository as it was fetched. */
  from?: TeamTaskFrom & { commit: string; command: string };
  /** The pull request whose failing checks it fixes (PLAN #29); absent: none. */
  fix?: TeamTaskFix;
  /** Where its work went, once a ship of it went (PLAN #37; absent: none did): a second ship is refused by it. */
  shipped?: TeamTaskShipped;
  /** What you and your agent said to it while it ran (TeamSteer), in order; absent: nothing. */
  steers?: TeamSteer[];
}

/**
 * The mark a ship of an agent's verified work leaves on its task (PLAN #37; the lead's word of 29 November 2026): where it
 * went, when, by whom, with or without a pull request; the node refuses a second ship by it. `url` is always an address
 * (the iPhone's apps from before then decode it as one): its pull request's, or where the receipt named none, its branch's
 * on GitHub, with `pull` false. A mark kept before then holds its address and number alone, and is a pull request's.
 */
export interface TeamTaskShipped {
  url: string;
  pr: number | null;
  /** Whether a pull request was opened: false, sent (its branch pushed) with none named. Absent (before): true. */
  pull?: boolean;
  /** When it went (ms). Absent before 29 November 2026, as are `by`, `device` and `receipt`. */
  at?: number;
  /** Who sent it: you (your tap, or your yes in Needs you), or your agent on its own word. */
  by?: "you" | "primary";
  /** The device of yours that sent it or said yes to it, where one did (absent: the node's own terminal). */
  device?: string;
  /** What the connector said of it (at most 500 characters). */
  receipt?: string;
}

/** owner/repo of a github.com clone URL, or null. */
export function githubRepo(url: string): { owner: string; repo: string } | null {
  const m = url.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/);
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

/** A branch name from a title: invincible/<words>-<run> (a run's ship, and a task's: taskBranch). */
export function shipBranch(title: string, run: string): string {
  const words = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  return `invincible/${words || "changes"}-${run.replace(/^q-/, "")}`;
}

/**
 * A task's branch: its title's words and its id's last eight characters, all of them. shipBranch takes a run's id and drops
 * the q- it begins with, so a task's own is given its own q- to drop: one id in 2048 ends in q- and six more.
 */
export const taskBranch = (title: string, task: string): string => shipBranch(title, `q-${task.slice(-8)}`);

/** An agent's verified work shipped as a pull request, on your word; `title` is the pull request's (the task's when absent). */
export const TeamShipInput = z.strictObject({ task: TeamTaskId, title: z.string().trim().min(1).max(120).optional() });
/**
 * Your agent's own word on a task of the agents', from your conversation (its team_approve, team_stop, team_resume): a
 * proposal approved within what it may commit on its own, or declined; work waiting or running stopped; work that
 * stopped, failed or a restart cut off taken up again, within the same money. Never what you stopped, paused or declined.
 * `why` goes on the task's trail.
 */
export const TeamPrimaryControlInput = z.strictObject({
  task: TeamTaskId,
  action: z.enum(["approve", "decline", "stop", "resume"]),
  why: z.string().trim().min(1).max(500),
});
export type TeamPrimaryControlInput = z.infer<typeof TeamPrimaryControlInput>;
/**
 * Your agent's give again (its team_again): an ended task given again to the same agent, from a step of it when `from`
 * names one, its goal and gates its own words when it gives them; on its own word, within its money, $3 at most.
 */
export const TeamPrimaryAgainInput = z.strictObject({
  task: TeamTaskId,
  why: z.string().trim().min(1).max(500),
  from: z.number().int().min(1).max(1_000_000).optional(),
  goal: z.string().trim().min(1).max(8000).optional(),
  gates: z.array(z.string().trim().min(1).max(1000)).max(16).optional(),
  budgetUsd: z.number().positive().max(TEAM_LIMITS.ownTaskUsd).optional(),
});
export type TeamPrimaryAgainInput = z.infer<typeof TeamPrimaryAgainInput>;

/**
 * The connected app a task is for (docs/CONNECTED-APPS.md): the grant and the name you consented to, and when you
 * approved it (absent: you haven't). It follows the work: a task proposed, started from or after an app's is the app's.
 */
export interface TeamTaskApp {
  id: string;
  name: string;
  approved?: number;
  /** When it was first started (absent: never): until then nothing of its budget was spent. */
  began?: number;
  /** What its agent says at the end goes back to the app, which asked over A2A (absent: the app reads how it ended, and no
   * more). Of its own ask alone: nothing that follows from it is answered. */
  answered?: true;
  /** When the app canceled it (absent: it didn't): nobody takes it up again. */
  canceled?: number;
  /** When you first took it up having ended before it ever began, as you declined it (absent: you didn't): its charge counts on the day it runs. */
  resumed?: number;
}

/**
 * Whose words something is made of, where they are not the owner's own: a connected app's (by its grant), or what came
 * through a device others speak through, or an agent the owner connected, with `team` (TEAM_SCOPE; by its id, `arm:<label>`
 * for an agent). One notion, carried by a chat, a room, a conversation's chain, a task, a call and a note: whatever is held
 * back from such words (an agent's own approval, an order, the owner's notes, a note an agent keeps, a command in its VM) is
 * held back by this and by neither kind alone. The test (node's outside-notion.test.ts) lists each place that reads one kind.
 */
export type OutsideWords = { of: "app"; id: string; name: string; answered: boolean; /** Both are so: what it came through. */ through?: string } | { of: "device"; id: string };
/** What a record says of it: its app's, or whose it came through. */
export interface MadeOfWords {
  app?: Pick<TeamTaskApp, "id" | "name" | "answered"> | null;
  through?: string | null;
}
export function outsideWords(made: MadeOfWords | null | undefined): OutsideWords | null {
  if (!made) return null;
  if (made.app) return { of: "app", id: made.app.id, name: made.app.name, answered: made.app.answered === true, ...(made.through ? { through: made.through } : {}) };
  return made.through ? { of: "device", id: made.through } : null;
}
/** Whether what is said in answer to them goes back to whoever spoke them: to a device, always; to an app, where its task says so (TeamTaskApp.answered). */
export const goesBack = (words: OutsideWords): boolean => words.of === "device" || words.answered || words.through !== undefined;
/** The device, or the agent you connected, they came through, whatever else they are (an app's too); undefined: none. */
export const cameBy = (words: OutsideWords | null | undefined): string | undefined => (!words ? undefined : words.of === "device" ? words.id : words.through);
/** A room of such words' own: whose, and their name as it is said. */
export interface OutsideRoom {
  of: "app" | "device";
  id: string;
  name: string;
}
/** Whose words come into a room, as a record of work there says it. */
export const madeOfRoom = ({ outside }: Pick<TeamRoom, "outside">): MadeOfWords => (!outside ? {} : outside.of === "app" ? { app: outside } : { through: outside.id });
/** The same words, of one conversation and another (null: the owner's own). Those that are both an app's and a device's are neither's. */
export const outsideMark = (words: Marked | null | undefined): string | null => (words ? `${words.of}:${words.id}${words.through === undefined ? "" : ` through ${words.through}`}` : null);
type Marked = Pick<OutsideRoom, "of" | "id"> & { through?: string };
/**
 * Whether what is made of some words is shown in a conversation of others (null: the owner's own): only of the very same.
 * Whatever puts a task's words, a room's or what was said into a prompt, or into an answer of the node's to a device or an
 * app, asks this, whichever of the two is the owner's; and what is shown to the owner, on their own screens, is shown
 * whole, saying whose words it is made of. The test (node's outside-shown.test.ts) lists each place that reads such words.
 */
export const shownIn = (made: Marked | null | undefined, here: Marked | null | undefined): boolean => outsideMark(made) === outsideMark(here);

/**
 * A pull request a task fixes (PLAN #29, the node's ci-back.ts): its checks failed on `head`, so the agent whose work it
 * was starts on its branch, and its verified fix is offered to you as a push onto that branch (github.ship.update).
 */
export interface TeamTaskFix {
  /** The GitHub connector it was shipped through. */
  connector: string;
  owner: string;
  repo: string;
  branch: string;
  pr: number | null;
  /** The commit whose checks failed, or that the review was on. */
  head: string;
  /** The review it answers, by its id (absent: it fixes failing checks). */
  review?: number;
  /** The base commit its pull request conflicted with: it merges the base branch in and resolves the conflicts. */
  conflict?: string;
}

/**
 * The workspace's own top-level entries of /work that begin with a dot: the runtime's state, temporary files, evals and
 * the desktop's pictures. In a VM whose HOME is its /work, every other top-level dot-entry there is its HOME's, what its
 * tools keep for themselves (their sign-ins among them), and a look into the workspace never reads one.
 */
export const WORKSPACE_OWN = [".agent", ".tmp", ".eval", ".evidence"] as const;

/** A path in an agent's workspace (its VM's /work): absolute, under /work, with no `.` or `..` in it. */
export const WorkPath = z
  .string()
  .max(1024)
  .regex(/^\/work(\/[^/\u0000]+)*\/?$/, "a path under /work")
  .refine((path) => !path.split("/").some((part) => part === "." || part === ".."), "a path with no . or .. in it");
/** An agent's workspace looked into (its VM's, or `primary` for its computer): a folder, a file, or what a task changed. */
export const TeamFilesInput = z.strictObject({ id: z.string().min(1).max(32), path: WorkPath.default("/work") });
export const TeamFileInput = z.strictObject({ id: z.string().min(1).max(32), path: WorkPath });
export const TeamChangesInput = z
  .strictObject({
    id: z.string().min(1).max(32),
    task: TeamTaskId.optional(),
    /** The repository at this path instead (a project's checkout on its computer), changed since its last commit. */
    path: WorkPath.optional(),
  })
  .refine((input) => !(input.task && input.path), "a task or a path, not both");

export interface TeamFileEntry {
  name: string;
  kind: "dir" | "file" | "link" | "other";
  size: number;
  modified: number;
}
/** A folder of an agent's workspace: its entries, folders first (`more`: there were more than the first two thousand). */
export interface TeamFilesView {
  id: string;
  path: string;
  entries: TeamFileEntry[];
  more: boolean;
}
/**
 * One file of an agent's workspace: text (anything like a key redacted), a picture (base64), or what it is: `binary`, or
 * `large` (a picture too big to show here). `cut`: only its beginning is here.
 */
export interface TeamFileView {
  id: string;
  path: string;
  size: number;
  modified: number;
  kind: "text" | "image" | "binary" | "large";
  text?: string;
  data?: string;
  type?: string;
  redacted?: boolean;
  cut?: boolean;
}
export interface TeamChangedFile {
  path: string;
  /** git's letter: A added, M modified, D deleted, T type changed. */
  status: string;
  added: number | null;
  removed: number | null;
}
/** What a task changed in its repository: from the commit it started at (`base`), or HEAD with none; the diff redacted. */
export interface TeamChangesView {
  id: string;
  task: string | null;
  path: string | null;
  base: string | null;
  head: string | null;
  files: TeamChangedFile[];
  untracked: string[];
  diff: string;
  cut: boolean;
  redacted?: boolean;
}

/** One line of what a task did, as it happened: its number in order (from 1), when, and the line (redacted, cut if long). */
export interface TeamTrailEntry {
  n: number;
  at: number;
  text: string;
  /**
   * A command's line ("Exit …"): the length in characters of all the run showed the model of it (its observation, as the
   * loop cut a long output), whole, where `text` keeps the trail's first 2,000 of the line. Data, not words: no client
   * says it, and a reader that doesn't know it reads the line as ever. Absent: any other line, or one from before it.
   */
  outputChars?: number;
}

export interface TeamSnapshot {
  /** Interventions per completed task over the last thirty days (#28; absent from an older node). */
  northStar?: NorthStar;
  agents: Agent[];
  rooms: TeamRoom[];
  tasks: TeamTask[];
  deliveries: TeamDelivery[];
  /** Workers you removed: their handles stay taken, and their names stay beside what they said. `conversations`:
   * the direct conversations it had (yours with it first), kept to read though no longer among the rooms. */
  removed?: (Pick<Agent, "id" | "name" | "removedAt"> & { conversations?: string[] })[];
  /** The notes store's switch, said only when it is on (absent: off, which is also what a node from before it says). */
  engram?: boolean;
  /** Failing checks go back to the agent whose work it was, outside an outcome too (PLAN #29): said only when on. */
  ciBack?: boolean;
  /** It writes first in a chat of yours when a task it gave there ends: said only when on (absent: off, or a node from before it could be turned off). */
  writesFirst?: boolean;
  /** The primary offers idle agents work from your backlog, a proposal each, which it approves itself when its cost fits
   * what it may commit on its own and which otherwise waits for you (on unless you turned it off). */
  backlog?: boolean;
  /** What the primary may commit on its own word in a day while you set no usage budget (TeamOwnDailyInput; absent from an older node). */
  ownDailyUsd?: number;
  /** The repositories where you turned the primary's own merging off (TeamMergeInput; absent: none). */
  mergeOff?: string[];
  /** Each repository you gave an agent, and each where you turned merging off, with whether it merges there itself (mergingOf; absent: none, or an older node). */
  merging?: TeamMergeView[];
  /** The primary's own computer, when it has one: its persistent VM, made and watched as an agent's is (under its handle). */
  computer?: TeamWorkspace;
  /** When you last looked, on any device, at each agent's page (`agent:<id>`) and each room (`room:<id>`): what ended
   * there after it is new to you, as an email is unread (absent from an older node, which keeps no such thing). */
  seen?: Record<string, number>;
}

export interface TeamRoomView extends TeamRoom {
  messages: TeamMessage[];
  tasks: TeamTask[];
  deliveries: TeamDelivery[];
}

/** Its workers as the primary itself reads them: who each is, what it is for and what it is doing. Never their
 * working notes; a room's words only when it asks for that room. */
export interface TeamOverview {
  workers: {
    id: string;
    name: string;
    role: string;
    harness: TeamHarness;
    job: string;
    madeBy: string;
    state: "working" | "queued" | "ready" | "paused" | "allowance spent";
    turnsToday: number;
    dailyTurns: number;
    repository: string | null;
    workspace: boolean;
  }[];
  rooms: Pick<TeamRoom, "id" | "name" | "members" | "direct" | "paused" | "turnBudget">[];
  room?: Pick<TeamRoom, "id" | "name" | "members" | "direct" | "paused"> & {
    messages: Pick<TeamMessage, "speaker" | "speakerName" | "text" | "createdAt">[];
    tasks: Pick<TeamTask, "id" | "title" | "assignee" | "status" | "verified">[];
  };
  /** How many more workers it may make: on this node in all, and today. */
  spare: { workers: number; today: number };
}

/**
 * What the agents answer to a message of yours, as they say it (routes.teamReplies). Each reply is an agent's one answer,
 * named by `reply`: it begins (again, after a restart of the node: what it said before is said over), says its words and
 * the tools it uses as it goes, and ends posted whole in the room (`said`, its message's words), with nothing to add
 * (`silent`), or not at all (`ended`, why). What is told as it goes is words that can't change any more; the message
 * itself is what was said. `done`: none is under way or waiting.
 */
export type TeamReplyEvent =
  | { type: "begins"; reply: string; agent: string; name: string; at: number }
  | { type: "text"; reply: string; text: string }
  | { type: "tool"; reply: string; id: string; name: string; title: string; input: string }
  | { type: "tool_result"; reply: string; id: string; ok: boolean; summary: string }
  | { type: "said"; reply: string; agent: string; name: string; message: string; text: string }
  | { type: "silent"; reply: string }
  | { type: "ended"; reply: string; agent: string; name: string; why: string }
  | { type: "done" };

/** A task as whoever gave it with TEAM_SCOPE reads it back: how it stands, whether its proof passed, and what it says it came to. */
export interface TeamGivenView {
  id: string;
  agent: string;
  title: string;
  status: TeamWorkStatus;
  verified: boolean;
  budgetUsd: number;
  givenAt: number;
  error: string | null;
  /** What the agent says of it, once it has ended (its output, cut). */
  output: string;
}
