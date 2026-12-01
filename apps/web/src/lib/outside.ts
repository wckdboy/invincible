import { holdsSecret, type OutsideAgentView, outsideCalled, outsideGivenBy, outsideInWords as inWords, outsideNeedsYou, type OutsideSignature, outsideStateWords, type OutsideTaskView, unseenNamed } from "@invincible/core/a2a-words";
import { type AppAsk, outsideAppAsk } from "@invincible/core/app-ask";
import { APP_ANSWERED_ONLINE } from "@invincible/core/apps-words";
import { asShown } from "@invincible/core/plain";
import type { GivenRow } from "./given.ts";
import { firstSentence } from "./result.ts";

/*
 * Outside agents as the app says them (pure, no DOM): someone else's agents, over A2A, each marked as outside with its
 * host in full wherever it is shown, never a glass of your agents'; its card's signature in a word; its tasks as rows of
 * the card a chat draws of the tasks it gave (lib/given.ts); and what waits on you of them in Needs you, in words.
 * Everything an outside agent wrote reaches the page as text (the DOM's), never as markup.
 */

export { outsideCalled, outsideGivenBy };

/**
 * Why words you are writing can't go to an outside agent, as the node would refuse them: a key among them, or what can't be
 * seen, and what they are without that (nothing typed holds any: it comes with what is pasted, and you can't find it).
 */
export function outsideUnsendable(words: string): { why: string; without: string | null } | null {
  if (holdsSecret(words)) return { why: "That looks like a key. Keys belong in the vault, never in what an outside agent is sent.", without: null };
  const { text, unseen } = asShown(words);
  return unseen.length ? { why: `That holds characters that can't be seen (${unseenNamed(unseen)}). Exactly what you see is what's sent.`, without: text } : null;
}

/** What goes (or went) of a task, said whole: its words are under this, and the skill it names is said with them. */
export const outsideSent = (task: Pick<OutsideTaskView, "givenBy" | "skill" | "app">): { head: string; skill: string | null } => ({
  head: `Sent, exactly (${outsideGivenBy(task)})`,
  skill: task.skill ? `And the skill it asks for, by its card's id for it: ${task.skill}` : null,
});

/** Its card's signature, in a word and a sentence: green only where it was checked against a key at its own origin. */
export function signatureWords(signature: OutsideSignature): { word: string; tone: "ok" | "warn"; detail: string } {
  if (signature.state === "verified") return { word: "Signed", tone: "ok", detail: `Its card is signed (${signature.alg}) by a key published at its own address, checked when it was read, and pinned: a card signed by another key is refused.` };
  if (signature.state === "unsigned") return { word: "Unsigned", tone: "warn", detail: "Its card isn't signed: it is what its address served, and nothing else vouches for it." };
  return { word: "Signed, not checked", tone: "warn", detail: `Its card carries a signature that couldn't be checked: ${signature.why}.` };
}

/** Its line under its name (beside its Outside badge), wherever it is listed: where, its card, and whether sending to it
 * asks you. */
export function outsideLine(agent: Pick<OutsideAgentView, "host" | "signature" | "allowed" | "inHand">): string {
  return [agent.host, signatureWords(agent.signature).word, agent.allowed ? "sent tasks without asking" : "asks before each task", agent.inHand ? `${agent.inHand} in hand` : null].filter(Boolean).join(" · ");
}

/** What a finished task's row says it did: the first sentence of its result, else of what it said, else its title. */
function didLine(task: OutsideTaskView): string {
  const result = task.artifacts.map((a) => a.text).find((text) => text.trim());
  const said = result ?? task.said;
  return said ? firstSentence(said) : task.title;
}

/** How a task in hand stands, in the card's few words (a phone's row has room for its host and these). */
const IN_HAND: Partial<Record<OutsideTaskView["state"], string>> = {
  asks: "Asks you",
  "input-required": "Asks you",
  "auth-required": "Sign in",
  sending: "Sending",
  submitted: "Sent",
  working: "Working",
};

