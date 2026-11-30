import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppsView, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/* A node started on a restored backup of its own database (backups.ts marks its copies) ends the connected apps it holds (L9). */

const root = mkdtempSync(join(tmpdir(), "invincible-apps-backup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "apps-backup", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [] } as unknown as Capabilities;

test("started on its own database it keeps them; started on a copy of it, they end", async () => {
  const home = new Home(join(root, "home"));
  const port = freePort();
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
  store.close();
  home.writeConfig({ v: 1, name: "alpha", fleet, port, keystore, advertise: "127.0.0.1" });
  const start = () => startDaemon(home, { proxyPort: freePort(), capabilities: caps, backups: false, defaultHeartbeat: false, archiveIntervalMs: false, lookIntervalMs: false, ciWatchMs: false, wakeWatchMs: false, pullWatchMs: false, log: () => {} });
  const states = async () => {
    const answer = await fetch(`http://127.0.0.1:${port}${routes.apps.path}`, { headers: { authorization: `Bearer ${home.adminToken()}` } });
    return ((await answer.json()) as AppsView).grants.map((g) => g.state);
  };
  const id = `ag_${"A".repeat(22)}`;
  const db = (work: (db: Database) => void) => {
    const local = new Database(join(home.dir, "local.db"));
    work(local);
    local.close();
  };
  let daemon = await start();
  await daemon.stop();
  db((local) => {
    local.query("INSERT INTO oauth_grants (id, resource, client, kind, name, redirect, scopes, waiting, terms, by, created_at, expires_at) VALUES (?, '/mcp', 'https://app.example.test/c.json', 'metadata', 'App', 'https://app.example.test/cb', '[]', '[]', '{}', ?, ?, ?)").run(id, identity.id, Date.now(), Date.now() + 86_400_000);
    local.query("INSERT INTO oauth_tokens (hash, kind, grant_id, expires_at, created_at) VALUES ('h', 'refresh', ?, ?, ?)").run(id, Date.now() + 86_400_000, Date.now());
  });
  daemon = await start();
  expect(await states()).toEqual(["active"]);
  await daemon.stop();
  db((local) => local.exec("CREATE TABLE backup_of (day TEXT NOT NULL); INSERT INTO backup_of VALUES ('20261120')"));
  daemon = await start();
  expect(await states()).toEqual(["revoked"]);
  await daemon.stop();
}, 30_000);
