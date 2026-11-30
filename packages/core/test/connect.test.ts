import { describe, expect, test } from "bun:test";
import {
  b64u,
  Bodies,
  buildConnectUrl,
  canonical,
  CLIENT_DEFAULT_SCOPES,
  clientIdentity,
  CloudflareVerifyInput,
  COMPLETION_CODE_PREFIX,
  CompletionCode,
  encodeInvite,
  formatCompletionCode,
  isWord,
  newClientSecret,
  newInvite,
  newNodeIdentity,
  parseCompletionCode,
  parseConnectLink,
  parseEvent,
  parseSsoVaultRecord,
  PublicOrigin,
  randomBytes,
  routes,
  sameOrigin,
  serializeSsoVaultRecord,
  sha256B64u,
  signEvent,
  signInPageProblem,
  SSO_SIGN_IN_ORIGINS,
  utf8,
  signP256,
  SSO_FINISH_DOMAIN,
  SSO_START_DOMAIN,
  SsoFinishInput,
  ssoFinishSigningInput,
  ssoPolicyDigest,
  ssoPolicyFromInput,
  ssoSecretName,
  ssoSecretOrigin,
  SsoSetInput,
  SsoStartFields,
  SsoStartInput,
  ssoStartSigningInput,
  verifySsoFinishSignature,
  verifySsoStartSignature,
  WORD_SCOPES,
} from "../src/index.ts";

const FLEET = "f".repeat(43);

describe("PublicOrigin validation", () => {
  test("accepts strict https origins and loopback http origins, normalized", () => {
    expect(PublicOrigin.parse("https://node.example.test")).toBe("https://node.example.test");
    expect(PublicOrigin.parse("https://NODE.EXAMPLE.TEST:443/")).toBe("https://node.example.test");
    expect(PublicOrigin.parse("https://node.example.test:8443")).toBe("https://node.example.test:8443");
    expect(PublicOrigin.parse("http://127.0.0.1:7778")).toBe("http://127.0.0.1:7778");
    expect(PublicOrigin.parse("http://localhost:8080/")).toBe("http://localhost:8080");
    expect(PublicOrigin.parse("http://[::1]:7778")).toBe("http://[::1]:7778");
  });

  test("an emulator's host alias (10.0.2.2) is a routable private address, never loopback here", () => {
    // Android's emulator reaches its host at 10.0.2.2, but off an emulator it is any machine on a 10/8 network: plain
    // http to it is refused by the shared parser and PublicOrigin alike (an emulator build allows it in its own code).
    expect(PublicOrigin.safeParse("http://10.0.2.2:7778").success).toBe(false);
    expect(PublicOrigin.safeParse("http://10.0.2.2").success).toBe(false);
    expect(parseConnectLink("http://10.0.2.2:8443/")).toBeNull();
    expect(parseConnectLink(`invincible://connect?origin=${encodeURIComponent("http://10.0.2.2:8443")}`)).toBeNull();
    const token = encodeInvite(newInvite("https://node.example.test", FLEET, "client").invite);
    expect(parseConnectLink(`invincible://pair?invite=${token}&origin=${encodeURIComponent("http://10.0.2.2:8443")}`)).toBeNull();
    // https to it is an origin like any other.
    expect(PublicOrigin.parse("https://10.0.2.2:8443")).toBe("https://10.0.2.2:8443");
  });

  test("rejects non-loopback http, userinfo, paths, queries, fragments, and backslashes", () => {
    for (const bad of [
      "http://node.example.test",
      "http://192.0.2.10:7778",
      "http://127.0.0.1.evil.example.test",
      "https://user:pass@node.example.test",
      "https://user@node.example.test",
      "https://@node.example.test",
      "https://node.example.test/path",
      "https://node.example.test/a/..",
      "https://node.example.test//",
      "https://node.example.test?a=1",
      "https://node.example.test?",
      "https://node.example.test#frag",
      "https://node.example.test#",
      "https://evil.example.test\\@node.example.test",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "not-a-url",
      "",
    ]) {
      expect(PublicOrigin.safeParse(bad).success).toBe(false);
    }
  });
});

