import { Database } from "bun:sqlite";
import { type BuiltMcpCall, type BuiltRequest, ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import {
  callMcpTool,
  conversationFor,
  decide,
  discoverMcpTools,
  embed,
  finishMcpSignIn,
  GatewayTokens,
  handleGateway,
  listModels,
  type McpPending,
  type ResolvedProvider,
  sendConnectorRequest,
  startMcpSignIn,
  tokenRequest,
} from "../src/index.ts";

/*
 * Run by compressed-answers.test.ts, in a process of its own so that what it measures is its own: each way the models
 * package asks a server for something, against `<plain>` first (so everything is loaded), then against each server whose
 * answers are small and unpack to 100 MB. Says what each call ended with and by how much the process grew at its most.
 */

const { plain, bombs } = JSON.parse(process.argv[2]!) as { plain: number; bombs: Record<string, number> };

/** A fake key, for a server on this machine. */
const KEY = ["FAKE", "compressed", "key", "0123456789"].join("-");
const identity = newNodeIdentity();
const store = new LedgerStore(":memory:");
foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
const vault = new Vault(store, identity);
const REMOTE = "https://models.example.test";
/** The one address that speaks Responses: asked at the stand-in too, as the other is. */
const OPENAI = "https://api.openai.com";
vault.set("remote", KEY, { provider: "remote", origin: REMOTE });
store.emit(identity, "provider.set", { id: "remote", kind: "openai", baseUrl: `${REMOTE}/v1`, secret: "remote" });
store.emit(identity, "roster.set", { role: "embedder", models: ["remote/nomic-embed"] });
store.emit(identity, "roster.set", { role: "decider", models: ["remote/jev"] });
const tokens = new GatewayTokens(new Database(":memory:"));
const { token } = tokens.mint({ label: "sandbox:0123456789", providers: ["remote"], ttlMinutes: 60, maxRequests: 1000 });

let port = plain;
/** What isn't on your own machine: the stand-in, asked by a name that isn't this machine's. */
const there = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace(REMOTE, `http://127.0.0.1:${port}`).replace(OPENAI, `http://127.0.0.1:${port}`), init)) as typeof fetch;
const here = () => `http://127.0.0.1:${port}`;
const provider = (kind: "openai" | "anthropic", baseUrl = `${REMOTE}${kind === "openai" ? "/v1" : ""}`) => ({ id: "remote", kind, baseUrl, apiKey: KEY, local: false }) as unknown as ResolvedProvider;
const manifest = () => ConnectorManifest.parse({ id: "forge", label: "Forge", origin: here(), tools: { me: { description: "me", method: "GET", path: "/user", class: "read" } } });
const server = () => ({ id: "srv", label: "Server", origin: here(), mcp: { path: "/mcp" }, tools: {} }) as unknown as ConnectorManifest;
const pending = () => ({ server: `${here()}/mcp`, authServer: here(), metadata: { issuer: here(), authorization_endpoint: `${here()}/a`, token_endpoint: `${here()}/t`, response_types_supported: ["code"] }, client: { client_id: "c", redirect_uris: ["https://node.example.test/oauth/callback"] } }) as unknown as McpPending;
const back = "https://node.example.test/oauth/callback";
async function turn(p: ResolvedProvider): Promise<unknown> {
  const going = conversationFor({ provider: p, model: "m", system: "s", messages: [{ role: "user", content: "hi" }], effort: "low", fetch: there } as never).turn([]);
  for (;;) if ((await going.next()).done) return "answered";
}

const paths: Record<string, () => Promise<unknown>> = {
  "an HTTP connector": () => sendConnectorRequest({ vault }, manifest(), { kind: "http", method: "GET", url: `${here()}/user`, headers: {}, class: "read", target: "GET /user" } as BuiltRequest).then((r) => {
      if (r.ok) return r;
      throw new Error(`${r.status} ${r.body}`);
    }),
  "an MCP server's tools": () => discoverMcpTools({ vault, timeoutMs: 20_000 }, server()),
  "an MCP server's answer": () => callMcpTool({ vault, timeoutMs: 20_000 }, server(), { kind: "mcp", remote: "t", args: {}, class: "read", target: "mcp t" } as BuiltMcpCall),
  "where an MCP server signs you in": () => startMcpSignIn({ server: `${here()}/mcp`, redirect: back, state: "s", scopes: [] }),
  "an MCP sign-in's tokens": () => finishMcpSignIn(pending(), { code: "c", verifier: "v", redirect: back }),
  "a sign-in's tokens": () => tokenRequest({ vault }, `${here()}/token`, { grant_type: "refresh_token" }),
  "Chat Completions": () => turn(provider("openai")),
  "Claude's Messages": () => turn(provider("anthropic")),
  "OpenAI's Responses": () => turn(provider("openai", `${OPENAI}/v1`)),
  "a provider's models": () => listModels(provider("openai"), there),
  embeddings: () => embed({ store, vault, fetch: there }, ["a"], { as: "document" }),
  decisions: () => decide({ store, vault, fetch: there }, { state: "s", questions: { q: { type: "noul", instructions: "?" } } } as never),
  "the gateway": async () => (await handleGateway(new Request("http://127.0.0.1:7400/gw/remote/models", { headers: { authorization: `Bearer ${token}` } }), { store, vault, tokens, fetch: there })).text(),
};

const said = async (work: () => Promise<unknown>) => {
  try {
    return { answered: JSON.stringify(await work())?.slice(0, 200) ?? "undefined" };
  } catch (error) {
    return { refused: `${(error as Error).constructor.name}: ${(error as Error).message} ${String((error as Error).cause ?? "")}`.slice(0, 400) };
  }
};
for (const work of Object.values(paths)) await said(work);
const out: { path: string; encoding: string; grewMb: number; answered?: string; refused?: string }[] = [];
Bun.gc(true);
await Bun.sleep(100);
const rss = () => process.memoryUsage().rss;
const before = rss();
let most = before;
for (const [encoding, at] of Object.entries(bombs)) {
  port = at;
  for (const [path, work] of Object.entries(paths)) {
    let peak = rss();
    const start = peak;
    const watch = setInterval(() => (peak = Math.max(peak, rss())), 2);
    const end = await said(work);
    await Bun.sleep(30);
    clearInterval(watch);
    peak = Math.max(peak, rss());
    most = Math.max(most, peak);
    out.push({ path, encoding, grewMb: Math.round((peak - start) / 1048576), ...end });
  }
}
console.log(JSON.stringify({ out, beforeMb: Math.round(before / 1048576), grewMb: Math.round((most - before) / 1048576) }));
process.exit(0);
