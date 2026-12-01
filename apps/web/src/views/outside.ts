import { A2A_LIMITS, type A2AServeStatus, type OutsideAgentView, outsideStateWords, type OutsideTaskView } from "@invincible/core/a2a-words";
import { APP_ANSWERED_SEES } from "@invincible/core/apps-words";
import { type Ctx, errorMessage } from "../context.ts";
import { networkWords, outsideAskWords, outsideCalled, outsideEcho, outsideLine, outsideSent, outsideUnsendable, signatureWords } from "../lib/outside.ts";
import { relativeTime } from "../lib/time.ts";
import { badge, busy, button, callout, field, list, listRow, section, switchControl } from "../ui/controls.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { type Child, h, replace } from "../ui/dom.ts";
import { icon } from "../ui/icons.ts";
import { toast } from "../ui/toast.ts";

/*
 * Outside agents in the web app (A2A): someone else's agents, beside yours on the Agents page, each marked as outside
 * with its host in full and a face of its own (a globe, never an agent's glass); its page (its card as checked, its
 * skills, its signature, whether it asks you, its key, its tasks); and its asks in Needs you. What an outside agent
 * wrote is set as text, quoted, under a line that says whose words they are.
 */

/** An outside agent's face: the same for all of them, so none passes for one of yours. */
export function outsideFace(size = 24): HTMLElement {
  return h("span", { class: "outside-face", style: `--outside-size: ${size}px`, "aria-hidden": "true" }, icon("globe", { size: Math.round(size * 0.58) }));
}

/** The skill a task names, under its words: it goes with them. */
function withSkill(task: OutsideTaskView): HTMLElement | null {
  const { skill } = outsideSent(task);
  return skill ? h("p", { class: "meta outside-skill" }, skill) : null;
}

/** Its words, quoted: never markup, never Invincible's. */
const quoted = (text: string): HTMLElement => h("blockquote", { class: "outside-words" }, text);

const refresh = (ctx: Ctx): Promise<void> => ctx.live.refreshTeam();

/** The Agents page's section of them: each a row, and the way to add one. */
export function outsideSection(ctx: Ctx): HTMLElement | null {
  const state = ctx.live.outside.value;
  if (!state) return null;
  const canAdd = ctx.can("brain:write");
  if (!state.agents.length && !canAdd) return null;
  return section(
    "Outside agents",
    {
      count: state.agents.length ? String(state.agents.length) : undefined,
      note: "Someone else's agents, reached over A2A at their own address. Sending one a task asks you, unless you allowed it.",
      actions: canAdd ? button("Add an outside agent", { variant: "ghost", size: "sm", icon: "globe", onClick: () => addOutsideAgent(ctx) }) : null,
    },
    list(
      state.agents.map((agent) =>
        listRow({
          lead: outsideFace(36),
          title: h("span", { class: "agent-row-title" }, h("span", { class: "ellipsis" }, outsideCalled(agent.name))),
          sub: h("span", { class: "outside-sub" }, outsideLine(agent)),
          key: `outside:${agent.id}`,
          label: outsideCalled(agent.name),
          chevron: true,
          onClick: () => openOutsideAgent(ctx, agent.id),
        }),
      ),
      { empty: { icon: "globe", title: "No outside agents", body: "Add one by its address: its card is read from there and checked, and you see who it is before it is sent anything." } },
    ),
  );
}

/**
 * Your agents over A2A (the node's A2A server), yours alone: whether it serves them and why not, its card's
 * address, and which of your agents it offers (none until you say). Drawn in its place from its first frame, filled as
 * the node answers.
 */