describe("SSO handshake schemas & P-256 PoP signing", () => {
  const secret = new Uint8Array(32).fill(0x22);
  const client = clientIdentity(secret);
  const node = newNodeIdentity();
  const clientVerifier = b64u(new Uint8Array(32).fill(0x33));
  const clientCommitment = sha256B64u(clientVerifier);
  const challenge = "c2xpY2UtOC1jaGFsbGVuZ2U";
  const tx = b64u(new Uint8Array(24).fill(0x44));
  const ticket = b64u(new Uint8Array(32).fill(0x55));

  test("ssoStartSigningInput is deterministic and verifySsoStartSignature rejects any mutation", () => {
    const fields: SsoStartFields = {
      provider: "google",
      device: client.id,
      name: "Test Phone",
      returnTo: "web",
      clientCommitment,
      challenge,
      ts: 1_797_206_400_000,
    };
    const bytes = ssoStartSigningInput(fields);
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded.startsWith(`${SSO_START_DOMAIN}\n`)).toBe(true);
    // Extra JS properties are ignored when canonicalizing signing input.
    expect(ssoStartSigningInput({ ...fields, extra: "ignored" } as SsoStartFields)).toEqual(bytes);

    const sig = b64u(signP256(secret, bytes));
    const full = SsoStartInput.parse({ ...fields, sig });
    expect(verifySsoStartSignature(full)).toBe(true);

    // Mutating any field invalidates signature
    expect(verifySsoStartSignature({ ...full, provider: "github" })).toBe(false);
    expect(verifySsoStartSignature({ ...full, name: "Other Phone" })).toBe(false);
    expect(verifySsoStartSignature({ ...full, returnTo: "native" })).toBe(false);
    expect(verifySsoStartSignature({ ...full, ts: full.ts + 1 })).toBe(false);
    expect(verifySsoStartSignature({ ...full, challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })).toBe(false);
    expect(verifySsoStartSignature({ ...full, clientCommitment: sha256B64u("other") })).toBe(false);

    // Wrong client device fails
    const other = clientIdentity(newClientSecret());
    expect(verifySsoStartSignature({ ...full, device: other.id })).toBe(false);

    // Non-canonical base64url signature fails (set unused bit in final char)
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const respelled = sig.slice(0, -1) + alphabet[alphabet.indexOf(sig.at(-1)!) | 1];
    expect(verifySsoStartSignature({ ...full, sig: respelled })).toBe(false);
  });

  test("loopbackPort is required iff returnTo is cli-loopback", () => {
    const base = {
      provider: "github" as const,
      device: client.id,
      name: "CLI",
      clientCommitment,
      challenge,
      ts: 1_797_206_400_000,
    };
    expect(SsoStartFields.safeParse({ ...base, returnTo: "cli-loopback", loopbackPort: 45123 }).success).toBe(true);
    expect(SsoStartFields.safeParse({ ...base, returnTo: "cli-loopback" }).success).toBe(false);
    expect(SsoStartFields.safeParse({ ...base, returnTo: "cli-loopback", loopbackPort: 80 }).success).toBe(false);
    expect(SsoStartFields.safeParse({ ...base, returnTo: "web", loopbackPort: 45123 }).success).toBe(false);
    // Node Ed25519 IDs are never valid client device IDs for SSO.
    expect(SsoStartFields.safeParse({ ...base, device: node.id, returnTo: "web" }).success).toBe(false);
  });

  test("ssoFinishSigningInput binds tx, ticketHash, device, node, challenge, and ts", () => {
    const ticketHash = sha256B64u(ticket);
    const input = ssoFinishSigningInput({ tx, ticketHash, device: client.id, node: node.id, challenge, ts: 1_797_206_410_000 });
    expect(new TextDecoder().decode(input).startsWith(`${SSO_FINISH_DOMAIN}\n`)).toBe(true);
    const sig = b64u(signP256(secret, input));
    const finish = SsoFinishInput.parse({ tx, ticket, device: client.id, clientVerifier, challenge, ts: 1_797_206_410_000, sig });
    expect(verifySsoFinishSignature(finish, node.id)).toBe(true);
    expect(verifySsoFinishSignature(finish, newNodeIdentity().id)).toBe(false);
    expect(verifySsoFinishSignature({ ...finish, ticket: b64u(new Uint8Array(32).fill(0x66)) }, node.id)).toBe(false);
    expect(verifySsoFinishSignature({ ...finish, ts: finish.ts + 1 }, node.id)).toBe(false);
  });

  test("CloudflareVerifyInput strictly accepts only valid TxId", () => {
    expect(CloudflareVerifyInput.safeParse({ tx }).success).toBe(true);
    expect(CloudflareVerifyInput.safeParse({ tx, extra: 1 }).success).toBe(false);
    expect(CloudflareVerifyInput.safeParse({ tx: "short" }).success).toBe(false);
  });
});

