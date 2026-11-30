import { z } from "zod";
import { canonical } from "./canonical.ts";
import { plainLine, plainText } from "./plain.ts";

/*
 * A2A, the Agent2Agent protocol, version 1.0 (a2a-protocol.org/latest/specification, read 30 November 2026), in
 * Invincible's own terms: an outside agent is an agent of someone else's, reached by the address its Agent Card is at,
 * given a task as your agents are, its answers brought back as a task's result with a receipt. Its wire is ProtoJSON:
 * camelCase names, enums by their proto names (TASK_STATE_COMPLETED, ROLE_USER), a Part one of text, raw, url or data.
 *
 * Pure: the schemas the node checks every answer with, the shapes every surface reads, and the rules (an address an
 * outside agent may be at, which of its card's interfaces is used, how a state is said). No crypto, no network.
 *
 * What comes from an outside agent is read leniently (fields this version doesn't know are dropped, never kept) and
 * bounded everywhere: a card, a task and every string in them has a ceiling, so an answer can't fill the node.
 */

export const A2A_VERSION = "1.0";
/** The protocol's own header for the version a request speaks (absent means 0.3, which Invincible doesn't speak). */
export const A2A_VERSION_HEADER = "A2A-Version";
export const A2A_CARD_PATH = "/.well-known/agent-card.json";
/** What its HTTP+JSON binding says a request and an answer are (`application/json` is taken too). */
export const A2A_JSON_TYPE = "application/a2a+json";

export const A2A_LIMITS = {
  /** An Agent Card, as read. */
  cardBytes: 64 * 1024,
  /** Any one answer of an outside agent's (a task with its artifacts), or a stream's one event. */
  answerBytes: 1024 * 1024,
  /** Words you or your agent send it: a task's goal, an answer to its question. */
  goal: 8000,
  answer: 4000,
  /** What is kept of an answer's words: each artifact's, and the status line. */
  artifactText: 20_000,
  said: 2000,
  skills: 64,
  interfaces: 16,
  parts: 64,
  artifacts: 32,
  /** Outside agents a node keeps, and tasks in hand with one at once. */
  agents: 64,
  inHand: 4,
  /** Tasks sent to one outside agent in 24 hours, and to all of them: what bounds its cost when it bills a key of yours. */
  perAgentDaily: 50,
  perNodeDaily: 200,
} as const;

// ---- the wire: A2A 1.0's objects, as the spec names them ------------------------------------------------------------

const Str = (max: number) => z.string().max(max);
const Url = z.string().max(2048);
const Meta = z.record(z.string().max(256), z.unknown());

export const A2A_STATES = [
  "TASK_STATE_UNSPECIFIED",
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
] as const;
export const A2ATaskState = z.enum(A2A_STATES);
export type A2ATaskState = z.infer<typeof A2ATaskState>;
export const A2A_TERMINAL: ReadonlySet<A2ATaskState> = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
export const A2A_INTERRUPTED: ReadonlySet<A2ATaskState> = new Set(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);

export const A2ARole = z.enum(["ROLE_UNSPECIFIED", "ROLE_USER", "ROLE_AGENT"]);

/** A Part: exactly one of text, raw (base64), url or data, and what any part may carry beside it. */
export const A2APart = z
  .object({
    text: Str(A2A_LIMITS.answerBytes).optional(),
    raw: Str(A2A_LIMITS.answerBytes).optional(),
    url: Url.optional(),
    data: z.unknown().optional(),
    mediaType: Str(256).optional(),
    filename: Str(512).optional(),
    metadata: Meta.optional(),
  })
  .refine((p) => [p.text, p.raw, p.url, p.data].filter((v) => v !== undefined).length === 1, "a part is exactly one of text, raw, url or data");
export type A2APart = z.infer<typeof A2APart>;

export const A2AMessage = z.object({
  messageId: Str(256).min(1),
  role: A2ARole,
  parts: z.array(A2APart).min(1).max(A2A_LIMITS.parts),
  contextId: Str(256).optional(),
  taskId: Str(256).optional(),
  metadata: Meta.optional(),
  extensions: z.array(Str(512)).max(16).optional(),
  referenceTaskIds: z.array(Str(256)).max(16).optional(),
});
export type A2AMessage = z.infer<typeof A2AMessage>;

