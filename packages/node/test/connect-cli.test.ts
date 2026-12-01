import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, newNodeIdentity, nodeProofInput, type RouteName, routes, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type ConnectAdminClient, connectCliCommand } from "../src/connect-cli.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { CliHome } from "../src/inv/config.ts";
import { connect as invConnect } from "../src/inv/connect.ts";
import { connectCommand } from "../src/inv/connect-cmd.ts";
import { CliError } from "../src/inv/exit.ts";
import type { Io } from "../src/inv/io.ts";
import { styleFor } from "../src/inv/render.ts";
import { run as invRun } from "../src/inv/run.ts";
import { freePort } from "./ports.ts";
import { NO_ADDRESS, raw } from "./raw-http.ts";

const RSA = generateKeyPairSync("rsa", { modulusLength: 2048 });
function jwkOf(pub: KeyObject, kid: string) {
  const jwk = pub.export({ format: "jwk" }) as { kty: string; n: string; e: string };
  return { kty: jwk.kty, n: jwk.n, e: jwk.e, kid, alg: "RS256", use: "sig" };
}
function signRs256(privateKey: KeyObject, header: Record<string, unknown>, claims: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const s = createSign("RSA-SHA256");
  s.update(`${h}.${p}`);
  s.end();
  return `${h}.${p}.${s.sign(privateKey).toString("base64url")}`;
}

const GOOGLE_CLIENT_ID = "1234567890-fake.apps.googleusercontent.com";
const GOOGLE_SECRET = "FAKE-cli-google-secret-value-001";
const GITHUB_CLIENT_ID = "Iv1.0123456789abcdef";
const GITHUB_SECRET = "FAKE-cli-github-secret-value-001";
const CF_AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
/** Where the node's stand-in providers' sign-in pages are: inv takes a sign-in's page only on its provider's own host. */
const STAND_IN_SIGN_IN = { google: "https://mock-google.example.test", github: "https://mock-github.example.test" };

const caps: Capabilities = {
  os: "linux",
  arch: "x64",
  hostname: "cli-sso-test",
  cores: 4,
  cpu: "test",
  memoryGb: 8,
  hasBattery: false,
  gpu: [],
  docker: false,
  vm: { kvm: false, tools: [] },
  tools: [],
  localModels: [],
  tailscale: null,
};

let root: string;
let home: Home;
let daemon: Daemon;
let port: number;
let proxyPort: number;
let proxyOrigin: string;
let adminToken: string;
let lastNonce = "";

function makeAdminClient(): ConnectAdminClient {
  return {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      const route = routes[name];
      const res = await fetch(`http://127.0.0.1:${port}${route.path}`, {
        method: route.method,
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
      });
      const data = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (!res.ok) throw new Error(data.error ?? `status ${res.status}`);
      return data;
    },
  };
}

/**
 * The browser's part after the provider: the node's page names the device, and you confirm it there (a same-origin
 * post of its form). The answer: a 303 on to the return, or (a manual sign-in) the page with the completion code.
 */
async function confirmInBrowser(callbackUrl: string): Promise<Response> {
  const page = await fetch(callbackUrl, { redirect: "manual" });
  const html = await page.text();
  const tx = html.match(/name="tx" value="([A-Za-z0-9_-]+)"/)?.[1];
  const confirm = html.match(/name="confirm" value="([A-Za-z0-9_-]+)"/)?.[1];
  if (!tx || !confirm) throw new Error(`no confirmation page (${page.status})`);
  return fetch(`${new URL(callbackUrl).origin}/connect/sso/confirm`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(callbackUrl).origin },
    body: new URLSearchParams({ tx, confirm, action: "connect" }).toString(),
    redirect: "manual",
  });
}

/**
 * A node that proves itself (as the one a relay passes on does) and offers every sign-in, whose start names the page
 * `authorize` gives: for what inv does with a node's answers, without asking the real node (whose starts are limited to
 * ten a minute from one source). `started` gets each sign-in's id.
 */
function provenNode(authorize: (tx: string) => string, started: string[] = []): typeof fetch {
  const node = newNodeIdentity();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/connect/methods")) return Response.json({ v: 1, pair: true, google: true, cloudflare: true, github: true, cloudflareHint: false });
    if (url.endsWith("/connect/sso/start")) {
      const { challenge } = JSON.parse(String(init?.body)) as { challenge: string };
      const tx = b64u(crypto.getRandomValues(new Uint8Array(24)));
      started.push(tx);
      return Response.json({ tx, authorizeUrl: authorize(tx), expiresAt: Date.now() + 60_000, node: node.id, proof: b64u(node.sign(nodeProofInput(challenge))) });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  }) as typeof fetch;
}

/** inv connect --manual at `target` against `node` (its fetch): its refusal, and how often it asked you for a code. */
async function manualAgainst(node: typeof fetch, target: string, provider: "google" | "github" | "cloudflare", dir: string, paste: () => string = () => "") {
  let pasted = 0;
  const error = await connectCommand(
    { env: { INVINCIBLE_CLI_HOME: join(root, dir), INVINCIBLE_KEYSTORE: "file" }, target, provider, manual: true, fetch: node },
    {
      say: () => {},
      isTty: true,
      readLine: async () => {
        pasted++;
        return paste();
      },
    },
  ).then(
    () => null,
    (e: unknown) => e as CliError,
  );
  return { exit: error?.exit, words: error?.message ?? "", pasted, paired: new CliHome(join(root, dir)).pairing() };
}

