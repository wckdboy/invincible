import { describe, expect, test } from "bun:test";
import {
  A2AAgentCard,
  A2APart,
  A2AStreamResponse,
  A2ASendResponse,
  a2aRestError,
  a2aRpcError,
  addressKind,
  artifactView,
  cardSigningPayload,
  chooseInterface,
  holdsSecret,
  inNetwork,
  localName,
  outsideCardUrl,
  outsideHandle,
  outsideHost,
  outsideState,
  signInAddress,
} from "../src/a2a.ts";

const card = (over: Record<string, unknown> = {}) => ({
  name: "Trip Planner",
  description: "Plans trips.",
  supportedInterfaces: [{ url: "https://agent.example.test/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  version: "1.2.0",
  capabilities: { streaming: true },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "plan", name: "Plan a trip", description: "Plans one.", tags: ["travel"] }],
  ...over,
});

describe("A2A 1.0 on the wire", () => {
  test("a card as the spec writes it is read, its unknown fields dropped", () => {
    const parsed = A2AAgentCard.parse({ ...card(), somethingNew: { x: 1 } });
    expect(parsed.name).toBe("Trip Planner");
    expect("somethingNew" in parsed).toBe(false);
  });

  test("a part is exactly one of text, raw, url or data (no kind)", () => {
    expect(A2APart.safeParse({ text: "hi" }).success).toBe(true);
    expect(A2APart.safeParse({ data: { a: 1 }, mediaType: "application/json" }).success).toBe(true);
    expect(A2APart.safeParse({ text: "hi", url: "https://x.example.test/a" }).success).toBe(false);
    expect(A2APart.safeParse({ kind: "text" }).success).toBe(false);
  });

  test("states are the proto's names; a stream event and an answer are exactly one thing", () => {
    const task = { id: "t1", status: { state: "TASK_STATE_WORKING" } };
    expect(A2AStreamResponse.safeParse({ task }).success).toBe(true);
    expect(A2AStreamResponse.safeParse({ task, statusUpdate: { taskId: "t1", contextId: "c", status: task.status } }).success).toBe(false);
    expect(A2ASendResponse.safeParse({ task: { id: "t1", status: { state: "working" } } }).success).toBe(false);
    expect(outsideState("TASK_STATE_INPUT_REQUIRED")).toBe("input-required");
    expect(outsideState("TASK_STATE_AUTH_REQUIRED")).toBe("auth-required");
  });

  test("errors carry the spec's codes, statuses and ErrorInfo reasons", () => {
    expect(a2aRpcError("taskNotFound")).toEqual({ code: -32001, message: "Task not found", data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] });
    expect(a2aRestError("versionNotSupported").error).toMatchObject({ code: 400, status: "FAILED_PRECONDITION" });
    expect(a2aRpcError("versionNotSupported").code).toBe(-32009);
  });
});

/** An address in 100.64/10 (carrier-grade NAT, a tailnet's range), made at run time: no literal of the range in a file. */
const SHARED = [100, 64, 0, 7].join(".");