export const A2ATaskStatus = z.object({ state: A2ATaskState, message: A2AMessage.optional(), timestamp: Str(64).optional() });
export type A2ATaskStatus = z.infer<typeof A2ATaskStatus>;

export const A2AArtifact = z.object({
  artifactId: Str(256).min(1),
  parts: z.array(A2APart).min(1).max(A2A_LIMITS.parts),
  name: Str(256).optional(),
  description: Str(2000).optional(),
  metadata: Meta.optional(),
  extensions: z.array(Str(512)).max(16).optional(),
});
export type A2AArtifact = z.infer<typeof A2AArtifact>;

export const A2ATask = z.object({
  id: Str(256).min(1),
  status: A2ATaskStatus,
  contextId: Str(256).optional(),
  artifacts: z.array(A2AArtifact).max(A2A_LIMITS.artifacts).optional(),
  history: z.array(A2AMessage).max(200).optional(),
  metadata: Meta.optional(),
});
export type A2ATask = z.infer<typeof A2ATask>;

export const A2AStatusUpdate = z.object({ taskId: Str(256).min(1), contextId: Str(256), status: A2ATaskStatus, metadata: Meta.optional() });
export const A2AArtifactUpdate = z.object({ taskId: Str(256).min(1), contextId: Str(256), artifact: A2AArtifact, append: z.boolean().optional(), lastChunk: z.boolean().optional(), metadata: Meta.optional() });
export type A2AStatusUpdate = z.infer<typeof A2AStatusUpdate>;
export type A2AArtifactUpdate = z.infer<typeof A2AArtifactUpdate>;

/** A stream's event (and a push notification's body): exactly one of a task, a message, a status or an artifact. */
export const A2AStreamResponse = z
  .object({ task: A2ATask.optional(), message: A2AMessage.optional(), statusUpdate: A2AStatusUpdate.optional(), artifactUpdate: A2AArtifactUpdate.optional() })
  .refine((e) => [e.task, e.message, e.statusUpdate, e.artifactUpdate].filter(Boolean).length === 1, "an event is exactly one of task, message, statusUpdate or artifactUpdate");
export type A2AStreamResponse = z.infer<typeof A2AStreamResponse>;

/** SendMessage's answer: a task, or a message (an agent that answers at once, with no task). */
export const A2ASendResponse = z
  .object({ task: A2ATask.optional(), message: A2AMessage.optional() })
  .refine((r) => Boolean(r.task) !== Boolean(r.message), "an answer is a task or a message");
export type A2ASendResponse = z.infer<typeof A2ASendResponse>;

export const A2AAuthentication = z.object({ scheme: Str(64).min(1), credentials: Str(4096).optional() });
export const A2APushConfig = z.object({
  url: Url.min(1),
  id: Str(128).optional(),
  taskId: Str(256).optional(),
  token: Str(512).optional(),
  authentication: A2AAuthentication.optional(),
  tenant: Str(256).optional(),
});
export type A2APushConfig = z.infer<typeof A2APushConfig>;

export const A2ASendConfiguration = z.object({
  acceptedOutputModes: z.array(Str(256)).max(32).optional(),
  taskPushNotificationConfig: A2APushConfig.optional(),
  historyLength: z.number().int().min(0).max(1000).optional(),
  returnImmediately: z.boolean().optional(),
});
export const A2ASendRequest = z.object({ message: A2AMessage, configuration: A2ASendConfiguration.optional(), metadata: Meta.optional(), tenant: Str(256).optional() });
export type A2ASendRequest = z.infer<typeof A2ASendRequest>;

