import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

/*
 * Checks one value against one schema, in a process of its own (mcp-shape.ts starts it and ends it): both are an MCP
 * server's, and a small schema can take as long as it likes to check (references that double at each level, a pattern
 * that backtracks), so it is never checked on the node's own thread. It says it's ready once it's loaded, reads
 * { schema, value } from its input, and says what came of it in one line.
 */
process.stdout.write("ready\n");
const { schema, value } = JSON.parse(await Bun.stdin.text()) as { schema: unknown; value: unknown };
let said: { shape: "valid" | "invalid" | "unchecked"; problem?: string };
/** Whether a schema says it checks later ($async): its check answers with a promise, which would read as a yes. */
const later = (at: unknown): boolean => (Array.isArray(at) ? at.some(later) : !!at && typeof at === "object" && ((at as { $async?: unknown }).$async === true || Object.values(at).some(later)));
try {
  if (later(schema)) throw new Error("it says it checks later ($async), which isn't waited for");
  const checked = new AjvJsonSchemaValidator().getValidator(schema as never)(value);
  said = checked.valid === true ? { shape: "valid" } : { shape: "invalid", problem: String(checked.errorMessage ?? "").slice(0, 2000) };
} catch (error) {
  said = { shape: "unchecked", problem: String((error as Error)?.message ?? error).slice(0, 2000) };
}
process.stdout.write(`${JSON.stringify(said)}\n`);
