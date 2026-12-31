/**
 * Uplink authentication (HRZN-910): a daemon with a secret presents it as
 * `Authorization: Bearer <secret>` on every upgrade, a legacy config sends no
 * Authorization header, the secret never appears in the URL or output (even
 * when a peer reflects it in a refusal body or close reason), and a 401
 * refusal prints its body and retries with the normal backoff.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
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

type Body = string | ((req: IncomingMessage) => string);

/**
 * Run the daemon against a server that refuses every upgrade with `status`
 * and `body` (or, with `closeReason`, accepts it and closes the socket with
 * that reason), until `count` upgrades have arrived and their disconnects
 * were printed.
 */
async function observe(
  home: string,
  count: number,
  body: Body = "missing or wrong connector secret",
  opts: { status?: string; closeReason?: (req: IncomingMessage) => string } = {},
): Promise<Seen> {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const upgrades: IncomingMessage[] = [];
  server.on("upgrade", (req, socket, head) => {
    upgrades.push(req);
    socket.on("error", () => {});
    if (opts.closeReason) {
      const reason = opts.closeReason(req);
      wss.handleUpgrade(req, socket, head, (ws) => ws.close(4001, reason));
      return;
    }
    const text = typeof body === "function" ? body(req) : body;
    socket.end(
      `HTTP/1.1 ${opts.status ?? "401 Unauthorized"}\r\nContent-Type: text/plain\r\n` +
        `Content-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`,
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
    wss.close();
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

// --------------------------------------------------------------------
// A peer (e.g. a proxy diagnostic) may reflect the request headers. The
// secret is redacted from anything the daemon prints, cut or not.
// --------------------------------------------------------------------

/** Asserts that no 8-character run of the secret appears in `out`. */
function assertNoPartOf(secret: string, out: string): void {
  for (let i = 0; i + 8 <= secret.length; i++) {
    assert.ok(!out.includes(secret.slice(i, i + 8)), `secret fragment at ${i} printed:\n${out}`);
  }
}

function storedSecret(home: string): string {
  return JSON.parse(readFileSync(join(home, ".horizon-connector", "auth-test.json"), "utf8")).secret;
}

test("a 401 body echoing the Bearer header prints the guidance with the secret redacted", async () => {
  const home = homeWith();
  const { stdout } = await observe(home, 2, (req) =>
    `Connector uplink refused: update horizon-connector and re-pair. (got Authorization: ${req.headers.authorization}; again ${req.headers.authorization})`,
  );
  assertNoPartOf(storedSecret(home), stdout);
  assert.match(
    stdout,
    /^Connection refused: HTTP 401: Connector uplink refused: update horizon-connector and re-pair\. \(got Authorization: Bearer \[redacted\]; again Bearer \[redacted\]\)$/m,
  );
  assert.match(stdout, /^Disconnected \(code \d+\)\. Reconnecting in 1s\.\.\.$/m);
  assert.match(stdout, /^Disconnected \(code \d+\)\. Reconnecting in 2s\.\.\.$/m);
});

test("a 409 body whose echoed secret is cut by the body cap prints no part of it", async () => {
  const home = homeWith();
  // The secret straddles the 2048-byte read cap at every offset tried here.
  for (const keep of [1, 5, 20, 42]) {
    const { stdout } = await observe(home, 1, (req) => {
      const header = req.headers.authorization!;
      return "x".repeat(2048 - "Bearer ".length - keep) + header + " trailing";
    }, { status: "409 Conflict" });
    const secret = storedSecret(home);
    // Redaction runs before truncation, so the marker may itself be cut by
    // the 2048-byte budget (2045 plus "…"), but never the secret.
    const redacted = "x".repeat(2048 - "Bearer ".length - keep) + "Bearer [redacted]";
    assert.ok(stdout.split("\n").includes(`Connection refused: HTTP 409: ${redacted.slice(0, 2045)}…`), `keep=${keep}:\n${stdout}`);
    assertNoPartOf(secret, stdout);
  }
});

test("a body ending in a cut-off copy of the secret (peer-side cut) is redacted", async () => {
  const home = homeWith();
  const { stdout } = await observe(home, 1, (req) => `bad token ${req.headers.authorization!.slice(0, "Bearer ".length + 12)}\n`);
  assertNoPartOf(storedSecret(home), stdout);
  assert.match(stdout, /^Connection refused: HTTP 401: bad token Bearer \[redacted\]$/m);
});

test("a close reason echoing the Bearer header is redacted and the daemon still reconnects", async () => {
  const home = homeWith();
  const { upgrades, stdout } = await observe(home, 2, "", {
    closeReason: (req) => `replaced; Authorization: ${req.headers.authorization}`,
  });
  assert.ok(upgrades.length >= 2);
  assertNoPartOf(storedSecret(home), stdout);
  // Each upgrade opened, which resets the backoff: both retries wait 1s.
  const lines = stdout.split("\n").filter((l) => l.startsWith("Disconnected "));
  assert.equal(lines.length, 2, stdout);
  for (const l of lines) assert.equal(l, "Disconnected (code 4001: replaced; Authorization: Bearer [redacted]). Reconnecting in 1s...");
});