export const A2AListTasksRequest = z.object({
  contextId: Str(256).optional(),
  status: A2ATaskState.optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  pageToken: Str(512).optional(),
  historyLength: z.number().int().min(0).max(1000).optional(),
  statusTimestampAfter: Str(64).optional(),
  includeArtifacts: z.boolean().optional(),
  tenant: Str(256).optional(),
});
export type A2AListTasksRequest = z.infer<typeof A2AListTasksRequest>;
export interface A2AListTasksResponse {
  tasks: A2ATask[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

// ---- the Agent Card ---------------------------------------------------------------------------------------------------

export const A2A_BINDINGS = ["JSONRPC", "HTTP+JSON", "GRPC"] as const;
export const A2AInterface = z.object({ url: Url.min(1), protocolBinding: Str(256).min(1), protocolVersion: Str(16).min(1), tenant: Str(256).optional() });
export type A2AInterface = z.infer<typeof A2AInterface>;

export const A2ASkill = z.object({
  id: Str(256).min(1),
  name: Str(256).min(1),
  description: Str(4000),
  tags: z.array(Str(64)).max(32),
  examples: z.array(Str(1000)).max(16).optional(),
  inputModes: z.array(Str(256)).max(32).optional(),
  outputModes: z.array(Str(256)).max(32).optional(),
  securityRequirements: z.array(z.unknown()).max(16).optional(),
});
export type A2ASkill = z.infer<typeof A2ASkill>;

export const A2AExtension = z.object({ uri: Str(512).optional(), description: Str(2000).optional(), required: z.boolean().optional(), params: Meta.optional() });
export const A2ACapabilities = z.object({
  streaming: z.boolean().optional(),
  pushNotifications: z.boolean().optional(),
  extensions: z.array(A2AExtension).max(32).optional(),
  extendedAgentCard: z.boolean().optional(),
});

const Scopes = z.record(Str(256), Str(1000));
/** A security scheme: one of five, each as the spec names it. Only what Invincible reads is checked closely. */
export const A2ASecurityScheme = z.object({
  apiKeySecurityScheme: z.object({ location: z.enum(["query", "header", "cookie"]), name: Str(256).min(1), description: Str(2000).optional() }).optional(),
  httpAuthSecurityScheme: z.object({ scheme: Str(64).min(1), bearerFormat: Str(64).optional(), description: Str(2000).optional() }).optional(),
  oauth2SecurityScheme: z
    .object({
      flows: z.object({
        authorizationCode: z.object({ authorizationUrl: Url, tokenUrl: Url, refreshUrl: Url.optional(), scopes: Scopes, pkceRequired: z.boolean().optional() }).optional(),
        clientCredentials: z.object({ tokenUrl: Url, refreshUrl: Url.optional(), scopes: Scopes }).optional(),
        deviceCode: z.object({ deviceAuthorizationUrl: Url, tokenUrl: Url, refreshUrl: Url.optional(), scopes: Scopes }).optional(),
      }).passthrough(),
      oauth2MetadataUrl: Url.optional(),
      description: Str(2000).optional(),
    })
    .optional(),
  openIdConnectSecurityScheme: z.object({ openIdConnectUrl: Url, description: Str(2000).optional() }).optional(),
  mtlsSecurityScheme: z.object({ description: Str(2000).optional() }).optional(),
});
export type A2ASecurityScheme = z.infer<typeof A2ASecurityScheme>;

export const A2ACardSignature = z.object({ protected: Str(4096).min(1), signature: Str(2048).min(1), header: Meta.optional() });
export type A2ACardSignature = z.infer<typeof A2ACardSignature>;

export const A2AAgentCard = z.object({
  name: Str(256).min(1),
  description: Str(8000),
  supportedInterfaces: z.array(A2AInterface).min(1).max(A2A_LIMITS.interfaces),
  version: Str(64),
  capabilities: A2ACapabilities,
  defaultInputModes: z.array(Str(256)).max(32),
  defaultOutputModes: z.array(Str(256)).max(32),
  skills: z.array(A2ASkill).max(A2A_LIMITS.skills),
  provider: z.object({ url: Url, organization: Str(256) }).optional(),
  documentationUrl: Url.optional(),
  iconUrl: Url.optional(),
  securitySchemes: z.record(Str(128), A2ASecurityScheme).optional(),
  securityRequirements: z.array(z.unknown()).max(16).optional(),
  signatures: z.array(A2ACardSignature).max(8).optional(),
});
export type A2AAgentCard = z.infer<typeof A2AAgentCard>;

// ---- JSON-RPC and the protocol's errors -------------------------------------------------------------------------------

export const A2A_METHODS = [
  "SendMessage",
  "SendStreamingMessage",
  "GetTask",
  "ListTasks",
  "CancelTask",
  "SubscribeToTask",
  "CreateTaskPushNotificationConfig",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig",
  "GetExtendedAgentCard",
] as const;
export type A2AMethod = (typeof A2A_METHODS)[number];

/** Each of the protocol's errors: its JSON-RPC code, its HTTP status, its ErrorInfo reason and its gRPC status (spec §5.4, §9.5, §11.6). */
export const A2A_ERRORS = {
  parse: { code: -32700, http: 400, reason: "PARSE_ERROR", grpc: "INVALID_ARGUMENT", message: "Invalid JSON payload" },
  invalidRequest: { code: -32600, http: 400, reason: "INVALID_REQUEST", grpc: "INVALID_ARGUMENT", message: "Request payload validation error" },
  methodNotFound: { code: -32601, http: 404, reason: "METHOD_NOT_FOUND", grpc: "UNIMPLEMENTED", message: "Method not found" },
  invalidParams: { code: -32602, http: 400, reason: "INVALID_PARAMS", grpc: "INVALID_ARGUMENT", message: "Invalid parameters" },
  internal: { code: -32603, http: 500, reason: "INTERNAL", grpc: "INTERNAL", message: "Internal error" },
  taskNotFound: { code: -32001, http: 404, reason: "TASK_NOT_FOUND", grpc: "NOT_FOUND", message: "Task not found" },
  taskNotCancelable: { code: -32002, http: 400, reason: "TASK_NOT_CANCELABLE", grpc: "FAILED_PRECONDITION", message: "Task cannot be canceled" },
  pushNotSupported: { code: -32003, http: 400, reason: "PUSH_NOTIFICATION_NOT_SUPPORTED", grpc: "UNIMPLEMENTED", message: "Push notifications are not supported" },
  unsupportedOperation: { code: -32004, http: 400, reason: "UNSUPPORTED_OPERATION", grpc: "UNIMPLEMENTED", message: "This operation is not supported" },
  contentType: { code: -32005, http: 400, reason: "CONTENT_TYPE_NOT_SUPPORTED", grpc: "INVALID_ARGUMENT", message: "Content type not supported" },
  invalidAgentResponse: { code: -32006, http: 500, reason: "INVALID_AGENT_RESPONSE", grpc: "INTERNAL", message: "Invalid agent response" },
  extendedCardNotConfigured: { code: -32007, http: 400, reason: "EXTENDED_AGENT_CARD_NOT_CONFIGURED", grpc: "FAILED_PRECONDITION", message: "No extended agent card is configured" },
  extensionRequired: { code: -32008, http: 400, reason: "EXTENSION_SUPPORT_REQUIRED", grpc: "FAILED_PRECONDITION", message: "An extension is required" },
  versionNotSupported: { code: -32009, http: 400, reason: "VERSION_NOT_SUPPORTED", grpc: "FAILED_PRECONDITION", message: "Version not supported" },
} as const;
export type A2AErrorName = keyof typeof A2A_ERRORS;

export const A2A_ERROR_DOMAIN = "a2a-protocol.org";
export const A2A_ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo";

const RpcId = z.union([z.string().max(256), z.number().int(), z.null()]);
export const A2ARpcRequest = z.object({ jsonrpc: z.literal("2.0"), id: RpcId.optional(), method: z.string().max(128), params: z.unknown().optional() });
export const A2ARpcAnswer = z.object({
  jsonrpc: z.literal("2.0"),
  id: RpcId.optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: Str(4000), data: z.unknown().optional() }).optional(),
});

