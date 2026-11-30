import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GLASS_CSS } from "./ui/glass.ts";

/* The app's stylesheet, as rules: a selector list and its declarations. */
const css = readFileSync(join(import.meta.dir, "index.html"), "utf8").match(/<style>([^]*?)<\/style>/)![1]!;
const rules = [...css.replace(/\/\*[^]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
  selectors: selectors!.split(",").map((s) => s.trim().replace(/\s+/g, " ")),
  body: body!,
}));

/* The same rules with the @media conditions they sit in, for what a given screen sees. */
interface Placed { selectors: string[]; body: string; media: string[] }
function placed(text: string, media: string[] = []): Placed[] {
  const out: Placed[] = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("{", at);
    if (open < 0) break;
    const prelude = text.slice(at, open).trim();
    let depth = 1, end = open + 1;
    for (; depth > 0 && end < text.length; end++) depth += text[end] === "{" ? 1 : text[end] === "}" ? -1 : 0;
    const inside = text.slice(open + 1, end - 1);
    if (prelude.startsWith("@media")) out.push(...placed(inside, [...media, prelude.slice(6).trim()]));
    else if (!prelude.startsWith("@")) out.push({ selectors: prelude.split(",").map((s) => s.trim().replace(/\s+/g, " ")), body: inside, media });
    at = end;
  }
  return out;
}
/* (With the rules the agents' glass brings as it is first drawn, ui/glass.ts', which the same rules hold.) */
const all = placed((css + GLASS_CSS).replace(/\/\*[^]*?\*\//g, ""));

interface Screen { width: number; touch: boolean }
/** Whether a media query holds on a screen: width and pointer are known; anything else might hold, so it's taken to. */
const holds = (query: string, screen: Screen) =>
  query.split(",").some((either) =>
    either.split(/\band\b/).every((part) => {
      const [, feature, value] = part.match(/\(\s*([\w-]+)\s*:\s*([^)]+)\)/) ?? [];
      if (feature === "max-width") return screen.width <= parseFloat(value!);
      if (feature === "min-width") return screen.width >= parseFloat(value!);
      if (feature === "pointer") return value!.trim() === (screen.touch ? "coarse" : "fine");
      if (feature === "hover") return value!.trim() === (screen.touch ? "none" : "hover");
      return !/^\s*print\s*$/.test(part);
    }),
  );

/** A font size as a screen computes it, in px: the root's custom properties, calc() sums. */
function px(value: string, vars: Map<string, string>): number {
  const resolved = value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => vars.get(name) ?? "NaN");
  if (resolved.includes("var(")) return px(resolved, vars);
  const sum = resolved.replace(/^calc\((.*)\)$/, "$1").replace(/px/g, "");
  if (!/^[\d.\s+-]+$/.test(sum)) return Number.NaN;
  return sum.split(/\s+(?=[+-]\s)/).reduce((total, term) => total + Number(term.replace(/\s+/g, "")), 0);
}