export function servingSection(ctx: Ctx, signal: AbortSignal): HTMLElement | null {
  if (!ctx.can("fleet:admin")) return null;
  const body = h("div", { class: "serving-body" }, h("div", { class: "skeleton sk-line" }));
  const host = section("Your agents over A2A", { note: `Over A2A, at this node's public address: each caller allowed by you as a connected app, held to the agents and the money a day you gave it. What an agent says at the end goes back to the app that asked. ${APP_ANSWERED_SEES}` }, body);
  let status: A2AServeStatus | null = null;
  const draw = (): void => {
    if (!status) return;
    const agents = ctx.live.team.value?.agents ?? [];
    const exposed = new Set(status.exposed.map((e) => e.agent));
    replace(
      body,
      list([
        listRow({
          lead: "globe",
          title: switchControl("Serve them over A2A", status.on, (on) => void change("/api/a2a/serving", { on })),
          sub: status.served ? h("span", {}, "Its card is at ", h("span", { class: "tech" }, status.card ?? "")) : `Not served${status.why ? `: ${status.why}` : ""}.`,
          wrap: true,
        }),
        ...agents.flatMap((agent) => {
          const never = agent.keys?.length ? "It holds keys of yours: never offered." : agent.sensitive ? "It works in sensitive mode: never offered." : null;
          const offered = status!.exposed.find((e) => e.agent === agent.id);
          const offer = listRow({
            lead: "user",
            title: switchControl(`Offer ${agent.name}`, exposed.has(agent.id), (on) => void change("/api/a2a/expose", { agent: agent.id, on }), { disabled: Boolean(never) && !exposed.has(agent.id) }),
            sub: never ?? (offered ? offered.description : "Not offered"),
            wrap: true,
            key: `expose:${agent.id}`,
          });
          if (!offered || never) return [offer];
          // (Its words are kept as they are: offering it again says them, and its network, anew.)
          const network = listRow({
            lead: "globe",
            title: switchControl(`Let ${agent.name}'s tasks for apps use its network`, offered.online, (online) => void change("/api/a2a/expose", { agent: agent.id, on: true, online, description: offered.description })),
            sub: networkWords(offered),
            wrap: true,
            key: `network:${agent.id}`,
          });
          return [offer, network];
        }),
      ]),
    );
  };
  const read = (): void =>
    void ctx.api.get<A2AServeStatus>("/api/a2a/serving", signal).then(
      (next) => {
        status = next;
        draw();
      },
      () => replace(body, callout("quiet", "This node doesn't serve agents over A2A.")),
    );
  const change = async (path: string, input: unknown): Promise<void> => {
    try {
      status = await ctx.api.post<A2AServeStatus>(path, input);
      draw();
    } catch (error) {
      toast("Not changed", { tone: "error", description: errorMessage(error) });
      read();
    }
  };
  read();
  return host;
}

/** Add one by its address: its card is read from its own origin, and its page opens. */
export function addOutsideAgent(ctx: Ctx): void {
  const url = h("input", { class: "input", type: "url", required: true, maxlength: 2048, placeholder: "https://agent.example.com", autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
  let network = false;
  let allow = false;
  const error = h("div", { role: "status" });
  const submit = button("Add it", { variant: "primary", type: "submit" });
  const form = h(
    "form",
    { class: "stack" },
    field("Its address", url, { hint: "Its own address, or its card's. Read over https from there; plain http only on this machine." }),
    switchControl("It is on a network of mine", false, (on) => (network = on), { hint: "Your LAN or your tailnet: only then may its address be a private one. Never a cloud's metadata address." }),
    // (Allowing it is its own word, fleet:admin's: a device without it adds one that asks.)
    ctx.can("fleet:admin") ? switchControl("Send it tasks without asking me", false, (on) => (allow = on), { hint: "Off: each task waits for your yes, with exactly the words that would go." }) : null,
    error,
  );
  const finish = () =>
    void busy(submit, async () => {
      if (!form.reportValidity()) return;
      try {
        const { agent } = await ctx.api.post<{ agent: OutsideAgentView }>("/api/a2a/agents", { url: url.value.trim(), ...(network ? { network } : {}) });
        if (allow) await ctx.api.post("/api/a2a/agents/set", { id: agent.id, allow: true });
        sheet.close();
        await refresh(ctx);
        openOutsideAgent(ctx, agent.id);
      } catch (failure) {
        replace(error, callout("danger", errorMessage(failure), { title: "Not added" }));
      }
    });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    finish();
  });
  submit.addEventListener("click", finish);
  const sheet = openSheet({ title: "Add an outside agent", description: "An agent of someone else's, over A2A. Nothing is sent to it until you give it a task.", body: form, footer: [button("Cancel", { onClick: () => sheet.close() }), submit] });
}

