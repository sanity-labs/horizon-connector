#!/usr/bin/env node
/**
 * Horizon connector daemon: runs on a remote host (laptop, GPU box, on-prem
 * server) and dials into the Horizon connector-provider over a reverse
 * WebSocket, allowing agents to execute commands on this machine.
 *
 * Usage: horizon-connector <slug> [--url <server-url>] [--cwd /path] [--new-id]
 *             [--auth otp --lease 8h [--max-lease 2d|indefinitely] --notify ntfy:<topic-or-url>]
 *
 * `--url` defaults to the hosted Horizon service (DEFAULT_URL) on first run
 * and is only needed for self-hosted or non-production deployments.
 */
import { closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { hostname } from "node:os";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { CommandFlow } from "./command-flow.js";
import { BOUNDED_TRANSFER, TRANSFER_WIRE_BYTES } from "./flow-control.js";
import { LeaseAuthority } from "./auth.js";
import { deriveConnectorId, generateSecret } from "./identity.js";
import { parseNotifyConfig, createNtfyNotifier } from "./ntfy.js";
import { formatLeaseDuration, isValidLeaseDurationMs, parseLeaseDuration, } from "./lease-duration.js";
// --- Config storage ---
/** Hosted Horizon. Used on first run when `--url` is omitted; stored in the config file. */
const DEFAULT_URL = "https://horizon.sanity.io";
/**
 * Last day legacy (secret-less) Connector IDs are guaranteed to keep working;
 * after it the provider may refuse id-only uplinks. Placeholder until the
 * migration window is announced.
 */
const LEGACY_ID_CUTOFF = "2027-02-15";
function configDir() {
    const dir = join(homedir(), ".horizon-connector");
    if (!existsSync(dir))
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}
function configPath(slug) {
    return join(configDir(), slug + ".json");
}
function loadConfig(slug) {
    const path = configPath(slug);
    if (!existsSync(path))
        return null;
    try {
        return JSON.parse(readFileSync(path, "utf-8"));
    }
    catch {
        return null;
    }
}
/**
 * Write the config to a fresh, exclusively created 0600 file in the same
 * directory and rename it over the destination. Rewriting the existing file in
 * place would let a descriptor opened on it earlier (e.g. on a legacy 0644
 * file) read the new secret; a new inode is unreachable through old ones.
 */
function saveConfig(config) {
    const path = configPath(config.slug);
    const tmp = join(configDir(), `.${config.slug}.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    let fd;
    try {
        fd = openSync(tmp, "wx", 0o600);
        fchmodSync(fd, 0o600); // the creation mode is subject to the umask
        writeSync(fd, JSON.stringify(config, null, 2) + "\n");
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSync(tmp, path);
    }
    catch (e) {
        if (fd !== undefined)
            try {
                closeSync(fd);
            }
            catch { /* already closed */ }
        try {
            unlinkSync(tmp);
        }
        catch { /* never created */ }
        throw e;
    }
}
/**
 * True when uplinks to `url` would carry the Bearer secret in cleartext off
 * this machine: http:// (or ws://) to anything but loopback (127.0.0.0/8, ::1,
 * localhost).
 */
function isCleartextRemote(url) {
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return false; // not a URL the uplink can dial either
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "ws:")
        return false;
    const host = parsed.hostname.toLowerCase();
    return !(host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host));
}
/** A fresh secret and the Connector ID derived from it. */
function newIdentity() {
    const secret = generateSecret();
    return { secret, key: deriveConnectorId(secret) };
}
// --- Running commands (multiplexed by commandId) ---
const SIGKILL_DELAY = 5_000;
const running = new Map();
/** Safe send: no-op if socket is closed. */
function safeSend(ws, frame) {
    if (!ws || ws.readyState !== WebSocket.OPEN)
        return false;
    try {
        ws.send(JSON.stringify(frame));
        return true;
    }
    catch {
        return false;
    }
}
function startCommand(ws, commandId, cmd, cwd, env, flowControl) {
    if (running.has(commandId))
        return; // duplicate start
    if (flowControl !== undefined && flowControl !== BOUNDED_TRANSFER) {
        safeSend(ws, { type: "error", commandId, code: "unsupported_flow_control", message: "unsupported transfer flow control" });
        return;
    }
    const bounded = flowControl === BOUNDED_TRANSFER;
    const command = cmd.join(" ");
    console.log(`[cmd:${commandId}] ${command}`);
    const child = spawn("/bin/sh", ["-c", command], {
        cwd,
        detached: bounded, // bounded cancellation reaches the transfer shell and its children
        env: env ? { ...process.env, ...env } : process.env,
    });
    const entry = { child, killed: false };
    running.set(commandId, entry);
    let terminal = false;
    const clearKillTimer = () => {
        if (entry.killTimer)
            clearTimeout(entry.killTimer);
        entry.killTimer = undefined;
    };
    const finish = (frame) => {
        if (terminal)
            return;
        terminal = true;
        running.delete(commandId);
        // A terminal error acknowledges cancellation, not process exit. Keep the
        // guarded escalation alive until the child actually terminates.
        if (child.exitCode !== null || child.signalCode !== null)
            clearKillTimer();
        entry.flow?.dispose();
        safeSend(ws, frame);
    };
    const failFlow = (error, code = "transfer_error") => {
        if (terminal)
            return;
        terminateCommand(entry, "SIGINT");
        finish({ type: "error", commandId, code, message: error.message });
    };
    if (bounded) {
        entry.flow = new CommandFlow(child.stdout, child.stderr, child.stdin, (frame) => {
            if (!safeSend(ws, { ...frame, commandId }))
                failFlow(new Error("connector uplink closed"));
        }, failFlow);
        entry.failFlow = failFlow;
        entry.cancelFlow = () => failFlow(new Error("connector transfer cancelled"), "cancelled");
    }
    safeSend(ws, { type: "started", commandId, ...(bounded ? { flowControl: BOUNDED_TRANSFER } : {}) });
    if (entry.flow)
        entry.flow.start();
    else {
        child.stdout?.on("data", (data) => safeSend(ws, { type: "stdout", commandId, data: data.toString("base64") }));
        child.stderr?.on("data", (data) => safeSend(ws, { type: "stderr", commandId, data: data.toString("base64") }));
    }
    // close waits for the output pipes to finish: exit never overtakes file bytes.
    child.on("close", (code) => {
        clearKillTimer();
        finish({ type: "exit", commandId, code: code ?? 1 });
    });
    child.on("error", (err) => finish({ type: "error", commandId, code: "spawn_error", message: err.message }));
}
function writeStdin(commandId, dataBase64) {
    const entry = running.get(commandId);
    if (!entry?.child.stdin)
        return;
    if (entry.flow) {
        entry.flow.writeInput(dataBase64);
        return;
    }
    try {
        entry.child.stdin.write(Buffer.from(dataBase64, "base64"));
    }
    catch { /* closed */ }
}
function closeStdin(commandId) {
    const entry = running.get(commandId);
    if (!entry?.child.stdin)
        return;
    if (entry.flow) {
        entry.flow.closeInput();
        return;
    }
    try {
        entry.child.stdin.end();
    }
    catch { /* closed */ }
}
/** Preserve legacy signals; bounded commands own a process group and paused pipes. */
function terminateCommand(entry, signal) {
    if (entry.killed)
        return;
    entry.killed = true;
    const kill = (sig) => {
        if (entry.child.exitCode !== null || entry.child.signalCode !== null)
            return;
        try {
            if (entry.flow && entry.child.pid)
                process.kill(-entry.child.pid, sig);
            else
                entry.child.kill(sig);
        }
        catch { /* gone */ }
    };
    kill(signal);
    entry.flow?.dispose();
    entry.killTimer = setTimeout(() => {
        entry.killTimer = undefined;
        kill("SIGKILL");
    }, SIGKILL_DELAY);
    entry.killTimer.unref();
}
function cancelCommand(commandId) {
    const entry = running.get(commandId);
    if (!entry)
        return;
    if (entry.cancelFlow)
        entry.cancelFlow();
    else
        terminateCommand(entry, "SIGINT");
}
function reapAllCommands() {
    for (const entry of running.values())
        terminateCommand(entry, "SIGTERM");
    running.clear();
}
// --- WebSocket connection ---
/**
 * When auth is enabled, mint a pending lease and notify the human. Async so
 * the ntfy publish can complete before the result frame is sent. Errors are
 * reported to Horizon as an `error` frame, never left hanging.
 */
async function handleRenew(ws, authority, commandId, spaceId, message, requestedLeaseDurationMs) {
    // Safe log: space, reason, and the exact requested duration (or "default" /
    // "invalid" for a malformed wire value). Never the token/OTP.
    const requestedLabel = requestedLeaseDurationMs === undefined
        ? "default"
        : isValidLeaseDurationMs(requestedLeaseDurationMs)
            ? formatLeaseDuration(requestedLeaseDurationMs)
            : "invalid";
    console.log(`[renew:${commandId}] space=${spaceId} requested=${requestedLabel} reason=${JSON.stringify(message)}`);
    try {
        const r = await authority.renew(spaceId, message, requestedLeaseDurationMs);
        if (r.ok) {
            console.log(`[renew:${commandId}] pending created, lease=${formatLeaseDuration(r.leaseDurationMs)}, notification sent`);
            safeSend(ws, {
                type: "renew_result",
                commandId,
                leaseToken: r.leaseToken,
                pendingExpiresAt: r.pendingExpiresAt,
                leaseDurationMs: r.leaseDurationMs,
            });
        }
        else {
            console.log(`[renew:${commandId}] rejected: ${r.code}`);
            safeSend(ws, { type: "error", commandId, code: r.code, message: r.message });
        }
    }
    catch (e) {
        safeSend(ws, { type: "error", commandId, code: "renew_error", message: e.message });
    }
}
/** Verify hidden token + OTP; promote pending → active on success. */
function handleAuth(ws, authority, commandId, spaceId, leaseToken, otp) {
    const r = authority.verifyAuth(spaceId, leaseToken, otp);
    if (r.ok) {
        const until = r.leaseExpiresAt === null ? "never (until replaced or restart)" : new Date(r.leaseExpiresAt).toISOString();
        console.log(`[auth:${commandId}] space=${spaceId} authorized lease=${formatLeaseDuration(r.leaseDurationMs)} expires=${until}`);
        safeSend(ws, {
            type: "auth_result",
            commandId,
            leaseExpiresAt: r.leaseExpiresAt,
            leaseDurationMs: r.leaseDurationMs,
        });
    }
    else {
        console.log(`[auth:${commandId}] space=${spaceId} failed: ${r.message}`);
        safeSend(ws, { type: "error", commandId, code: r.code, message: r.message });
    }
}
/** Cap on how much of a refused upgrade's body is read and printed. */
const REFUSAL_BODY_BYTES = 2048;
/**
 * Render peer-supplied text (a refusal body or close reason) as one terminal-
 * safe line of at most REFUSAL_BODY_BYTES UTF-8 bytes, with the daemon secret
 * redacted first (a proxy may reflect the request headers): C0/C1 controls (ESC,
 * CR, LF, TAB, DEL, ...) and the U+2028/U+2029 line separators become visible
 * \xNN / \uNNNN escapes, and a cut, here or
 * upstream (`cut`), ends in "…" within the budget, never mid-character.
 */
function escapeChar(c) {
    const code = c.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
}
/** Shortest tail of uncut text that counts as a cut-off copy of the secret. */
const MIN_REDACTED_PREFIX = 8;
/**
 * Replace every copy of `secret` in peer text with "[redacted]", plus a
 * leading part of it that ends the text, as left when a cap cut a reflected
 * Authorization header: any length when our body cap cut it (`cut`), at least
 * MIN_REDACTED_PREFIX characters otherwise (a peer-side cut).
 */
function redactSecret(text, secret, cut) {
    if (!secret)
        return text;
    let out = text.trimEnd().split(secret).join("[redacted]");
    const min = cut ? 1 : MIN_REDACTED_PREFIX;
    for (let n = Math.min(secret.length - 1, out.length); n >= min; n--) {
        if (out.endsWith(secret.slice(0, n))) {
            out = out.slice(0, -n) + "[redacted]";
            break;
        }
    }
    return out;
}
function formatPeerText(text, secret, cut = false) {
    const pieces = Array.from(redactSecret(text, secret, cut).trim(), (c) => /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(c) ? escapeChar(c) : c);
    const line = pieces.join("");
    if (!cut && Buffer.byteLength(line) <= REFUSAL_BODY_BYTES)
        return line;
    const budget = REFUSAL_BODY_BYTES - Buffer.byteLength("…");
    let out = "";
    let bytes = 0;
    for (const piece of pieces) {
        bytes += Buffer.byteLength(piece);
        if (bytes > budget)
            break;
        out += piece;
    }
    return out + "…";
}
function connect(config, cwd, authority) {
    let backoff = 1000;
    const maxBackoff = 30000;
    let ws = null;
    let lastPong = Date.now();
    function tryConnect() {
        const wsUrl = config.url.replace(/^http/, "ws") + "/connector/" + config.key + "/uplink";
        console.log(`Connecting to ${wsUrl}...`);
        // The secret proves ownership of the Connector ID; legacy configs have
        // none and send no header. Never in the URL, never logged.
        const headers = config.secret ? { Authorization: "Bearer " + config.secret } : undefined;
        const socket = ws = new WebSocket(wsUrl, { headers });
        // A refused upgrade (e.g. 503 at a connection limit, 401 for a missing or
        // wrong secret, 409 for a live legacy uplink) carries a plain-text
        // body saying which limit and what to do; print it, then let onclose retry.
        // The body may never finish, so whichever of end/close/error/timeout comes
        // first prints and terminates, once; terminate() fires onclose.
        socket.on("unexpected-response", (_req, res) => {
            const prefix = Buffer.alloc(REFUSAL_BODY_BYTES);
            let size = 0;
            let cut = false;
            let finished = false;
            const finish = () => {
                if (finished)
                    return;
                finished = true;
                clearTimeout(timer);
                // When the cap cut the body, stream: true drops a character split at
                // the cut instead of decoding it to U+FFFD.
                const text = new TextDecoder().decode(prefix.subarray(0, size), { stream: cut });
                const body = formatPeerText(text, config.secret, cut);
                console.log(`Connection refused: HTTP ${res.statusCode}${body ? `: ${body}` : ""}`);
                socket.terminate();
            };
            const timer = setTimeout(finish, 5000);
            res.on("data", (chunk) => {
                const copied = chunk.copy(prefix, size);
                size += copied;
                if (copied < chunk.length)
                    cut = true;
            });
            res.on("end", finish);
            res.on("close", finish);
            res.on("error", finish);
        });
        ws.onopen = () => {
            console.log("Connected. Ready for commands.");
            lastPong = Date.now();
            backoff = 1000;
            safeSend(ws, { type: "ready", capabilities: [BOUNDED_TRANSFER] });
        };
        ws.onmessage = (event) => {
            let frame;
            const raw = typeof event.data === "string" ? event.data : event.data.toString();
            try {
                frame = JSON.parse(raw);
            }
            catch {
                return;
            }
            if (!frame || typeof frame.type !== "string")
                return;
            const active = typeof frame.commandId === "string" ? running.get(frame.commandId) : undefined;
            if (active?.flow && Buffer.byteLength(raw) > TRANSFER_WIRE_BYTES) {
                active.failFlow?.(new Error("oversized transfer frame"));
                return;
            }
            switch (frame.type) {
                case "pong":
                    lastPong = Date.now();
                    return;
                case "ping":
                    lastPong = Date.now();
                    safeSend(ws, { type: "pong" });
                    return;
                case "start": {
                    if (typeof frame.commandId !== "string" || !Array.isArray(frame.cmd))
                        return;
                    // Auth gate: only when enabled. Disabled → unchanged behavior, the
                    // spaceId/leaseToken fields (if any) are simply ignored.
                    if (authority) {
                        const decision = authority.authorizeStart(frame.spaceId, frame.leaseToken);
                        if (!decision.ok) {
                            console.log(`[cmd:${frame.commandId}] denied: ${decision.message}`);
                            safeSend(ws, {
                                type: "error",
                                commandId: frame.commandId,
                                code: "auth_required",
                                message: "connector authorization required; run: connector renew",
                            });
                            return;
                        }
                    }
                    if (frame.flowControl !== undefined && Buffer.byteLength(JSON.stringify(frame)) > TRANSFER_WIRE_BYTES) {
                        safeSend(ws, { type: "error", commandId: frame.commandId, code: "transfer_error", message: "oversized transfer start" });
                        return;
                    }
                    startCommand(ws, frame.commandId, frame.cmd, frame.cwd || cwd, frame.env, frame.flowControl);
                    return;
                }
                case "renew": {
                    if (typeof frame.commandId !== "string")
                        return;
                    if (!authority) {
                        safeSend(ws, {
                            type: "error",
                            commandId: frame.commandId,
                            code: "auth_disabled",
                            message: "connector auth is not enabled on this daemon",
                        });
                        return;
                    }
                    if (typeof frame.spaceId !== "string" || typeof frame.message !== "string")
                        return;
                    // `leaseDurationMs` is optional: undefined → daemon default. The
                    // authority validates the raw value and answers with an explicit
                    // error frame on anything malformed, so Horizon never has to time out.
                    void handleRenew(ws, authority, frame.commandId, frame.spaceId, frame.message, frame.leaseDurationMs);
                    return;
                }
                case "auth": {
                    if (typeof frame.commandId !== "string")
                        return;
                    if (!authority) {
                        safeSend(ws, {
                            type: "error",
                            commandId: frame.commandId,
                            code: "auth_disabled",
                            message: "connector auth is not enabled on this daemon",
                        });
                        return;
                    }
                    if (typeof frame.spaceId !== "string" ||
                        typeof frame.leaseToken !== "string" ||
                        typeof frame.otp !== "string") {
                        return;
                    }
                    handleAuth(ws, authority, frame.commandId, frame.spaceId, frame.leaseToken, frame.otp);
                    return;
                }
                case "output_credit":
                    if (typeof frame.commandId === "string")
                        running.get(frame.commandId)?.flow?.grantOutput(frame.bytes);
                    return;
                case "stdin":
                    if (typeof frame.commandId === "string" && typeof frame.data === "string") {
                        writeStdin(frame.commandId, frame.data);
                    }
                    return;
                case "stdin_close":
                    if (typeof frame.commandId === "string")
                        closeStdin(frame.commandId);
                    return;
                case "cancel":
                    if (typeof frame.commandId === "string")
                        cancelCommand(frame.commandId);
                    return;
            }
        };
        ws.onclose = (event) => {
            // The uplink is gone: the provider has dropped every session, so all
            // in-flight commands are orphaned. Reap them before reconnecting.
            reapAllCommands();
            const reason = event.code === 1009
                ? ": sent a frame over the server's 128 KiB limit; this connector is outdated or non-standard, update it"
                : event.reason ? `: ${formatPeerText(event.reason, config.secret)}` : "";
            console.log(`Disconnected (code ${event.code}${reason}). Reconnecting in ${backoff / 1000}s...`);
            setTimeout(tryConnect, backoff);
            backoff = Math.min(backoff * 2, maxBackoff);
        };
        ws.onerror = () => {
            // onclose will fire after this
        };
    }
    // Keepalive ping every 30s + pong timeout check.
    setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
            if (Date.now() - lastPong > 60_000) {
                console.log("Pong timeout: forcing reconnect.");
                try {
                    ws.close();
                }
                catch { /* already closing */ }
                return;
            }
            safeSend(ws, { type: "ping" });
        }
    }, 30000);
    tryConnect();
}
// --- CLI ---
function main() {
    const args = process.argv.slice(2);
    let slug;
    let url;
    let cwd = process.cwd();
    let authMode;
    let leaseArg = "8h";
    let maxLeaseArg;
    let notifyArg;
    let newId = false;
    // Every value-taking flag must be followed by its value. A flag with
    // nothing after it, or with another recognized value-taking flag in its
    // value position, is a malformed invocation, not an omission, so it fails
    // closed here instead of being silently ignored (e.g. a trailing
    // `--max-lease` must not quietly collapse to "max equals --lease", and
    // `--notify --auth otp` must not swallow `--auth` and start unauthenticated).
    // Boolean flags are never a value either (`--cwd --new-id`).
    const VALUE_FLAGS = ["--url", "--cwd", "--auth", "--lease", "--max-lease", "--notify"];
    const BOOLEAN_FLAGS = ["--new-id"];
    const valueAfter = (i) => {
        const next = args[i + 1];
        if (next === undefined || VALUE_FLAGS.includes(next) || BOOLEAN_FLAGS.includes(next)) {
            console.error(`${args[i]} requires a value`);
            process.exit(1);
        }
        return next;
    };
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--url") {
            url = valueAfter(i++);
        }
        else if (args[i] === "--cwd") {
            cwd = valueAfter(i++);
        }
        else if (args[i] === "--auth") {
            authMode = valueAfter(i++);
        }
        else if (args[i] === "--lease") {
            leaseArg = valueAfter(i++);
        }
        else if (args[i] === "--max-lease") {
            maxLeaseArg = valueAfter(i++);
        }
        else if (args[i] === "--notify") {
            notifyArg = valueAfter(i++);
        }
        else if (args[i] === "--new-id") {
            newId = true;
        }
        else if (!args[i].startsWith("-") && !slug) {
            slug = args[i];
        }
    }
    if (slug && !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
        console.error("Invalid slug. Use lowercase alphanumeric and hyphens only.");
        process.exit(1);
    }
    if (!slug) {
        console.log("Usage: horizon-connector <slug> [--url <server-url>] [--cwd /path] [--new-id]");
        console.log("            [--auth otp --lease 8h [--max-lease <duration|indefinitely>]");
        console.log("             --notify ntfy:<topic-or-url>]");
        console.log("");
        console.log("  slug      Local name for this connector (e.g. 'laptop', 'build-server')");
        console.log(`  --url     Horizon server URL (default: ${DEFAULT_URL}; only needed for`);
        console.log("            self-hosted Horizon or to change a stored URL)");
        console.log("  --cwd     Working directory for command execution (default: current dir)");
        console.log("  --new-id  Generate a new secret and Connector ID (rotation, or upgrading a");
        console.log("            legacy ID). Stop the running connector, start it once with your");
        console.log("            usual command plus --new-id (keep --auth/--lease/--max-lease/");
        console.log("            --notify/--cwd), then re-pair every space: connector set <slug> <new id>.");
        console.log("  --auth    Enable opt-in lease-token auth ('otp'). Off by default.");
        console.log("  --lease   Default lease duration when a request omits one (default 8h; finite).");
        console.log("  --max-lease");
        console.log("            Longest lease an agent may request: a duration or 'indefinitely'.");
        console.log("            Defaults to --lease. Longer requests are rejected, never clamped.");
        console.log("  --notify  OTP carrier when auth is on, e.g. ntfy:<topic-or-url>.");
        console.log("");
        console.log("  Durations: <n>s, <n>m, <n>h, <n>d (e.g. 30m, 2h, 8h, 2d).");
        process.exit(1);
    }
    // Build the opt-in auth layer. Auth is OFF unless --auth is set; when on, a
    // notify carrier is REQUIRED, so we fail closed with a clear message.
    let authority = null;
    if (authMode !== undefined) {
        if (authMode !== "otp") {
            console.error(`Unsupported --auth mode '${authMode}'. Only 'otp' is supported.`);
            process.exit(1);
        }
        // Lease policy: --lease is the finite default for requests that omit a
        // duration; --max-lease is the ceiling (may be 'indefinitely') and defaults
        // to --lease so an unconfigured daemon keeps today's fixed upper bound.
        // Any invalid or inconsistent policy fails startup (fail closed): grammar
        // and safe-integer overflow here, then the authority's constructor checks
        // that both values can produce a valid expiry date from this clock.
        let defaultLeaseMs;
        let maxLeaseMs;
        try {
            const parsedDefault = parseLeaseDuration(leaseArg, { flag: "--lease", allowIndefinite: false });
            // parseLeaseDuration only returns null when indefinite is allowed.
            defaultLeaseMs = parsedDefault;
            maxLeaseMs =
                maxLeaseArg === undefined
                    ? defaultLeaseMs
                    : parseLeaseDuration(maxLeaseArg, { flag: "--max-lease", allowIndefinite: true });
        }
        catch (e) {
            console.error(e.message);
            process.exit(1);
        }
        try {
            const ntfy = parseNotifyConfig(notifyArg);
            authority = new LeaseAuthority({
                connector: slug,
                host: hostname(),
                defaultLeaseMs,
                maxLeaseMs,
                notify: createNtfyNotifier(ntfy),
            });
            console.log(`Auth: ENABLED (otp), lease ${authority.describePolicy()}, notify ${ntfy.url}`);
        }
        catch (e) {
            console.error(`Auth enabled but misconfigured: ${e.message}`);
            process.exit(1);
        }
    }
    let config = loadConfig(slug);
    // Checked before anything is written: a first run and --new-id create a secret.
    const targetUrl = url ?? config?.url ?? DEFAULT_URL;
    if ((!config || newId || config.secret) && isCleartextRemote(targetUrl)) {
        console.error(`Refusing to send the connector secret in cleartext to ${targetUrl}. ` +
            "Use an https:// URL (http:// is only allowed for localhost, 127.0.0.0/8 and ::1).");
        process.exit(1);
    }
    // The secret is written only to the 0600 config file and never printed.
    if (config && newId) {
        // Only the identity changes on disk; --url stays a per-run override as below.
        config = { ...config, ...newIdentity() };
        saveConfig(config);
        if (url)
            config.url = url;
        console.log(`New Connector ID for '${slug}': ${config.key}`);
        console.log(`Re-pair every space that uses '${slug}'; until you do, those spaces route to the old ID.`);
        console.log(`Rotation is: stop the running '${slug}' connector (it keeps connecting with the old ID), start it once ` +
            "with your usual command plus --new-id (keep your --auth/--lease/--max-lease/--notify/--cwd flags), " +
            `then re-pair every space with \`connector set ${slug} <new id>\`.`);
        if (!authority) {
            console.log("OTP auth is off in this run. If you normally use --auth otp, stop this connector and start it " +
                "again with your usual flags (without --new-id) before re-pairing.");
        }
        console.log(`\nRun in each Horizon space that uses it: connector set ${slug} ${config.key}`);
        console.log("");
    }
    else if (config) {
        if (url)
            config.url = url;
        console.log(`Horizon connector '${slug}' using stored Connector ID: ${config.key}`);
        if (!config.secret) {
            console.log(`This Connector ID is a legacy, unauthenticated ID. Before ${LEGACY_ID_CUTOFF}: stop this connector, ` +
                "start it once with your usual command plus --new-id (keep your --auth/--lease/--max-lease/--notify/--cwd flags), " +
                `then re-pair every space with \`connector set ${slug} <new id>\`.`);
        }
    }
    else {
        // First run (--new-id is implied): default to hosted Horizon unless the
        // operator points elsewhere.
        config = { slug, url: url ?? DEFAULT_URL, ...newIdentity() };
        saveConfig(config);
        console.log(`New Horizon connector '${slug}' created.`);
        console.log(`Connector ID: ${config.key}`);
        console.log(`\nRun in your Horizon space: connector set ${slug} ${config.key}`);
        console.log("");
    }
    console.log(`Horizon server: ${config.url}`);
    console.log(`Working directory: ${cwd}`);
    connect(config, cwd, authority);
}
main();
