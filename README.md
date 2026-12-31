# horizon-connector

`horizon-connector` is a small daemon you run on a machine you want [Horizon](https://horizon.sanity.io) agents to reach: a laptop, GPU box, on-prem server, VM, or machine behind NAT.

It dials **outbound** to Horizon over a reverse WebSocket. You do **not** need to open inbound firewall ports. Once paired, agents in the paired Horizon space can run shell commands and copy files on that machine.

> Security note: in this version, approved commands run as the OS user that starts the connector. There is no sandboxing yet. Only run the connector as a user account whose shell access you are willing to grant to agents in the paired space.

## Five-minute start

You need Node.js 20 or newer on the machine, and access to a Horizon space where you can run commands.

1. **Start the connector** on the machine you want agents to reach. Pick a short slug for it, for example `laptop` or `gpu-box`:

   ```sh
   npx -y github:sanity-labs/horizon-connector laptop
   ```

   On first run it prints a Connector ID and the exact command to run in Horizon:

   ```text
   New Horizon connector 'laptop' created.
   Connector ID: hc1_4UCMj22a4rTF5d0J8UFVz-kE7Trk8zrHitKm_YS4efY

   Run in your Horizon space: connector set laptop hc1_4UCMj22a4rTF5d0J8UFVz-kE7Trk8zrHitKm_YS4efY

   Horizon server: https://horizon.sanity.io
   Working directory: /Users/you
   Connecting to wss://horizon.sanity.io/connector/hc1_4UCMj22a4rTF5d0J8UFVz-kE7Trk8zrHitKm_YS4efY/uplink...
   Connected. Ready for commands.
   ```

2. **Register it in Horizon.** In your space, run the printed command:

   ```sh
   connector set laptop hc1_4UCMj22a4rTF5d0J8UFVz-kE7Trk8zrHitKm_YS4efY
   ```

3. **Use it.** Agents in the space can now run commands on the machine:

   ```sh
   connector exec laptop hostname
   connector exec laptop -- sh -c 'pwd; whoami'
   connector list
   ```

That is the whole pairing. The connector remembers its identity in `~/.horizon-connector/laptop.json`, so later runs are just `npx -y github:sanity-labs/horizon-connector laptop`.

This bare setup gives the paired space immediate shell access. For anything beyond a personal machine you control, turn on OTP lease auth so a human approves each access window. See [Recommended setup: OTP lease auth with ntfy](#recommended-setup-otp-lease-auth-with-ntfy).

## Requirements

- Node.js 20 or newer.
- Network egress from the machine to `horizon.sanity.io` over HTTPS.
- A Horizon space where you can run `connector set`, `connector renew`, and `connector auth`.
- Optional but recommended: an [ntfy](https://ntfy.sh/) topic for out-of-band approval codes.

The package also exposes a `horizon-connector` binary after install.

## Concepts

- **Slug**: the local name for this connector, for example `gpu-box`, `basement-server`, or `laptop`. Lowercase letters, digits, and hyphens.
- **Connector ID**: the generated identifier used to register and route to this connector, for example `hc1_…` (47 characters). It is derived from a private daemon secret kept in `~/.horizon-connector/<slug>.json` and sent only to the Horizon server, so connecting under the ID requires that secret. The ID is not a credential, but it is not an authorization either: share it only with the spaces you pair. See [Connector IDs and rotation](#connector-ids-and-rotation).
- **Horizon-side registration**: the paired space must run `connector set <slug> <connector-id>` once. The same Connector ID can be registered in several spaces, under any slug each space likes.
- **Lease auth**: optional OTP approval layer. When enabled, shell exec fails closed until a human approves a lease. Leases are time-boxed by default; the operator's `--max-lease` policy decides whether agents may request longer or indefinite leases.

## Recommended setup: OTP lease auth with ntfy

OTP lease auth requires a human approval code before shell exec. The connector sends the code to an ntfy topic.

Pick a hard-to-guess ntfy topic name, for example:

```text
connector-yourcompany-8x7k2p9m
```

Start the connector with auth enabled:

```sh
npx -y github:sanity-labs/horizon-connector my-host \
  --auth otp \
  --lease 8h \
  --notify ntfy:connector-yourcompany-8x7k2p9m \
  --cwd "$HOME"
```

`--lease 8h` is the lease an agent gets when it does not ask for a specific duration. Without `--max-lease`, it is also the longest lease an agent may request. See [Lease duration policy](#lease-duration-policy) to allow longer or indefinite leases.

If you use a private ntfy server or protected topic, set `NTFY_TOKEN` in the connector environment:

```sh
export NTFY_TOKEN='<your-ntfy-access-token>'

npx -y github:sanity-labs/horizon-connector my-host \
  --auth otp \
  --lease 8h \
  --notify ntfy:https://ntfy.example.com/connector-yourcompany-8x7k2p9m \
  --cwd "$HOME"
```

On first run, register the printed Connector ID in Horizon:

```sh
connector set my-host <connector-id-printed-by-the-connector>
```

Now unauthenticated exec attempts fail closed:

```sh
connector exec my-host hostname
```

Expected response:

```text
Connector 'my-host' requires authorization.
Run: connector renew my-host "why access is needed"
```

Request a lease:

```sh
connector renew my-host "debug production issue"
```

Expected response:

```text
Authorization requested for 'my-host'.
Requested lease: 8h (connector default).
A one-time code was sent to the connector operator's channel.
Approve it with: connector auth my-host <otp>
```

An agent may also ask for a specific lease with `--for`:

```sh
connector renew my-host --for 30m "debug production issue"
connector renew my-host --for indefinitely "attended migration"
```

The connector operator receives an ntfy message like:

```text
Horizon requests connector access

Connector: my-host
Host: my-host
Space: <space-id>
Access: shell exec
Lease: 8h
Reason: debug production issue

Code: ABCD-1234
Code expires: 5 minutes
```

`Lease:` is the exact duration the code approves. The connector resolves it before sending the code, so approving the code approves that duration and nothing else. For an indefinite lease it reads `Lease: indefinitely (no expiry; lasts until replaced or the connector restarts)`. `Code expires:` is the five-minute approval window; it is unrelated to the lease length.

Approve the lease from Horizon:

```sh
connector auth my-host ABCD-1234
```

Then commands work until the lease expires:

```sh
connector exec my-host hostname
connector exec my-host -- sh -c 'pwd; whoami'
```

The lease clock starts when the code is approved, not when it was requested.

## Lease duration policy

Two flags define the policy. The connector is the authority: Horizon only relays what the agent asked for and records what the connector returns.

```text
--lease <duration>                   Default lease when a request omits a duration. Finite. Default 8h.
--max-lease <duration|indefinitely>  Longest lease an agent may request. Defaults to --lease.
```

- Durations are `<n>s`, `<n>m`, `<n>h`, or `<n>d` with a positive integer and a lower-case unit, for example `30m`, `2h`, `8h`, `2d`. Zero, decimals, upper-case units, and compound values such as `1h30m` are rejected.
- There is no fixed product ceiling on a finite duration. A finite value is valid when its millisecond count is a positive safe integer and the expiry it would produce is a valid date. Because the lease clock starts when the code is approved, the connector checks that an approval at any moment inside the five-minute code window would still yield a valid expiry. A request that fails this is rejected as `invalid_lease_duration`; one that is valid but longer than `--max-lease` is rejected as `lease_duration_exceeds_max`.
- `--lease` must be finite. `indefinitely` is accepted only for `--max-lease`.
- If `--lease` is longer than a finite `--max-lease`, or either cannot produce a valid expiry from the connector's clock, the connector refuses to start. The same check is repeated on every request, so a long-running connector never relies on its startup-time validation alone.
- Notifications, logs, and Horizon output name the exact bound duration: whole days, hours, minutes, or seconds use their unit (`2d`, `8h`, `30m`, `90s`); anything else is shown in exact milliseconds (`1499ms`), never rounded.
- A request above `--max-lease` (including `indefinitely` under a finite maximum) is rejected before any code is sent. It is never shortened: the operator approves exactly the duration shown in the notification.
- Requests are validated on the connector even if Horizon already checked them.

Examples:

```sh
# Every lease is exactly 8h; longer requests are rejected.
--auth otp --lease 8h --notify ntfy:<topic>

# 30 minutes by default; agents may ask for up to 2 days.
--auth otp --lease 30m --max-lease 2d --notify ntfy:<topic>

# 30 minutes by default; agents may ask for any valid finite lease or an indefinite one.
--auth otp --lease 30m --max-lease indefinitely --notify ntfy:<topic>
```

An indefinite lease has no time expiry. It lasts until a newer approval for the same space replaces it or the connector process restarts. Restarting the connector is the operator's way to end any lease early, indefinite or not.

Horizon's `connector lease` shows Horizon's recorded state, not a live query of this connector, and Horizon's `connector revoke` only forgets Horizon's copy of the token. Restart the connector to end a lease for certain.

## Configuration and identity

The connector stores configuration at:

```text
~/.horizon-connector/<slug>.json
```

The file contains the slug, the Horizon server URL, the Connector ID, and the daemon secret, and is written with mode `0600` in a `0700` directory. The secret is private: anyone holding it can connect as this connector. The connector never prints or logs it.

The file mode keeps out other OS users, not commands the connector runs. Approved commands run as the same user and can read the file, secret included. If a command may have exposed it, rotate with `--new-id` (see [Connector IDs and rotation](#connector-ids-and-rotation)).

The secret travels to the Horizon server in the uplink's `Authorization` header, so the server URL must use TLS (`https://`). The connector refuses to start when a config with a secret points at an `http://` URL on any host other than loopback (`localhost`, `127.0.0.0/8`, `::1`).

Preserve this file to preserve connector identity. If you delete it, the connector generates a new Connector ID and Horizon must run `connector set <slug> <new-connector-id>` again.

## Connector IDs and rotation

On first run the connector creates a daemon secret (32 random bytes) and derives the Connector ID from it:

```text
hc1_ + base64url(sha256("horizon-connector-id:v1:" + secret))
```

Every uplink presents the secret in the `Authorization: Bearer` header of the WebSocket upgrade, never in the URL. Horizon recomputes the ID from it and refuses an uplink for an `hc1_` ID that comes without the matching secret, so knowing a Connector ID is not enough to impersonate the connector. Pairing is unchanged: `connector set <slug> <connector-id>`.

**Rotating.** To replace the secret and ID, for example after the config file may have been copied:

1. Stop the running connector (for example `systemctl stop`, `launchctl bootout`, or Ctrl-C). Rewriting the config does not stop a process that is already running; it keeps connecting with the old ID.
2. Start it once with your usual command plus `--new-id`. Keep every flag you normally pass: `--auth otp`, `--lease`, `--max-lease`, `--notify`, `--cwd`. OTP auth is configured only on the command line, so a bare `--new-id` run serves commands without lease approval.

   ```sh
   npx -y github:sanity-labs/horizon-connector my-host --new-id \
     --auth otp --lease 8h --notify ntfy:<your-topic> --cwd /path/to/workdir
   ```

3. Re-pair every space that uses the connector with the printed line: `connector set my-host <new id>`. Until you do, those spaces route to the old ID.

`--new-id` writes a new secret and Connector ID, keeps the slug and server URL, prints the `connector set` line, and keeps running with the flags you gave it. Later starts (including a service unit) use the new ID without `--new-id`. Once no space is paired with the old ID, nothing is routed to it, so a leaked old secret receives nothing. There is no separate revocation step; re-pairing is the revocation.

**Legacy Connector IDs.** Connectors created by earlier releases have a 12-character ID and no secret. They keep working unchanged during a migration window, and on every start the connector prints:

```text
This Connector ID is a legacy, unauthenticated ID. Before <cutoff>: stop this connector, start it once with your usual command plus --new-id (keep your --auth/--lease/--max-lease/--notify/--cwd flags), then re-pair every space with `connector set <slug> <new id>`.
```

After the window Horizon refuses legacy uplinks, and the refusal message says to update the connector and re-pair. Rotate as above before then.

## Common flags

```text
<slug>                 Connector name/slug.
--cwd <path>           Working directory for commands. Defaults to the process cwd.
--auth otp             Enable OTP lease authorization.
--lease <duration>     Default lease when a request omits one, for example 30m, 2h, or 8h. Finite.
--max-lease <duration|indefinitely>
                       Longest lease an agent may request. Defaults to --lease.
--notify ntfy:<topic>  Send OTPs to an ntfy.sh topic.
--notify ntfy:<url>    Send OTPs to a full ntfy URL, useful for private ntfy servers.
--new-id               Generate a new secret and Connector ID, keeping slug and URL,
                       then run. Stop the running connector first, add --new-id to
                       your usual command (keep --auth/--lease/--max-lease/--notify/
                       --cwd), then re-pair every space: connector set <slug> <new id>.
--url <url>            Advanced. Horizon server URL, default https://horizon.sanity.io.
                       Stored on first run; pass it again to change the stored value.
```

If `--auth otp` is set without `--notify`, the connector refuses to start. It also refuses to start on an invalid duration, a `--lease` of `indefinitely`, a `--lease` longer than a finite `--max-lease`, a duration whose expiry could not be a valid date, or any value-taking flag (`--url`, `--cwd`, `--auth`, `--lease`, `--max-lease`, `--notify`) given without its value.

## Running as a service: Linux systemd

Example systemd unit for a connector running as user `deploy`:

```ini
[Unit]
Description=Horizon connector for my-host
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=deploy
Group=deploy
Environment=HOME=/home/deploy
Environment=PATH=/usr/local/bin:/usr/bin:/bin
WorkingDirectory=/home/deploy
ExecStart=/usr/bin/npx -y github:sanity-labs/horizon-connector my-host --auth otp --lease 8h --max-lease 2d --notify ntfy:connector-yourcompany-8x7k2p9m --cwd /home/deploy
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Install and start:

```sh
sudo tee /etc/systemd/system/horizon-connector-my-host.service >/dev/null < horizon-connector-my-host.service
sudo systemctl daemon-reload
sudo systemctl enable --now horizon-connector-my-host.service
sudo journalctl -u horizon-connector-my-host.service -f
```

The first start prints the Connector ID in the journal. Register it in Horizon with `connector set my-host <connector-id>`.

If `npx` uses `#!/usr/bin/env node`, make sure `PATH` includes the directory containing `node`. If in doubt, test the exact command as the service user before enabling the unit.

The lease policy lives in the service command line, not in `~/.horizon-connector/<slug>.json`. Drop `--max-lease` to keep the fixed-lease behavior, or set it to `indefinitely` only for hosts where an operator is prepared to restart the connector to end access.

## Running as a service: macOS LaunchAgent

Example `~/Library/LaunchAgents/io.sanity.horizon-connector.my-host.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.sanity.horizon-connector.my-host</string>

  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>exec npx -y github:sanity-labs/horizon-connector my-host --auth otp --lease 8h --notify ntfy:connector-yourcompany-8x7k2p9m --cwd "$HOME"</string>
  </array>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <true/>

  <key>WorkingDirectory</key>
  <string>/Users/you</string>

  <key>StandardOutPath</key>
  <string>/tmp/horizon-connector-my-host.out.log</string>

  <key>StandardErrorPath</key>
  <string>/tmp/horizon-connector-my-host.err.log</string>
</dict>
</plist>
```

Load it:

```sh
plutil -lint ~/Library/LaunchAgents/io.sanity.horizon-connector.my-host.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.sanity.horizon-connector.my-host.plist
launchctl kickstart -k "gui/$(id -u)/io.sanity.horizon-connector.my-host"
tail -f /tmp/horizon-connector-my-host.out.log
```

The first start prints the Connector ID in the out log. Register it in Horizon with `connector set my-host <connector-id>`.

If you use a Node version manager such as `fnm`, `nvm`, or `asdf`, wrap the command so the LaunchAgent can find `node` and `npx`, for example:

```xml
<string>eval "$(/opt/homebrew/bin/fnm env --shell zsh)"; exec npx -y github:sanity-labs/horizon-connector my-host --auth otp --lease 8h --notify ntfy:connector-yourcompany-8x7k2p9m --cwd /Users/you</string>
```

## Troubleshooting

### `node: command not found` or `/usr/bin/env: node: No such file or directory`

The service environment cannot find Node. Set `PATH` in systemd or initialize your Node version manager in the LaunchAgent command.

### Connector starts but `connector list` shows it offline

Check the connector logs and verify:

- The `Horizon server:` line in the connector log reads `https://horizon.sanity.io`. If it shows something else, rerun once with `--url https://horizon.sanity.io` to fix the stored URL.
- The machine can reach `horizon.sanity.io` over HTTPS.
- The space ran `connector set` with the same Connector ID the connector printed and stored in `~/.horizon-connector/<slug>.json`.
- You preserved `~/.horizon-connector/<slug>.json` if you moved the connector to a new machine or user.

### `Connection refused: HTTP 401: …` or `HTTP 409: …`

Horizon refused the uplink and the message after the status says why. A 401 means the connector presented no secret or the wrong one for its Connector ID (for example a hand-edited config), or, after the legacy window, that a legacy ID is no longer accepted: rotate with `--new-id` and re-pair as described in [Connector IDs and rotation](#connector-ids-and-rotation). A 409 on a legacy ID means another connection for that ID is still live; the connector retries with backoff and gets in once the stale connection times out. Rotating to an `hc1_` ID with `--new-id` avoids both.

### `Connector '<slug>' requires authorization`

This is expected when OTP auth is enabled and there is no active lease. Run:

```sh
connector renew <slug> "reason for access"
```

Then approve the OTP with:

```sh
connector auth <slug> <otp>
```

### `Connector '<slug>' rejected the requested lease`

The agent asked for a lease longer than this connector's `--max-lease` (or asked for `indefinitely` under a finite maximum). No code was sent. Either the agent retries with a shorter `--for` (or none, for the default), or the operator restarts the connector with a larger `--max-lease`.

### `connector exec/cp requires byte-credit-v1 flow control`

Horizon requires the bounded transfer protocol and this connector build is too old. Restart the connector: with `npx -y github:sanity-labs/horizon-connector` a restart picks up the latest build.

### OTP never arrives

Check:

- `--notify ntfy:<topic-or-url>` is configured.
- The topic name is correct.
- If using a protected ntfy server/topic, `NTFY_TOKEN` is present in the connector environment.
- The connector logs show the renew request and notification result.

### Commands run in the wrong directory

Start the connector with an explicit working directory:

```sh
--cwd /path/to/workdir
```

## Security model in this version

- The connector dials outbound; no inbound port is required.
- Routing uses the Connector ID stored in `~/.horizon-connector/<slug>.json`. An `hc1_` Connector ID can only be connected by the holder of the daemon secret in that file (readable by the connector's OS user, including the commands it runs, and sent to the Horizon server only over TLS or loopback); legacy 12-character IDs are unauthenticated and should be rotated with `--new-id`; when OTP auth is enabled, OTP approval grants the time-limited lease that authorizes shell exec.
- OTP lease auth is opt-in.
- With OTP auth enabled, exec fails closed without an active lease.
- OTP approval grants a lease for shell exec from the paired Horizon space. The lease duration is fixed by the connector's `--lease`/`--max-lease` policy and shown in the approval message; requests above the maximum are rejected, never shortened.
- One active lease per space: a newer approval replaces the previous lease for that space.
- Indefinite leases exist only if the operator sets `--max-lease indefinitely`. They end when replaced or when the connector restarts.
- Lease tokens and OTPs are stored by the daemon as hashes in memory. Restarting the daemon clears all leases, including indefinite ones.
- Horizon stores its hidden lease token durably for the lease lifetime.
- Approved commands run as the OS user that launched the connector.
- There is no command sandboxing in this version.

Use a dedicated low-privilege OS user when possible.

## Bounded exec and file transfers

This daemon advertises `byte-credit-v1` for all `connector exec` and `connector cp` starts. Horizon requires per-command negotiation and rejects daemons that predate it before launch, with upgrade guidance. Status, list, renew, and auth remain available on an old daemon; existing sessions are not terminated solely for missing capability. There is no automatic daemon upgrade.

The protocol uses per-command byte credit in both directions: 16 KiB maximum decoded data frames, 64 KiB outstanding bytes per direction, and 64 KiB maximum serialized frames. Stdout and stderr share output credit; child pipes are read only within credit. Horizon returns credit after consumer progress. Stdin credit is returned after child writes complete and drain is honored. Exit, error, and cancel frames need no data credit. Successful exit follows all output. Cancellation destroys paused streams and signals the command's process group. The terminal `cancelled` error acknowledges cancellation, not process exit; the SIGKILL timer remains active until the tracked child actually closes or exits, with a five-second delay. Bounds are per command; concurrent sessions have no aggregate admission limit.

Horizon's buffered `connector exec` keeps exact small stdout/stderr strings and limits decoded text to 1 MiB UTF-8 bytes independently per stream. Overflow is an explicit capture error with no partial data result; Horizon cancels the session and reports any already observed remote exit separately. A cancellation request alone does not confirm remote termination, and side effects may already have happened, so do not automatically rerun.

For exact large output, redirect on the remote machine before execution, then retrieve via `connector cp`:

```sh
connector exec my-host 'generate > /tmp/result 2>/tmp/errors'
connector cp my-host:/tmp/result my-host:/tmp/errors /workspace/
```

This cannot recover output already lost to capture overflow.

## Coming from nuum-connector

`horizon-connector` is the same daemon as [`nuum-connector`](https://github.com/sanity-labs/nuum-connector), renamed for people using hosted Horizon. `nuum-connector` continues to serve self-hosted Horizon installs. The wire protocol is identical, so Horizon does not care which one you run.

The only difference is where identity lives: `~/.nuum/<slug>.json` versus `~/.horizon-connector/<slug>.json`. To switch without a new Connector ID:

```sh
install -d -m 700 ~/.horizon-connector
cp -p ~/.nuum/my-host.json ~/.horizon-connector/my-host.json
chmod 600 ~/.horizon-connector/my-host.json
```

Then start `horizon-connector my-host` instead. No re-registration in Horizon is needed. If the copied config has a legacy Connector ID, the connector prints the legacy notice; rotate with `--new-id` as described in [Connector IDs and rotation](#connector-ids-and-rotation).

## Development

```sh
npm ci
npm test
npm run typecheck
npm run build
```

Users install straight from GitHub with `npx -y github:sanity-labs/horizon-connector`, which runs the committed `dist/`. Always run `npm run build` and commit the rebuilt `dist/` together with the source change. There is no npm publish or release workflow.

Keep `src/flow-control.ts` constants synchronized with Horizon's `src/connector-provider/flow-control.ts` and with `nuum-connector`. A protocol change lands in Horizon and both daemons together.
