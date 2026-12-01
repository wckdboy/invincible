/*
 * The Agent Client Protocol's lines, for what speaks it as an agent (acp-agent.ts, inv/acp.ts). It imports nothing: an app
 * starts the agent for each of its threads, and waits for it to start.
 */

/** The protocol version these speak (ACP's integer version). */
export const ACP_VERSION = 1;

/** A line longer than this is refused unread: no JSON-RPC message of this protocol is near it. */
export const ACP_LINE_LIMIT = 2_000_000;

/**
 * The protocol's lines as they come, until the client closes: each taken as it is read, so a cancel is read while a prompt
 * runs. A line past the limit is handed over once, cut, to be refused, and the rest of it skipped to its end.
 */
export async function acpLines(input: AsyncIterable<Uint8Array>, take: (line: string) => void, limit = ACP_LINE_LIMIT): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let skipping = false;
  for await (const chunk of input) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (skipping) skipping = false;
      else take(line);
    }
    if (buffer.length > limit) {
      if (!skipping) take(buffer);
      skipping = true;
      buffer = "";
    }
  }
  if (buffer.trim() && !skipping) take(buffer);
}