/** An outside agent's page: its card as checked, its tasks, and what you may change. */
export function openOutsideAgent(ctx: Ctx, id: string): void {
  const body = h("div", { class: "stack outside-page" });
  const sheet = openSheet({ title: "Outside agent", size: "wide", fill: true, body });
  const draw = (): void => {
    const agent = ctx.live.outside.value?.agents.find((one) => one.id === id);
    if (!agent) return void replace(body, callout("quiet", "It is no longer among your outside agents."));
    const signature = signatureWords(agent.signature);
    const tasks = (ctx.live.outside.value?.tasks ?? []).filter((task) => task.agent === id);
    const admin = ctx.can("fleet:admin");
    replace(
      body,
      h(
        "header",
        { class: "outside-head" },
        outsideFace(48),
        h("div", { class: "outside-head-text" }, h("h3", {}, agent.name), h("p", { class: "meta" }, badge("Outside", "neutral", "globe"), " ", h("span", { class: "tech" }, agent.host), " · ", badge(signature.word, signature.tone))),
      ),
      h("p", { class: "meta" }, signature.detail),
      h("div", { class: "stack tight" }, h("p", { class: "eyebrow" }, "It says of itself (its words)"), quoted(agent.description || "Nothing.")),
      agent.skills.length
        ? section("What it does", { note: "As its card says: its words, not a promise." }, list(agent.skills.map((skill) => listRow({ lead: "sparkle", title: skill.name, sub: skill.description, ...(skill.examples.length ? { meta: [h("span", {}, `e.g. “${skill.examples[0]}”`)] } : {}), key: `skill:${skill.id}` }))))
        : null,
      section(
        "How it is reached",
        {},
        list([
          listRow({ lead: "link", title: "Its service", sub: h("span", { class: "tech" }, agent.endpoint), meta: [h("span", {}, agent.binding), agent.streaming ? h("span", {}, "streams") : null] }),
          listRow({ lead: "scroll", title: "Its card", sub: h("span", { class: "tech" }, agent.cardUrl), meta: [h("span", {}, `version ${agent.version}`), h("span", {}, `read ${relativeTime(agent.refreshedAt)}`)] }),
          listRow({
            lead: "key",
            title: "Its key",
            sub: agent.key ? (agent.key.ready ? `${agent.key.secret}, in ${agent.key.header}: sent to ${agent.host} alone` : `Not sent: ${agent.key.why ?? ""}`) : agent.security.length ? `It asks for ${agent.security.map((s) => `${s.kind} (${s.detail})`).join(", ")}. Set one with invincible a2a key ${agent.id}.` : "None: it asks for none.",
          }),
          admin
            ? listRow({ lead: "shield", title: switchControl("Send it tasks without asking me", agent.allowed, (on) => void setAllowed(ctx, agent, on)), sub: agent.allowed ? "Your standing word: tasks go to it as they are given, each in the ledger." : "Each task waits for your yes, with exactly the words that would go.", wrap: true })
            : null,
        ]),
      ),
      section("Its tasks", { count: tasks.length ? String(tasks.length) : undefined }, list(tasks.map((task) => taskRow(ctx, task)), { empty: { icon: "layers", title: "No tasks yet", body: `Give it one here, or ask your agent: it may give ${agent.name} a task, which asks you first.` } })),
      h(
        "div",
        { class: "outside-actions" },
        ctx.can("mind:write") ? button("Give it a task", { variant: "primary", icon: "layers", onClick: () => giveOutside(ctx, agent) }) : null,
        ctx.can("brain:write") ? button("Read its card again", { icon: "refresh", onClick: (event) => void readAgain(ctx, agent, event.currentTarget as HTMLButtonElement) }) : null,
        ctx.can("brain:write") ? button("Remove", { variant: "ghost", icon: "trash", onClick: () => void removeAgent(ctx, agent, sheet) }) : null,
      ),
    );
  };
  draw();
  sheet.scope.add(ctx.live.outside.subscribe(draw));
}

