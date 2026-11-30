import { expect, test } from "bun:test";
import { argText, changeWords, chosenClasses, idFor, packageRef, publisherWords, reachWords, remoteAuth, runsParts, shortDigest } from "./packages.ts";

/* A package's MCP server in words (lib/packages.ts): what Add a connector, a review and a package's card say. */

test("a package as you'd name it, and an id from a registry's name", () => {
  expect(packageRef({ registry: "npm", name: "@example/notes-mcp", version: "1.0.0" })).toBe("npm:@example/notes-mcp@1.0.0");
  expect(packageRef({ registry: "pypi", name: "notes-mcp", version: "1.0" })).toBe("pypi:notes-mcp==1.0");
  expect(packageRef({ registry: "oci", name: "ghcr.io/example/notes", version: "1.0.0" })).toBe("oci:ghcr.io/example/notes:1.0.0");
  expect(idFor("io.github.modelcontextprotocol/server-everything")).toBe("everything");
  expect(idFor("io.github.example/notes-mcp")).toBe("notes");
  expect(idFor("com.example/9lives")).toBe("lives");
  expect(idFor("com.example/___")).toBe("server");
});

test("who publishes it is said as the registry checked it, and what it may reach as its risk", () => {
  expect(publisherWords({ namespace: "io.github.example-org", verified: "github", who: "example-org" }).label).toBe("GitHub · example-org");
  expect(publisherWords({ namespace: "com.example", verified: "domain", who: "example.com" }).title).toContain("controls example.com");
  expect(reachWords([])).toMatchObject({ label: "No network", tone: "ok" });
  expect(reachWords(["https://api.example.test"])).toMatchObject({ label: "Only api.example.test", tone: "warn" });
  expect(shortDigest(`sha512-${"A".repeat(86)}==`)).toBe(`sha512-${"A".repeat(13)}…AAAA==`);
});

test("what an update changes, each in a few words", () => {
  const same = { version: null, digest: false, lock: false, command: null, args: null, limits: false, reach: { added: [], removed: [] }, env: { added: [], removed: [], changed: [] }, added: [], changed: [], removed: [] };
  expect(changeWords(same)).toEqual([]);
  expect(changeWords({ version: ["1.0.0", "1.1.0"], digest: true, lock: true, command: ["notes", null], args: [[], ["--all", "x"]], limits: true, reach: { added: ["https://api.example.test"], removed: ["https://old.example.test"] }, env: { added: ["TOKEN"], removed: ["OLD"], changed: ["KEY"] }, added: ["new_tool"], changed: ["read_note", "write_note"], removed: ["old_tool"] })).toEqual([
    "Version 1.0.0 → 1.1.0",
    "A new digest: other code",
    "Other dependencies",
    "Started by its own command, not notes",
    "Its arguments: \"--all\" \"x\" (were none)",
    "Other caps",
    "Reaches api.example.test too",
    "No longer reaches old.example.test",
    "Takes TOKEN too",
    "No longer takes OLD",
    "KEY is another secret, or optional where it wasn't",
    "new_tool is new",
    "read_note isn't what you reviewed",
    "write_note isn't what you reviewed",
    "old_tool is gone",
  ]);
});

test("an id is made of any name in time that grows as it does", () => {
  const took = (n: number) => {
    const name = `x/${"a-".repeat(n)}${"-".repeat(n)}b${"-".repeat(n)}`;
    const at = performance.now();
    idFor(name);
    return performance.now() - at;
  };
  took(1_000);
  expect(took(200_000) < 500 ? "in under 500 ms" : "long").toBe("in under 500 ms");
  expect(idFor("x/notes---")).toBe("notes");
  expect(idFor(`x/${"a".repeat(39)}-b`)).toBe("a".repeat(39));
});

test("the classes your yes sends: each you chose, where it isn't the one shown", () => {
  const tools = [{ name: "read_note", class: "outward" as const, claims: "read" as const }, { name: "wipe", class: "delete" as const, claims: "delete" as const }, { name: "mine", class: "read" as const, claims: "modify" as const }];
  expect(chosenClasses(tools, {}, {})).toEqual({});
  expect(chosenClasses(tools, { read_note: "read", wipe: "delete", mine: "read" }, {})).toEqual({ read_note: "read" });
  expect(chosenClasses(tools, { read_note: "read" }, { read_note: "outward", wipe: "read" })).toEqual({ wipe: "read" });
});

test("a hosted server's key, as the registry says of its headers", () => {
  const remote = (headers: { name: string; secret: boolean; required: boolean }[]) => ({ url: "https://mcp.example.test/mcp", transport: "streamable-http" as const, headers });
  expect(remoteAuth(remote([]))).toEqual({ auth: "none" });
  expect(remoteAuth(remote([{ name: "Authorization", secret: true, required: true }]))).toEqual({ auth: "bearer" });
  expect(remoteAuth(remote([{ name: "X-API-Key", secret: true, required: true }]))).toEqual({ auth: "header", header: "X-API-Key" });
});

test("an argument is shown in quotes, each of its spaces there", () => {
  expect(argText("--all")).toBe('"--all"');
  expect(argText("a b")).toBe('"a b"');
  // (A page shows a run of plain spaces as one, and none at an end: these are shown as they are.)
  expect(argText("  two  before ").replaceAll("\u00a0", "_")).toMatch(/^"_[ _]two_ before[ _]"$/);
  expect(argText("a   b").replaceAll("\u00a0", " ")).toBe('"a   b"');
  expect(argText("a   b")).not.toMatch(/ {2}/);
});

test("what an image runs: its Entrypoint, then your arguments, or its Cmd where you give none", () => {
  const runs = { entrypoint: ["/app/run", "two words"], cmd: ["serve"], env: [] };
  expect(runsParts(runs, [])).toEqual({ parts: ['"/app/run"', '"two words"', '"serve"'], note: "Its image's Entrypoint and Cmd." });
  expect(runsParts(runs, ["mine"])).toEqual({ parts: ['"/app/run"', '"two words"'], note: "Its image's Entrypoint, then your arguments (its Cmd isn't run)." });
  expect(runsParts({ entrypoint: [], cmd: [], env: [] }, [])).toEqual({ parts: [], note: "Nothing its image says." });
  expect(runsParts({ entrypoint: [], cmd: ["serve"], env: [] }, ["mine"])).toEqual({ parts: [], note: "Your arguments (its Cmd isn't run)." });
});
