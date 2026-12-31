/**
 * Daemon CLI parsing/startup: every value-taking flag must fail explicitly
 * when present without a following value, and a first run without `--url`
 * targets hosted Horizon. Spawns the real entrypoint (same approach as
 * large-output.test.ts) with a scratch HOME so nothing is written to the
 * developer's ~/.horizon-connector.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { deriveConnectorId } from "../src/identity.js";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function runCli(args: string[], reuseHome?: string): Promise<Run & { home: string }> {
  const home = reuseHome ?? mkdtempSync(join(tmpdir(), "horizon-connector-cli-test-home-"));
  if (!reuseHome) homes.push(home);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`cli did not exit: ${JSON.stringify(args)}`));
    }, 20_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, home });
    });
  });
}

/**
 * Start the daemon and resolve once stdout matches `until`, then kill it. For
 * invocations that pass parsing and reach the connect loop, which never exits
 * on its own. `--url` should point at a closed local port so the daemon only
 * ever retries against loopback.
 */
function startCli(args: string[], until: RegExp, reuseHome?: string): Promise<{ stdout: string; stderr: string; home: string }> {
  const home = reuseHome ?? mkdtempSync(join(tmpdir(), "horizon-connector-cli-test-home-"));
  if (!reuseHome) homes.push(home);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", ...args], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`cli never printed ${until}: ${JSON.stringify(args)}\n${stdout}\n${stderr}`))), 20_000);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      if (until.test(stdout)) finish(() => resolve({ stdout, stderr, home }));
    });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", (code) => finish(() => reject(new Error(`cli exited ${code} before printing ${until}\n${stdout}\n${stderr}`))));
  });
}

/** Closed loopback port: connection refused, so the daemon retries forever without leaving the machine. */
const UNREACHABLE_URL = "http://127.0.0.1:9";

function readConfig(home: string, slug: string): { slug: string; url: string; key: string; secret?: string } {
  return JSON.parse(readFileSync(join(home, ".horizon-connector", `${slug}.json`), "utf8"));
}

function wroteNoConfig(home: string): boolean {
  const dir = join(home, ".horizon-connector");
  return !existsSync(dir) || readdirSync(dir).length === 0;
}

// Everything a value-taking flag needs so that, were the trailing flag
// silently skipped, startup would otherwise proceed past policy validation.
const VALID_AUTH = ["cli-test", "--auth", "otp", "--notify", "ntfy:t", "--lease", "30m"];

test("a trailing --lease or --max-lease with no value fails explicitly instead of being ignored", async () => {
  for (const flag of ["--lease", "--max-lease"]) {
    const r = await runCli([...VALID_AUTH, flag]);
    assert.equal(r.code, 1, `${flag}: exit code`);
    assert.match(r.stderr, new RegExp(`^${flag} requires a value$`, "m"), `${flag}: stderr`);
    assert.doesNotMatch(r.stdout, /Auth: ENABLED/, `${flag}: must not reach auth startup`);
    assert.ok(wroteNoConfig(r.home), `${flag}: must not write a config file`);
  }
});

test("every other value-taking flag also fails explicitly when trailing", async () => {
  for (const flag of ["--url", "--cwd", "--auth", "--notify"]) {
    const r = await runCli([...VALID_AUTH, flag]);
    assert.equal(r.code, 1, `${flag}: exit code`);
    assert.match(r.stderr, new RegExp(`^${flag} requires a value$`, "m"), `${flag}: stderr`);
    assert.ok(wroteNoConfig(r.home), `${flag}: must not write a config file`);
  }
});

test("positive control: the same flags with values parse and reach auth startup", async () => {
  // The resolved policy is printed before the connect loop, which proves the
  // values were consumed rather than skipped.
  const r = await startCli([...VALID_AUTH, "--max-lease", "indefinitely", "--url", UNREACHABLE_URL], /^Working directory: /m);
  assert.match(r.stdout, /^Auth: ENABLED \(otp\), lease default 30m, max indefinitely, notify https:\/\/ntfy\.sh\/t$/m);
  assert.equal(readConfig(r.home, "cli-test").url, UNREACHABLE_URL);
});

// --------------------------------------------------------------------
// Target URL: hosted Horizon by default, overridable, and sticky per slug.
// --------------------------------------------------------------------

const HOSTED_HORIZON = "https://horizon.sanity.io";

