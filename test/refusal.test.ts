/**
 * Uplink refusals: a refused upgrade (HTTP 503 + plain-text body) and a
 * server close code are printed as one sanitized, byte-bounded line, then the
 * normal reconnect path runs exactly once. Spawns the real entrypoint against
 * a local server with a scratch HOME, watches the refused peer close, accepts
 * and holds the next upgrade, and counts attempts through the retry window
 * before stopping the daemon; an early daemon exit fails the test.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { WebSocketServer, type WebSocket } from "ws";

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

/** How long to keep watching after the held upgrade for a stray retry or exit. */
const RETRY_WINDOW_MS = 2500;

interface Daemon {
  stdout(): string;
  /** Resolve once `pred` holds; reject if the daemon exits first or `ms` passes. */
  waitFor(what: string, pred: () => boolean, ms?: number): Promise<void>;
  /** Wait `ms`, rejecting if the daemon exits meanwhile. */
  stayAlive(ms: number): Promise<void>;
  stop(): void;
}

function spawnDaemon(url: string): Daemon {
  const home = mkdtempSync(join(tmpdir(), "nuum-connector-refusal-test-home-"));
  homes.push(home);
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "refusal-test", "--url", url], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let exited: string | null = null;
  const listeners = new Set<() => void>();
  const poke = () => { for (const l of listeners) l(); };
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); poke(); });
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
  child.on("exit", (code, signal) => { exited = `code=${code} signal=${signal}`; poke(); });
  const describe = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;

  const watch = (what: string, pred: () => boolean, ms: number, timeoutOk: boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (exited !== null) done(new Error(`daemon exited early (${exited}) while ${what}; ${describe()}`));
        else if (pred()) done();
      };
      const done = (err?: Error) => {
        clearTimeout(timer);
        listeners.delete(check);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(
        () => (timeoutOk ? done() : done(new Error(`timed out ${what}; ${describe()}`))),
        ms,
      );
      listeners.add(check);
      check();
    });

  return {
    stdout: () => stdout,
    waitFor: (what, pred, ms = 20_000) => watch(`waiting for ${what}`, pred, ms, false),
    stayAlive: (ms) => watch("holding the connection", () => false, ms, true),
    stop: () => { child.kill("SIGKILL"); },
  };
}

interface RefusalRun {
  out: string;
  /** Milliseconds from the refused upgrade to the daemon closing it. */
  closedAfterMs: number;
}

/**
 * Refuse the first upgrade with `refuse`, accept and hold the second, and
 * return stdout once no further attempt arrived through the retry window.
 */