/** The error body of the protocol's HTTP+JSON binding (google.rpc.Status, §11.6). */
export function a2aRestError(name: A2AErrorName, message?: string): { error: { code: number; status: string; message: string; details: unknown[] } } {
  const e = A2A_ERRORS[name];
  return { error: { code: e.http, status: e.grpc, message: message ?? e.message, details: [{ "@type": A2A_ERROR_INFO, reason: e.reason, domain: A2A_ERROR_DOMAIN }] } };
}

/** The error member of a JSON-RPC answer (§9.5). */
export function a2aRpcError(name: A2AErrorName, message?: string): { code: number; message: string; data: unknown[] } {
  const e = A2A_ERRORS[name];
  return { code: e.code, message: message ?? e.message, data: [{ "@type": A2A_ERROR_INFO, reason: e.reason, domain: A2A_ERROR_DOMAIN }] };
}

// ---- where an outside agent may be ------------------------------------------------------------------------------------

/**
 * What an IP address is, for whether a call may go there: `public` is anywhere on the internet (the documentation ranges
 * among them: they lead nowhere, so they reach nothing of yours); every other kind is this machine or a network of yours.
 * An IPv4 address carried in IPv6 (mapped, NAT64, 6to4) is judged as that IPv4 address.
 */
export type AddressKind = "public" | "loopback" | "private" | "link-local" | "shared" | "unspecified" | "multicast" | "reserved" | "invalid";

