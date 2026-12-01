/*
 * The tools a model's call was offered, by name: those whose schemas went with it, and those find_tool names to be read
 * and called through use_tool (tools.ts FEW), which are offered as much.
 */
export function offeredIn(body: { tools?: { function: { name: string; description?: string } }[] } | undefined): string[] {
  const tools = body?.tools ?? [];
  const listed = tools.find((t) => t.function.name === "find_tool")?.function.description ?? "";
  return [...tools.map((t) => t.function.name).filter((name) => name !== "find_tool" && name !== "use_tool"), ...[...listed.matchAll(/^- ([a-z][a-z0-9_]*): /gm)].map((m) => m[1]!)];
}
