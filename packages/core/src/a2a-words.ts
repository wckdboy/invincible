/*
 * Outside agents (A2A) as every surface reads them, with no schema library: the limits, the shapes the node answers
 * with, a task's states and the words they are said in. The web app reads these alone (its bundle carries no zod); the
 * protocol's wire and its checks are a2a.ts's, which re-exports all of this.
 */

import { type AskingApp, connectedApp } from "./app-ask.ts";
import { codePointLabel, plainText } from "./plain.ts";
import { inQuotes } from "./quotes.ts";
import { findSecrets } from "./secret-scan.ts";

export { inQuotes } from "./quotes.ts";

export const A2A_LIMITS = {
  /** An Agent Card, as read. */
  cardBytes: 64 * 1024,
  /** Any one answer of an outside agent's (a task with its artifacts), or a stream's one event. */
  answerBytes: 1024 * 1024,
  /** Words you or your agent send it: a task's goal, an answer to its question. */
  goal: 8000,
  answer: 4000,
  /** What is kept of an answer's words: each artifact's, and the status line. */
  artifactText: 20_000,
  said: 2000,
  /** All of a task's artifacts' words together, and of a task as a list shows it: its words, and any one thing it says of
   * itself (in bytes, so a list is bounded in bytes). */
  taskText: 100_000,
  listed: 1000,
  listedLine: 300,
  /** Files a task's artifacts may name, all of them together, and the longest address it is shown (its sign-in's). */
  files: 64,
  address: 2048,
  /** What one stream may say before it is let go of, and the ended tasks a node keeps. */
  events: 5000,
  kept: 500,
  skills: 64,
  interfaces: 16,
  parts: 64,
  artifacts: 32,
  /** Outside agents a node keeps, and tasks in hand with one at once. */
  agents: 64,
  inHand: 4,
  /** How deep anything an outside agent sends may nest (a data part, metadata): past it, its answer isn't read. */
  depth: 32,
  /** Tasks sent to one outside agent in 24 hours, and to all of them: what bounds its cost when it bills a key of yours. */
  perAgentDaily: 50,
  perNodeDaily: 200,
} as const;

export type OutsideSignature =
  | { state: "verified"; alg: string; kid: string; thumbprint: string; keyAt: string }
  | { state: "unsigned" }
  | { state: "unverifiable"; why: string };

export interface OutsideSkillView {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples: string[];
}

export interface OutsideAgentView {
  id: string;
  name: string;
  description: string;
  /** Where it is, in full: its host and any port. */
  host: string;
  origin: string;
  /** Where its card was read, and where its service is (at that origin, always). */
  cardUrl: string;
  endpoint: string;
  binding: "JSONRPC" | "HTTP+JSON";
  version: string;
  provider: { organization: string; url: string } | null;
  documentationUrl: string | null;
  skills: OutsideSkillView[];
  streaming: boolean;
  pushNotifications: boolean;
  /** How its card asks to be called: each scheme's name and what it is, in words ("Bearer token in Authorization"). */
  security: { name: string; kind: string; detail: string }[];
  signature: OutsideSignature;
  /** Its card's digest, as last read (SHA-256 of its canonical form). */
  digest: string;
  /** It may be sent tasks without asking you. */
  allowed: boolean;
  /** What its card changed, read again, beyond its words of itself (its service, its skills…): it asks you again, and
   * this waits in Needs you until your word on it (allow it again, or keep asking). Null: nothing. */
  changes: string[] | null;
  /** On a network of yours, as you said when you added it. */
  network: boolean;
  key: { secret: string; header: string; ready: boolean; why: string | null } | null;
  addedAt: number;
  refreshedAt: number;
  /** Tasks it has in hand, and sent it in the last 24 hours. */
  inHand: number;
  sentToday: number;
}

/** Where a task given to an outside agent stands: its protocol's state, or Invincible's own before and around it. */
export type OutsideTaskState =
  | "asks" // waits for your yes to send it
  | "declined" // you said no: nothing was sent
  | "sending"
  | "submitted"
  | "working"
  | "input-required"
  | "auth-required"
  | "completed"
  | "failed"
  | "canceled"
  | "rejected"
  | "unreachable"; // it couldn't be sent, or the agent stopped answering about it

export const OUTSIDE_ENDED: ReadonlySet<OutsideTaskState> = new Set(["declined", "completed", "failed", "canceled", "rejected", "unreachable"]);

export interface OutsideFile {
  name: string | null;
  mediaType: string | null;
  /** Where it is, as the agent gave it (never fetched by the node), or its size where it came whole. */
  url: string | null;
  bytes: number | null;
}