describe("the stylesheet", () => {
  test("on a phone or a touch screen, no field the keyboard opens for is under 16px (iOS zooms the page into one that is)", () => {
    const field = /(^|[\s>+~])(input|textarea|select)(?![\w-])(?!\[type="(range|checkbox|radio)"\])|\.(input|textarea|select)(?![\w-])/;
    for (const screen of [{ width: 390, touch: true }, { width: 1024, touch: true }, { width: 800, touch: false }] satisfies Screen[]) {
      const seen = all.filter((rule) => rule.media.every((query) => holds(query, screen)));
      const vars = new Map<string, string>();
      for (const rule of seen.filter((r) => r.selectors.includes(":root"))) {
        for (const [, name, value] of rule.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) vars.set(name!, value!.trim());
      }
      const small: string[] = [];
      for (const rule of seen) {
        const targets = rule.selectors.filter((s) => field.test(s.split(/::?(?=placeholder|-webkit|-moz|-ms)/)[0]!) && !/::|:(hover|focus|disabled)/.test(s));
        if (!targets.length) continue;
        const size = rule.body.match(/(?:^|;)\s*font-size\s*:\s*([^;]+)/)?.[1] ?? rule.body.match(/(?:^|;)\s*font\s*:\s*(?:[\d]{3}\s+)?((?:var\([^)]+\)|calc\([^;]*?\)|[\d.]+px))/)?.[1];
        if (!size || /inherit/.test(size)) continue;
        const computed = px(size.trim(), vars);
        if (!(computed >= 16)) small.push(`${targets.join(", ")}: ${size.trim()} = ${computed}px`);
      }
      // (A phone is under 768 px, where the list is its home; a touch screen of any width is one too.)
      expect({ screen, small }).toEqual({ screen, small: screen.touch || screen.width < 768 ? [] : small });
    }
  });

  test("a double tap never zooms the page (pinching still does), and holding a button, a task's row or a filter brings up no link preview and selects nothing", () => {
    const declares = (selector: string, declaration: RegExp) => all.some((rule) => rule.media.length === 0 && rule.selectors.includes(selector) && declaration.test(rule.body));
    expect(declares("html", /touch-action:\s*manipulation/)).toBe(true);
    // Safari reads only the prefixed user-select.
    for (const control of [".btn", ".work-row", ".home-filter", ".selector-trigger", ".roster-row", ".roster-needs", ".roster-place"]) {
      expect([control, declares(control, /-webkit-touch-callout:\s*none/), declares(control, /-webkit-user-select:\s*none/)]).toEqual([control, true, true]);
    }
  });

  test("with the keyboard up, nothing keeps clear the home indicator's strip: the keyboard covers it", () => {
    // Seen in the iOS 26.1 simulator: the chat's message box stood the inset's 34 px above the keyboard.
    expect(all.some((rule) => rule.media.length === 0 && rule.selectors.includes(':root[data-keyboard="open"]') && /--safe-bottom:\s*0px/.test(rule.body))).toBe(true);
  });

  test("what a finger presses answers at once: a task's row, the roster's rows (your agent, an agent, a room, what needs you, a place), \"N more\", a fold and More's rows look pressed", () => {
    const pressed = (selector: string) => all.some((rule) => rule.selectors.some((s) => s === `${selector}:active`));
    for (const control of [".work-row", ".roster-row", ".roster-needs", ".roster-place", ".home-needs-more", ".home-fold", ".rows > a.item", ".suggestion"]) expect([control, pressed(control)]).toEqual([control, true]);
  });

  test("on a phone, the palette's field lies exactly over the search button at the top bar's end (which grows into it), and a page lines up with the top bar at either side", () => {
    const phone: Screen = { width: 390, touch: true };
    const seen = all.filter((rule) => rule.media.every((query) => holds(query, phone)));
    // A phone held upright: no inset at the sides; the status bar's is the same for the bar and the palette.
    const vars = new Map([["--safe-top", "0px"], ["--safe-right", "0px"], ["--safe-left", "0px"]]);
    for (const rule of seen.filter((r) => r.selectors.includes(":root") || r.selectors.includes("dialog.palette"))) {
      for (const [, name, value] of rule.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) if (!name!.startsWith("--safe-")) vars.set(name!, value!.trim());
    }
    const declared = (selector: string, property: string) =>
      seen.filter((r) => r.selectors.includes(selector)).map((r) => r.body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1]?.trim()).filter(Boolean).at(-1) ?? "";
    // A shorthand's parts (a calc() is one part); a length as arithmetic once its custom properties are filled in.
    const parts = (shorthand: string) => shorthand.match(/(?:[^\s(]+|\((?:[^()]|\([^()]*\))*\))+/g) ?? [];
    const length = (expression: string): number => {
      let e = expression;
      while (e.includes("var(")) e = e.replace(/var\((--[\w-]+)\)/g, (_, name: string) => vars.get(name) ?? "NaN");
      e = e.replace(/calc\(/g, "(").replace(/([\d.]+)vw/g, (_, n: string) => String((Number(n) * phone.width) / 100)).replace(/px/g, "");
      return /^[\d.\s+\-*/()]+$/.test(e) ? Number(Function(`return ${e}`)()) : Number.NaN;
    };
    const control = length("var(--control-h)");
    const button = { top: (length("var(--topbar-h)") - control) / 2, height: control, right: length(parts(declared(".topbar", "padding"))[1]!) };
    const field = { top: length(declared("dialog.palette", "margin-top")), height: length(declared("dialog.palette .palette-input", "height")), right: (phone.width - length(declared("dialog.palette", "width"))) / 2 };
    expect(field).toEqual(button);
    // (Its "…" sits where the top bar's does, at the same distance from either edge.)
    const sides = (selector: string) => { const p = parts(declared(selector, "padding")); return [p[1], p[3]]; };
    expect(sides("main.view")).toEqual(sides(".topbar"));
  });

  test("the bars at the top are solid, so the top of the app is one flat colour however the page under them scrolls", () => {
    // They were frosted glass: what scrolled under them showed through, blurred, as a grey haze just below the status
    // bar, which iOS paints solid in the page's colour (seen in the iOS 26.1 simulator, 15 Nov).
    for (const bar of [".topbar", ".thread-head", ".chat-head::before", ".tl-day"]) {
      const declared = all.filter((r) => r.selectors.includes(bar));
      const ground = declared.map((r) => r.body.match(/(?:^|;)\s*background\s*:\s*([^;]+)/)?.[1]?.trim()).filter(Boolean).at(-1);
      expect([bar, ground, declared.some((r) => /backdrop-filter/.test(r.body))]).toEqual([bar, "var(--bg)", false]);
    }
  });

  test("a text field that drops the browser's focus ring shows focus another way", () => {
    const unringed = rules.filter((r) => /outline:\s*none/.test(r.body)).flatMap((r) => r.selectors.filter((s) => /(^| )(input|textarea)$/.test(s)));
    const focusStyled = (field: string) => {
      const container = field.replace(/ (input|textarea)$/, "");
      return rules.some((r) => r.selectors.some((s) => s.startsWith(`${field}:focus`) || s === `${container}:focus-within`));
    };
    expect(unringed.filter((field) => !focusStyled(field))).toEqual([]);
  });

  test("with the keyboard up, the palette ends above it, so its last result can be reached", () => {
    // Seen in the iOS 26.1 simulator: iOS keeps the page full height under its keyboard, and the palette's lower part,
    // its last results with it, stood behind the keyboard. The palette measures the room above it (palette.ts).
    for (const screen of [{ width: 390, touch: true }, { width: 1024, touch: true }] satisfies Screen[]) {
      const heights = all.filter((r) => r.media.every((q) => holds(q, screen)) && r.selectors.includes("dialog.palette")).map((r) => r.body.match(/(?:^|;)\s*max-height\s*:\s*([^;]+)/)?.[1]?.trim()).filter(Boolean);
      expect([screen, heights.at(-1)?.includes("var(--room")]).toEqual([screen, true]);
    }
  });

  test("the palette's field keeps its height however long the list under it", () => {
    // The palette is a column with a height cap, and what may shrink in one does: with every command listed, it squeezed
    // the field from 54 px to 27 px, the text against its top and the focus line under it (seen in Chrome, 15 Nov).
    const keeps = rules.some((r) => r.selectors.includes(".palette-input") && /(?:^|;)\s*(?:flex\s*:\s*none|flex-shrink\s*:\s*0)\s*(?:;|$)/.test(r.body));
    expect(keeps).toBe(true);
  });

  test("where motion is reduced, nothing goes on moving: every animation that repeats, or takes a breath, is taken away", () => {
    // (Durations become near nothing where motion is reduced, which ends what runs once; what repeats is taken away
    // instead, as a loop made near instant would flicker. A spinner turns on: it is what says work is under way.)
    const lasting = /infinite|var\(--d-(breath|sweep)\)/;
    const moving = all.filter((r) => r.media.length === 0 && /(?:^|;)\s*animation(?:-name)?\s*:/.test(r.body) && lasting.test(r.body)).flatMap((r) => r.selectors);
    const stilled = (selector: string, by: string, media: (m: string[]) => boolean) =>
      all.some((r) => media(r.media) && r.selectors.includes(`${by} ${selector}`) && /(?:^|;)\s*animation\s*:\s*none\s*(?:;|$)/.test(r.body));
    const unstilled = moving
      .filter((selector) => selector !== ".spinner")
      .filter(
        (selector) =>
          !stilled(selector, ':root[data-motion="reduce"]', (m) => m.length === 0) ||
          !stilled(selector, ':root:not([data-motion="full"])', (m) => m.length === 1 && /prefers-reduced-motion:\s*reduce/.test(m[0]!)),
      );
    expect(moving.length).toBeGreaterThan(2);
    expect(unstilled).toEqual([]);
  });

  test("nothing animates at rest: what repeats for ever says only that something is loading, being written or worked on", () => {
    // (Your word, 26 November 2026: a hyper-modern interface with nothing animating at rest. A state's dot is lit, still;
    // the banner's line of light passes once as it tries again. Loading and writing are not rest, nor is an agent's work:
    // a working agent's light breathes, by opacity alone, the lead's call for the glass of 27 November 2026.)
    const ALLOWED = [".spinner", ".skeleton::after", ".caret", ".boot img", '.agent-glass[data-state="working"]::before', '.agent-glass[data-state="working"]::after'];
    const forever = all.filter((r) => /(?:^|;)\s*animation(?:-iteration-count)?\s*:[^;]*\binfinite\b/.test(r.body)).flatMap((r) => r.selectors);
    expect(forever.filter((selector) => !ALLOWED.includes(selector))).toEqual([]);
  });
});

