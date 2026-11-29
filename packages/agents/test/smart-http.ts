import { join } from "node:path";
import { spawned } from "../../../bench/spawned.ts";

/*
 * git's own smart-HTTP server (http-backend, as CGI) for the bare repositories under a folder: the git gateway's stand-in
 * for the tests that fetch through it on a lease (held-git's, the eval checkout's, a project's and an agent's clones).
 * Each request's Authorization is kept. `token`: one that brings any other is refused (401), as the gateway refuses it.
 * `holdMs`: each answer held that long, so what runs while a fetch waits can be looked at (psDuring).
 */
export async function smartHttp(root: string, opts: { token?: string; holdMs?: number } = {}) {
  const backend = join((await spawned(["git", "--exec-path"])).stdout.toString().trim(), "git-http-backend");
  const asked: { path: string; auth: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      asked.push({ path: url.pathname, auth: req.headers.get("authorization") });
      if (opts.token !== undefined && req.headers.get("authorization") !== `Bearer ${opts.token}`) return new Response("not this token\n", { status: 401 });
      const body = req.method === "POST" ? new Uint8Array(await req.arrayBuffer()) : null;
      if (opts.holdMs) await Bun.sleep(opts.holdMs);
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers.get("content-type") ?? "", REMOTE_ADDR: "127.0.0.1",
        HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "", HTTP_GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
        ...(body ? { CONTENT_LENGTH: String(body.length) } : {}),
      };
      const proc = Bun.spawn([backend], { cwd: root, env, stdin: body ? "pipe" : "ignore", stdout: "pipe", stderr: "ignore" });
      if (body && proc.stdin) {
        proc.stdin.write(body);
        await proc.stdin.end();
      }
      const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      // (CGI: its headers, a blank line, then the body.)
      const text = new TextDecoder("latin1").decode(out);
      const end = text.indexOf("\r\n\r\n") >= 0 ? text.indexOf("\r\n\r\n") : text.indexOf("\n\n");
      const gap = text.startsWith("\r\n", end) ? 4 : 2;
      const headers = new Headers();
      let status = 200;
      for (const line of text.slice(0, end).split(/\r?\n/)) {
        const at = line.indexOf(":");
        if (at < 0) continue;
        const [name, value] = [line.slice(0, at).trim(), line.slice(at + 1).trim()];
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers.set(name, value);
      }
      return new Response(out.slice(end + gap), { status, headers });
    },
  });
  return { asked, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/**
 * Every line `ps -eo args` printed, sampled as often as it can be while `run` goes on: what anyone on this machine
 * could read of each process's command line meanwhile (the lead's ask of 29 November 2026: a test that ps shows no token).
 */
export async function psDuring<T>(run: Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  let done = false;
  const result = run.finally(() => {
    done = true;
  });
  while (!done) {
    const seen = await spawned(["ps", "-eo", "args"]);
    lines.push(...seen.stdout.toString().split("\n"));
  }
  return { result: await result, lines };
}