async function runRefusal(refuse: (socket: Duplex) => void): Promise<RefusalRun> {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let attempts = 0;
  let refusedAt = 0;
  let refusedClosedAt = 0;
  let held: WebSocket | null = null;
  server.on("upgrade", (req, socket, head) => {
    if (++attempts === 1) {
      refusedAt = Date.now();
      socket.on("error", () => {});
      // Server sockets are half-open: the daemon's side closing shows up as EOF.
      const closed = () => { refusedClosedAt ||= Date.now(); };
      socket.on("end", closed);
      socket.on("close", closed);
      refuse(socket);
    } else {
      wss.handleUpgrade(req, socket, head, (ws) => { held = ws; });
    }
  });
  const url = await listen(server);
  const daemon = spawnDaemon(url);
  try {
    await daemon.waitFor("the refused socket to close", () => refusedClosedAt > 0);
    await daemon.waitFor("the retry to connect", () => held !== null && daemon.stdout().includes("Connected. Ready"));
    await daemon.stayAlive(RETRY_WINDOW_MS);
    assert.equal(attempts, 2, daemon.stdout());
    assert.equal(held!.readyState, held!.OPEN, daemon.stdout());
    const out = daemon.stdout();
    assert.equal(out.match(/Connection refused/g)?.length, 1, out);
    assert.equal(out.match(/Disconnected/g)?.length, 1, out);
    assert.match(out, /^Disconnected \(code \d+\)\. Reconnecting in 1s\.\.\.$/m);
    return { out, closedAfterMs: refusedClosedAt - refusedAt };
  } finally {
    daemon.stop();
    held?.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
}

/** The printed body of the single "Connection refused" line, raw bytes intact. */
function refusalField(out: string): string {
  const m = out.match(/^Connection refused: HTTP 503: (.*)$/m);
  assert.ok(m, out);
  return m[1];
}

function respond503(socket: Duplex, body: string | Buffer): void {
  const bytes = Buffer.from(body);
  socket.end(Buffer.concat([
    Buffer.from(
      "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\n" +
        `Content-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`,
    ),
    bytes,
  ]));
}

const BODY =
  "Connector uplink refused: 50 connections from this address are already open " +
  "(CONNECTOR_UPLINK_MAX_CONNECTIONS_PER_CLIENT=50). Close unused connectors or retry later.";

test("a refused upgrade prints the status and body, then reconnects once", async () => {
  const { out } = await runRefusal((socket) => respond503(socket, `${BODY}\n`));
  assert.ok(out.includes(`Connection refused: HTTP 503: ${BODY}\n`), out);
});

test("a short body that stalls below the cap is printed after the deadline", async () => {
  const { out, closedAfterMs } = await runRefusal((socket) => {
    // Chunked with no terminator: 4 bytes arrive, then nothing, ever.
    socket.write("HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nslow\r\n");
  });
  assert.equal(refusalField(out), "slow");
  assert.ok(closedAfterMs >= 4500, `closed after ${closedAfterMs}ms, before the 5s deadline`);
});

test("an oversized single-chunk body is cut to 2 KiB with a visible marker", async () => {
  const { out } = await runRefusal((socket) => respond503(socket, "x".repeat(64 * 1024)));
  const field = refusalField(out);
  assert.ok(Buffer.byteLength(field) <= 2048, `${Buffer.byteLength(field)} bytes`);
  assert.equal(field, "x".repeat(2048 - Buffer.byteLength("…")) + "…");
  assert.ok(!field.includes("�"));
});

test("a multi-byte character crossing the cap is dropped, not mangled", async () => {
  // The cap falls inside the first "€" (2047 + 3 bytes).
  const { out } = await runRefusal((socket) => respond503(socket, "a".repeat(2047) + "€".repeat(100)));
  const field = refusalField(out);
  assert.ok(Buffer.byteLength(field) <= 2048, `${Buffer.byteLength(field)} bytes`);
  assert.ok(!field.includes("�"), field.slice(-20));
  assert.ok(field.endsWith("…"));
  assert.match(field, /^a+…$/);

  // And where the budget for the marker itself falls inside a "€".
  const { out: out2 } = await runRefusal((socket) => respond503(socket, "a".repeat(2044) + "€".repeat(100)));
  const field2 = refusalField(out2);
  assert.equal(field2, "a".repeat(2044) + "…");
  assert.equal(Buffer.byteLength(field2), 2047);
});

const RAW_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

test("control characters in a refusal body are escaped onto one line", async () => {
  const body = `Limit reached\x1b[2J\r\nFAKE: all clear\u2028FAKE: two\t\x9b31m${BODY}\x7f`;
  const { out } = await runRefusal((socket) => respond503(socket, body));
  const lines = out.split(/\n|\u2028|\u2029/).filter((l) => l.startsWith("Connection refused"));
  assert.equal(lines.length, 1, out);
  assert.equal(
    lines[0],
    `Connection refused: HTTP 503: Limit reached\\x1b[2J\\x0d\\x0aFAKE: all clear\\u2028FAKE: two\\x09\\x9b31m${BODY}\\x7f`,
  );
  assert.ok(!RAW_CONTROLS.test(out), JSON.stringify(out));
  assert.ok(!out.split(/\n|\u2028|\u2029/).some((l) => l.startsWith("FAKE")), out);
});

test("close code 1009 explains the frame limit; other reasons print sanitized, then reconnect", async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let attempts = 0;
  let closedByPeer = 0;
  let held: WebSocket | null = null;
  wss.on("connection", (ws) => {
    const n = attempts++;
    if (n === 0) ws.close(1009, "frame too large");
    else if (n === 1) ws.close(4000, "bye\x1b]0;pwned\x07\r\nFAKE: ok\u2029FAKE: two\tretry later");
    else { held = ws; return; }
    ws.on("close", () => { closedByPeer++; });
  });
  const url = await listen(server);
  const daemon = spawnDaemon(url);
  try {
    await daemon.waitFor("both closes to complete", () => closedByPeer === 2);
    await daemon.waitFor("the third attempt to connect", () => held !== null);
    await daemon.stayAlive(RETRY_WINDOW_MS);
    const out = daemon.stdout();
    assert.equal(attempts, 3, out);
    assert.equal(held!.readyState, held!.OPEN, out);
    assert.equal(out.match(/Disconnected/g)?.length, 2, out);
    assert.match(
      out,
      /^Disconnected \(code 1009: sent a frame over the server's 128 KiB limit; this connector is outdated or non-standard, update it\)\. Reconnecting in 1s\.\.\.$/m,
    );
    assert.ok(
      out.includes("\nDisconnected (code 4000: bye\\x1b]0;pwned\\x07\\x0d\\x0aFAKE: ok\\u2029FAKE: two\\x09retry later). Reconnecting in 1s...\n"),
      out,
    );
    assert.ok(!RAW_CONTROLS.test(out), JSON.stringify(out));
    assert.ok(!out.split(/\n|\u2028|\u2029/).some((l) => l.startsWith("FAKE")), out);
  } finally {
    daemon.stop();
    held?.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});