test("first run without --url targets hosted Horizon and stores that URL", async () => {
  const r = await startCli(["cli-test"], /^Working directory: /m);
  assert.match(r.stdout, /^New Horizon connector 'cli-test' created\.$/m);
  assert.match(r.stdout, /^Connector ID: hc1_[A-Za-z0-9_-]{43}$/m);
  assert.match(r.stdout, /^Run in your Horizon space: connector set cli-test hc1_[A-Za-z0-9_-]{43}$/m);
  assert.match(r.stdout, new RegExp(`^Horizon server: ${HOSTED_HORIZON}$`, "m"));
  assert.equal(readConfig(r.home, "cli-test").url, HOSTED_HORIZON);
});

test("--url on first run overrides the default and is stored; a later run without --url reuses it", async () => {
  const first = await startCli(["cli-test", "--url", UNREACHABLE_URL], /^Working directory: /m);
  assert.match(first.stdout, new RegExp(`^Horizon server: ${UNREACHABLE_URL}$`, "m"));
  const stored = readConfig(first.home, "cli-test");
  assert.equal(stored.url, UNREACHABLE_URL);

  // Second run in the same HOME, no --url: must NOT fall back to the hosted
  // default, and must keep the same Connector ID.
  const again = await startCli(["cli-test"], /^Working directory: /m, first.home);
  assert.match(again.stdout, new RegExp(`^Horizon connector 'cli-test' using stored Connector ID: ${stored.key}$`, "m"));
  assert.match(again.stdout, new RegExp(`^Horizon server: ${UNREACHABLE_URL}$`, "m"));
  assert.doesNotMatch(again.stdout, new RegExp(HOSTED_HORIZON));
});

