/**
 * Uplink refusals: a refused upgrade (HTTP 503 + plain-text body) and a
 * server close code are printed, then the normal reconnect path runs exactly
 * once. Spawns the real entrypoint against a local server with a scratch HOME.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

/** Run the daemon until stdout matches `until`, then kill it and return stdout. */
function runUntil(url: string, until: RegExp): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "nuum-connector-refusal-test-home-"));
  homes.push(home);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "refusal-test", "--url", url], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`daemon never printed ${until}; stdout:\n${stdout}`));
    }, 20_000);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      if (until.test(stdout)) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        resolve(stdout);
      }
    });
    child.on("error", reject);
  });
}

const BODY =
  "Connector uplink refused: 50 connections from this address are already open " +
  "(CONNECTOR_UPLINK_MAX_CONNECTIONS_PER_CLIENT=50). Close unused connectors or retry later.";

test("a refused upgrade prints the status and body, then reconnects once", async () => {
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\n" +
        `Content-Length: ${Buffer.byteLength(BODY) + 1}\r\nConnection: close\r\n\r\n${BODY}\n`,
    );
  });
  const url = await listen(server);
  try {
    const out = await runUntil(url, /Reconnecting in 1s/);
    assert.ok(out.includes(`Connection refused: HTTP 503: ${BODY}\n`), out);
    assert.equal(out.match(/Connection refused/g)?.length, 1, out);
    assert.equal(out.match(/Disconnected/g)?.length, 1, out);
  } finally {
    server.close();
  }
});

test("a body that never ends is capped at 2 KiB and printed after the timeout", async () => {
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    // Chunked with no terminator: the response never ends on its own.
    const chunk = "x".repeat(3000);
    socket.write(
      "HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n" +
        `${chunk.length.toString(16)}\r\n${chunk}\r\n`,
    );
  });
  const url = await listen(server);
  try {
    const out = await runUntil(url, /Reconnecting in 1s/);
    const m = out.match(/^Connection refused: HTTP 503: (x*)$/m);
    assert.ok(m, out);
    assert.equal(m[1].length, 2048);
    assert.equal(out.match(/Disconnected/g)?.length, 1, out);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("close code 1009 explains the frame limit; other codes print the reason", async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let n = 0;
  wss.on("connection", (ws) => {
    if (n++ === 0) ws.close(1009, "frame too large");
    else ws.close(4000, "bye");
  });
  const url = await listen(server);
  try {
    const out = await runUntil(url, /code 4000/);
    assert.match(
      out,
      /^Disconnected \(code 1009: sent a frame over the server's 128 KiB limit; this connector is outdated or non-standard, update it\)\. Reconnecting in 1s\.\.\.$/m,
    );
    assert.match(out, /^Disconnected \(code 4000: bye\)\. Reconnecting in 1s\.\.\.$/m);
  } finally {
    wss.close();
    server.close();
  }
});
