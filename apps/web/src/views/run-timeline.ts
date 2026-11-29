import { agentColors } from "@invincible/core/avatar";
import type { RunTimeline } from "../lib/run-timeline.ts";
import { h } from "../ui/dom.ts";
import { agentFace } from "../ui/orb.ts";

/**
 * A run's timeline (lib/run-timeline.ts): a bar for each agent over the run's own time, in that agent's colour (red
 * where its work didn't pass), with its length; five marks along the top; then the run's events, each with its time on
 * the clock. Placed by custom properties the stylesheet reads (--x0, --x1, --bar): no style is written inline. Still.
 */
export function runTimelineView(t: RunTimeline, options: { headed?: boolean } = {}): HTMLElement {
  const placed = <T extends HTMLElement>(el: T, values: Record<string, string>): T => {
    for (const [name, value] of Object.entries(values)) el.style.setProperty(name, value);
    return el;
  };
  return h(
    "div",
    { class: "rt" },
    options.headed === false ? null : h("div", { class: "rt-head" }, h("p", { class: "eyebrow" }, "Run timeline"), h("span", { class: "tnum" }, t.span)),
    h(
      "div",
      { class: "rt-chart", role: "img", "aria-label": `${t.bars.length} ${t.bars.length === 1 ? "agent" : "agents"} over ${t.span}: ${t.bars.map((bar) => `${bar.name}, ${bar.label}`).join("; ")}` },
      h("div", { class: "rt-row rt-scale", "aria-hidden": "true" }, h("span", {}), h("span", { class: "rt-track" }, ...t.ticks.map((tick) => placed(h("span", { class: "tnum rt-tick", "data-at": String(tick.x) }, tick.label), { "--x0": String(tick.x) }))), h("span", {})),
      ...t.bars.map((bar) =>
        h(
          "div",
          { class: "rt-row", "data-tone": bar.tone, "aria-hidden": "true" },
          h("span", { class: "rt-who" }, agentFace({ id: bar.assignee, profile: bar.avatar, size: 16 }), h("span", { class: "ellipsis" }, bar.name)),
          h("span", { class: "rt-track" }, placed(h("span", { class: "rt-bar" }), { "--x0": String(bar.x0), "--x1": String(bar.x1), "--bar": agentColors(bar.assignee, bar.avatar).tint })),
          h("span", { class: "tnum rt-len" }, bar.label),
        ),
      ),
    ),
    t.events.length
      ? h(
          "ol",
          { class: "rt-events", "aria-label": "What happened" },
          ...t.events.map((event) => h("li", { class: "rt-event", "data-tone": event.tone }, h("time", { class: "tech", datetime: new Date(event.at).toISOString() }, event.time), h("span", { class: "rt-event-text" }, h("strong", {}, event.who), ` ${event.text}`))),
        )
      : null,
  );
}