describe("the look: monochrome, with colour only for the agents and for what went wrong", () => {
  /* Each colour token as the page's root declares it, light and dark (`light-dark(a, b)`, or one colour for both). */
  const root = rules.filter((r) => r.selectors.includes(":root")).map((r) => r.body).join(";");
  const tokens = new Map<string, [string, string]>();
  for (const [, name, value] of root.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
    const both = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/.exec(value!.trim());
    tokens.set(name!, both ? [both[1]!, both[2]!] : [value!.trim(), value!.trim()]);
  }
  /* A colour as [r, g, b] (0–255), from #rrggbb or rgb(r g b / a); null for anything else (a var, a gradient). */
  const rgb = (text: string): [number, number, number] | null => {
    const hex = /^#([0-9a-f]{6})$/i.exec(text.trim());
    if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as [number, number, number];
    const fn = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)/.exec(text.trim());
    return fn ? [Number(fn[1]), Number(fn[2]), Number(fn[3])] : null;
  };
  /* How far a colour is from grey: its channels' spread (0 is a pure grey; the page's zinc greys lean up to 9 to blue). */
  const spread = (c: [number, number, number]) => Math.max(...c) - Math.min(...c);

  test("every colour of the chrome is ink, paper or a grey, in light and in dark: at work, what needs you and what's done included", () => {
    // (26 November 2026, the owner: "monochrome, with colour kept for the agents"; gold, amber, cream, blue at work and
    // green done all go. The red of what went wrong is the one colour the app has of its own.)
    // (A chart's series colours, --viz-*, are what it shows: data, not the chrome.)
    const red = new Set(["--danger", "--danger-soft", "--danger-fill", "--failed"]);
    const coloured: string[] = [];
    for (const [name, pair] of tokens) {
      if (red.has(name) || name.startsWith("--viz-")) continue;
      for (const value of pair) {
        const c = rgb(value);
        if (c && spread(c) > 12) coloured.push(`${name}: ${value}`);
      }
    }
    expect(coloured).toEqual([]);
    for (const name of ["--work", "--needs", "--ok", "--warn"]) expect(tokens.has(name)).toBe(true);
  });

  test("the red is red, in light and in dark, and what failed is the same red as what can't be undone", () => {
    for (const name of ["--danger", "--failed"]) {
      for (const value of tokens.get(name)!) {
        const [r, g, b] = rgb(value)!;
        expect(r - Math.max(g, b)).toBeGreaterThan(80);
      }
    }
    expect(tokens.get("--failed")).toEqual(tokens.get("--danger")!);
  });
});