function v4Kind(parts: number[]): AddressKind {
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 127) return "loopback";
  if (a === 0) return "unspecified";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
  if (a === 169 && b === 254) return "link-local";
  // (100.64/10 is carrier-grade NAT, and a tailnet's addresses: yours.)
  if (a === 100 && b >= 64 && b <= 127) return "shared";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved";
  // (192.0.0/24: the protocol assignments; 198.18/15: benchmarking networks, inside a lab.)
  if ((a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19))) return "reserved";
  return "public";
}

function v4Of(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

/** The sixteen bytes of an IPv6 address, or null. */
function v6Bytes(text: string): number[] | null {
  let s = text.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const dotted = v4Of(s.slice(lastColon + 1));
  if (dotted) {
    tail = dotted;
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string): string[] | null => (part === "" ? [] : part.split(":"));
  const head = groups(halves[0]!);
  const back = halves.length === 2 ? groups(halves[1]!) : [];
  if (!head || !back) return null;
  const missing = 8 - head.length - back.length;
  if ((halves.length === 2 && missing < 1) || (halves.length === 1 && missing !== 0)) return null;
  const all = [...head, ...Array(missing).fill("0"), ...back];
  const bytes: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes.length === 16 ? bytes : null;
}

export function addressKind(address: string): AddressKind {
  const text = address.replace(/^\[|\]$/g, "");
  const v4 = v4Of(text);
  if (v4) return v4Kind(v4);
  const b = v6Bytes(text);
  if (!b) return "invalid";
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 16)) return "unspecified";
  if (zero(0, 15) && b[15] === 1) return "loopback";
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::/96): as their IPv4 address.
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4Kind(b.slice(12));
  if (zero(0, 12)) return v4Kind(b.slice(12));
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return v4Kind(b.slice(12));
  // 6to4 (2002::/16) carries an IPv4 address in its next four bytes.
  if (b[0] === 0x20 && b[1] === 0x02) return v4Kind(b.slice(2, 6));
  if (b[0] === 0xff) return "multicast";
  if ((b[0]! & 0xfe) === 0xfc) return "private";
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return "link-local";
  // (fec0::/10, the old site-local; 2001:db8::/32 is documentation, which leads nowhere: public, as above.)
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return "private";
  return "public";
}

/** Names that are this machine or a network of yours whatever they resolve to (a tailnet's resolve to its shared addresses,
 * which addressKind judges). */
export function localName(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home.arpa");
}

/** A loopback host, by name or address: where plain http is allowed (an agent on this machine, a test's). */
export function loopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || addressKind(h) === "loopback";
}

/**
 * An outside agent's address as you gave it: https, with no credentials and no fragment; plain http only on this
 * machine. A card's own address is taken as it is; any other address (its home, a path) means the card at its
 * origin's well-known path. Returns where its card is and its origin, or why it can't be.
 */
export function outsideCardUrl(raw: string): { card: string; origin: string } | { refused: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { refused: "that isn't an address (https://agent.example.com)" };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackHost(url.hostname))) return { refused: "an outside agent is reached over https (plain http only on this machine)" };
  if (url.username || url.password) return { refused: "an address with a name or password in it is refused: a key for an outside agent goes in the vault" };
  if (url.hash) return { refused: "an address with a fragment (#…) is refused" };
  const card = url.pathname.endsWith(".json") ? `${url.origin}${url.pathname}${url.search}` : `${url.origin}${A2A_CARD_PATH}`;
  return { card, origin: url.origin };
}

/** The host as every surface shows an outside agent's, in full: its name and any port that isn't the scheme's own. */
export function outsideHost(origin: string): string {
  const url = new URL(origin);
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}

/**
 * Which of a card's interfaces Invincible speaks to (the first it supports, as the spec says to take them in order):
 * JSON-RPC or HTTP+JSON at version 1.0, at the card's own origin. An interface at another origin is never used, so a
 * card can't send your words somewhere its address doesn't say (it is refused when it names none at its origin).
 */