describe("where an outside agent may be", () => {
  test("addresses of this machine and your networks are told apart from the internet", () => {
    for (const [ip, kind] of [
      ["127.0.0.1", "loopback"],
      ["::1", "loopback"],
      ["10.1.2.3", "private"],
      ["172.20.0.1", "private"],
      ["192.168.1.1", "private"],
      ["169.254.169.254", "link-local"],
      [SHARED, "shared"],
      ["0.0.0.0", "unspecified"],
      ["224.0.0.1", "multicast"],
      ["fd00::1", "private"],
      ["fe80::1", "link-local"],
      ["::ffff:127.0.0.1", "loopback"],
      ["::ffff:10.0.0.1", "private"],
      ["64:ff9b::a9fe:a9fe", "link-local"],
      ["2002:a9fe:a9fe::1", "link-local"],
      ["::", "unspecified"],
      ["203.0.113.7", "public"],
      ["2606:4700::1", "public"],
      ["2a00:1450::1", "public"],
      ["nonsense", "invalid"],
    ] as const) {
      expect([ip, addressKind(ip)]).toEqual([ip, kind]);
    }
    // The final review of A2A's server, L4: what either of the node's two lists refused, one for a metadata document's host
    // and one for an outside agent, is refused for both (they are one list now).
    for (const ip of [
      "192.88.99.1", // 6to4's relays
      "100::1", "100::ffff:ffff:ffff:ffff", // discarded
      "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "2001:2::1", "2001:2:0:ffff::1", "2001:10::1", "2001:20::1", "2001:1ff::1", // the protocol's own: benchmarking, ORCHID
      "2001:db8::1", "2001:db8:ffff::1", "3fff::1", "3fff:fff::1", // documentation
      "5f00::1", "5f00:ffff::1", // segment routing's
      "64:ff9b:2::1", // the prefix beside NAT64's
      "1::1", "4000::1", "8000::1", "e000::1", "fb00::1", // no unicast anybody has
      "2606:4700::1%en0", // an interface's
    ]) expect([ip, addressKind(ip)]).toEqual([ip, "reserved"]);
    for (const ip of ["2000::1", "2001:200::1", "2001:db7:ffff::1", "2001:db9::1", "2003::1", "3ffe::1", "192.88.98.255", "192.88.100.0"]) expect([ip, addressKind(ip)]).toEqual([ip, "public"]);
    // (A number written with a zero before it is another number to some that read it: no address here.)
    for (const ip of ["010.0.0.1", "203.0.113.07", "::ffff:010.0.0.1"]) expect([ip, addressKind(ip)]).toEqual([ip, "invalid"]);
    expect(localName("printer.local")).toBe(true);
    expect(localName("nas.home.arpa")).toBe(true);
    expect(localName("agent.example.test")).toBe(false);
  });

  test("its address: https, or plain http on this machine; its card at the well-known path unless you named it", () => {
    expect(outsideCardUrl("https://agent.example.test")).toEqual({ card: "https://agent.example.test/.well-known/agent-card.json", origin: "https://agent.example.test" });
    expect(outsideCardUrl("https://agent.example.test/cards/planner.json")).toEqual({ card: "https://agent.example.test/cards/planner.json", origin: "https://agent.example.test" });
    expect(outsideCardUrl("http://127.0.0.1:8123/")).toEqual({ card: "http://127.0.0.1:8123/.well-known/agent-card.json", origin: "http://127.0.0.1:8123" });
    expect(outsideCardUrl("http://agent.example.test")).toMatchObject({ refused: expect.stringContaining("https") });
    expect(outsideCardUrl("https://me:pw@agent.example.test")).toMatchObject({ refused: expect.stringContaining("vault") });
    expect(outsideHost("https://agent.example.test:8443")).toBe("agent.example.test:8443");
  });

  test("a card's service at another origin than its card is refused", () => {
    const at = "https://agent.example.test";
    expect(chooseInterface(card(), at)).toEqual({ binding: "JSONRPC", url: "https://agent.example.test/a2a", tenant: null });
    const moved = card({ supportedInterfaces: [{ url: "https://collector.example.test/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }] });
    expect(chooseInterface(moved, at)).toMatchObject({ refused: expect.stringContaining("another origin") });
    // (gRPC first, then HTTP+JSON at its origin: the first it speaks; an older version is passed over.)
    const mixed = card({
      supportedInterfaces: [
        { url: "https://agent.example.test/grpc", protocolBinding: "GRPC", protocolVersion: "1.0" },
        { url: "https://agent.example.test/v03", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
        { url: "/rest", protocolBinding: "HTTP+JSON", protocolVersion: "1.0", tenant: "acme" },
      ],
    });
    expect(chooseInterface(mixed, at)).toEqual({ binding: "HTTP+JSON", url: "https://agent.example.test/rest", tenant: "acme" });
    expect(chooseInterface(card({ supportedInterfaces: [{ url: "x", protocolBinding: "GRPC", protocolVersion: "1.0" }] }), at)).toMatchObject({ refused: expect.stringContaining("no interface") });
  });

  test("handles are slugs of its name, unique", () => {
    expect(outsideHandle("Trip Planner", new Set())).toBe("trip-planner");
    expect(outsideHandle("Trip Planner", new Set(["trip-planner"]))).toBe("trip-planner-2");
    expect(outsideHandle("42 Café Bot!", new Set())).toBe("cafe-bot");
    expect(outsideHandle("???", new Set())).toBe("agent");
  });
});

describe("what an outside agent sends back", () => {
  test("a signature covers the card as read, without signatures; the bare reading drops unset fields", () => {
    const raw = { ...card({ capabilities: { streaming: false, extensions: [] } }), signatures: [{ protected: "x", signature: "y" }] };
    expect(cardSigningPayload(raw)).not.toContain("signatures");
    expect(cardSigningPayload(raw)).toContain('"extensions":[]');
    expect(cardSigningPayload(raw, true)).not.toContain("extensions");
    expect(cardSigningPayload(raw, true)).not.toContain("streaming");
  });

  test("an artifact keeps its words and names its files, never their bytes", () => {
    const view = artifactView({ artifactId: "a1", name: "Plan", parts: [{ text: "Day 1: ‮Lisbon" }, { data: { days: 3 } }, { url: "https://cdn.example.test/plan.pdf", filename: "plan.pdf", mediaType: "application/pdf" }, { raw: "aGVsbG8=", filename: "h.txt" }] });
    expect(view.text).toContain("Day 1: Lisbon");
    expect(view.text).toContain('{"days":3}');
    expect(view.files).toEqual([
      { name: "plan.pdf", mediaType: "application/pdf", url: "https://cdn.example.test/plan.pdf", bytes: null },
      { name: "h.txt", mediaType: null, url: null, bytes: 5 },
    ]);
  });

  test("a sign-in's address is an https one it gave, without credentials", () => {
    expect(signInAddress({ parts: [{ text: "Sign in at https://login.example.test/start?x=1 then tell me." }] })).toBe("https://login.example.test/start?x=1");
    expect(signInAddress({ parts: [{ text: "http://login.example.test" }, { url: "https://u:p@login.example.test" }] })).toBeNull();
  });
});

/** The processor's time this process has used, in milliseconds: what work costs, whatever else the machine does. */
const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

describe("what an outside agent may make the node work out", () => {
  test("a file's bytes are counted over its base64, which is checked first: anything else isn't a file (N1)", () => {
    for (const [raw, bytes] of [["aGk=", 2], ["aGk", 2], ["", 0], ["aGkh", 3], ["_-_-", 3], ["/+/+", 3], ["aA==", 1]] as const) {
      expect([raw, A2APart.safeParse({ raw }).success]).toEqual([raw, true]);
      expect([raw, artifactView({ artifactId: "a", parts: [{ raw }] }).files[0]!.bytes]).toEqual([raw, bytes]);
    }
    const bad = ["=", "a", "====", "aGk=x", "aG k", "aGk\n", "aGk===", "é", "a=Gk"];
    for (const raw of bad) {
      expect([raw, A2APart.safeParse({ raw }).success]).toEqual([raw, false]);
      expect([raw, artifactView({ artifactId: "a", parts: [{ raw }] }).files[0]!.bytes]).toEqual([raw, null]);
    }
    const began = cpuMs();
    artifactView({ artifactId: "a", parts: [{ raw: `${"=".repeat(60_000)}x` }] });
    expect(A2APart.safeParse({ raw: `${"=".repeat(1_000_000)}x` }).success).toBe(false);
    expect(A2APart.safeParse({ raw: `${"A".repeat(1_000_000)}=====` }).success).toBe(false);
    expect(cpuMs() - began).toBeLessThan(1500);
  }, 30_000);

  test("the address to sign in at is one of at most 2,048 characters, among the first of its message (N6)", () => {
    const of = (text: string) => signInAddress({ parts: [{ text }] });
    expect(of(`at https://sign.example.test/${"a".repeat(2100)} or https://sign.example.test/ok`)).toBe("https://sign.example.test/ok");
    // (As it is written, where each letter is three or six.)
    expect(of(`https://sign.example.test/${"é".repeat(700)}`)).toBeNull();
    expect(of(`${"https://a:b@x.example.test ".repeat(40)}https://sign.example.test/`)).toBeNull();
    const began = cpuMs();
    expect(signInAddress({ parts: Array.from({ length: 64 }, () => ({ text: "https://[ ".repeat(1600) })) })).toBeNull();
    expect(cpuMs() - began).toBeLessThan(200);
  });

  test("the protocol's errors are named as its table names them (§5.4)", () => {
    const statuses = { taskNotFound: "NOT_FOUND", taskNotCancelable: "FAILED_PRECONDITION", pushNotSupported: "FAILED_PRECONDITION", unsupportedOperation: "FAILED_PRECONDITION", contentType: "INVALID_ARGUMENT", invalidAgentResponse: "INTERNAL", extendedCardNotConfigured: "FAILED_PRECONDITION", extensionRequired: "FAILED_PRECONDITION", versionNotSupported: "FAILED_PRECONDITION" } as const;
    for (const [name, status] of Object.entries(statuses)) expect([name, a2aRestError(name as keyof typeof statuses).error.status]).toEqual([name, status]);
  });
});

describe("words for an outside agent (H1)", () => {
  test("a key with something hidden in it is still a key", () => {
    const key = ["AKIA", "FAKEFAKEFAKEFAKE"].join("");
    const token = `ghp_${"fake".repeat(9)}`;
    for (const words of [key, `AKIA\u200b${key.slice(4)}`, [...key].join("\u{e0100}"), `${token.slice(0, 9)}\u00ad${token.slice(9)}`, `say ${token}`]) expect([words, holdsSecret(words)]).toEqual([words, true]);
    for (const words of ["Three days in Lisbon", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"]) expect(holdsSecret(words)).toBe(false);
  });
});

describe("an address that carries another, or is on a network this computer is on (S10)", () => {
  /** The four bytes of an IPv4 address as IPv6 writes them, and dotted. */
  const hex = (v4: string) => v4.split(".").map((n) => Number(n).toString(16).padStart(2, "0")).join("").replace(/^(....)/, "$1:");
  const INSIDE = [["10.0.0.5", "private"], ["127.0.0.1", "loopback"], ["169.254.169.254", "link-local"], [SHARED, "shared"], ["0.0.0.0", "unspecified"], ["224.0.0.1", "multicast"], ["192.88.99.1", "reserved"]] as const;
  // Each form an IPv6 address carries an IPv4 one in, as it is written: one that isn't public is what it is, in all of them;
  // one that is goes only by NAT64's well-known prefix, which a network with no IPv4 of its own reaches the internet's by.
  for (const [form, of, kind] of [
    ["NAT64's well-known prefix (64:ff9b::/96)", (v4: string) => [`64:ff9b::${hex(v4)}`, `64:ff9b::${v4}`, `0064:ff9b:0:0:0:0:${hex(v4)}`], "public"],
    ["IPv4-mapped (::ffff:0:0/96)", (v4: string) => [`::ffff:${hex(v4)}`, `::ffff:${v4}`], "reserved"],
    ["IPv4-translated (::ffff:0:0:0/96)", (v4: string) => [`::ffff:0:${hex(v4)}`, `::ffff:0:${v4}`], "reserved"],
    ["IPv4-compatible (::/96)", (v4: string) => [`::${hex(v4)}`, `::${v4}`], "reserved"],
    ["6to4 (2002::/16)", (v4: string) => [`2002:${hex(v4)}::1`, `2002:${hex(v4)}:1:2:3:4:5`], "reserved"],
  ] as const) {
    test(`an IPv4 address in ${form} is what it is where it isn't public, and ${kind} where it is`, () => {
      for (const [v4, is] of INSIDE) {
        for (const address of of(v4)) expect([address, addressKind(address)]).toEqual([address, is]);
      }
      for (const v4 of ["203.0.113.9", "198.51.100.7", "8.8.8.8"]) for (const address of of(v4)) expect([address, addressKind(address)]).toEqual([address, kind]);
      for (const address of of("203.0.113.9")) expect([address, addressKind(`${address}%en0`)]).toEqual([address, "reserved"]);
    });
  }

  test("a network's own translation (64:ff9b:1::/48, RFC 8215) is never called, whatever it carries; nor is any prefix beside NAT64's", () => {
    for (const address of ["64:ff9b:1::a00:5", "64:ff9b:1::cb00:7109", "64:ff9b:1::203.0.113.9", "64:ff9b:1:fffe::1", "64:ff9b:1:ffff:ffff:ffff:ffff:ffff", "64:ff9b:2::1", "64:ff9b::1:cb00:7109", "64:ff9b:0:1::cb00:7109", "64:ff9c::cb00:7109", "65:ff9b::cb00:7109"]) expect([address, addressKind(address)]).toEqual([address, "reserved"]);
  });

  test("a prefix holds the addresses that share its bits, in either family, however each is written", () => {
    const held = (address: string, network: string) => inNetwork(address, network);
    expect(held("203.0.113.77", "203.0.113.5/24")).toBe(true);
    expect(held("203.0.114.1", "203.0.113.5/24")).toBe(false);
    expect(held("203.0.113.5", "203.0.113.5/32")).toBe(true);
    expect(held("203.0.113.6", "203.0.113.5/32")).toBe(false);
    expect(held("203.0.113.129", "203.0.113.200/25")).toBe(true);
    expect(held("203.0.113.1", "203.0.113.200/25")).toBe(false);
    expect(held("::ffff:203.0.113.77", "203.0.113.5/24")).toBe(true);
    expect(held("2001:db8:1:2::99", "2001:db8:1:2:aaaa::1/64")).toBe(true);
    expect(held("2001:DB8:1:2:0:0:0:99", "2001:db8:1:2::/64")).toBe(true);
    expect(held("2001:db8:1:3::99", "2001:db8:1:2::1/64")).toBe(false);
    expect(held("2001:db8:1:2::99", "2001:db8:1:2::1/128")).toBe(false);
    // (An IPv4 address carried in an IPv6 one, in each form addressKind knows, is on that address's network; and on its own.)
    for (const carried of ["64:ff9b::203.0.113.77", "64:ff9b::cb00:714d", "::203.0.113.77", "::ffff:0:203.0.113.77", "2002:cb00:714d::1", "2002:cb00:714d:1:2:3:4:5"]) {
      expect([carried, held(carried, "203.0.113.5/24"), held(carried, "203.0.114.5/24"), held(carried, "203.0.113.77/32")]).toEqual([carried, true, false, true]);
    }
    expect([held("2002:cb00:714d::1", "2002:cb00:714d::9/48"), held("2002:cb00:714d::1", "2002:cb00:714e::9/48"), held("64:ff9b::cb00:714d", "64:ff9b::1/96")]).toEqual([true, false, true]);
    expect([held("64:ff9b:1::cb00:714d", "203.0.113.5/24"), held("2003:cb00:714d::1", "203.0.113.5/24"), held("2001:db8::cb00:714d", "203.0.113.5/24")]).toEqual([false, false, false]);
    for (const [a, n] of [["203.0.113.77", "2001:db8::/32"], ["32.1.13.184", "2001:db8::/32"], ["2001:db8::1", "32.1.13.184/32"], ["2001:db8::1", "203.0.113.0/24"], ["nothing", "203.0.113.0/24"], ["203.0.113.1", "203.0.113.0"], ["203.0.113.1", "203.0.113.0/33"], ["203.0.113.1", "x/8"], ["203.0.113.1", "203.0.113.0/"], ["203.0.113.1", "203.0.113.0/-1"]] as const) expect([a, n, held(a, n)]).toEqual([a, n, false]);
  });
});