describe("the welcome under a new chat", () => {
  test("its recent chats, what happened while you were away and what it asks stand in one column of 520 px, the away card padded as a card is", () => {
    const flat = css.replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, " ");
    const body = (selector: string) => all.filter((rule) => rule.media.length === 0 && rule.selectors.includes(selector)).map((rule) => rule.body).join(";");
    expect(body(".recent-chats")).toContain("width: min(100%, 520px)");
    // The away card's host is a flex item of the centred hero: unless it takes the column's width, the card shrinks to its words.
    expect(body(".away-host")).toContain("width: min(100%, 520px)");
    expect(body(".away")).toMatch(/padding: var\(--card-pad\)/);
    expect(body(".primary-asks")).toContain("max-width: 520px");
    expect(flat).not.toMatch(/\.primary-asks \{[^}]*max-width: 640px/);
  });
});

describe("the card of the tasks a chat gave", () => {
  test("a row's end (its pull request, Working) stands on its agent's name's line, not at the row's top edge", () => {
    const value = (selector: string, property: string) => {
      const found = all.filter((rule) => rule.media.length === 0 && rule.selectors.includes(selector)).map((rule) => new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`).exec(rule.body)?.[1]?.trim()).filter(Boolean);
      return found.at(-1) ?? "";
    };
    const n = (text: string) => parseFloat(text);
    // The name and its line are a block centred in the row: the name's line starts this far down.
    const text = n(value(".given-name", "line-height")) + n(value(".given-text", "gap")) + n(value(".given-line", "line-height"));
    const nameTop = (n(value(".given-row", "height")) - text) / 2;
    expect(value(".given-end", "align-self")).toBe("start");
    expect([n(value(".given-end", "margin-top")), n(value(".given-end", "line-height"))]).toEqual([nameTop, n(value(".given-name", "line-height"))]);
  });
});

describe("a task's row on Work", () => {
  test("says its age quietly, in the meta grey at body weight, never louder than how it stands", () => {
    const age = all.filter((rule) => rule.media.length === 0 && rule.selectors.some((s) => s.endsWith(".work-l2-stands > .work-age")));
    const body = age.map((rule) => rule.body).join(";");
    expect(body).toMatch(/color:\s*var\(--text-3\)/);
    expect(body).toMatch(/font-weight:\s*400/);
  });
});

describe("a desk's chat header", () => {
  test("has no Needs-you button of its own while the sidebar beside it shows Needs you with its count (one ink count a screen); folded, it has", () => {
    const desk: Screen = { width: 1280, touch: false };
    const hiding = all.filter((rule) => rule.selectors.some((s) => s.endsWith(".chat-head .chat-inbox")) && rule.media.every((query) => holds(query, desk)) && /display:\s*none/.test(rule.body));
    const selectors = hiding.flatMap((rule) => rule.selectors.filter((s) => s.endsWith(".chat-inbox")));
    // Hidden where the sidebar shows...
    expect(selectors.length).toBeGreaterThan(0);
    // ...and only there: a folded sidebar (or none) leaves the header's button as the way to what needs you.
    for (const selector of selectors) expect([selector, selector.includes(':not([data-sidebar="collapsed"])') && selector.includes(":not([data-sidebar-none])")]).toEqual([selector, true]);
  });
});

describe("a phone's list", () => {
  test("sets your agent's row, pinned at its top, apart with a subtle tint, a card's ground, as Android's (the polish plan's item 8); the row you are on keeps its mark", () => {
    const pinned = all.filter((rule) => rule.media.length === 0 && rule.selectors.some((s) => s.startsWith(".roster[data-phone] .roster-primary > .roster-row")));
    expect(pinned.some((rule) => rule.selectors.some((s) => s.includes(':not([aria-current="page"])')) && /background: var\(--surface-2\)/.test(rule.body))).toBe(true);
  });
});

describe("Settings' list of groups", () => {
  test("names each group alone, its icon and its name, on a phone as on a desk (the iPhone's list; Grok-level simplicity)", () => {
    const hidden = (screen: Screen) =>
      all.some((rule) => rule.selectors.includes(".settings-groups .item-sub") && rule.media.every((query) => holds(query, screen)) && /display:\s*none/.test(rule.body));
    expect([hidden({ width: 390, touch: true }), hidden({ width: 1280, touch: false })]).toEqual([true, true]);
  });
});

describe("a run's timeline on a narrow screen", () => {
  test("below 440 px of its own width only its first and last marks are shown, so their words never run together", () => {
    const flat = css.replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, " ");
    expect(flat).toMatch(/\.rt \{[^}]*container-type: inline-size;/);
    expect(flat).toMatch(/@container \(max-width: 440px\) \{ \.rt-tick:not\(\[data-at="0"\]\):not\(\[data-at="1"\]\) \{ display: none; \} \}/);
  });
});

describe("type: mono for machine values alone (DESIGN.md, Type)", () => {
  test("an eyebrow is in the sans, capitals tracked as the palette's group labels are, never the mono face", () => {
    const flat = css.replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, " ");
    const eyebrow = /\.eyebrow \{([^}]*)\}/.exec(flat)![1]!;
    expect(eyebrow).toContain("var(--font-sans)");
    expect(eyebrow).not.toContain("--font-mono");
    expect(eyebrow).toContain("text-transform: uppercase");
    expect(flat).toMatch(/--track-eyebrow: 0\.06em;/);
    // A desk's sidebar's section heads are eyebrows: the sans, as above.
    expect(/\.desk-heading > a \{([^}]*)\}/.exec(flat)![1]!).not.toContain("--font-mono");
    // A check's result word (PASSED, FAILED) is a word, not a machine value: the sans too.
    expect(/\.ps-word \{([^}]*)\}/.exec(flat)![1]!).not.toContain("--font-mono");
  });
});

// The desk with fresh eyes, 30 November 2026: a chat's title bar was 62 px, a task's 48 and an agent's 53, so the line under
// it jumped 14 px as you went from one thread to the next.
describe("a desk's title bars", () => {
  test("are one height, a chat's, a task's and an agent's: 52 px with the line under it (DESIGN.md, Shell)", () => {
    for (const width of [1024, 1440]) {
      const seen = all.filter((rule) => rule.media.every((query) => holds(query, { width, touch: false })));
      const last = (selector: string, property: string) => seen.filter((r) => r.selectors.includes(selector)).map((r) => r.body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1]?.trim()).filter(Boolean).at(-1);
      const bars = [".chat-head", ".thread-head", ".team-head"].map((bar) => [bar, last(bar, "height"), last(bar, "min-height"), last(bar, "padding-top"), last(bar, "padding-bottom")]);
      expect(bars).toEqual([".chat-head", ".thread-head", ".team-head"].map((bar) => [bar, "calc(var(--safe-top) + var(--bar-h))", "0", "var(--safe-top)", "0"]));
    }
    expect(all.some((r) => r.selectors.includes(":root") && /--bar-h:\s*52px/.test(r.body))).toBe(true);
    // Nothing the Mac app's window says of one of them makes it another height there.
    expect(all.filter((r) => r.selectors.some((s) => /\.(chat|thread|team)-head$/.test(s) && s.includes("data-shell")) && /(?:^|;)\s*(min-)?height\s*:/.test(r.body)).map((r) => r.selectors)).toEqual([]);
  });
});

// The desk with fresh eyes, 30 November 2026: 56 px stood between your words and their answer and 60 between that and your
// next, most of them kept for buttons that show under the pointer alone; a desk 900 px high held 1.9 exchanges.
describe("a conversation's density on a desk", () => {
  const desk = all.filter((rule) => rule.media.every((query) => holds(query, { width: 1440, touch: false })));
  const last = (selector: string, property: string) => desk.filter((r) => r.selectors.includes(selector)).map((r) => r.body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1]?.trim()).filter(Boolean).at(-1);

  test("a turn's buttons lie in the gap under it, which is as tall as they are, and take no room of their own", () => {
    expect([last(".thread", "gap"), last(".turn-actions", "min-height")]).toEqual(["28px", "28px"]);
    expect([last(".turn:not(.last) .turn-actions", "position"), last(".turn:not(.last) .turn-actions", "top")]).toEqual(["absolute", "100%"]);
    for (const holder of [".turn-col", ".turn.assistant .turn-body"]) expect([holder, last(holder, "position")]).toEqual([holder, "relative"]);
  });

  test("a touch screen's keep theirs in the flow: nothing there shows under a pointer", () => {
    const touch = all.filter((rule) => rule.media.every((query) => holds(query, { width: 1180, touch: true })));
    expect(touch.some((r) => r.selectors.includes(".turn:not(.last) .turn-actions") && /position:\s*absolute/.test(r.body))).toBe(false);
  });
});

// The desk with fresh eyes, 30 November 2026: with the sidebar's rows more than its height, Needs you, the one row that is
// a flex item of what scrolls, was squeezed to 20 px beside rows of 30.
test("a desk's sidebar scrolls what doesn't fit: nothing in it is squeezed to make room", () => {
  const body = all.filter((r) => r.selectors.includes(".desk-body > *"));
  expect(body.some((r) => r.media.length === 0 && /(?:^|;)\s*flex\s*:\s*none/.test(r.body))).toBe(true);
});

// The lead's word, 30 November 2026: an empty box's Steer was white on grey (3.1:1 on a light page), louder than the words
// beside it. One that can't be pressed is drawn quiet, and its words are still read.
describe("a primary button that can't be pressed", () => {
  test("is the quiet grey an empty message box's Send is, its words at 4.5:1 and more on it, light and dark", () => {
    const body = all.filter((r) => r.media.length === 0 && r.selectors.includes(".btn.primary:disabled")).map((r) => r.body).join(";");
    expect(body).toMatch(/background:\s*var\(--surface-3\)/);
    expect(body).toMatch(/color:\s*var\(--text-3\)/);
    expect(body).toMatch(/opacity:\s*1/);
    const token = (name: string) => css.match(new RegExp(`--${name}:\\s*light-dark\\((#[0-9a-f]{6}),\\s*(#[0-9a-f]{6})\\)`))!.slice(1, 3);
    const luminance = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
    const ratio = (a: string, b: string) => ((x, y) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05))(luminance(a), luminance(b));
    const [fg, bg] = [token("text-3"), token("surface-3")];
    for (const theme of [0, 1]) expect(ratio(fg[theme]!, bg[theme]!)).toBeGreaterThanOrEqual(4.5);
  });
});

// The lead's word, 30 November 2026: a plan's marks stood 6 px above their words, and its list 20 px in from the answer's edge.
test("a plan's steps in an answer are the app's own list: its marks on their words' line, none of a list's own margins", () => {
  const rule = (selector: string) => all.filter((r) => r.media.length === 0 && r.selectors.includes(selector)).map((r) => r.body).join(";");
  // (An answer's lists and what follows in an item have margins of their own, .md ol and .md li > * + *: these are theirs back.)
  expect(rule(".md .viz-steps")).toMatch(/padding:\s*0/);
  expect(rule(".md .viz-steps li + li")).toMatch(/margin-top:\s*0/);
  expect(rule(".md .viz-steps li > *")).toMatch(/margin-top:\s*0/);
  expect(rule(".md .viz-steps li > svg")).toMatch(/margin-top:\s*3px/);
  expect(rule(".md .viz-steps li > .viz-todo")).toMatch(/margin-top:\s*3px/);
});

// The lead's word, 30 November 2026: the rules under what needs you ran from 478 to 1,230 px, the work's from 474 to 1,234.
test("Work's two lists are one column: their rules the page's width, their words in from it alike", () => {
  const value = (selector: string, property: string) => all.filter((r) => r.media.length === 0 && r.selectors.includes(selector)).map((r) => r.body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1]?.trim()).filter(Boolean).at(-1);
  expect(value(".home-needs", "margin")).toBe("0 0 var(--sp-5)");
  const inset = "calc(var(--sp-4) + var(--safe-right))";
  for (const row of [".home-needs > .home-needs-head", ".home-needs > .decision", ".home-needs > .home-needs-more"]) expect([row, value(row, "padding-inline")]).toEqual([row, `calc(var(--sp-4) + var(--safe-left)) ${inset}`]);
  expect(value(".home-work-rows > .work-row", "padding")).toBe(`10px ${inset} 11px calc(var(--sp-4) + var(--safe-left))`);
});

// The lead's word, 30 November 2026: the sidebar cut titles early. Measured: of a 251 px row a title had 160 px, its time 23;
// the rest was the indent of a thread under its project (26 px, which your agent's own chats had too, under nothing) and the
// gaps. Seven of eleven titles were cut, three of them to the same words.
describe("a desk's sidebar's titles", () => {
  const value = (selector: string, property: string) => all.filter((r) => r.selectors.includes(selector) && r.media.every((query) => holds(query, { width: 1440, touch: false }))).map((r) => r.body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))?.[1]?.trim()).filter(Boolean).at(-1);

  test("have the room a wide window has: the sidebar is 268 px on the narrowest desk and 316 from 1,440", () => {
    expect(value(":root", "--sidebar-w")).toBe("clamp(268px, 22vw, 316px)");
    expect(Math.min(316, Math.max(268, 0.22 * 1024))).toBe(268);
    expect(Math.min(316, Math.max(268, 0.22 * 1440))).toBe(316);
    // (And beside it, at 1440, the pages keep their columns: three of a wide grid, five of the agents' board.)
    const page = 1440 - 316 - 2 * 32;
    for (const [grid, columns, gap] of [[".grid.wide", 3, 12], [".board", 5, 16]] as const) expect(columns * Number(/(\d+)px\)?, 1fr/.exec(value(grid, "grid-template-columns")!)![1]) + (columns - 1) * gap).toBeLessThanOrEqual(page);
  });

  test("and nothing held beside them that isn't there: a time as wide as it is, gaps of six, a thread 22 px in and no further", () => {
    expect([value(".desk-meta", "flex"), value(".desk-meta", "min-width")]).toEqual(["none", undefined]);
    expect([value(".desk-row", "gap"), value(".desk-row", "padding")]).toEqual(["6px", "0 6px 0 var(--sp-2)"]);
    expect(value('.desk-row[data-depth="1"]', "padding-left")).toBe("22px");
  });
});

// (Seen on 30 November 2026: "Gave up" 2 px under the time beside it, on every row of Work.)
test("a row's word stands on the line its age does: by its letters, never by the dot before them", () => {
  const rule = (selector: string) => all.filter((r) => r.media.length === 0 && r.selectors.includes(selector)).map((r) => r.body).join(";");
  expect(rule(".work-l2-stands")).toMatch(/align-items:\s*baseline/);
  expect(rule(".work-word")).toMatch(/align-items:\s*baseline/);
  // (The dot, or the tick, keeps to the middle of them, out of their line.)
  for (const mark of [".work-word > .dot", ".work-word > svg"]) expect([mark, rule(mark)]).toEqual([mark, expect.stringMatching(/align-self:\s*center/)]);
});
