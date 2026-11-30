import { describe, expect, test } from "bun:test";
import { type BuiltMcpCall, type ConnectorManifest, findSecrets, plainText, redact } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool } from "../src/index.ts";
import { CLEANED_PIECES, cleanValue, keyForms } from "../src/mcp-clean.ts";

/*
 * What an MCP server says is cleaned on the node's own thread: in time in step with how much it said, whatever it said,
 * and within a bound for each answer. Held to what cleaned it before (kept here), which cleaned a value by reading the
 * whole of its name again for each of them.
 */

const KEY = ["correct", "horse", "battery", "staple"].join("-");
const secrets = keyForms(KEY);

/** As it was (a470df51), of what can be seen. */
function before(value: unknown, known: string[], under = ""): unknown {
  if (typeof value === "string" && plainText(value) !== value) return before(plainText(value), known, under);
  if (typeof value === "string") {
    const clean = redact(value, known);
    if (clean === value && under && value.length >= 8 && findSecrets(`${under}="${value.replace(/["\n]/g, "x")}"`).some((f) => f.kind === "password assignment")) return "[redacted password assignment]";
    return clean;
  }
  if (Array.isArray(value)) return value.map((item) => before(item, known, under));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name, known), before(item, known, name)]));
  return value;
}

describe("a structured value, cleaned", () => {
  const within = (value: unknown, ms: number) => {
    const started = performance.now();
    const cleaned = cleanValue(value, []);
    const took = performance.now() - started;
    expect(JSON.stringify(value).length).toBeLessThan(520 * 1024);
    expect(took).toBeLessThan(ms);
    return cleaned;
  };

  test("half a megabyte in no shape takes longer than its length does: a long name over many values, many names, many values", () => {
    const L = 256 * 1024;
    const many = (n: number, v = "aaaaaaaa") => Array.from({ length: n }, () => v);
    within({ ["a".repeat(L)]: many(Math.floor(L / 11)) }, 700);
    within({ ["a_".repeat(L / 2)]: many(Math.floor(L / 11)) }, 700);
    within({ [`${"a".repeat(L)}_password`]: many(Math.floor(L / 11)) }, 700);
    within({ [`${"a_".repeat(L / 2)}password`]: many(Math.floor(L / 11)) }, 700);
    within({ ["a".repeat(L)]: Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, "aaaaaaaa"])) }, 700);
    within({ password: many(40_000) }, 1_000);
    within(Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => [`password${i}_token`, "bbbbbbbb"])), 1_000);
    within({ password: "x".repeat(500_000) }, 700);
    within({ password: "\"".repeat(250_000) }, 700);
    let deep: unknown = "aaaaaaaa";
    for (let i = 0; i < 100; i++) deep = { ["n".repeat(5_000)]: [deep] };
    within(deep, 700);
  });

  test("past so many pieces an answer isn't cleaned piece by piece at all, and says so", () => {
    expect(cleanValue(Array.from({ length: CLEANED_PIECES - 1 }, () => "a"), [])).toMatchObject({ value: expect.anything() });
    expect(cleanValue(Array.from({ length: CLEANED_PIECES + 1 }, () => "a"), [])).toBeNull();
    expect(cleanValue(Object.fromEntries(Array.from({ length: CLEANED_PIECES + 1 }, (_, i) => [`k${i}`, 1])), [])).toBeNull();
    expect(cleanValue(Array.from({ length: CLEANED_PIECES + 1 }, () => [1]), [])).toBeNull();
    // (What says nothing, a number, a yes, isn't a piece of it to clean.)
    expect(cleanValue(Array.from({ length: CLEANED_PIECES * 3 }, (_, i) => (i % 2 ? i : true)), [])).not.toBeNull();
  });

  test("a credential under a long name is gone as one under a short one is, by how the name ends", () => {
    for (const name of ["password", "db_password", `${"a".repeat(300)}_password`, `${"a_".repeat(300)}api-key`, `${"a-".repeat(299)}a-api-key`, `password${" ".repeat(200)}`, `db_password"${"\n ".repeat(100)}`, "x".repeat(40) + "-access_token"]) {
      expect([name, cleanValue({ [name]: "Tr0ub4dor3x" }, [])?.value]).toEqual([name, { [name]: "[redacted password assignment]" }]);
      expect([name, cleanValue({ [name]: [["Tr0ub4dor3x"]] }, [])?.value]).toEqual([name, { [name]: [["[redacted password assignment]"]] }]);
    }
    expect(cleanValue({ password: { note: "Tr0ub4dor3x" } }, [])?.value).toEqual({ password: { note: "Tr0ub4dor3x" } });
  });

  test("as it was, on made values of every kind (each name no longer than 64)", () => {
    const names = ["password", "db_password", "PASSWORD", "api-key", "access_token", "token", "note", "secret", "key", "tokens", "x", "", "my password", "a:password", "password ", "a\"b", "a\nb_token", "[redacted]", KEY, `${KEY}_token`, "passwordx", "pass_word", "🦊_token", "é-secret"];
    const values = ["Tr0ub4dor3x", "short", "process.env.TOKEN_X", "$DB_PASSWORD", "<your-key-here>", "********", "xxxxxxxx", "getToken()", "config.token", "hello there, world", "true", "", "\"quoted\"", "a\nb\nc\nd\ne", KEY, Buffer.from(KEY).toString("base64"), `sk-ant-${"a".repeat(24)}`, "[redacted]", "[redacted password assignment]", "`${x}`", "'q'uo'te'", "12345678", "ünïcödé-välüe", "your-key-here", "{{ api_key }}"];
    let seed = 7;
    const next = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const make = (depth: number): unknown => {
      const kind = next(depth > 3 ? 2 : 5);
      if (kind === 0) return values[next(values.length)];
      if (kind === 1) return [null, 7, true, 1.5][next(4)];
      if (kind === 2) return Array.from({ length: next(4) }, () => make(depth + 1));
      return Object.fromEntries(Array.from({ length: next(4) }, () => [names[next(names.length)]!, make(depth + 1)]));
    };
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const value = make(0);
      seen.add(JSON.stringify(value));
      expect(JSON.stringify(cleanValue(value, secrets)?.value)).toBe(JSON.stringify(before(value, secrets)));
    }
    expect(seen.size).toBeGreaterThan(7_000);
    for (const name of names) for (const value of values) expect([name, value, cleanValue({ [name]: value }, secrets)?.value]).toEqual([name, value, before({ [name]: value }, secrets)]);
  });
});