function makeInvIo(opts: { env: Record<string, string | undefined>; isTty?: boolean; readLine?: (prompt: string) => Promise<string | null> }) {
  let stdout = "";
  let stderr = "";
  const ac = new AbortController();
  const io: Io = {
    out: (text) => {
      stdout += text;
    },
    err: (text) => {
      stderr += text;
    },
    style: styleFor({ isTTY: false }, {}),
    errStyle: styleFor({ isTTY: false }, {}),
    rows: opts.isTty ? 40 : null,
    env: opts.env,
    now: Date.now,
    signal: ac.signal,
    onInterrupt: () => () => {},
    onResize: () => () => {},
    ...(opts.readLine ? { readLine: opts.readLine } : {}),
  };
  return { io, getStdout: () => stdout, getStderr: () => stderr };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "invincible-connect-cli-"));
  port = freePort();
  proxyPort = freePort();
  proxyOrigin = `http://127.0.0.1:${proxyPort}`;
  home = new Home(join(root, "node"));
  const { identity } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
  store.close();
  home.writeConfig({ v: 1, name: "alpha", fleet, port, keystore: "file", advertise: "127.0.0.1" });
  adminToken = home.adminToken();

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://mock-google.example.test/certs") {
      return Response.json({ keys: [jwkOf(RSA.publicKey, "g-kid-cli")] });
    }
    if (url === "https://mock-google.example.test/token") {
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = signRs256(
        RSA.privateKey,
        { alg: "RS256", kid: "g-kid-cli", typ: "JWT" },
        {
          iss: "https://accounts.google.com",
          aud: GOOGLE_CLIENT_ID,
          sub: "100000000000000000123",
          email: "owner@example.test",
          email_verified: true,
          nonce: lastNonce,
          iat: nowSec - 2,
          exp: nowSec + 300,
        },
      );
      return Response.json({ access_token: "FAKE-g-tok", id_token: idToken });
    }
    if (url === "https://mock-github.example.test/token") {
      return Response.json({ access_token: "FAKE-gh-tok", token_type: "bearer" });
    }
    if (url === "https://mock-github-api.example.test/user") {
      return Response.json({ id: 583231, login: "owner", type: "User", name: "Owner" });
    }
    if (url === "https://mock-github-api.example.test/users/owner") {
      return Response.json({ id: 583231, login: "owner", type: "User", name: "Owner", created_at: "2020-01-01T00:00:00Z" });
    }
    return fetch(input, init);
  }) as typeof fetch;

  daemon = await startDaemon(home, {
    proxyPort,
    capabilities: caps,
    backups: false,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
    lookIntervalMs: false,
    ciWatchMs: false,
    wakeWatchMs: false,
    pullWatchMs: false,
    fetch: mockFetch,
    ssoEndpoints: {
      googleAuthorize: "https://mock-google.example.test/auth",
      googleToken: "https://mock-google.example.test/token",
      googleJwks: "https://mock-google.example.test/certs",
      githubAuthorize: "https://mock-github.example.test/authorize",
      githubToken: "https://mock-github.example.test/token",
      githubApi: "https://mock-github-api.example.test",
    },
    log: () => {},
  });
});

