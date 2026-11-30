import type { ActionView, AppAskedView, NoticeView } from "@invincible/core";
import { z } from "zod";
import type { PrimaryTool } from "./tools.ts";

/*
 * A connected app's own tools (docs/CONNECTED-APPS.md), beside the primary's it is given cut to its grant: asking one of
 * the agents its grant names for a task, reading back what it asked, and seeing what needs you. None of them decides
 * anything: a task it asks for is a proposal only you approve, and what needs you is yours to answer on your own device,
 * at the address each line gives. They are offered to apps alone (never to an agent over stdio, nor in your chat), and
 * their routes refuse everyone else.
 */

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** An app's own tools, with the node's public origin for the links it gives (where you decide). */
export function appTools(origin: string): PrimaryTool[] {
  return [
    {
      name: "team_ask",
      title: "Ask one of the user's agents for a task",
      description:
        "Ask one of the user's agents (only those this app was given) to do a task. It is a proposal: it waits for the user's approval on their own device, and runs only if they approve it, within the budget you name. The budget counts against this app's daily spend limit as you ask. Say the goal plainly and completely: the agent reads it as a request from this app, never as the user's own words.",
      input: {
        agent: z.string().describe("The agent's id, as the error or team_asked names it"),
        title: z.string().min(1).max(200),
        goal: z.string().min(1).max(8000),
        budgetUsd: z.number().positive().max(100).describe("The most its model calls may spend, in US dollars"),
      },
      routes: ["teamAsk"],
      async run(api, args) {
        const { task, leftUsd } = await api.call<{ task: AppAskedView; leftUsd: number }>("teamAsk", args);
        return `Asked: task ${task.id} for ${task.agent}, "${task.title}", with a budget of $${task.budgetUsd.toFixed(2)}. It waits for the user's approval (${origin}/#/inbox); nothing runs until they approve it. This app has $${leftUsd.toFixed(2)} left of its day's limit. Read its state with team_asked.`;
      },
    },
    {
      name: "team_asked",
      title: "The tasks this app asked for",
      description: "The tasks this app asked the user's agents for, the latest first: each one's agent, title, budget and state (waiting for the user's approval, queued, running, done, failed or stopped).",
      input: {},
      routes: ["teamAsked"],
      annotations: { readOnlyHint: true },
      async run(api) {
        const { tasks, agents } = await api.call<{ tasks: AppAskedView[]; agents: string[] }>("teamAsked", {});
        const may = agents.length ? `This app may ask: ${agents.join(", ")}.` : "This app may ask none of the user's agents.";
        if (!tasks.length) return `This app has asked for no task yet. ${may}`;
        return `${tasks.map((t) => `- ${t.id} · ${t.agent} · ${t.status === "proposed" ? "waiting for the user's approval" : t.status} · $${t.budgetUsd.toFixed(2)} · asked ${when(t.askedAt)} UTC · ${t.title}`).join("\n")}\n${may}`;
      },
    },
    {
      name: "needs_you",
      title: "What needs the user",
      description:
        "What waits for the user now: the approvals their agents asked for (actions that go outward or delete something) and their notices. This app can't answer any of them: each is the user's to decide on their own device, at the address given.",
      input: {},
      routes: ["notices", "actions"],
      annotations: { readOnlyHint: true },
      async run(api) {
        const [{ notices }, { actions }] = await Promise.all([api.call<{ notices: NoticeView[] }>("notices"), api.call<{ actions: ActionView[] }>("actions")]);
        const waiting = actions.filter((a) => a.state === "waiting");
        const open = notices.filter((n) => !n.dismissed);
        if (!waiting.length && !open.length) return "Nothing needs the user now.";
        const lines = [
          ...waiting.map((a) => `- Approval: ${a.connector} ${a.tool} (${a.class}), asked by ${a.by}${a.why ? `: ${a.why}` : ""} · decide at ${origin}/#/inbox?a=${a.id}`),
          ...open.map((n) => `- ${n.severity === "alert" ? "Alert" : n.severity === "warn" ? "Notice" : "Note"}: ${n.title}`),
        ];
        return `${lines.join("\n")}\nOnly the user answers these, on their own device (${origin}/#/inbox). This app can't approve or dismiss any of them.`;
      },
    },
  ];
}
