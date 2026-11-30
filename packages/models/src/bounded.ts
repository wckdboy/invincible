import { ConnectorError, JsonNesting, MAX_JSON_DEPTH } from "@invincible/core";

/*
 * An answer from outside, bounded as it comes: refused once it's over `max` bytes or nests deeper than MAX_JSON_DEPTH
 * (core's JsonNesting, which neither parses nor recurses), before anything parses it. An MCP server's every answer goes
 * through here (mcp-connectors.ts), and its sign-in's (mcp-oauth.ts: metadata, registration, tokens).
 */

/** An answer that came and couldn't be taken (over a cap, nested too deep, compressed): what was asked may have been done. */
export class UnreadAnswer extends ConnectorError {}

/** `response`, its body bounded; `refused` hears a refusal as it's made (what reads the body may not say it). */
export function bounded(response: Response, max: number, refused?: (error: ConnectorError) => void): Response {
  if (!response.body) return response;
  let size = 0;
  const nesting = new JsonNesting(/^\s*text\/event-stream\b/i.test(response.headers.get("content-type") ?? ""));
  const refuse = (controller: TransformStreamDefaultController<Uint8Array>, why: string) => {
    const error = new UnreadAnswer(why);
    refused?.(error);
    controller.error(error);
  };
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > max) refuse(controller, `the answer was over ${max / 1024} KB`);
        else if (nesting.feed(chunk) > MAX_JSON_DEPTH) refuse(controller, `its answer nests deeper than ${MAX_JSON_DEPTH}: refused before it was read`);
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** A fetch whose every answer is bounded so. */
export const boundedFetch = (base: typeof fetch, max: number): typeof fetch => (async (url: RequestInfo | URL, init?: RequestInit) => bounded(await base(url, init), max)) as typeof fetch;