afterAll(async () => {
  await daemon.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("invincible connect (node admin CLI)", () => {
  test("origin set/show/clear, sso set/status/rm, qr, and refuses secrets via argv", async () => {
    const admin = makeAdminClient();
    const lines: string[] = [];
    const io = {
      log: (line: string) => lines.push(line),
      dim: (s: string) => s,
      bold: (s: string) => s,
      isTty: true,
      readSecret: async () => GOOGLE_SECRET,
      readSecretStdin: async () => `${GITHUB_SECRET}\n`,
      confirm: () => true,
    };

    // 1. Set & show origin
    await connectCliCommand(admin, ["origin", proxyOrigin], {}, io);
    expect(lines.at(-1)).toContain(proxyOrigin);
    lines.length = 0;
    for (const wrong of ["http://node.example.test", "https://node.example.test/path", "node.example.test"]) {
      const said = connectCliCommand(admin, ["origin", wrong], {}, io);
      await expect(said).rejects.toThrow(`${wrong} can't be this node's public origin: it must be an https:// origin (no path, query, fragment or credentials)`);
      await expect(said).rejects.not.toThrow("{");
    }
    await connectCliCommand(admin, ["origin"], {}, io);
    expect(lines.at(-1)).toContain(proxyOrigin);

    // 2. Argv secret flag MUST be refused!
    await expect(
      connectCliCommand(
        admin,
        ["sso", "set", "google"],
        { "client-id": GOOGLE_CLIENT_ID, allow: ["owner@example.test"], "client-secret": "LEAKED-ON-ARGV" },
        io,
        ["connect", "sso", "set", "google", "--client-secret", "LEAKED-ON-ARGV"],
      ),
    ).rejects.toThrow("never accepted as a command-line argument");

    await expect(
      connectCliCommand(
        admin,
        ["sso", "set", "google"],
        { "client-id": GOOGLE_CLIENT_ID, allow: ["owner@example.test"], secret: "LEAKED-ON-ARGV" },
        io,
        ["connect", "sso", "set", "google", "--secret=LEAKED-ON-ARGV"],
      ),
    ).rejects.toThrow("never accepted as a command-line argument");

    // 3. Configure Google via hidden TTY prompt
    lines.length = 0;
    await connectCliCommand(admin, ["sso", "set", "google"], { "client-id": GOOGLE_CLIENT_ID, allow: ["owner@example.test"] }, io);
    expect(lines.join("\n")).toContain("Configured Google SSO (enabled)");
    expect(lines.join("\n")).toContain(`${proxyOrigin}/connect/sso/callback/google`);

    // 4. Configure Cloudflare Access
    lines.length = 0;
    await connectCliCommand(
      admin,
      ["sso", "set", "cloudflare"],
      { team: "acme-team", aud: [CF_AUD], allow: ["owner@example.test"] },
      io,
    );
    expect(lines.join("\n")).toContain("Configured Cloudflare Access SSO (enabled); this node takes it, for its own application.");
    expect(lines.join("\n")).toContain("never a wildcard one");
    // Its path's application expires its token at once, so each sign-in brings a fresh one (N6).
    expect(lines.join("\n")).toContain(`Session Duration "No duration, expires immediately"`);
    // Several AUD tags: which one is this node's must be said.
    await expect(
      connectCliCommand(admin, ["sso", "set", "cloudflare"], { team: "acme-team", aud: [CF_AUD, "f".repeat(64)], allow: ["owner@example.test"] }, io),
    ).rejects.toThrow("--this-node");

    // 5. Configure GitHub via --allow-user (resolves numeric ID) + --secret-stdin
    lines.length = 0;
    await connectCliCommand(
      admin,
      ["sso", "set", "github"],
      { "client-id": GITHUB_CLIENT_ID, "allow-user": ["owner"], "secret-stdin": true },
      io,
    );
    expect(lines.join("\n")).toContain("Configured GitHub SSO (enabled)");

    // 6. Status displays callback URLs & redacted allowlists, NEVER secrets
    lines.length = 0;
    await connectCliCommand(admin, ["sso"], {}, io);
    const statusOut = lines.join("\n");
    expect(statusOut).toContain("Google");
    expect(statusOut).toContain("Cloudflare Access");
    expect(statusOut).toContain(`This node: takes sign-in for its own application (AUD …${CF_AUD.slice(-6)})`);
    expect(statusOut).toContain("GitHub");
    expect(statusOut).not.toContain(GOOGLE_SECRET);
    expect(statusOut).not.toContain(GITHUB_SECRET);

    // 7. Quick Connect QR prints QR + invincible://connect?origin=...
    lines.length = 0;
    await connectCliCommand(admin, ["qr"], {}, io);
    const qrOut = lines.join("\n");
    expect(qrOut).toContain(`invincible://connect?origin=${encodeURIComponent(proxyOrigin)}`);
    expect(qrOut).toContain("Google, Cloudflare Access, GitHub");

    // 8. Remove Cloudflare so Google & GitHub stay ready for inv connect tests
    await connectCliCommand(admin, ["sso", "rm", "cloudflare"], {}, io);
  });
});

describe("inv connect (client CLI)", () => {
  test("loopback 127.0.0.1:0 flow enrolls via Google SSO, saves pairing, and connects cleanly", async () => {
    const cliDir = join(root, "inv-loopback");
    const { io, getStdout, getStderr } = makeInvIo({
      env: { INVINCIBLE_CLI_HOME: cliDir, INVINCIBLE_KEYSTORE: "file" },
      isTty: true,
    });

    const code = await invRun(["connect", proxyOrigin, "--google", "--name", "CLI Loopback", "--json"], io, {
      signInAt: STAND_IN_SIGN_IN,
      openBrowser: async (authorizeUrl) => {
        // Simulate owner completing Google OAuth in browser -> node redirects to 127.0.0.1:<port>/sso-callback
        const u = new URL(authorizeUrl);
        lastNonce = u.searchParams.get("nonce")!;
        const cb = await confirmInBrowser(`${proxyOrigin}/connect/sso/callback/google?code=cli-g-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
        expect(cb.status).toBe(303);
        const loopbackUrl = cb.headers.get("location")!;
        expect(loopbackUrl.startsWith("http://127.0.0.1:")).toBe(true);
        // (What no address can be read from is a 400 and nothing more, as at a node's own: http-listeners.e2e.test.ts.)
        for (const [what, bytes] of NO_ADDRESS) {
          const answer = await raw({ host: "127.0.0.1", port: Number(new URL(loopbackUrl).port) }, bytes);
          expect([what, answer.status, answer.body]).toEqual([what, 400, JSON.stringify({ error: "bad request" })]);
        }
        const browserDone = await fetch(loopbackUrl);
        expect(browserDone.status).toBe(200);
        expect(await browserDone.text()).toContain("Signed in");
      },
    });

    expect(code).toBe(0);
    expect(getStderr()).toContain("Connected to alpha");
    const result = JSON.parse(getStdout()) as { paired: boolean; node: string; device: string; name: string };
    expect(result.paired).toBe(true);
    expect(result.node).toBe(proxyOrigin);
    expect(result.name).toBe("CLI Loopback");

    // Verify observedSub was recorded in local.db and surfaced by `invincible connect sso`!
    const statusLines: string[] = [];
    await connectCliCommand(
      makeAdminClient(),
      ["sso"],
      {},
      {
        log: (l) => statusLines.push(l),
        dim: (s) => s,
        bold: (s) => s,
        isTty: false,
        readSecret: async () => "",
        readSecretStdin: async () => "",
        confirm: () => true,
      },
    );
    expect(statusLines.join("\n")).toContain("100000000000000000123");

    // Verify subsequent `inv` calls authenticate using the saved P-256 key & pinned nodeId
    const conn = await invConnect({ env: { INVINCIBLE_CLI_HOME: cliDir, INVINCIBLE_KEYSTORE: "file" } });
    expect(conn.how).toBe("paired");
    const who = await conn.client.call<{ device: string; kind: string }>("whoami");
    expect(who.device).toBe(result.device);
    expect(who.kind).toBe("client");
  });

  test("a return from another address than the one inv asked (a relay forwarding to the node) is refused, as is one that names none", async () => {
    // The relay: an address a link names (it stands for https://keep-example.test), forwarding all to the node. It also
    // writes its own address for the node's into the start's answer, so the sign-in's page passes inv's first check
    // (as it would against a provider that took any return): the node's own page still names the node's own address.
    const seen: string[] = [];
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        seen.push(`${req.method} ${u.pathname}`);
        const headers = new Headers(req.headers);
        headers.delete("host");
        const body = req.method === "GET" ? undefined : new Uint8Array(await req.arrayBuffer());
        const answer = await fetch(proxyOrigin + u.pathname + u.search, { method: req.method, headers, body, redirect: "manual" });
        const text: string | ArrayBuffer = u.pathname === "/connect/sso/start" ? (await answer.text()).split(encodeURIComponent(proxyOrigin)).join(encodeURIComponent(relayOrigin)) : await answer.arrayBuffer();
        const sent = new Headers(answer.headers);
        sent.delete("content-length");
        return new Response(text, { status: answer.status, headers: sent });
      },
    });
    const relayOrigin: string = `http://127.0.0.1:${relay.port}`;
    /** What your browser saw: where the provider sent it, the node's return, and what inv's loopback page answered. */
    const saw: { redirect: string; named: string[]; answered: number }[] = [];
    /** Your browser: the provider sends it to the node's own callback, the node's page is confirmed, then it goes on to inv. */
    const browser = (edit: (loopback: URL) => URL = (u) => u) => async (authorizeUrl: string) => {
      const u = new URL(authorizeUrl);
      lastNonce = u.searchParams.get("nonce")!;
      const cb = await confirmInBrowser(`${proxyOrigin}/connect/sso/callback/google?code=relay-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
      const loopback = new URL(cb.headers.get("location")!);
      const answered = (await fetch(edit(loopback))).status;
      saw.push({ redirect: new URL(u.searchParams.get("redirect_uri")!).origin, named: loopback.searchParams.getAll("origin"), answered });
    };
    try {
      const cliDir = join(root, "inv-relay");
      const { io, getStderr } = makeInvIo({ env: { INVINCIBLE_CLI_HOME: cliDir, INVINCIBLE_KEYSTORE: "file" }, isTty: true });
      const code = await invRun(["connect", relayOrigin, "--google", "--name", "CLI Relay"], io, { openBrowser: browser(), signInAt: STAND_IN_SIGN_IN });
      expect(code).toBe(30);
      // The start's return named the relay (it rewrote it), the provider sent your browser to the node's own callback,
      // the node's return named the node's own address, and inv's page said no.
      expect(saw[0]).toEqual({ redirect: relayOrigin, named: [proxyOrigin], answered: 403 });
      // Its words name the address inv asked, never the one the answer named: whoever answers there picks that one, and
      // could name a lookalike to send you to (the re-check of 30 November 2026, L-a).
      const refusal = getStderr().split("\n").find((line) => line.includes("Nothing was connected")) ?? "";
      expect(refusal).toContain(new URL(relayOrigin).host);
      expect(refusal).not.toContain(new URL(proxyOrigin).host);
      // Nothing was finished through the relay, and nothing is kept.
      expect(seen).not.toContain("POST /connect/sso/finish");
      expect(new CliHome(cliDir).pairing()).toBeNull();

      // A return that doesn't name the node's address is refused too, even from the address asked: no downgrade.
      const bareDir = join(root, "inv-no-origin");
      const bare = makeInvIo({ env: { INVINCIBLE_CLI_HOME: bareDir, INVINCIBLE_KEYSTORE: "file" }, isTty: true });
      const without = (u: URL) => {
        u.searchParams.delete("origin");
        return u;
      };
      expect(await invRun(["connect", proxyOrigin, "--google", "--name", "CLI Bare"], bare.io, { openBrowser: browser(without), signInAt: STAND_IN_SIGN_IN })).toBe(30);
      expect(saw[1]?.answered).toBe(403);
      expect(bare.getStderr()).toContain("didn't say which address");
      expect(new CliHome(bareDir).pairing()).toBeNull();
    } finally {
      relay.stop(true);
    }
  });

  test("a pasted completion code is taken only where the address it names is the one inv asked; an older node's, naming none, is refused", async () => {
    // The relay (the re-check of 30 November 2026, M1): inv connect --manual given its address, forwarding all to the node.
    // It writes its own address for the node's into the start's answer, so the sign-in's page passes inv's first check
    // (as against a provider that took any return); the code page is the node's own (the provider sends your browser to
    // the callback registered for the node), and you carry the code.
    const seen: string[] = [];
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        seen.push(`${req.method} ${u.pathname}`);
        const headers = new Headers(req.headers);
        headers.delete("host");
        const body = req.method === "GET" ? undefined : new Uint8Array(await req.arrayBuffer());
        const answer = await fetch(proxyOrigin + u.pathname + u.search, { method: req.method, headers, body, redirect: "manual" });
        const text: string | ArrayBuffer = u.pathname === "/connect/sso/start" ? (await answer.text()).split(encodeURIComponent(proxyOrigin)).join(encodeURIComponent(relayOrigin)) : await answer.arrayBuffer();
        const sent = new Headers(answer.headers);
        sent.delete("content-length");
        return new Response(text, { status: answer.status, headers: sent });
      },
    });
    const relayOrigin: string = `http://127.0.0.1:${relay.port}`;
    /** inv connect --manual at `asked`: you sign in, confirm on the node's own page, and paste its code (as `edit` makes it). */
    const manual = async (asked: string, dir: string, edit: (shown: string) => string = (shown) => shown) => {
      let authorizeUrl = "";
      const shown: string[] = [];
      const run = makeInvIo({
        env: { INVINCIBLE_CLI_HOME: join(root, dir), INVINCIBLE_KEYSTORE: "file" },
        isTty: true,
        readLine: async () => {
          const u = new URL(authorizeUrl);
          // GitHub sends your browser to the callback registered for the node: the node's own address.
          const page = await confirmInBrowser(`${proxyOrigin}/connect/sso/callback/github?code=manual-relay-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
          const code = (await page.text()).match(/<pre>([^<]+)<\/pre>/)![1]!;
          shown.push(code);
          return edit(code);
        },
      });
      const err = run.io.err;
      run.io.err = (text) => {
        err(text);
        const m = text.match(/https?:\/\/\S+/);
        if (m && !authorizeUrl) authorizeUrl = m[0];
      };
      const code = await invRun(["connect", asked, "--github", "--manual", "--name", "CLI Manual", "--json"], run.io, { signInAt: STAND_IN_SIGN_IN });
      return { code, stderr: run.getStderr(), shown, paired: new CliHome(join(root, dir)).pairing() };
    };
    const refusal = (stderr: string) => stderr.split("\n").find((line) => line.includes("Nothing was connected")) ?? "";
    try {
      // At the relay's address: the code names the node's own address, which isn't the one inv asked. Refused, naming the
      // address asked and never the one the code named, and nothing is finished through the relay or kept.
      const atRelay = await manual(relayOrigin, "inv-manual-relay");
      expect(atRelay.code).toBe(30);
      expect(refusal(atRelay.stderr)).toContain(new URL(relayOrigin).host);
      expect(refusal(atRelay.stderr)).not.toContain(new URL(proxyOrigin).host);
      expect(seen).not.toContain("POST /connect/sso/finish");
      expect(atRelay.paired).toBeNull();

      // At the node's own address, a code that names another (pasted from another page) is refused the same way, and an
      // older node's, <tx>.<ticket>, which names none, saying to update the node. (A node that proves itself, answering
      // as yours does; the node's own code connecting is the SSH test's, below.)
      const asked = "https://node.example.test";
      const started: string[] = [];
      const node = provenNode(() => `https://github.com/login/oauth/authorize?redirect_uri=${encodeURIComponent(`${asked}/connect/sso/callback/github`)}&state=s`, started);
      const ticket = b64u(crypto.getRandomValues(new Uint8Array(32)));
      const elsewhere = await manualAgainst(node, asked, "github", "inv-manual-elsewhere", () => `ic2.${started.at(-1)}.${ticket}.${b64u(utf8("https://elsewhere.example.test"))}`);
      expect(elsewhere).toMatchObject({ exit: 30, pasted: 1, paired: null });
      expect(elsewhere.words).toContain("Nothing was connected");
      expect(elsewhere.words).toContain("node.example.test");
      expect(elsewhere.words).not.toContain("elsewhere.example.test");
      const older = await manualAgainst(node, asked, "github", "inv-manual-older", () => `${started.at(-1)}.${ticket}`);
      expect(older).toMatchObject({ exit: 30, pasted: 1, paired: null });
      expect(older.words).toContain("update the node");
    } finally {
      relay.stop(true);
    }
  });

  test("the sign-in's page is checked right after the start: a relay passing the node's answers on is refused before you sign in", async () => {
    // The re-check of 30 November 2026, L-b: a pass-through relay's start names the node's own return, which isn't the
    // address inv asked. Refused there, before the browser opens or a link is printed: the relay never gets to pick the
    // page you sign in on.
    const seen: string[] = [];
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        seen.push(`${req.method} ${u.pathname}`);
        const headers = new Headers(req.headers);
        headers.delete("host");
        const body = req.method === "GET" ? undefined : new Uint8Array(await req.arrayBuffer());
        const answer = await fetch(proxyOrigin + u.pathname + u.search, { method: req.method, headers, body, redirect: "manual" });
        return new Response(await answer.arrayBuffer(), { status: answer.status, headers: answer.headers });
      },
    });
    const relayOrigin: string = `http://127.0.0.1:${relay.port}`;
    const refusal = (stderr: string) => stderr.split("\n").find((line) => line.includes("Nothing was connected")) ?? "";
    try {
      let opened = 0;
      const loop = makeInvIo({ env: { INVINCIBLE_CLI_HOME: join(root, "inv-early-loop"), INVINCIBLE_KEYSTORE: "file" }, isTty: true });
      expect(await invRun(["connect", relayOrigin, "--google", "--name", "CLI Early"], loop.io, { openBrowser: async () => void opened++, signInAt: STAND_IN_SIGN_IN })).toBe(30);
      expect(opened).toBe(0);
      expect(refusal(loop.getStderr())).toContain(new URL(relayOrigin).host);
      expect(refusal(loop.getStderr())).not.toContain(new URL(proxyOrigin).host);
      expect(seen).toEqual(["GET /connect/methods", "POST /connect/sso/start"]);
      expect(new CliHome(join(root, "inv-early-loop")).pairing()).toBeNull();

      let pasted = 0;
      const manual = makeInvIo({ env: { INVINCIBLE_CLI_HOME: join(root, "inv-early-manual"), INVINCIBLE_KEYSTORE: "file" }, isTty: true, readLine: async () => {
          pasted++;
          return "";
        },
      });
      expect(await invRun(["connect", relayOrigin, "--github", "--manual", "--name", "CLI Early", "--json"], manual.io, { signInAt: STAND_IN_SIGN_IN })).toBe(30);
      expect(pasted).toBe(0);
      expect(manual.getStderr()).not.toContain("Open this URL");
      expect(refusal(manual.getStderr())).toContain(new URL(relayOrigin).host);
      expect(refusal(manual.getStderr())).not.toContain(new URL(proxyOrigin).host);

    } finally {
      relay.stop(true);
    }
  });

  test("a page that isn't the provider's own, a Cloudflare page at another address, or a return to another, is refused before you sign in", async () => {
    const asked = "https://node.example.test";
    /** inv connect --manual at `asked`, against a node that proves itself and names the page `authorize` gives. */
    const attempt = (provider: "google" | "github" | "cloudflare", authorize: (tx: string) => string, dir: string) => manualAgainst(provenNode(authorize), asked, provider, dir);
    const back = (origin: string) => encodeURIComponent(`${origin}/connect/sso/callback/google`);

    // Not the provider's own page (a stand-in nobody named to inv, a lookalike), even returning to the address asked.
    for (const page of [`https://mock-google.example.test/auth?redirect_uri=${back(asked)}`, `https://accounts.google.com.example.test/o/oauth2/v2/auth?redirect_uri=${back(asked)}`]) {
      const notGoogles = await attempt("google", () => page, "inv-not-googles");
      expect(notGoogles).toMatchObject({ exit: 30, pasted: 0 });
      expect(notGoogles.words).toContain("isn't Google's own");
      expect(notGoogles.words).toContain("node.example.test");
      expect(notGoogles.words).not.toContain("mock-google");
      expect(notGoogles.words).not.toContain("google.com.example");
    }

    const cfElsewhere = await attempt("cloudflare", (tx) => `https://node-example.test/connect/sso/cloudflare/complete?tx=${tx}`, "inv-cf-elsewhere");
    expect(cfElsewhere).toMatchObject({ exit: 30, pasted: 0 });
    expect(cfElsewhere.words).toContain("Nothing was connected");
    expect(cfElsewhere.words).toContain("node.example.test");
    expect(cfElsewhere.words).not.toContain("node-example.test");
    const googleElsewhere = await attempt("google", () => `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${back("https://node-example.test")}&state=s`, "inv-google-elsewhere");
    expect(googleElsewhere).toMatchObject({ exit: 30, pasted: 0 });
    expect(googleElsewhere.words).toContain("come back to another address");
    expect(googleElsewhere.words).not.toContain("node-example.test");
    // At the address asked, on the provider's own host: on to the sign-in (here, a code nobody pasted).
    expect((await attempt("cloudflare", (tx) => `${asked}/connect/sso/cloudflare/complete?tx=${tx}`, "inv-cf-here")).pasted).toBe(1);
    expect((await attempt("google", () => `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${back(asked)}&state=s`, "inv-google-here")).pasted).toBe(1);
  });

  test("manual SSH code flow (auto-selected when SSH_CONNECTION is set) enrolls via GitHub SSO", async () => {
    const cliDir = join(root, "inv-manual");
    let capturedAuthUrl = "";
    const { io, getStdout } = makeInvIo({
      env: { INVINCIBLE_CLI_HOME: cliDir, INVINCIBLE_KEYSTORE: "file", SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" },
      isTty: true,
      readLine: async () => {
        // Complete GitHub callback -> node returns HTML page containing <pre>tx.ticket</pre>
        const u = new URL(capturedAuthUrl);
        const cb = await confirmInBrowser(`${proxyOrigin}/connect/sso/callback/github?code=cli-gh-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
        expect(cb.status).toBe(200);
        const html = await cb.text();
        expect(html).toContain("SSH Box");
        // The node's own code names its own address (ic2.<tx>.<ticket>.<address>), which inv asked: taken.
        const shown = html.match(/<pre>([^<]+)<\/pre>/)![1]!;
        expect(shown.startsWith("ic2.")).toBe(true);
        expect(shown.endsWith(`.${b64u(utf8(proxyOrigin))}`)).toBe(true);
        return shown;
      },
    });
    const origErr = io.err;
    io.err = (text) => {
      origErr(text);
      const m = text.match(/https?:\/\/\S+/);
      if (m) capturedAuthUrl = m[0];
    };

    const code = await invRun(["connect", `invincible://connect?origin=${encodeURIComponent(proxyOrigin)}&provider=github`, "--name", "SSH Box", "--json"], io, { signInAt: STAND_IN_SIGN_IN });
    expect(code).toBe(0);
    const result = JSON.parse(getStdout()) as { paired: boolean; name: string };
    expect(result.paired).toBe(true);
    expect(result.name).toBe("SSH Box");
  });

  test("gi1. invite link seamlessly passes through to inv pair", async () => {
    const admin = makeAdminClient();
    const created = await admin.call<{ id: string; invite: string; url: string }>("createInvite", { kind: "client", origin: proxyOrigin });

    const cliDir = join(root, "inv-passthrough");
    const { io, getStdout } = makeInvIo({
      env: { INVINCIBLE_CLI_HOME: cliDir, INVINCIBLE_KEYSTORE: "file" },
      isTty: false,
    });

    // Approve the pending pairing as soon as `inv connect <gi1.…>` submits it
    const approver = (async () => {
      for (let i = 0; i < 40; i++) {
        const { pairings } = await admin.call<{ pairings: { invite: string; device: string }[] }>("pairings");
        const pending = pairings.find((p) => p.invite === created.id);
        if (pending) {
          await admin.call("approvePairing", { invite: pending.invite, device: pending.device });
          return;
        }
        await Bun.sleep(25);
      }
    })();

    const code = await invRun(["connect", created.invite, "--name", "Invite Passthrough", "--json"], io, {
      pairIntervalMs: 30,
      pairTimeoutMs: 5_000,
    });
    await approver;
    expect(code).toBe(0);
    const result = JSON.parse(getStdout()) as { paired: boolean; name: string };
    expect(result.paired).toBe(true);
    expect(result.name).toBe("Invite Passthrough");
  });

  test("Cloudflare edge token headers are attached from 0600 cf-edge.json / env without appearing in cli.json or URLs", async () => {
    const cliDir = join(root, "inv-cf-edge");
    const cliHome = new CliHome(cliDir);
    cliHome.saveCfEdgeToken(proxyOrigin, "FAKE-cf-client-id", "FAKE-cf-client-secret");

    const seenHeaders: Record<string, string>[] = [];
    const wrappedFetch = (async (input: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenHeaders.push({
        id: h.get("CF-Access-Client-Id") ?? "",
        secret: h.get("CF-Access-Client-Secret") ?? "",
      });
      return fetch(input, init);
    }) as typeof fetch;

    const { io } = makeInvIo({
      env: { INVINCIBLE_CLI_HOME: cliDir, INVINCIBLE_KEYSTORE: "file" },
      isTty: true,
    });
    const code = await invRun(["connect", proxyOrigin, "--google", "--name", "Edge Client"], io, {
      signInAt: STAND_IN_SIGN_IN,
      fetch: wrappedFetch,
      openBrowser: async (authorizeUrl) => {
        const u = new URL(authorizeUrl);
        lastNonce = u.searchParams.get("nonce")!;
        const cb = await confirmInBrowser(`${proxyOrigin}/connect/sso/callback/google?code=edge-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
        await fetch(cb.headers.get("location")!);
      },
    });
    expect(code).toBe(0);
    expect(seenHeaders.length).toBeGreaterThanOrEqual(4); // methods, start, finish, whoami
    for (const h of seenHeaders) {
      expect(h.id).toBe("FAKE-cf-client-id");
      expect(h.secret).toBe("FAKE-cf-client-secret");
    }
    // Never written into cli.json
    const cliJson = readFileSync(cliHome.pairingPath, "utf8");
    expect(cliJson).not.toContain("FAKE-cf-client-secret");
  });

  test("the Access service token goes to the one origin it was saved for, never to another a link or QR names", async () => {
    const methodsOnly = (seen: { url: string; headers: Headers }[]) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(input), headers: new Headers(init?.headers) });
        return Response.json({ v: 1, pair: true, google: false, cloudflare: false, github: false, cloudflareHint: false });
      }) as typeof fetch;
    const cfHeaders = (seen: { headers: Headers }[]) => seen.filter((r) => r.headers.has("CF-Access-Client-Secret") || r.headers.has("CF-Access-Client-Id"));

    // A token from the environment, bound to node.example.test; a Quick Connect link naming another origin.
    const seen1: { url: string; headers: Headers }[] = [];
    const env = { INVINCIBLE_CLI_HOME: join(root, "inv-cf-bound-1"), INVINCIBLE_KEYSTORE: "file", INVINCIBLE_CF_ACCESS_CLIENT_ID: "FAKE-id.access", INVINCIBLE_CF_ACCESS_CLIENT_SECRET: "FAKE-cf-service-secret", INVINCIBLE_CF_ACCESS_ORIGIN: "https://node.example.test" };
    await connectCommand({ env, target: `invincible://connect?origin=${encodeURIComponent("https://evil.example.test")}`, fetch: methodsOnly(seen1) }, { say: () => {}, isTty: false }).catch(() => {});
    expect(seen1[0]?.url).toBe("https://evil.example.test/connect/methods");
    expect(cfHeaders(seen1)).toEqual([]);
    // To its own origin, it goes.
    const seen2: { url: string; headers: Headers }[] = [];
    await connectCommand({ env, target: "https://node.example.test", fetch: methodsOnly(seen2) }, { say: () => {}, isTty: false }).catch(() => {});
    expect(cfHeaders(seen2)).toHaveLength(1);
    // One from the environment that names no origin goes nowhere.
    const seen3: { url: string; headers: Headers }[] = [];
    const { INVINCIBLE_CF_ACCESS_ORIGIN: _, ...unbound } = env;
    await connectCommand({ env: unbound, target: "https://node.example.test", fetch: methodsOnly(seen3) }, { say: () => {}, isTty: false }).catch(() => {});
    expect(cfHeaders(seen3)).toEqual([]);

    // A saved one (cf-edge.json) likewise: its own origin only.
    const dir = join(root, "inv-cf-bound-2");
    new CliHome(dir).saveCfEdgeToken("https://node.example.test", "FAKE-id.access", "FAKE-cf-service-secret");
    const seen4: { url: string; headers: Headers }[] = [];
    await connectCommand({ env: { INVINCIBLE_CLI_HOME: dir, INVINCIBLE_KEYSTORE: "file" }, target: "https://evil.example.test", fetch: methodsOnly(seen4) }, { say: () => {}, isTty: false }).catch(() => {});
    expect(cfHeaders(seen4)).toEqual([]);
    expect(new CliHome(dir).cfEdgeHeaders({}, "https://node.example.test")).toEqual({ "CF-Access-Client-Id": "FAKE-id.access", "CF-Access-Client-Secret": "FAKE-cf-service-secret" });
    expect(new CliHome(dir).cfEdgeHeaders({}, "https://node.example.test.evil.example.test")).toEqual({});
  });

  test("a refused connect keeps a saved cf-edge.json; a token from the environment is saved, bound to its origin, once connected", async () => {
    const dir = join(root, "inv-cf-kept");
    new CliHome(dir).saveCfEdgeToken("https://node.example.test", "FAKE-id.access", "FAKE-cf-service-secret");
    const refusing = (async (input: string | URL | Request) =>
      String(input).endsWith("/connect/methods")
        ? Response.json({ v: 1, pair: true, google: false, cloudflare: true, github: false, cloudflareHint: false })
        : Response.json({ error: "SSO provider is not enabled" }, { status: 403 })) as typeof fetch;
    await connectCommand(
      { env: { INVINCIBLE_CLI_HOME: dir, INVINCIBLE_KEYSTORE: "file" }, target: "https://node.example.test", manual: true, fetch: refusing },
      { say: () => {}, isTty: false, readLine: async () => "" },
    ).catch(() => {});
    expect(existsSync(new CliHome(dir).cfEdgePath)).toBe(true);
    expect(new CliHome(dir).pairing()).toBeNull();

    // Connected with a token from the environment: kept in cf-edge.json (0600) for this origin, so inv needs no env after.
    const savedDir = join(root, "inv-cf-saved");
    const { io } = makeInvIo({
      env: { INVINCIBLE_CLI_HOME: savedDir, INVINCIBLE_KEYSTORE: "file", INVINCIBLE_CF_ACCESS_CLIENT_ID: "FAKE-env-id.access", INVINCIBLE_CF_ACCESS_CLIENT_SECRET: "FAKE-env-cf-secret", INVINCIBLE_CF_ACCESS_ORIGIN: proxyOrigin },
      isTty: true,
    });
    const code = await invRun(["connect", proxyOrigin, "--google", "--name", "Edge Saved"], io, {
      signInAt: STAND_IN_SIGN_IN,
      openBrowser: async (authorizeUrl) => {
        const u = new URL(authorizeUrl);
        lastNonce = u.searchParams.get("nonce")!;
        const cb = await confirmInBrowser(`${proxyOrigin}/connect/sso/callback/google?code=edge-saved&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
        await fetch(cb.headers.get("location")!);
      },
    });
    expect(code).toBe(0);
    const saved = new CliHome(savedDir);
    expect(statSync(saved.cfEdgePath).mode & 0o777).toBe(0o600);
    expect(saved.cfEdgeHeaders({}, proxyOrigin)).toEqual({ "CF-Access-Client-Id": "FAKE-env-id.access", "CF-Access-Client-Secret": "FAKE-env-cf-secret" });
    expect(readFileSync(saved.pairingPath, "utf8")).not.toContain("FAKE-env-cf-secret");
  });
});
