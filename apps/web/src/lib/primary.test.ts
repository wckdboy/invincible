import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { PLACES } from "./nav.ts";
import { HARNESS, teamSpeaker } from "./team.ts";
import { namePrimary, primaryName, UNNAMED } from "./primary.ts";

afterEach(() => namePrimary(null));

describe("what your agent is called", () => {
  test("is what its owner named it, as its node says it; Invincible until then", () => {
    expect([UNNAMED, primaryName()]).toEqual(["Invincible", "Invincible"]);
    namePrimary("  Argus ");
    expect(primaryName()).toBe("Argus");
    // (As the apps take it: none, or nothing but spaces, is unnamed; at most forty characters.)
    for (const none of [null, undefined, "", "   "]) {
      namePrimary("Argus");
      namePrimary(none);
      expect(primaryName()).toBe("Invincible");
    }
    namePrimary("🦅".repeat(50));
    expect([...primaryName()].length).toBe(40);
  });

  test("is said wherever its name shows, from that one source: its place, a speaker, the tool its own agents use", () => {
    namePrimary("Argus");
    expect(PLACES.find((place) => place.id === "chat")!.label).toBe("Argus");
    expect(teamSpeaker({ speaker: "primary", speakerName: "" }, [])).toBe("Argus");
    expect(HARNESS.native).toBe("Argus");
  });

  test("a phone's list, a desk's sidebar and its chat's bar take it from there, and none writes it out", async () => {
    const src = new URL("..", import.meta.url).pathname;
    const files = ["views", "lib", "ui", "."].flatMap((dir) => readdirSync(join(src, dir)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => join(dir, name)));
    const written: string[] = [];
    for (const file of files) {
      const text = await Bun.file(join(src, file)).text();
      // (A name on its own, "Your agent", as a label or a title has it; a sentence that begins with it goes on.)
      for (const line of text.split("\n")) if (/(["'`])Your agent( said)?(\1|: \$)/.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line)) written.push(`${file}: ${line.trim().slice(0, 60)}`);
    }
    // (In the disk's own order, which differs between a Mac and Linux: compared as a set.)
    expect(written.sort()).toEqual([
      // (What a memory's badge says of who wrote it: any agent of yours, not this one's name.)
      'views/memory.ts: agent: ["Your agent", "agent", "mark"],',
      // (A running sentence, "Your agent proposes …", the vectors' own.)
      'lib/roster.ts: const named = (snapshot: TeamSnapshot, id: string): string =',
      // (A running sentence, "Your agent gave Hermes, an outside agent, a task.")
      'lib/outside.ts: if (task.state === "asks") return { title: `Send to ${task.a',
      // (An agent you are making, which has no name yet.)
      'ui/avatar.ts: replace(preview, workerAvatar({ id, name: options.name() || ',
    ].sort());
    for (const view of ["sidebar.ts", "desk-nav.ts", "chat.ts", "roster.ts"]) expect((await Bun.file(join(src, "views", view)).text()).includes("primaryName()")).toBe(true);
  });
});