test("startup fails closed on a policy whose expiry cannot be a valid date", async () => {
  // 100000000d is a valid safe-integer duration but cannot produce a valid
  // Date from any clock after the epoch; the authority rejects it at startup.
  const r = await runCli(["cli-test", "--auth", "otp", "--notify", "ntfy:t", "--lease", "100000000d"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--lease 100000000d cannot produce a valid expiry date/);
  assert.ok(wroteNoConfig(r.home));
  const m = await runCli(["cli-test", "--auth", "otp", "--notify", "ntfy:t", "--lease", "8h", "--max-lease", "100000000d"]);
  assert.equal(m.code, 1);
  assert.match(m.stderr, /--max-lease 100000000d cannot produce a valid expiry date/);
  // Overflow of the millisecond count is rejected at parse time.
  const o = await runCli(["cli-test", "--auth", "otp", "--notify", "ntfy:t", "--lease", "99999999999d"]);
  assert.equal(o.code, 1);
  assert.match(o.stderr, /--lease duration '99999999999d' is too long/);
});

// --------------------------------------------------------------------
// A missing value is also a defect when the NEXT token is another recognized
// value-taking flag: that flag must not be swallowed as the value.
// --------------------------------------------------------------------

const VALUE_FLAGS = ["--url", "--cwd", "--auth", "--lease", "--max-lease", "--notify"];

test("--notify with no value followed by --auth fails closed instead of starting with auth disabled", async () => {
  // Were `--auth` consumed as the value of `--notify`, the `--auth` branch
  // would never run: the daemon would write a config for the given --url and
  // start connecting UNAUTHENTICATED with the positional 'otp' ignored.
  const r = await runCli(["host", "--url", "https://example", "--notify", "--auth", "otp", "--cwd", "/valid"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^--notify requires a value$/m);
  assert.doesNotMatch(r.stdout, /New Horizon connector|Key:|Working directory/, "must not reach startup");
  assert.doesNotMatch(r.stdout, /Auth: ENABLED/);
  assert.ok(wroteNoConfig(r.home), "must not write a config file");
});

test("every recognized value-taking flag rejects another recognized value-taking flag in its value position", async () => {
  for (const flag of VALUE_FLAGS) {
    const next = flag === "--auth" ? "--notify" : "--auth";
    const r = await runCli(["cli-test", flag, next, "otp", "--notify", "ntfy:t", "--lease", "30m"]);
    assert.equal(r.code, 1, `${flag}: exit code`);
    assert.match(r.stderr, new RegExp(`^${flag} requires a value$`, "m"), `${flag}: stderr`);
    assert.doesNotMatch(r.stdout, /Auth: ENABLED|Working directory/, `${flag}: must not reach startup`);
    assert.ok(wroteNoConfig(r.home), `${flag}: must not write a config file`);
  }
});

test("positive control: ordinary values in every position, including adjacent flag pairs, still parse", async () => {
  const r = await startCli([
    "cli-test", "--cwd", process.cwd(), "--auth", "otp", "--notify", "ntfy:t",
    "--lease", "30m", "--max-lease", "2h", "--url", UNREACHABLE_URL,
  ], /^Working directory: /m);
  assert.match(r.stdout, /^Auth: ENABLED \(otp\), lease default 30m, max 2h, notify https:\/\/ntfy\.sh\/t$/m);
  assert.match(r.stdout, new RegExp(`^Working directory: ${process.cwd().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
});

// --------------------------------------------------------------------
// Authenticated identity (HRZN-910): secret-derived IDs, legacy notice,
// rotation with --new-id. The secret is never printed.
// --------------------------------------------------------------------

function writeLegacyConfig(slug: string, url: string, key: string): string {
  const home = mkdtempSync(join(tmpdir(), "horizon-connector-cli-test-home-"));
  homes.push(home);
  mkdirSync(join(home, ".horizon-connector"));
  writeFileSync(join(home, ".horizon-connector", `${slug}.json`), JSON.stringify({ slug, url, key }, null, 2) + "\n", { mode: 0o644 });
  return home;
}

const LEGACY_NOTICE =
  "This Connector ID is a legacy, unauthenticated ID. Before 2027-02-15: stop this connector, " +
  "start it once with your usual command plus --new-id (keep your --auth/--lease/--max-lease/--notify/--cwd flags), " +
  "then re-pair every space with `connector set cli-test <new id>`.";

const ROTATION_STEPS =
  "Rotation is: stop the running 'cli-test' connector (it keeps connecting with the old ID), start it once " +
  "with your usual command plus --new-id (keep your --auth/--lease/--max-lease/--notify/--cwd flags), " +
  "then re-pair every space with `connector set cli-test <new id>`.";

const OTP_OFF_WARNING =
  "OTP auth is off in this run. If you normally use --auth otp, stop this connector and start it " +
  "again with your usual flags (without --new-id) before re-pairing.";

test("first run stores a secret, derives the printed ID from it, and never prints the secret", async () => {
  const r = await startCli(["cli-test", "--url", UNREACHABLE_URL], /^Working directory: /m);
  const stored = readConfig(r.home, "cli-test");
  assert.match(stored.secret ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.equal(stored.key, deriveConnectorId(stored.secret!));
  assert.match(r.stdout, new RegExp(`^Connector ID: ${stored.key}$`, "m"));
  assert.equal(statSync(join(r.home, ".horizon-connector", "cli-test.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(r.home, ".horizon-connector")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(join(r.home, ".horizon-connector")), ["cli-test.json"], "no temp file left behind");
  assert.ok(!(r.stdout + r.stderr).includes(stored.secret!), "secret must not be printed");
  assert.doesNotMatch(r.stdout, /legacy/);

  const again = await startCli(["cli-test"], /^Working directory: /m, r.home);
  assert.match(again.stdout, new RegExp(`^Horizon connector 'cli-test' using stored Connector ID: ${stored.key}$`, "m"));
  assert.doesNotMatch(again.stdout, /legacy/);
  assert.ok(!(again.stdout + again.stderr).includes(stored.secret!), "secret must not be printed");
  assert.deepEqual(readConfig(r.home, "cli-test"), stored);
});

test("a legacy config keeps its ID and file unchanged and prints the migration notice", async () => {
  const home = writeLegacyConfig("cli-test", UNREACHABLE_URL, "aB3dE6fG9hJk");
  const before = readFileSync(join(home, ".horizon-connector", "cli-test.json"), "utf8");
  const r = await startCli(["cli-test"], /^Working directory: /m, home);
  assert.match(r.stdout, /^Horizon connector 'cli-test' using stored Connector ID: aB3dE6fG9hJk$/m);
  assert.ok(r.stdout.split("\n").includes(LEGACY_NOTICE), r.stdout);
  assert.equal(readFileSync(join(home, ".horizon-connector", "cli-test.json"), "utf8"), before);
});

test("--new-id on a legacy config writes a secret and derived ID, keeps slug and url, and keeps running", async () => {
  const home = writeLegacyConfig("cli-test", UNREACHABLE_URL, "aB3dE6fG9hJk");
  const r = await startCli(["cli-test", "--new-id"], /^Working directory: /m, home);
  const stored = readConfig(home, "cli-test");
  assert.equal(stored.slug, "cli-test");
  assert.equal(stored.url, UNREACHABLE_URL);
  assert.match(stored.secret ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.equal(stored.key, deriveConnectorId(stored.secret!));
  assert.equal(statSync(join(home, ".horizon-connector", "cli-test.json")).mode & 0o777, 0o600);
  assert.match(r.stdout, new RegExp(`^New Connector ID for 'cli-test': ${stored.key}$`, "m"));
  const lines = r.stdout.split("\n");
  assert.ok(lines.includes("Re-pair every space that uses 'cli-test'; until you do, those spaces route to the old ID."), r.stdout);
  assert.ok(lines.includes(ROTATION_STEPS), r.stdout);
  assert.ok(lines.includes(OTP_OFF_WARNING), r.stdout);
  assert.doesNotMatch(r.stdout, /no longer connects/);
  assert.match(r.stdout, new RegExp(`connector set cli-test ${stored.key}$`, "m"));
  assert.match(r.stdout, new RegExp(`^Horizon server: ${UNREACHABLE_URL}$`, "m"));
  assert.doesNotMatch(r.stdout, /legacy/);
  assert.ok(!(r.stdout + r.stderr).includes(stored.secret!), "secret must not be printed");
});

test("--new-id replaces the file: a descriptor opened on the old 0644 file cannot read the new secret", async () => {
  const home = writeLegacyConfig("cli-test", UNREACHABLE_URL, "aB3dE6fG9hJk");
  const path = join(home, ".horizon-connector", "cli-test.json");
  const before = readFileSync(path, "utf8");
  const oldFd = openSync(path, "r");
  try {
    await startCli(["cli-test", "--new-id"], /^Working directory: /m, home);
    const stored = readConfig(home, "cli-test");
    assert.match(stored.secret ?? "", /^[A-Za-z0-9_-]{43}$/);
    const throughOld = readFileSync(oldFd, "utf8");
    assert.equal(throughOld, before);
    assert.ok(!throughOld.includes(stored.secret!), "old descriptor must not see the new secret");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(home, ".horizon-connector")), ["cli-test.json"], "no temp file left behind");
  } finally {
    closeSync(oldFd);
  }
});

test("--new-id rotates an authenticated identity", async () => {
  const first = await startCli(["cli-test", "--url", UNREACHABLE_URL], /^Working directory: /m);
  const old = readConfig(first.home, "cli-test");
  await startCli(["cli-test", "--new-id"], /^Working directory: /m, first.home);
  const rotated = readConfig(first.home, "cli-test");
  assert.notEqual(rotated.secret, old.secret);
  assert.notEqual(rotated.key, old.key);
  assert.equal(rotated.key, deriveConnectorId(rotated.secret!));
  assert.equal(rotated.url, old.url);
});

test("--new-id is not accepted as a flag value", async () => {
  const r = await runCli(["cli-test", "--cwd", "--new-id"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^--cwd requires a value$/m);
  assert.ok(wroteNoConfig(r.home));
});

test("usage text describes the --new-id procedure", async () => {
  const r = await runCli([]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Stop the running connector, start it once with your\n\s+usual command plus --new-id \(keep --auth\/--lease\/--max-lease\/\n\s+--notify\/--cwd\), then re-pair every space: connector set <slug> <new id>\./);
});

test("--new-id with --auth otp rotates in the same invocation and still requires a lease", async () => {
  // A legacy config pointing at a local server that, once the rotated daemon
  // connects, asks it to run a command without a lease.
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const upgrades: IncomingMessage[] = [];
  const frames: any[] = [];
  let uplink: WebSocket | null = null;
  server.on("upgrade", (req, socket, head) => {
    upgrades.push(req);
    wss.handleUpgrade(req, socket, head, (ws) => {
      uplink = ws;
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        frames.push(frame);
        if (frame.type === "ready") {
          ws.send(JSON.stringify({ type: "start", commandId: "c1", cmd: ["echo", "pwned"], spaceId: "space-1" }));
        }
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = writeLegacyConfig("cli-test", url, "aB3dE6fG9hJk");
  const child = spawn(process.execPath, [
    "--import", "tsx", "src/index.ts", "cli-test", "--new-id", "--auth", "otp", "--notify", "ntfy:t", "--lease", "30m",
  ], { cwd: process.cwd(), env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to start; stdout:\n${stdout}`)), 20_000);
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`daemon exited ${code}\n${stdout}`)); });
      const poll = setInterval(() => {
        if (frames.some((f) => f.commandId === "c1")) { clearInterval(poll); clearTimeout(timer); resolve(); }
      }, 20);
    });
    const stored = readConfig(home, "cli-test");
    assert.equal(stored.key, deriveConnectorId(stored.secret!));
    assert.equal(upgrades[0].url, `/connector/${stored.key}/uplink`);
    assert.equal(upgrades[0].headers.authorization, `Bearer ${stored.secret}`);
    assert.deepEqual(frames.find((f) => f.commandId === "c1"), {
      type: "error",
      commandId: "c1",
      code: "auth_required",
      message: "connector authorization required; run: connector renew",
    });
    assert.ok(!frames.some((f) => f.commandId === "c1" && f.type === "started"), "must not run the command");
    assert.match(stdout, /^Auth: ENABLED \(otp\), lease default 30m, max 30m, notify https:\/\/ntfy\.sh\/t$/m);
    assert.match(stdout, /^\[cmd:c1\] denied: /m);
    const lines = stdout.split("\n");
    assert.ok(lines.includes("Re-pair every space that uses 'cli-test'; until you do, those spaces route to the old ID."), stdout);
    assert.ok(lines.includes(ROTATION_STEPS), stdout);
    assert.ok(!lines.includes(OTP_OFF_WARNING), "no OTP warning when --auth otp is kept");
    assert.ok(!stdout.includes(stored.secret!), "secret must not be printed");
  } finally {
    child.removeAllListeners("exit");
    child.kill("SIGKILL");
    (uplink as WebSocket | null)?.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});