describe("SsoSetInput, policyDigest, and vault serialization", () => {
  test("Cloudflare's thisNode is one of its AUD tags, node-local: never in the policy or its digest", () => {
    const aud = ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "f".repeat(64)];
    const base = { provider: "cloudflare", teamDomain: "example-team", aud, allowedEmails: ["owner@example.test"] };
    expect(SsoSetInput.safeParse({ ...base, thisNode: aud[1] }).success).toBe(true);
    expect(SsoSetInput.safeParse({ ...base, thisNode: null }).success).toBe(true);
    expect(SsoSetInput.safeParse({ ...base, thisNode: "e".repeat(64) }).success).toBe(false);
    const a = ssoPolicyFromInput(SsoSetInput.parse({ ...base, thisNode: aud[0] }));
    const b = ssoPolicyFromInput(SsoSetInput.parse({ ...base, thisNode: aud[1] }));
    expect(ssoPolicyDigest(a)).toBe(ssoPolicyDigest(b));
    expect(JSON.stringify(a)).not.toContain("thisNode");
  });

  test("rejects gateway:mint, empty allowlists, duplicate entries, and invalid domains", () => {
    expect(
      SsoSetInput.safeParse({
        provider: "google",
        clientId: "1234567890-fake.apps.googleusercontent.com",
        allowed: [{ email: "owner@example.test" }],
        scopes: ["mind:read", "gateway:mint"],
      }).success,
    ).toBe(false);

    expect(
      SsoSetInput.safeParse({
        provider: "google",
        clientId: "1234567890-fake.apps.googleusercontent.com",
        allowed: [],
      }).success,
    ).toBe(false);

    expect(
      SsoSetInput.safeParse({
        provider: "google",
        clientId: "1234567890-fake.apps.googleusercontent.com",
        allowed: [{ email: "owner@example.test" }, { email: "OWNER@EXAMPLE.TEST" }],
      }).success,
    ).toBe(false);

    expect(
      SsoSetInput.safeParse({
        provider: "cloudflare",
        teamDomain: "team.cloudflareaccess.com",
        aud: ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
        allowedEmails: ["owner@example.test"],
      }).success,
    ).toBe(false);

    expect(
      SsoSetInput.safeParse({
        provider: "github",
        clientId: "Iv1.0123456789abcdef",
        allowed: [{ id: 0 }],
      }).success,
    ).toBe(false);

    expect(
      SsoSetInput.safeParse({
        provider: "github",
        clientId: "Iv1.0123456789abcdef",
        allowed: [{ id: 42 }, { id: 42, label: "dup" }],
      }).success,
    ).toBe(false);
  });

  test("policyDigest excludes clientSecret and vault serialization ends in v:1 (zero hint leak)", () => {
    const a = SsoSetInput.parse({
      provider: "google",
      clientId: "1234567890-fake.apps.googleusercontent.com",
      clientSecret: "FAKE-google-secret-value-1111",
      allowed: [{ email: "Owner@Example.Test" }],
    });
    const b = SsoSetInput.parse({
      provider: "google",
      clientId: "1234567890-fake.apps.googleusercontent.com",
      clientSecret: "FAKE-google-secret-value-2222",
      allowed: [{ email: "owner@example.test" }],
    });
    const polA = ssoPolicyFromInput(a);
    const polB = ssoPolicyFromInput(b);
    expect(ssoPolicyDigest(polA)).toBe(ssoPolicyDigest(polB));
    expect(ssoSecretName("google")).toBe("connect:sso:google");
    expect(ssoSecretOrigin(polA)).toBe("https://oauth2.googleapis.com");

    const serialized = serializeSsoVaultRecord({ policy: polA, clientSecret: "FAKE-google-secret-value-9876" });
    expect(serialized.endsWith(',"v":1}')).toBe(true);
    // Vault computes hint as `…${value.slice(-4)}` — must never expose secret chars.
    expect(serialized.slice(-4)).not.toContain("9876");
    expect(parseSsoVaultRecord(serialized)).toEqual({ policy: polA, clientSecret: "FAKE-google-secret-value-9876" });
    expect(parseSsoVaultRecord("not-json")).toBeNull();
    expect(parseSsoVaultRecord(JSON.stringify({ policy: polA, v: 2 }))).toBeNull();
  });

  test("Cloudflare and GitHub vault origin pins", () => {
    const cf = ssoPolicyFromInput(
      SsoSetInput.parse({
        provider: "cloudflare",
        teamDomain: "acme-dev",
        aud: ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
        allowedEmails: ["owner@example.test"],
      }),
    );
    expect(ssoSecretOrigin(cf)).toBe("https://acme-dev.cloudflareaccess.com");

    const gh = ssoPolicyFromInput(
      SsoSetInput.parse({
        provider: "github",
        clientId: "Iv1.0123456789abcdef",
        allowed: [{ id: 12345, label: "owner" }],
      }),
    );
    expect(ssoSecretOrigin(gh)).toBe("https://github.com");
  });
});

