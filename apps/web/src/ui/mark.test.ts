import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GLASS_DOT, GLASS_FINISH, GLASS_GLOW, GLASS_NUDGE, GLASS_PEARL, GLASS_RAMPS, GLASS_SHAPES, glassFinish, glassOf, glassState } from "@invincible/core/glass";
import { guardianMark } from "./glass.ts";
import { GLASS_CSS, glassAvatar } from "./glass.ts";
import { agentMark, markStateOfAgent, markStateOfMood } from "./mark.ts";

/*
 * An agent's mark, its glass, as the web draws it: from core's numbers (core's glass.ts, held to the vectors every app is
 * held to), one sprite a page, each avatar a use of it in a box of its own; its state a dot; only working moves, and only
 * by the stylesheet, by opacity: still where motion is reduced, paused while the page is hidden.
 */

describe("what a mark shows", () => {
  test("an orb's mood, and an agent's state in its seat: work that passed review is done; new to you, or at rest, idle", () => {
    expect(["idle", "working", "waiting", "queued", "paused", "done", "failed", undefined].map((mood) => markStateOfMood(mood as never))).toEqual(["idle", "working", "needs", "queued", "paused", "done", "failed", "idle"]);
    expect(["working", "needs", "failed", "paused", "queued", "verified", "unread", "resting", undefined].map((state) => markStateOfAgent(state as never))).toEqual(["working", "needs", "failed", "paused", "queued", "done", "idle", "idle", "idle"]);
  });
});