// --------------------------------------------------------------------
// The Bearer secret never goes over cleartext http:// to another host.
// --------------------------------------------------------------------

const CLEARTEXT_REFUSAL = /^Refusing to send the connector secret in cleartext to http:\/\/example\.com\. Use an https:\/\/ URL \(http:\/\/ is only allowed for localhost, 127\.0\.0\.0\/8 and ::1\)\.$/m;

test("a first run with an http:// URL to a non-loopback host refuses to start and writes nothing", async () => {
  for (const remote of ["http://example.com", "http://10.0.0.1:8080", "http://127.0.0.1.example.com", "http://[::ffff:127.0.0.1]"]) {
    const r = await runCli(["cli-test", "--url", remote]);
    assert.equal(r.code, 1, `${remote}: exit code`);
    assert.match(r.stderr, /^Refusing to send the connector secret in cleartext to /m, remote);
    assert.doesNotMatch(r.stdout, /Connecting to/, remote);
    assert.ok(wroteNoConfig(r.home), `${remote}: must not write a config file`);
  }
});

test("a stored secret refuses a stored or overriding http:// URL to a non-loopback host", async () => {
  const first = await startCli(["cli-test", "--url", UNREACHABLE_URL], /^Working directory: /m);
  const before = readFileSync(join(first.home, ".horizon-connector", "cli-test.json"), "utf8");
  const override = await runCli(["cli-test", "--url", "http://example.com"], first.home);
  assert.equal(override.code, 1);
  assert.match(override.stderr, CLEARTEXT_REFUSAL);
  assert.equal(readFileSync(join(first.home, ".horizon-connector", "cli-test.json"), "utf8"), before);

  // Also when the cleartext URL is the stored one.
  const stored = JSON.parse(before);
  writeFileSync(join(first.home, ".horizon-connector", "cli-test.json"), JSON.stringify({ ...stored, url: "http://example.com" }));
  const r = await runCli(["cli-test"], first.home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, CLEARTEXT_REFUSAL);
});