export function chooseInterface(card: Pick<A2AAgentCard, "supportedInterfaces">, origin: string): { binding: "JSONRPC" | "HTTP+JSON"; url: string; tenant: string | null } | { refused: string } {
  const elsewhere: string[] = [];
  let spoken = false;
  for (const one of card.supportedInterfaces) {
    if (one.protocolBinding !== "JSONRPC" && one.protocolBinding !== "HTTP+JSON") continue;
    if (one.protocolVersion !== A2A_VERSION) continue;
    spoken = true;
    let url: URL;
    try {
      url = new URL(one.url, origin);
    } catch {
      continue;
    }
    if (url.origin !== origin || url.username || url.password || url.hash) {
      elsewhere.push(url.origin);
      continue;
    }
    return { binding: one.protocolBinding, url: url.href.replace(/\/$/, ""), tenant: one.tenant ?? null };
  }
  if (elsewhere.length) return { refused: `its card names its service at another origin (${elsewhere[0]}), not ${origin}, where the card is: refused` };
  if (!spoken) return { refused: `its card offers no interface Invincible speaks (JSON-RPC or HTTP+JSON at A2A ${A2A_VERSION})` };
  return { refused: "its card names no usable address for its service" };
}

/**
 * The bytes a card's signature covers (§8.4): the card as it was read (never as this node parsed it: what a schema drops
 * would change them), without `signatures`, canonical (RFC 8785). `bare` also leaves out what proto's rules call unset
 * (empty lists and maps, false, zero, ""), the other reading the spec allows; a verifier tries both.
 */
export function cardSigningPayload(raw: Record<string, unknown>, bare = false): string {
  const { signatures: _drop, ...rest } = raw;
  return canonical(bare ? withoutDefaults(rest) : rest);
}

function withoutDefaults(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDefaults);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const kept = withoutDefaults(v);
      if (kept === false || kept === 0 || kept === "" || kept === null || kept === undefined) continue;
      if (Array.isArray(kept) && !kept.length) continue;
      if (kept && typeof kept === "object" && !Array.isArray(kept) && !Object.keys(kept).length) continue;
      out[k] = kept;
    }
    return out;
  }
  return value;
}

// ---- Invincible's own: outside agents and their tasks -----------------------------------------------------------------

/** An outside agent's handle: its card's name, made a slug, unique among them. */
export const OutsideAgentId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "a lowercase name of at most 32 letters, digits or hyphens");
export const OutsideTaskId = z.string().regex(/^ot_[A-Za-z0-9_-]{12}$/);

/** The vault's name for a key you give an outside agent, and the purpose it is entered for: only that agent's calls carry it. */
export const outsideKeyProvider = (agent: string): string => `a2a.${agent}`;

export function outsideHandle(name: string, taken: ReadonlySet<string>): string {
  const slug =
    plainLine(name)
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/^[^a-z]+/, "")
      .slice(0, 28)
      .replace(/-+$/, "") || "agent";
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n++) if (!taken.has(`${slug}-${n}`)) return `${slug}-${n}`;
}

export const OutsideAddInput = z.strictObject({
  /** Its address: its card's, or its home (its card is then at the well-known path). */
  url: z.string().trim().min(1).max(2048),
  /** Send it tasks without asking you each time (your word; off unless you say). */
  allow: z.boolean().optional(),
  /** It is on a network of yours (your LAN, your tailnet): only then may its address be a private one. */
  network: z.boolean().optional(),
});
export type OutsideAddInput = z.infer<typeof OutsideAddInput>;

export const OutsideSetInput = z.strictObject({
  id: OutsideAgentId,
  allow: z.boolean().optional(),
  /** The vault's secret its calls carry, and where: the card's scheme says it, or you do. Null: none. */
  key: z
    .strictObject({ secret: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), header: z.string().regex(/^(authorization|x-[a-z0-9-]{1,60}|api-key)$/).optional() })
    .nullable()
    .optional(),
});
export type OutsideSetInput = z.infer<typeof OutsideSetInput>;

export const OutsideIdInput = z.strictObject({ id: OutsideAgentId });
export const OutsideTaskIdInput = z.strictObject({ task: OutsideTaskId });

export const OutsideGiveInput = z.strictObject({
  agent: OutsideAgentId,
  goal: z.string().trim().min(1).max(A2A_LIMITS.goal),
  title: z.string().trim().min(1).max(200).optional(),
  /** The chat it was given from (its card is drawn under the answer that gave it). */
  conversation: z.string().max(100).optional(),
});
export type OutsideGiveInput = z.infer<typeof OutsideGiveInput>;