describe("parseConnectLink", () => {
  const { invite } = newInvite("https://node.example.test", FLEET, "client");
  const token = encodeInvite(invite);
  const tx = b64u(randomBytes(24));
  const ticket = b64u(randomBytes(32));

  test("parses all valid invite, connect, and sso-callback forms", () => {
    expect(parseConnectLink(token)).toEqual({ kind: "invite", invite: token, origin: null });
    expect(parseConnectLink(`https://node.example.test/#pair=${token}`)).toEqual({ kind: "invite", invite: token, origin: "https://node.example.test" });
    expect(parseConnectLink(`https://node.example.test/?pair=${token}`)).toEqual({ kind: "invite", invite: token, origin: "https://node.example.test" });
    expect(parseConnectLink(`http://127.0.0.1:7778/#pair=${token}`)).toEqual({ kind: "invite", invite: token, origin: "http://127.0.0.1:7778" });
    expect(parseConnectLink(`invincible://pair?invite=${token}&origin=${encodeURIComponent("https://node.example.test")}`)).toEqual({
      kind: "invite",
      invite: token,
      origin: "https://node.example.test",
    });
    expect(parseConnectLink(`invincible://pair#pair=${token}`)).toEqual({ kind: "invite", invite: token, origin: null });
    expect(parseConnectLink(`invincible:https://node.example.test/#pair=${token}`)).toEqual({
      kind: "invite",
      invite: token,
      origin: "https://node.example.test",
    });
    expect(parseConnectLink(`invincible:${token}`)).toEqual({ kind: "invite", invite: token, origin: null });

    expect(parseConnectLink(buildConnectUrl("https://node.example.test"))).toEqual({ kind: "connect", origin: "https://node.example.test" });
    expect(parseConnectLink(buildConnectUrl("https://node.example.test", "google"))).toEqual({ kind: "connect", origin: "https://node.example.test", provider: "google" });
    expect(parseConnectLink("https://node.example.test/#connect")).toEqual({ kind: "connect", origin: "https://node.example.test" });
    expect(parseConnectLink("https://node.example.test")).toEqual({ kind: "connect", origin: "https://node.example.test" });
    expect(parseConnectLink("http://localhost:7778/")).toEqual({ kind: "connect", origin: "http://localhost:7778" });

    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}`)).toEqual({ kind: "sso-callback", tx, ticket });
    expect(parseConnectLink(`invincible://sso-callback#tx=${tx}&ticket=${ticket}`)).toEqual({ kind: "sso-callback", tx, ticket });
    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&error=expired`)).toEqual({ kind: "sso-callback", tx, error: "expired" });
  });

  test("an app's callback names the node's own address (origin), read as an origin is; one that names it badly or twice is refused", () => {
    const at = (origin: string) => `&origin=${encodeURIComponent(origin)}`;
    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}${at("https://node.example.test")}`)).toEqual({
      kind: "sso-callback",
      tx,
      ticket,
      origin: "https://node.example.test",
    });
    expect(parseConnectLink(`invincible://sso-callback#tx=${tx}&error=access_denied${at("http://127.0.0.1:7778")}`)).toEqual({
      kind: "sso-callback",
      tx,
      error: "access_denied",
      origin: "http://127.0.0.1:7778",
    });
    // Written as an origin is: the scheme and host in lower case, a default port and a final slash left out.
    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}${at("HTTPS://Node.Example.Test:443/")}`)).toMatchObject({ origin: "https://node.example.test" });
    // None named: read, without one (the apps and inv refuse it: no downgrade).
    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}`)).not.toHaveProperty("origin");
    for (const bad of [
      "http://node.example.test",
      "https://node.example.test/path",
      "https://user@node.example.test",
      "node.example.test",
      "",
    ]) {
      expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}${at(bad)}`)).toBeNull();
    }
    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}${at("https://node.example.test")}${at("https://evil.example.test")}`)).toBeNull();
    expect(parseConnectLink(`invincible://sso-callback?tx=${tx}&ticket=${ticket}${at("https://node.example.test")}${at("https://node.example.test")}`)).toBeNull();
  });

  test("sameOrigin: one node's address however it is written, and nothing that isn't an origin", () => {
    for (const [a, b] of [
      ["https://node.example.test", "https://node.example.test/"],
      ["https://node.example.test", "HTTPS://Node.Example.Test:443"],
      ["https://node.example.test", "https://node.example.test."],
      ["https://node.example.test:8443", "https://node.example.test:08443"],
      ["http://127.0.0.1:7778", "http://127.0.0.1:7778/"],
    ]) {
      expect(sameOrigin(a!, b!)).toBe(true);
      expect(sameOrigin(b!, a!)).toBe(true);
    }
    for (const [a, b] of [
      ["https://node.example.test", "https://node-example.test"],
      ["https://node.example.test", "https://evil.node.example.test"],
      ["https://node.example.test", "https://node.example.test:8443"],
      ["http://127.0.0.1:7778", "http://127.0.0.1:7779"],
      ["http://127.0.0.1:7778", "https://127.0.0.1:7778"],
      // A name on this machine isn't its address: inv asks the one it was given.
      ["http://127.0.0.1:7778", "http://localhost:7778"],
      ["http://node.example.test", "http://node.example.test"],
      ["https://user@node.example.test", "https://node.example.test"],
      ["", ""],
    ]) {
      expect(sameOrigin(a!, b!)).toBe(false);
    }
  });

  test("rejects open redirects, userinfo, non-loopback HTTP, unknown schemes, HPP, and malformed links", () => {
    for (const bad of [
      "http://node.example.test",
      `http://node.example.test/#pair=${token}`,
      `invincible://connect?origin=${encodeURIComponent("http://node.example.test")}`,
      "https://user:pass@node.example.test",
      `https://user@node.example.test/#pair=${token}`,
      `invincible://connect?origin=${encodeURIComponent("https://user@node.example.test")}`,
      "https://node.example.test/evil",
      "https://node.example.test/a/..",
      `https://node.example.test/evil/#pair=${token}`,
      "https://node.example.test/?redirect=https://evil.example.test",
      `https://node.example.test/?pair=${token}&extra=1`,
      "https://node.example.test/#unknown",
      `invincible://connect?origin=${encodeURIComponent("https://node.example.test/path")}`,
      `invincible://connect?origin=${encodeURIComponent("https://node.example.test")}&provider=saml`,
      `invincible://connect?origin=${encodeURIComponent("https://node.example.test")}&origin=${encodeURIComponent("https://evil.example.test")}`,
      `invincible://pair?invite=${token}&origin=${encodeURIComponent("http://evil.example.test")}`,
      `invincible://pair?invite=${token}&invite=${token}`,
      `invincible://sso-callback?tx=${tx}&ticket=${ticket}&error=access_denied`,
      `invincible://sso-callback?tx=${tx}`,
      `invincible://sso-callback?tx=${tx}&ticket=too-short`,
      `invincible://sso-callback?tx=${tx}&error=bogus`,
      `invincible://sso-callback?tx=${tx}&tx=${tx}&ticket=${ticket}`,
      "invincible://evil/path",
      "invincible:https://node.example.test", // carried legacy scheme must contain an invite
      "https://evil.example.test\\@node.example.test",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "gi1.not-valid-base64!!!",
      "https://node.example.test\n#connect",
      "",
    ]) {
      expect(parseConnectLink(bad)).toBeNull();
    }
  });
});

