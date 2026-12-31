/**
 * Uplink authentication (HRZN-910): a daemon with a secret presents it as
 * `Authorization: Bearer <secret>` on every upgrade, a legacy config sends no
 * Authorization header, the secret never appears in the URL or output, and a
 * 401 refusal prints its body and retries with the normal backoff.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { deriveConnectorId } from "../src/identity.js";

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function homeWith(config?: object): string {
  const home = mkdtempSync(join(tmpdir(), "horizon-connector-uplink-auth-test-home-"));
  homes.push(home);
  if (config) {
    mkdirSync(join(home, ".horizon-connector"));
    writeFileSync(join(home, ".horizon-connector", "auth-test.json"), JSON.stringify(config), { mode: 0o600 });
  }
  return home;
}

interface Seen {
  upgrades: IncomingMessage[];
  stdout: string;
}

/**
 * Run the daemon against a server that refuses every upgrade with 401 and
 * `body`, until `count` upgrades have arrived and their refusals were printed.
 */
async function observe(home: string, count: number, body = "missing or wrong connector secret"): Promise<Seen> {
  const server = createServer();
  const upgrades: IncomingMessage[] = [];
  server.on("upgrade", (req, socket) => {
    upgrades.push(req);
    socket.on("error", () => {});
    socket.end(
      "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "auth-test", "--url", url], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; stdout:\n${stdout}\nstderr:\n${stderr}`)), 20_000);
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`daemon exited ${code}\n${stdout}\n${stderr}`)); });
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
        if ((stdout.match(/^Disconnected /gm)?.length ?? 0) >= count) { clearTimeout(timer); resolve(); }
      });
    });
    return { upgrades, stdout: stdout + stderr };
  } finally {
    child.removeAllListeners("exit");
    child.kill("SIGKILL");
    server.closeAllConnections();
    server.close();
  }
}

test("a daemon with a secret sends it as a Bearer header on every uplink, never in the URL or output", async () => {
  const home = homeWith();
  const { upgrades, stdout } = await observe(home, 2);
  const config = JSON.parse(readFileSync(join(home, ".horizon-connector", "auth-test.json"), "utf8"));
  assert.equal(config.key, deriveConnectorId(config.secret));
  assert.ok(upgrades.length >= 2);
  for (const req of upgrades) {
    assert.equal(req.headers.authorization, `Bearer ${config.secret}`);
    assert.equal(req.url, `/connector/${config.key}/uplink`);
  }
  assert.ok(!stdout.includes(config.secret), "secret must not be printed");
});

test("a legacy config sends no Authorization header", async () => {
  const home = homeWith({ slug: "auth-test", url: "http://unused", key: "aB3dE6fG9hJk" });
  const { upgrades } = await observe(home, 1);
  assert.equal(upgrades[0].url, "/connector/aB3dE6fG9hJk/uplink");
  assert.equal(upgrades[0].headers.authorization, undefined);
});

test("a 401 refusal prints its body and retries with backoff", async () => {
  const { upgrades, stdout } = await observe(homeWith(), 2, "Connector uplink refused: update horizon-connector and re-pair.");
  assert.ok(upgrades.length >= 2);
  assert.match(stdout, /^Connection refused: HTTP 401: Connector uplink refused: update horizon-connector and re-pair\.$/m);
  assert.match(stdout, /^Disconnected \(code \d+\)\. Reconnecting in 1s\.\.\.$/m);
  assert.match(stdout, /^Disconnected \(code \d+\)\. Reconnecting in 2s\.\.\.$/m);
});