export const OutsideDecideInput = z.strictObject({ task: OutsideTaskId, approve: z.boolean(), always: z.boolean().optional() });
export type OutsideDecideInput = z.infer<typeof OutsideDecideInput>;
export const OutsideAnswerInput = z.strictObject({ task: OutsideTaskId, text: z.string().trim().min(1).max(A2A_LIMITS.answer) });
export type OutsideAnswerInput = z.infer<typeof OutsideAnswerInput>;

export type OutsideSignature =
  | { state: "verified"; alg: string; kid: string; thumbprint: string; keyAt: string }
  | { state: "unsigned" }
  | { state: "unverifiable"; why: string };

export interface OutsideSkillView {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples: string[];
}

export interface OutsideAgentView {
  id: string;
  name: string;
  description: string;
  /** Where it is, in full: its host and any port. */
  host: string;
  origin: string;
  /** Where its card was read, and where its service is (at that origin, always). */
  cardUrl: string;
  endpoint: string;
  binding: "JSONRPC" | "HTTP+JSON";
  version: string;
  provider: { organization: string; url: string } | null;
  documentationUrl: string | null;
  skills: OutsideSkillView[];
  streaming: boolean;
  pushNotifications: boolean;
  /** How its card asks to be called: each scheme's name and what it is, in words ("Bearer token in Authorization"). */
  security: { name: string; kind: string; detail: string }[];
  signature: OutsideSignature;
  /** Its card's digest, as last read (SHA-256 of its canonical form). */
  digest: string;
  /** It may be sent tasks without asking you. */
  allowed: boolean;
  /** On a network of yours, as you said when you added it. */
  network: boolean;
  key: { secret: string; header: string; ready: boolean; why: string | null } | null;
  addedAt: number;
  refreshedAt: number;
  /** Tasks it has in hand, and sent it in the last 24 hours. */
  inHand: number;
  sentToday: number;
}

/** Where a task given to an outside agent stands: its protocol's state, or Invincible's own before and around it. */
export type OutsideTaskState =
  | "asks" // waits for your yes to send it
  | "declined" // you said no: nothing was sent
  | "sending"
  | "submitted"
  | "working"
  | "input-required"
  | "auth-required"
  | "completed"
  | "failed"
  | "canceled"
  | "rejected"
  | "unreachable"; // it couldn't be sent, or the agent stopped answering about it

export const OUTSIDE_ENDED: ReadonlySet<OutsideTaskState> = new Set(["declined", "completed", "failed", "canceled", "rejected", "unreachable"]);

export function outsideState(state: A2ATaskState): OutsideTaskState {
  switch (state) {
    case "TASK_STATE_SUBMITTED":
    case "TASK_STATE_UNSPECIFIED":
      return "submitted";
    case "TASK_STATE_WORKING":
      return "working";
    case "TASK_STATE_COMPLETED":
      return "completed";
    case "TASK_STATE_FAILED":
      return "failed";
    case "TASK_STATE_CANCELED":
      return "canceled";
    case "TASK_STATE_REJECTED":
      return "rejected";
    case "TASK_STATE_INPUT_REQUIRED":
      return "input-required";
    case "TASK_STATE_AUTH_REQUIRED":
      return "auth-required";
  }
}

export interface OutsideFile {
  name: string | null;
  mediaType: string | null;
  /** Where it is, as the agent gave it (never fetched by the node), or its size where it came whole. */
  url: string | null;
  bytes: number | null;
}

export interface OutsideArtifactView {
  id: string;
  name: string | null;
  /** Its words (text parts, and data parts as JSON), cut at A2A_LIMITS.artifactText. */
  text: string;
  cut: boolean;
  files: OutsideFile[];
}

/** What a task given to an outside agent proved and cost, as far as it is known. */
export interface OutsideReceipt {
  /** SHA-256 of what was sent (the goal and every answer, in order), and of what came back (its artifacts, canonical). */
  sent: string;
  got: string | null;
  /** Its card's digest when it was sent: what the agent said it was. */
  card: string;
  /** What it says its work cost, in US dollars, where it says (an Invincible node does, in its receipt extension). */
  costUsd: number | null;
  /** What it says proved its work, where it says (an Invincible node's: verified or not, by gates and a reviewer). */
  proof: { verified: boolean; line: string } | null;
  endedAt: number | null;
}