describe("the page's sprite", () => {
  /** A page that keeps what is put in it. */
  type El = { tag: string; attrs: Record<string, string>; children: El[]; textContent?: string };
  let body: El[] = [], head: El[] = [], listeners: string[] = [], hiddenSet: boolean[] = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  beforeEach(() => {
    body = []; head = []; listeners = []; hiddenSet = [];
    const make = (tag: string): El & Record<string, unknown> => {
      const el: El & Record<string, unknown> = { tag, attrs: {}, children: [] };
      el.setAttribute = (k: string, v: string) => void (el.attrs[k] = v);
      el.appendChild = (child: El) => (el.children.push(child), child);
      el.append = (...kids: El[]) => void el.children.push(...kids);
      el.addEventListener = () => {};
      return el;
    };
    Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: {
      createElement: make,
      createElementNS: (_: string, tag: string) => make(tag),
      createTextNode: (text: string) => ({ tag: "#text", attrs: {}, children: [], textContent: text }),
      getElementById: () => null,
      body: { prepend: (el: El) => body.push(el) },
      head: { append: (el: El) => head.push(el) },
      documentElement: { toggleAttribute: (_: string, on: boolean) => hiddenSet.push(on) },
      visibilityState: "visible",
      addEventListener: (kind: string) => listeners.push(kind),
    } });
  });
  afterEach(() => {
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else Reflect.deleteProperty(globalThis, "document");
  });

  test("a glass knocks when it starts to wait on you and when more waits on it, never again for the same, however often it is drawn (nudgeNow)", () => {
    const knocks = (needs: number, state: "needs" | "working" = "needs") =>
      (glassAvatar({ id: "knocks-test", size: 32, state, needs }) as unknown as { attrs: Record<string, string> }).attrs["data-nudge"] !== undefined;
    expect([knocks(1), knocks(1), knocks(2), knocks(1), knocks(2), knocks(0, "working"), knocks(1)]).toEqual([true, false, true, false, true, false, true]);
  });

  test("made once, with every shape in both its forms, the nine paints and the blur; the page told to pause it when hidden", () => {
    glassAvatar({ id: "coder", size: 24 });
    expect(body).toHaveLength(1);
    const defs = body[0]!.children[0]!;
    const ids = defs.children.map((el) => el.attrs.id);
    for (let n = 0; n < GLASS_SHAPES.length; n++) expect(ids).toContain(`gs-${n}`), expect(ids).toContain(`gs-${n}-s`);
    for (const id of [...GLASS_RAMPS.map((_, n) => String(n)), "pearl"]) expect(ids).toContain(`gp-${id}`);
    expect(ids).toContain("gl-blur");
    // Each shape's path is core's own, in both forms.
    const drawn = defs.children.find((el) => el.attrs.id === "gs-1")!.children[0]!;
    expect([drawn.attrs.d, drawn.attrs["stroke-width"]]).toEqual([GLASS_SHAPES[1]!.d, String(GLASS_SHAPES[1]!.width)]);
    const small = defs.children.find((el) => el.attrs.id === "gs-1-s")!.children[0]!;
    expect(small.attrs["stroke-width"]).toBe(String(GLASS_SHAPES[1]!.smallWidth));
    expect(head.map((el) => el.attrs.id ?? el.tag)).toEqual(["style"]);
    expect(listeners).toEqual(["visibilitychange"]);
    expect(hiddenSet).toEqual([false]);
  });

  test("its finish is drawn once, in the sprite: each shape's finished form is its lit edge and its depth behind its face, along core's one light; each paint ends in its sheen", () => {
    glassAvatar({ id: "coder", size: 24 });
    const defs = body[0]!.children[0]!;
    const byId = (id: string) => defs.children.find((el) => el.attrs.id === id)!;
    const finish = glassFinish(GLASS_RAMPS[0]!);
    const at = (offset: readonly number[]) => `translate(${offset[0]} ${offset[1]})`;
    for (let n = 0; n < GLASS_SHAPES.length; n++) {
      const shape = GLASS_SHAPES[n]!;
      const [edge, depth, face] = byId(`gf-${n}`).children;
      expect(byId(`gf-${n}`).children).toHaveLength(3);
      for (const part of [edge!, depth!, face!]) expect(part.attrs.d).toBe(shape.d);
      expect([edge!.attrs.transform, depth!.attrs.transform, face!.attrs.transform]).toEqual([at(finish.edge.offset), at(finish.depth.offset), undefined]);
      // Its lips take the ramp's colours from the face that uses them (--gl-edge, --gl-depth); a tube is a line, never filled.
      expect(edge!.attrs.style).toBe(shape.kind === "tube" ? "stroke:var(--gl-edge)" : shape.width ? "fill:var(--gl-edge);stroke:var(--gl-edge)" : "fill:var(--gl-edge)");
      expect(depth!.attrs.style).toBe(edge!.attrs.style!.replaceAll("--gl-edge", "--gl-depth"));
      expect(face!.attrs.style).toBeUndefined();
    }
    for (const id of GLASS_RAMPS.map((_, n) => String(n))) {
      const layers = byId(`gp-${id}`).children.map((rect) => rect.attrs.fill);
      expect(layers).toEqual(["gl", "gc", "gw", "gd", "gn"].map((layer) => `url(#${layer}-${id})`));
      const sheen = byId(`gn-${id}`);
      expect([sheen.attrs.x1, sheen.attrs.y1, sheen.attrs.x2, sheen.attrs.y2]).toEqual([...finish.sheen.from, ...finish.sheen.to].map((v) => String(v / 100)));
      expect(sheen.children.map((stop) => stop.attrs.offset)).toEqual(GLASS_FINISH.sheen.stops.map(([o]) => String(o)));
    }
  });

  test("an avatar is still one use of the sprite, two from 40 px with its blur: its finished form from core's least size, its plain one below it", () => {
    const uses = (size: number) => {
      const drawn = glassAvatar({ id: "coder", size }) as unknown as { children: { tag: string; children: { attrs: Record<string, string> }[] }[] };
      return drawn.children[0]!.children.map((use) => use.attrs.href);
    };
    const n = glassOf("coder").shape;
    expect(uses(16)).toEqual([`#gs-${n}-s`]);
    expect(uses(GLASS_FINISH.minSize - 1)).toEqual([`#gs-${n}`]);
    expect(uses(GLASS_FINISH.minSize)).toEqual([`#gf-${n}`]);
    expect(uses(28)).toEqual([`#gf-${n}`]);
    // The blur is of the face alone: its edge and depth are the glass's, not its glow's.
    expect(uses(GLASS_GLOW.blur.minSize)).toEqual([`#gs-${n}`, `#gf-${n}`]);
  });

  test("your agent's mark takes no finish (the owner's word: no shadow under it): its pearl is the I-beam alone, flat, in the paint it had, on every page", () => {
    const drawn = (size: number) => (guardianMark({ size, style: "pearl" }) as unknown as { children: { children: { attrs: Record<string, string> }[] }[] }).children[0]!.children.map((use) => [use.attrs.href, use.attrs.fill, use.attrs.filter ?? null]);
    // As before the finish: its plain I-beam at every size, its blurred copy from 40 px, painted in pearl.
    expect(drawn(16)).toEqual([["#gs-ibeam-s", "url(#gp-pearl)", null]]);
    expect(drawn(GLASS_FINISH.minSize)).toEqual([["#gs-ibeam", "url(#gp-pearl)", null]]);
    expect(drawn(28)).toEqual([["#gs-ibeam", "url(#gp-pearl)", null]]);
    expect(drawn(48)).toEqual([["#gs-ibeam", "url(#gp-pearl)", "url(#gl-blur)"], ["#gs-ibeam", "url(#gp-pearl)", null]]);
    // The sprite holds no finished I-beam, and the pearl's paint is its four layers alone: no sheen across it.
    const defs = body[0]!.children[0]!;
    const byId = (id: string) => defs.children.find((el) => el.attrs.id === id);
    expect(byId("gf-ibeam")).toBeUndefined();
    expect(byId("gn-pearl")).toBeUndefined();
    expect(byId("gp-pearl")!.children.map((rect) => rect.attrs.fill)).toEqual(["gl", "gc", "gw", "gd"].map((layer) => `url(#${layer}-pearl)`));
    // Nor an edge or a depth for it in the stylesheet.
    expect(GLASS_CSS).not.toContain(".gm-pearl {");
  });

  test("working, needs you and failed are their own; idle, queued, paused and done are idle (the word says which)", () => {
    for (const state of ["idle", "working", "needs", "queued", "paused", "done", "failed"] as const) {
      const drawn = agentMark({ id: "coder", size: 24, state }) as unknown as { attrs: Record<string, string> };
      expect(drawn.attrs["data-state"]).toBe(glassState(state));
    }
    expect(glassOf("coder").shape).toBeGreaterThanOrEqual(0);
  });
});