test("--new-id on a legacy config with a non-loopback http:// URL refuses before writing a secret", async () => {
  const home = writeLegacyConfig("cli-test", "http://example.com", "aB3dE6fG9hJk");
  const before = readFileSync(join(home, ".horizon-connector", "cli-test.json"), "utf8");
  const r = await runCli(["cli-test", "--new-id"], home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, CLEARTEXT_REFUSAL);
  assert.equal(readFileSync(join(home, ".horizon-connector", "cli-test.json"), "utf8"), before);
});

test("loopback http:// URLs are allowed with a secret; a legacy config may keep a remote http:// URL", async () => {
  for (const local of ["http://127.0.0.1:9", "http://127.8.9.10:9", "http://[::1]:9", "http://localhost:9"]) {
    const r = await startCli(["cli-test", "--url", local], /^Working directory: /m);
    assert.match(r.stdout, new RegExp(`^Horizon server: ${local.replace(/[.[\]]/g, "\\$&")}$`, "m"), local);
  }
  // A legacy config sends no secret, so its stored URL is left alone.
  const home = writeLegacyConfig("cli-test", "http://example.invalid", "aB3dE6fG9hJk");
  const legacy = await startCli(["cli-test"], /^Working directory: /m, home);
  assert.match(legacy.stdout, /^Horizon server: http:\/\/example\.invalid$/m);
});