async function setAllowed(ctx: Ctx, agent: OutsideAgentView, allow: boolean): Promise<void> {
  try {
    await ctx.api.post("/api/a2a/agents/set", { id: agent.id, allow });
    await refresh(ctx);
  } catch (error) {
    toast("Couldn't change it", { tone: "error", description: errorMessage(error) });
  }
}

async function readAgain(ctx: Ctx, agent: OutsideAgentView, trigger: HTMLButtonElement): Promise<void> {
  await busy(trigger, async () => {
    try {
      await ctx.api.post("/api/a2a/agents/refresh", { id: agent.id });
      await refresh(ctx);
      toast("Read again", { description: `${agent.name}'s card, from ${agent.host}.` });
    } catch (error) {
      toast("Its card wasn't taken", { tone: "error", description: errorMessage(error) });
    }
  });
}

async function removeAgent(ctx: Ctx, agent: OutsideAgentView, sheet: { close(): void }): Promise<void> {
  if (!(await confirmAction({ title: `Remove ${agent.name}?`, body: "Its tasks stay as they ended; one under way is let go of, never sent again.", confirmLabel: "Remove", tone: "danger" }))) return;
  try {
    await ctx.api.post("/api/a2a/agents/remove", { id: agent.id });
    sheet.close();
    await refresh(ctx);
  } catch (error) {
    toast("Couldn't remove it", { tone: "error", description: errorMessage(error) });
  }
}

/** Give it a task yourself: exactly these words are sent (after your yes, unless you allowed it). */
/** Words for an outside agent, checked as you write them: what keeps them from going said under them, and what can't be seen
 * in them taken out as you say. */
function checked(words: HTMLTextAreaElement, send: HTMLButtonElement, note: HTMLElement): () => void {
  const check = (): void => {
    const unsendable = outsideUnsendable(words.value);
    const without = unsendable?.without ?? null;
    send.disabled = unsendable !== null || !words.value.trim();
    const takeOut = () => {
      words.value = without!;
      words.focus();
      check();
    };
    replace(note, unsendable ? callout("warn", unsendable.why, without === null ? {} : { actions: button("Take them out", { size: "sm", onClick: takeOut }) }) : null);
  };
  words.addEventListener("input", check);
  return check;
}

function giveOutside(ctx: Ctx, agent: OutsideAgentView): void {
  const goal = h("textarea", { class: "input", rows: 6, required: true, maxlength: A2A_LIMITS.goal, placeholder: `What to ask of ${agent.name}` });
  const error = h("div", { role: "status" });
  const submit = button(agent.allowed ? "Send it" : "Give it", { variant: "primary", type: "submit" });
  const check = checked(goal, submit, error);
  const form = h("form", { class: "stack" }, field("The task", goal, { hint: `Exactly these words go to ${agent.host}, and nothing else of yours.` }), error);
  const finish = () =>
    void busy(submit, async () => {
      if (submit.disabled || !form.reportValidity()) return;
      try {
        const { task } = await ctx.api.post<{ task: OutsideTaskView }>("/api/a2a/give", { agent: agent.id, goal: goal.value.trim() });
        sheet.close();
        await refresh(ctx);
        openOutsideTask(ctx, task.id);
      } catch (failure) {
        replace(error, callout("danger", errorMessage(failure), { title: "Not given" }));
      }
    });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    finish();
  });
  submit.addEventListener("click", finish);
  check();
  const sheet = openSheet({ title: `Give ${agent.name} a task`, description: agent.allowed ? "You allowed it: it goes as soon as you give it." : "It waits for your yes before it goes.", body: form, footer: [button("Cancel", { onClick: () => sheet.close() }), submit] });
}