describe("its stylesheet", () => {
  test("only working breathes, by opacity; still where motion is reduced (by the system, unless set to full, or by Settings); paused while the page is hidden", () => {
    expect(GLASS_CSS).toContain('.agent-glass[data-state="working"]::before { animation: gl-pool');
    expect(GLASS_CSS).toMatch(/@keyframes gl-pool \{ 0%, 100% \{ opacity: [0-9.]+; \} 50% \{ opacity: 1; \} \}/);
    expect(GLASS_CSS).toContain('@media (prefers-reduced-motion: reduce) { :root:not([data-motion="full"]) .agent-glass[data-state="working"]::before, :root:not([data-motion="full"]) .agent-glass[data-state="working"]::after { animation: none; } }');
    expect(GLASS_CSS).toContain(':root[data-motion="reduce"] .agent-glass[data-state="working"]::before, :root[data-motion="reduce"] .agent-glass[data-state="working"]::after { animation: none; }');
    expect(GLASS_CSS).toContain(":root[data-hidden] .agent-glass::before, :root[data-hidden] .agent-glass::after { animation-play-state: paused; }");
    // Nothing else in it moves: its two breaths and its nudge, and the rules that still them.
    expect(GLASS_CSS.match(/animation:/g)).toHaveLength(7);
  });

  test("one that waits on you knocks three times, then rests: a knock through its turns at the start of each 4 s; still where motion is reduced; paused while the page is hidden", () => {
    expect(GLASS_NUDGE.count).toBe(3);
    expect(GLASS_CSS).toContain(`.agent-glass[data-nudge] { animation: gl-nudge ${GLASS_NUDGE.every}ms ease-in-out ${GLASS_NUDGE.count}; }`);
    expect(GLASS_CSS).not.toMatch(/gl-nudge[^;]*infinite/);
    expect(GLASS_CSS).toContain("@keyframes gl-nudge { 0% { transform: rotate(0deg); } 3.75% { transform: rotate(-7deg); } 7.5% { transform: rotate(7deg); } 11.25% { transform: rotate(-3.5deg); } 15%, 100% { transform: rotate(0deg); } }");
    expect(GLASS_CSS).toContain(':root[data-motion="reduce"] .agent-glass[data-nudge] { animation: none; }');
    expect(GLASS_CSS).toContain('@media (prefers-reduced-motion: reduce) { :root:not([data-motion="full"]) .agent-glass[data-nudge] { animation: none; } }');
    expect(GLASS_CSS).toContain(":root[data-hidden] .agent-glass { animation-play-state: paused; }");
  });


  test("each ramp's edge and depth are said once, by its name, never in a face's own style: the ramp's own colours at core's opacities", () => {
    const hex = (c: string, a: number) => `${c}${Math.round(a * 255).toString(16).padStart(2, "0")}`;
    for (const ramp of GLASS_RAMPS) {
      const f = glassFinish(ramp);
      expect(GLASS_CSS).toContain(`.agent-glass[data-ramp="${ramp.id}"] { --gl-edge: light-dark(${hex(f.edge.color.light, f.edge.opacity.light)}, ${hex(f.edge.color.dark, f.edge.opacity.dark)}); --gl-depth: light-dark(${hex(f.depth.color.light, f.depth.opacity.light)}, ${hex(f.depth.color.dark, f.depth.opacity.dark)}); }`);
    }
    // Still: nothing of it moves (the stylesheet's animations are its breaths and its nudge, as before).
    expect(GLASS_CSS.match(/animation:/g)).toHaveLength(7);
  });

  test("its glow follows the page's theme by itself: the pool on a dark page, the shadow on a light one", () => {
    expect(GLASS_CSS).toContain('@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --gl-dark: 1; } }');
    expect(GLASS_CSS).toContain(':root[data-theme="dark"] { --gl-dark: 1; }');
    for (const state of ["working", "needs", "failed"] as const) expect(GLASS_CSS).toContain(`light-dark(${GLASS_DOT.colors[state].light}, ${GLASS_DOT.colors[state].dark})`);
  });
});