describe("a completion code names the address it was shown at", () => {
  /*
   * A pasted completion code (inv connect --manual, the web app's other window) is carried by you, so whoever takes it
   * can't tell which address showed it unless the code says: one a relay's page made the node show would finish through
   * the relay (the re-check of 30 November 2026, M1 and W1). The code says the address it was shown at, and is taken
   * only where that is the address asked.
   */
  const tx = b64u(randomBytes(24));
  const ticket = b64u(randomBytes(32));
  const at = (origin: string) => b64u(utf8(origin));

  test("written as ic2.<tx>.<ticket>.<address>, and read back as it was written, however it is pasted", () => {
    expect(COMPLETION_CODE_PREFIX).toBe("ic2");
    const code = formatCompletionCode({ tx, ticket, origin: "https://node.example.test" });
    expect(code).toBe(`ic2.${tx}.${ticket}.${at("https://node.example.test")}`);
    expect(parseCompletionCode(code)).toEqual({ v: 2, tx, ticket, origin: "https://node.example.test" });
    expect(parseCompletionCode(`  ${code}\n`)).toEqual({ v: 2, tx, ticket, origin: "https://node.example.test" });
    expect(CompletionCode.parse(code)).toEqual({ v: 2, tx, ticket, origin: "https://node.example.test" });
    // An address is written as an origin is: the node's own, or one on this machine for testing.
    expect(formatCompletionCode({ tx, ticket, origin: "HTTPS://Node.Example.Test:443/" })).toBe(code);
    expect(parseCompletionCode(formatCompletionCode({ tx, ticket, origin: "http://127.0.0.1:7778" }))).toMatchObject({ origin: "http://127.0.0.1:7778" });
    expect(() => formatCompletionCode({ tx, ticket, origin: "http://node.example.test" })).toThrow();
    expect(() => formatCompletionCode({ tx: "short", ticket, origin: "https://node.example.test" })).toThrow();
  });

  test("an older node's two-part code is read as naming no address, so a client can say to update the node", () => {
    expect(parseCompletionCode(`${tx}.${ticket}`)).toEqual({ v: 1, tx, ticket });
    expect(parseCompletionCode(` ${tx}.${ticket}\n`)).toEqual({ v: 1, tx, ticket });
  });

  test("anything else is no code: a missing or bad address, one written otherwise than an origin is, another version", () => {
    for (const bad of [
      `ic2.${tx}.${ticket}`,
      `ic2.${tx}.${ticket}.`,
      `ic2.${tx}.${ticket}.${at("http://node.example.test")}`,
      `ic2.${tx}.${ticket}.${at("https://node.example.test/")}`,
      `ic2.${tx}.${ticket}.${at("https://Node.example.test")}`,
      `ic2.${tx}.${ticket}.${at("https://user@node.example.test")}`,
      `ic2.${tx}.${ticket}.${at("https://node.example.test/path")}`,
      `ic2.${tx}.${ticket}.${at("javascript:alert(1)")}`,
      `ic2.${tx}.${ticket}.${at("https://node.example.test")}=`,
      `ic2.${tx}.${ticket}.${at("https://node.example.test")}.${at("https://evil.example.test")}`,
      `ic2.${tx}.${ticket}.!!!`,
      `IC2.${tx}.${ticket}.${at("https://node.example.test")}`,
      `ic3.${tx}.${ticket}.${at("https://node.example.test")}`,
      `ic2.${tx.slice(1)}.${ticket}.${at("https://node.example.test")}`,
      `ic2.${tx}.${ticket.slice(1)}.${at("https://node.example.test")}`,
      `ic2.${tx}.${ticket}.${at("https://node.example.test")}\n${tx}`,
      `${tx}.${ticket}.extra`,
      `${tx}.<script>`,
      "short.code",
      `ic2.${tx}.${ticket}.${at(`https://${"a".repeat(300)}.example.test`)}`,
      "",
    ]) {
      expect(parseCompletionCode(bad)).toBeNull();
    }
  });
});