function taskRow(ctx: Ctx, task: OutsideTaskView): HTMLElement {
  return listRow({ lead: "layers", title: task.title, sub: outsideStateWords(task.state), meta: [h("span", {}, relativeTime(task.updatedAt))], key: `outside-task:${task.id}`, chevron: true, onClick: () => openOutsideTask(ctx, task.id) });
}

/** A task given to an outside agent, whole: what went, where it stands, what it said and gave back, its receipt. */
export function openOutsideTask(ctx: Ctx, id: string): void {
  const body = h("div", { class: "stack outside-page" });
  const sheet = openSheet({ title: "A task given to an outside agent", size: "wide", fill: true, body });
  // (The list says it in short: read in full here, again as it moves on.)
  let whole: OutsideTaskView | null = null;
  let reading = "";
  const draw = (): void => {
    const listed = ctx.live.outside.value?.tasks.find((one) => one.id === id);
    if (!listed) return void replace(body, callout("quiet", "This task isn't here any more."));
    const version = `${listed.state}.${listed.updatedAt}`;
    if (version !== reading) {
      reading = version;
      ctx.api.post<{ task: OutsideTaskView }>("/api/a2a/task", { task: id }, sheet.scope.signal).then(
        ({ task }) => {
          whole = task;
          draw();
        },
        () => {},
      );
    }
    const task = whole && whole.updatedAt >= listed.updatedAt ? whole : listed;
    const r = task.receipt;
    replace(
      body,
      h("header", { class: "outside-head" }, outsideFace(40), h("div", { class: "outside-head-text" }, h("h3", {}, task.title), h("p", { class: "meta" }, `${task.agentName} · `, h("span", { class: "tech" }, task.host), ` · ${outsideStateWords(task.state)}`))),
      outsideAskBody(ctx, task),
      h("div", { class: "stack tight" }, h("p", { class: "eyebrow" }, outsideSent(task).head), quoted(task.goal), withSkill(task)),
      task.said && task.state !== "input-required" ? h("div", { class: "stack tight" }, h("p", { class: "eyebrow" }, "It said (its words)"), quoted(task.said)) : null,
      ...task.artifacts.map((artifact) =>
        h(
          "div",
          { class: "stack tight" },
          h("p", { class: "eyebrow" }, `${artifact.name ?? "Its result"} (its words)${artifact.cut ? ", cut" : ""}`),
          quoted(artifact.text || "No words."),
          ...artifact.files.map((file) => h("p", { class: "meta" }, icon("file", { size: 13 }), ` ${file.name ?? "A file"}${file.mediaType ? ` · ${file.mediaType}` : ""} · `, file.url ? h("span", { class: "tech" }, file.url) : `${file.bytes ?? 0} bytes, not kept`)),
        ),
      ),
      task.error ? callout("warn", task.error) : null,
      section(
        "Receipt",
        { note: "What went and came back, by their digests; cost and proof only as the agent says them." },
        list([
          listRow({ lead: "scroll", title: "Sent", sub: r.sent ? h("span", { class: "tech" }, r.sent) : "Nothing yet" }),
          listRow({ lead: "download", title: "Came back", sub: r.got ? h("span", { class: "tech" }, r.got) : (r.note ?? "Nothing yet") }),
          listRow({ lead: "shield", title: "Its card when sent", sub: h("span", { class: "tech" }, r.card) }),
          listRow({ lead: "gauge", title: "Cost", sub: r.costUsd !== null ? `$${r.costUsd.toFixed(2)}, as it says` : "It didn't say" }),
          r.proof ? listRow({ lead: "check-circle", title: "Proof", sub: `${r.proof.verified ? "Proven" : "Not proven"}, as it says: ${r.proof.line}` }) : null,
        ]),
      ),
      ctx.can("fleet:admin")
        ? h(
            "div",
            { class: "outside-actions" },
            !["declined", "completed", "failed", "canceled", "rejected", "unreachable"].includes(task.state)
              ? button("Cancel it", { variant: "ghost", icon: "stop", onClick: (event) => void post(ctx, "/api/a2a/cancel", { task: task.id }, event.currentTarget as HTMLButtonElement, "Couldn't cancel it") })
              : button("Forget it", { variant: "ghost", icon: "trash", onClick: (event) => void post(ctx, "/api/a2a/forget", { task: task.id }, event.currentTarget as HTMLButtonElement, "Couldn't forget it").then(() => sheet.close()) }),
          )
        : null,
    );
  };
  draw();
  sheet.scope.add(ctx.live.outside.subscribe(draw));
}