export interface OutsideArtifactView {
  id: string;
  name: string | null;
  /** Its words (text parts, and data parts as JSON), cut at A2A_LIMITS.artifactText. */
  text: string;
  cut: boolean;
  files: OutsideFile[];
}

/** What a task given to an outside agent proved and cost, as far as it is known. */
export interface OutsideReceipt {
  /** SHA-256 of what was sent (the goal and every answer, in order, and the skill named with them; null: nothing yet), and
   * of what came back (its artifacts, canonical), each taken once, as it happened, and kept. */
  sent: string | null;
  got: string | null;
  /** Why a digest is missing where one would be (what came back couldn't be digested), or null. */
  note: string | null;
  /** Its card's digest when it was sent: what the agent said it was. */
  card: string;
  /** What it says its work cost, in US dollars, where it says (an Invincible node does, in its receipt extension). */
  costUsd: number | null;
  /** What it says proved its work, where it says (an Invincible node's: verified or not, by gates and a reviewer). */
  proof: { verified: boolean; line: string } | null;
  endedAt: number | null;
}

export interface OutsideTaskView {
  id: string;
  agent: string;
  agentName: string;
  host: string;
  title: string;
  /** Exactly what was (or will be) sent: its words, and the skill it names with them (its card's id for it), if it does. */
  goal: string;
  skill: string | null;
  state: OutsideTaskState;
  /** Who gave it: you, or your agent on its own word. */
  givenBy: "owner" | "primary";
  /** The connected app whose words it is in (app-ask.ts): named first where it asks you, and said back by your yes. Absent: no app's. */
  app?: AskingApp;
  conversation: string | null;
  /** Its id and context at the agent, once it has one. */
  remote: { taskId: string; contextId: string | null } | null;
  /** What it last said of its work, a line (its status message), plain. */
  said: string | null;
  /** input-required: its question to you. */
  question: string | null;
  /** auth-required: what it needs you to sign in to, and an https address it gave for that (shown, never opened by the node). */
  signIn: { what: string; url: string | null } | null;
  artifacts: OutsideArtifactView[];
  receipt: OutsideReceipt;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * What an outside agent is called where you answer it and in the roster: what it is, then its card's own name, quoted (a
 * connected app is “Connected app …” there: the two never read alike, whatever either calls itself).
 */
export const outsideCalled = (name: string): string => `Outside agent “${inQuotes(name)}”`;
/** The same within a sentence. */
export const outsideInWords = (name: string): string => outsideCalled(name).replace("Outside", "outside");

/** Who gave one its task, within a sentence: your agent in a connected app's words, or you. */
export const outsideGivenBy = (task: Pick<OutsideTaskView, "givenBy" | "app">): string => `given by ${task.givenBy === "primary" ? "your agent" : "you"}${task.app ? `, asked for by ${connectedApp(task.app.name)}` : ""}`;

/** Whether words hold a secret, or would with what they hide (plain.ts) taken out: a key with something between its
 * characters that nobody sees is the key, to whoever takes it out. */
export const holdsSecret = (words: string): boolean => findSecrets(words).length > 0 || findSecrets(plainText(words)).length > 0;

/** Characters that can't be seen, by name, so many of them: "U+200B, U+E0041 and 3 more". */
export function unseenNamed(unseen: readonly string[]): string {
  const named = unseen.slice(0, 5).map((char) => codePointLabel(char).slice(1, -1));
  const more = unseen.length - named.length;
  return `${named.join(", ")}${more ? ` and ${more} more` : ""}`;
}

/** The words a task's state is said in, beside its agent's name ("Working", "Asks you to send it", "Needs your answer"). */
export function outsideStateWords(state: OutsideTaskState): string {
  switch (state) {
    case "asks":
      return "Asks you to send it";
    case "declined":
      return "Not sent";
    case "sending":
      return "Sending";
    case "submitted":
      return "Sent";
    case "working":
      return "Working";
    case "input-required":
      return "Needs your answer";
    case "auth-required":
      return "Needs you to sign in";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "canceled":
      return "Canceled";
    case "rejected":
      return "Turned down";
    case "unreachable":
      return "Couldn't reach it";
  }
}

/** Whether this node serves your agents over A2A, and why not (served: false), as Settings and the CLI say it. */
export interface A2AServeStatus {
  on: boolean;
  served: boolean;
  why: string | null;
  origin: string | null;
  card: string | null;
  /** `online`: its tasks may be on its agent's own network (you allowed it). */
  exposed: { agent: string; description: string; online: boolean; exposedAt: number }[];
}

/** Whether it waits on you (an ask in Needs you): to send it, an answer, or a sign-in. */
export const outsideNeedsYou = (state: OutsideTaskState): boolean => state === "asks" || state === "input-required" || state === "auth-required";
