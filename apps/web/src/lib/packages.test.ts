import { expect, test } from "bun:test";
import { changeWords, idFor, packageRef, publisherWords, reachWords, remoteAuth, shortDigest } from "./packages.ts";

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
  expect(changeWords({ version: ["1.0.0", "1.1.0"], digest: true, lock: true, command: null, args: null, limits: false, reach: { added: ["https://api.example.test"], removed: [] }, env: { added: ["TOKEN"], removed: [], changed: [] }, added: [], changed: [], removed: ["old_tool"] })).toEqual([
    "Version 1.0.0 → 1.1.0",
    "A new digest: other code",
    "Other dependencies",
    "Reaches api.example.test too",
    "Takes TOKEN too",
    "old_tool is gone",
  ]);
});

test("a hosted server's key, as the registry says of its headers", () => {
  const remote = (headers: { name: string; secret: boolean; required: boolean }[]) => ({ url: "https://mcp.example.test/mcp", transport: "streamable-http" as const, headers });
  expect(remoteAuth(remote([]))).toEqual({ auth: "none" });
  expect(remoteAuth(remote([{ name: "Authorization", secret: true, required: true }]))).toEqual({ auth: "bearer" });
  expect(remoteAuth(remote([{ name: "X-API-Key", secret: true, required: true }]))).toEqual({ auth: "header", header: "X-API-Key" });
});