async function post(ctx: Ctx, path: string, input: unknown, trigger: HTMLButtonElement, failed: string): Promise<void> {
  await busy(trigger, async () => {
    try {
      await ctx.api.post(path, input);
      await refresh(ctx);
    } catch (error) {
      toast(failed, { tone: "error", description: errorMessage(error) });
    }
  });
}

/** What it waits on you for, with its answer in place: your yes to send it, your answer to its question, your sign-in. */
export function outsideAskBody(ctx: Ctx, task: OutsideTaskView): HTMLElement | null {
  if (task.state !== "asks" && task.state !== "input-required" && task.state !== "auth-required") return null;
  const words = outsideAskWords(task);
  const admin = ctx.can("fleet:admin");
  const parts: Child[] = [h("p", {}, words.lede)];
  if (task.state === "asks") {
    parts.push(quoted(task.goal));
    const named = withSkill(task);
    if (named) parts.push(named);
    if (admin)
      parts.push(
        h(
          "div",
          { class: "outside-actions" },
          button("Send it", { variant: "primary", icon: "check", onClick: (event) => void post(ctx, "/api/a2a/decide", { task: task.id, approve: true, ...outsideEcho(task) }, event.currentTarget as HTMLButtonElement, "It wasn't sent") }),
          // (An app's are asked each time: there is no always of them.)
          task.app ? null : button(`Always for ${task.agentName}`, { onClick: (event) => void post(ctx, "/api/a2a/decide", { task: task.id, approve: true, always: true }, event.currentTarget as HTMLButtonElement, "It wasn't sent") }),
          button("Don't send it", { variant: "ghost", icon: "x", onClick: (event) => void post(ctx, "/api/a2a/decide", { task: task.id, approve: false }, event.currentTarget as HTMLButtonElement, "Couldn't decline it") }),
        ),
      );
  } else if (task.state === "input-required") {
    parts.push(quoted(task.question ?? "It asks for more, without saying what."));
    if (admin) {
      const answer = h("textarea", { class: "input", rows: 3, maxlength: A2A_LIMITS.answer, placeholder: "Your answer, sent to it as it is" });
      const send = button("Send your answer", { variant: "primary", icon: "arrow-up" });
      const problem = h("div", { role: "status" });
      const check = checked(answer, send, problem);
      send.addEventListener("click", () => void post(ctx, "/api/a2a/answer", { task: task.id, text: answer.value.trim() }, send, "Your answer wasn't sent"));
      check();
      parts.push(field("Your answer", answer), problem, h("div", { class: "outside-actions" }, send));
    }
  } else {
    parts.push(quoted(task.signIn?.what ?? "It asks you to sign in."));
    if (task.signIn?.url) parts.push(h("p", { class: "meta" }, "It gave this address to sign in at, which Invincible never opens for you: ", h("span", { class: "tech" }, task.signIn.url)));
    if (admin)
      parts.push(
        h(
          "div",
          { class: "outside-actions" },
          task.signIn?.url ? h("a", { class: "btn", href: task.signIn.url, target: "_blank", rel: "noopener noreferrer" }, icon("external", { size: 16 }), "Open it") : null,
          button("I've signed in", { variant: "primary", icon: "check", onClick: (event) => void post(ctx, "/api/a2a/signed-in", { task: task.id }, event.currentTarget as HTMLButtonElement, "Couldn't say so") }),
        ),
      );
  }
  return h("div", { class: "card outside-ask stack" }, ...parts);
}