describe("a sign-in's page, checked before anyone signs in", () => {
  /*
   * The re-check of 30 November 2026, L-b: a relay passing a node's answers on, or another name for the node, is caught
   * right after the start, before a provider's sign-in: Google's and GitHub's page on their own host, returning to the
   * address asked; Cloudflare's at the address asked. It takes away a relay's choice of the page you sign in on, and adds
   * to the check of the answer's own address, never replacing it.
   */
  const asked = "https://node.example.test";
  const back = (origin: string, provider = "github") => encodeURIComponent(`${origin}/connect/sso/callback/${provider}`);

  test("Google's and GitHub's page on their own host, returning to the address asked", () => {
    expect(SSO_SIGN_IN_ORIGINS).toEqual({ google: "https://accounts.google.com", github: "https://github.com" });
    expect(signInPageProblem("github", `https://github.com/login/oauth/authorize?client_id=x&redirect_uri=${back(asked)}&state=s`, asked)).toBeNull();
    expect(signInPageProblem("google", `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${back(asked, "google")}`, asked)).toBeNull();
    // The address asked however it is written.
    expect(signInPageProblem("github", `https://github.com/login/oauth/authorize?redirect_uri=${back("https://NODE.example.test:443")}`, "https://node.example.test.")).toBeNull();
    // Their page elsewhere: another host, plain http, a lookalike, userinfo, not a URL.
    for (const page of [
      `https://github.example.test/login/oauth/authorize?redirect_uri=${back(asked)}`,
      `http://github.com/login/oauth/authorize?redirect_uri=${back(asked)}`,
      `https://github.com.example.test/login/oauth/authorize?redirect_uri=${back(asked)}`,
      `https://gist.github.com/login/oauth/authorize?redirect_uri=${back(asked)}`,
      `https://user@github.com/login/oauth/authorize?redirect_uri=${back(asked)}`,
      `https://github.com:8443/login/oauth/authorize?redirect_uri=${back(asked)}`,
      `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${back(asked)}`,
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(signInPageProblem("github", page, asked)).toBe("not-the-providers");
    }
    // Returning to another address than the one asked, or to none, or to two.
    for (const page of [
      `https://github.com/login/oauth/authorize?redirect_uri=${back("https://node-example.test")}`,
      `https://github.com/login/oauth/authorize?redirect_uri=${back("https://evil.node.example.test")}`,
      `https://github.com/login/oauth/authorize?redirect_uri=${back("http://node.example.test")}`,
      `https://github.com/login/oauth/authorize?redirect_uri=${back("https://user@node.example.test")}`,
      `https://github.com/login/oauth/authorize?redirect_uri=${back(asked)}&redirect_uri=${back("https://evil.example.test")}`,
      "https://github.com/login/oauth/authorize?redirect_uri=nowhere",
      "https://github.com/login/oauth/authorize?state=s",
    ]) {
      expect(signInPageProblem("github", page, asked)).toBe("returns-elsewhere");
    }
  });

  test("Cloudflare's page at the address asked", () => {
    expect(signInPageProblem("cloudflare", `${asked}/connect/sso/cloudflare/complete?tx=t`, asked)).toBeNull();
    expect(signInPageProblem("cloudflare", "https://node-example.test/connect/sso/cloudflare/complete?tx=t", asked)).toBe("page-elsewhere");
    expect(signInPageProblem("cloudflare", "https://user@node.example.test/connect/sso/cloudflare/complete?tx=t", asked)).toBe("page-elsewhere");
    expect(signInPageProblem("cloudflare", "not a url", asked)).toBe("page-elsewhere");
  });

  test("a provider's stand-in only where its taker names one (tests)", () => {
    const at = { google: "https://mock-google.example.test", github: "http://127.0.0.1:8787" };
    expect(signInPageProblem("github", `http://127.0.0.1:8787/login/oauth/authorize?redirect_uri=${back(asked)}`, asked, at)).toBeNull();
    expect(signInPageProblem("github", `http://127.0.0.1:8787/login/oauth/authorize?redirect_uri=${back(asked)}`, asked)).toBe("not-the-providers");
    expect(signInPageProblem("github", `https://github.com/login/oauth/authorize?redirect_uri=${back(asked)}`, asked, at)).toBe("not-the-providers");
  });
});

describe("sso.set / sso.removed events, WORD_SCOPES, and API route contracts", () => {
  test("sso.set and sso.removed parse strictly and are signed owner words", () => {
    const node = newNodeIdentity();
    const policy = ssoPolicyFromInput(
      SsoSetInput.parse({
        provider: "github",
        clientId: "Iv1.0123456789abcdef",
        allowed: [{ id: 583231 }],
      }),
    );
    const setBody = Bodies["sso.set"].parse({
      provider: "github",
      enabled: true,
      scopes: CLIENT_DEFAULT_SCOPES,
      policyDigest: ssoPolicyDigest(policy),
      secret: ssoSecretName("github"),
    });
    const setEvent = signEvent(
      { v: 2, fleet: FLEET, hlc: "001797206400000.000000", device: node.id, prev: null, kind: "sso.set", body: setBody, prov: { trust: "owner" } },
      node,
    );
    expect(parseEvent(JSON.parse(JSON.stringify(setEvent))).body).toEqual(setBody);
    expect(canonical(setBody)).not.toContain("@");
    expect(canonical(setBody)).not.toContain("583231");

    const rmBody = Bodies["sso.removed"].parse({ provider: "github" });
    const rmEvent = signEvent(
      { v: 2, fleet: FLEET, hlc: "001797206400001.000000", device: node.id, prev: setEvent.id, kind: "sso.removed", body: rmBody, prov: { trust: "owner" } },
      node,
    );
    expect(parseEvent(JSON.parse(JSON.stringify(rmEvent))).body).toEqual(rmBody);

    expect(WORD_SCOPES["sso.set"]).toBe("fleet:admin");
    expect(WORD_SCOPES["sso.removed"]).toBe("fleet:admin");
    expect(isWord({ kind: "sso.set", body: setBody })).toBe(true);
    expect(isWord({ kind: "sso.removed", body: rmBody })).toBe(true);

    // Extra field or bad secret name rejected at schema boundary
    expect(() => Bodies["sso.set"].parse({ ...setBody, email: "leak@example.test" })).toThrow();
    expect(() => Bodies["sso.set"].parse({ ...setBody, secret: "other:secret" })).toThrow();
  });

  test("authenticated /api/connect/* routes declare exactly one scope (fleet:admin)", () => {
    for (const key of ["ssoConfig", "setSsoProvider", "removeSsoProvider", "resolveGithubUser", "connectInfo", "setPublicOrigin"] as const) {
      expect(routes[key].scope).toBe("fleet:admin");
      expect(routes[key].path.startsWith("/api/connect/")).toBe(true);
    }
  });
});