export interface OutsideTaskView {
  id: string;
  agent: string;
  agentName: string;
  host: string;
  title: string;
  /** Exactly what was (or will be) sent. */
  goal: string;
  state: OutsideTaskState;
  /** Who gave it: you, or your agent on its own word. */
  givenBy: "owner" | "primary";
  conversation: string | null;
  /** Its id and context at the agent, once it has one. */
  remote: { taskId: string; contextId: string | null } | null;
  /** What it last said of its work, a line (its status message), plain. */
  said: string | null;
  /** input-required: its question to you. */
  question: string | null;
  /** auth-required: what it needs you to sign in to, and an https address it gave for that (shown, never opened by the node). */
  signIn: { what: string; url: string | null } | null;
  artifacts: OutsideArtifactView[];
  receipt: OutsideReceipt;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Your agent's receipt on a task an Invincible node did for an outside caller: carried in the task's metadata under this
 * key (and the card's extension of the same address), so an Invincible client can show its proof and cost. */
export const INVINCIBLE_RECEIPT_EXTENSION = "https://invincible.sh/a2a/receipt/v1";
export const InvincibleReceipt = z.object({ verified: z.boolean(), line: Str(500), costUsd: z.number().min(0).max(1_000_000).nullable() });
export type InvincibleReceipt = z.infer<typeof InvincibleReceipt>;

/** The words of a message's text parts, plain, joined. */
export function messageWords(message: Pick<A2AMessage, "parts"> | undefined, max: number = A2A_LIMITS.said): string | null {
  if (!message) return null;
  const words = message.parts
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
  const plain = plainText(words).trim();
  if (!plain) return null;
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** The first https address in a message's words or url parts (an auth-required's sign-in page), or null. */
export function signInAddress(message: Pick<A2AMessage, "parts"> | undefined): string | null {
  if (!message) return null;
  for (const part of message.parts) {
    const candidates = [part.url, ...(typeof part.text === "string" ? (part.text.match(/https:\/\/[^\s<>"')\]]+/g) ?? []) : [])];
    for (const c of candidates) {
      if (!c) continue;
      try {
        const url = new URL(c);
        if (url.protocol === "https:" && !url.username && !url.password) return url.href;
      } catch {
        // not an address
      }
    }
  }
  return null;
}

/** An artifact as Invincible keeps it: its words (cut), and its files named (never their bytes). */
export function artifactView(artifact: A2AArtifact): OutsideArtifactView {
  const words: string[] = [];
  const files: OutsideFile[] = [];
  for (const part of artifact.parts) {
    if (typeof part.text === "string") words.push(part.text);
    else if (part.data !== undefined) words.push(JSON.stringify(part.data, null, 2) ?? "");
    else if (part.url !== undefined) files.push({ name: part.filename ?? null, mediaType: part.mediaType ?? null, url: part.url, bytes: null });
    else if (part.raw !== undefined) files.push({ name: part.filename ?? null, mediaType: part.mediaType ?? null, url: null, bytes: Math.floor((part.raw.replace(/=+$/, "").length * 3) / 4) });
  }
  const text = plainText(words.join("\n\n"));
  const cut = text.length > A2A_LIMITS.artifactText;
  return { id: artifact.artifactId, name: artifact.name ? plainLine(artifact.name).slice(0, 256) : null, text: cut ? text.slice(0, A2A_LIMITS.artifactText) : text, cut, files };
}

/** The words a task's state is said in, beside its agent's name ("Working", "Asks you to send it", "Needs your answer"). */
export function outsideStateWords(state: OutsideTaskState): string {
  switch (state) {
    case "asks":
      return "Asks you to send it";
    case "declined":
      return "Not sent";
    case "sending":
      return "Sending";
    case "submitted":
      return "Sent";
    case "working":
      return "Working";
    case "input-required":
      return "Needs your answer";
    case "auth-required":
      return "Needs you to sign in";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "canceled":
      return "Canceled";
    case "rejected":
      return "Turned down";
    case "unreachable":
      return "Couldn't reach it";
  }
}

/** Whether it waits on you (an ask in Needs you): to send it, an answer, or a sign-in. */
export const outsideNeedsYou = (state: OutsideTaskState): boolean => state === "asks" || state === "input-required" || state === "auth-required";