const VERDICT: Partial<Record<OutsideTaskView["state"], string>> = {
  failed: "Failed",
  rejected: "Turned down",
  canceled: "Canceled",
  unreachable: "Couldn't reach it",
  declined: "Not sent",
};

/**
 * A task given to an outside agent as a row of a chat's card of what it gave: its agent's name, its host (outside),
 * what it did or how it stands. Done is its own word (or, from an Invincible node, its proof as it says): nothing of
 * yours checked it, and the row says whose word it is.
 */
export function outsideGivenRow(task: OutsideTaskView): GivenRow {
  const base = { id: task.id, assignee: task.agent, name: task.agentName, avatar: undefined, shipped: null, outside: task.host };
  if (task.state === "completed") {
    const proof = task.receipt.proof;
    return { ...base, line: didLine(task), end: proof ? (proof.verified ? "Proven, it says" : "Not proven, it says") : "Its word", tone: "passed", verdict: null };
  }
  const verdict = VERDICT[task.state];
  if (verdict) return { ...base, line: task.error ?? task.said ?? task.title, end: "", tone: task.state === "declined" ? "waiting" : "failed", verdict };
  return { ...base, line: task.title, end: IN_HAND[task.state] ?? outsideStateWords(task.state), tone: task.state === "working" || task.state === "sending" || task.state === "submitted" ? "work" : "waiting", verdict: null };
}

/** The outside agents whose card changed what they do, read again: each waits for your word (allow it again, or keep
 * asking). */
export const outsideChanged = (agents: readonly OutsideAgentView[]): OutsideAgentView[] => agents.filter((agent) => agent.changes?.length);

/** What waits on you of the tasks given to outside agents, the oldest first. */
export const outsideAsks = (tasks: readonly OutsideTaskView[]): OutsideTaskView[] => tasks.filter((task) => outsideNeedsYou(task.state)).sort((a, b) => a.updatedAt - b.updatedAt);

/** Its sending as a connected app's ask (core's app-ask.ts), or null: no app's words, or past its sending, where what it asks is the outside agent's. */
export const outsideApp = (task: OutsideTaskView, at = ""): AppAsk | null => (task.state === "asks" ? outsideAppAsk(task, `${inWords(task.agentName)}${at}`) : null);

/** What your yes to sending it says back: its app, where its words are one's. */
export const outsideEcho = (task: Pick<OutsideTaskView, "app">): { app?: string } => (task.app ? { app: task.app.id } : {});

/** Whose ask it is, in its row in Needs you: the app's whose words would go, else the outside agent's; and where. */
export const outsideWho = (task: OutsideTaskView): string => `${outsideApp(task)?.line ?? outsideCalled(task.agentName)} · ${task.host}`;

/** An ask in Needs you, in words: what it asks of you, of which agent, where. */
export function outsideAskWords(task: OutsideTaskView): { title: string; lede: string } {
  const who = `${task.agentName} at ${task.host}`;
  const app = outsideApp(task, ` at ${task.host}`);
  if (app) return { title: `Send to ${inWords(task.agentName)}?`, lede: `${app.line}. ${outsideApp(task)!.note} Exactly these words go to it, and nothing else of yours:` };
  if (task.state === "asks") return { title: `Send to ${inWords(task.agentName)}?`, lede: `${task.givenBy === "primary" ? "Your agent" : "You"} gave ${who}, an outside agent, a task. Exactly these words go to it, and nothing else of yours:` };
  if (task.state === "input-required") return { title: `${outsideCalled(task.agentName)} asks you`, lede: `${who} asks this of “${task.title}”. Its words, not Invincible's: your answer goes to it.` };
  return { title: `Sign in for ${inWords(task.agentName)}`, lede: `${who} needs you to sign in before it goes on with “${task.title}”. Its words, not Invincible's:` };
}

/** What an offered agent's tasks for apps reach, under its switch. */
export const networkWords = (offered: { online: boolean }): string => (offered.online ? `${APP_ANSWERED_ONLINE[0]!.toUpperCase()}${APP_ANSWERED_ONLINE.slice(1)}.` : "Its tasks reach their models and no other network.");
