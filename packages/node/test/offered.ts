/*
 * The tools a model's call was offered, by name: those whose schemas went with it, and those find_tool names to be read
 * and called through use_tool (tools.ts FEW), which are offered as much.
 */
export function offeredIn(body: { tools?: { function: { name: string; description?: string } }[] } | undefined): string[] {
  const tools = body?.tools ?? [];
  const listed = tools.find((t) => t.function.name === "find_tool")?.function.description ?? "";
  return [...tools.map((t) => t.function.name).filter((name) => name !== "find_tool" && name !== "use_tool"), ...[...listed.matchAll(/^- ([a-z][a-z0-9_]*): /gm)].map((m) => m[1]!)];
}

const BESIDE = /^\(From your node, to go with the message at the end:[^\n]*\)\n\n[\s\S]*?\n\n\(The message:\)\n/;
/** A message's own words, as they were before its node put anything with it (chat's `beside`: what is recalled for it, the time). */
export const ownWords = (content: unknown): string => String(content ?? "").replace(BESIDE, "");
/** What a message's node put with it (chat's `beside`): none, and it is empty. */
export const besideOf = (content: unknown): string => BESIDE.exec(String(content ?? ""))?.[0] ?? "";
/** The messages a model was given, but its system message: each whose they are, in their own words. */
export const saidIn = (body: { messages: { role: string; content: unknown }[] }): { role: string; content: string }[] => body.messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: ownWords(typeof m.content === "string" ? m.content : JSON.stringify(m.content)) }));
/** All a model was told besides what was said: its system message, and what its node put with the newest message. */
export function toldIn(body: { messages: { role: string; content: unknown }[] }): string {
  const last = body.messages.findLast((m) => m.role === "user")?.content;
  const words = Array.isArray(last) ? (last as { type: string; text?: string }[]).find((p) => p.type === "text")?.text : last;
  return [...body.messages.filter((m) => m.role === "system").map((m) => String(m.content)), besideOf(words)].join("\n");
}