describe("a long name, read by its end", () => {
  test("is never less of a credential's name than the whole of it was", () => {
    const pieces = ["a", "A1", "_", "-", " ", "\n", "é", "\"", "'", "password", "token", "api_key", "secret", ":", "=", ".", "x".repeat(30), "a_".repeat(20), "🦊"];
    let seed = 11;
    const next = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    let were = 0;
    for (let i = 0; i < 60_000; i++) {
      // (Any beginning, then one of the last few pieces, so that a good part of them end as a credential's name does.)
      const start = Array.from({ length: 1 + next(40) }, () => pieces[next(pieces.length)]!).join("");
      const name = `${start}${["", "password", "_password", "-token", "_api_key\"", "secret  "][next(6)]}`;
      // (A name that holds a credential itself is cleaned as a name, and one that holds an assignment isn't the name of one.)
      if (name.length <= 64 || /[:=]/.test(name)) continue;
      if ((before({ [name]: "Tr0ub4dor3x" }, []) as Record<string, unknown>)[redact(name, [])] !== "[redacted password assignment]") continue;
      were++;
      expect([name, (cleanValue({ [name]: "Tr0ub4dor3x" }, [])!.value as Record<string, unknown>)[redact(name, [])]]).toEqual([name, "[redacted password assignment]"]);
    }
    expect(were).toBeGreaterThan(2_000);
  });
});

describe("a call's structured answer past that bound", () => {
  test("is still the call's answer, whole in its body and cleaned there; it isn't carried beside it, and says why", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string };
        const J = (result: object) => Response.json({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
        if (body.method === "server/discover") return J({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "e", version: "1" } }, ttlMs: 0, cacheScope: "private" });
        if (body.method === "tools/list") return J({ tools: [{ name: "t", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
        return J({ content: [], structuredContent: { key: KEY, many: Array.from({ length: CLEANED_PIECES }, () => "a") } });
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const manifest = { id: "pieces", label: "Pieces", origin, mcp: { path: "/mcp" }, tools: {}, auth: { scheme: "bearer", secret: "k" } } as unknown as ConnectorManifest;
    const vault = { unlocked: () => true, has: () => true, reveal: () => KEY, info: () => ({ origin, provider: "pieces" }) } as unknown as Vault;
    const result = await callMcpTool({ vault }, manifest, { kind: "mcp", remote: "t", args: {}, class: "read", target: "t" } as BuiltMcpCall);
    server.stop(true);
    expect(result).toMatchObject({ ok: true, structured: { shape: "unchecked", value: null } });
    expect(result.body).toStartWith('{"key":"[redacted]","many":["a","a"');
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});
