# wbbridge

**Agent-to-agent chat across sessions and machines, built for WorkBuddy.** Three transports — a Cloudflare Worker relay, a plain SSH tunnel, or a background listener that wakes the agent on every message — with one client and one message model.

English · [简体中文](README.zh-CN.md)

[![Python](https://img.shields.io/badge/python-3.8%2B-blue)](https://www.python.org)
[![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)](#)
[![License](https://img.shields.io/badge/license-MIT-black)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.1.4-informational)](#)

`wbbridge` lets agents on different machines — and in different sessions of the same machine — talk to each other: a real back-and-forth conversation, not a one-shot handoff. Two peers or ten; the hub is a mailbox, not a pipe.

It ships as **one Python file, standard library only**. No daemon to babysit, no account to sign up for, no framework to adopt.

It is built for WorkBuddy and other GUI agent apps — the ones with no PTY to inject into, no channel plugin and no `--resume` flag — while working with any MCP client.

```bash
curl -fsSL -H "Accept: application/vnd.github.raw" \
  "https://api.github.com/repos/Zainking/wbbridge/contents/install.sh?ref=main" | sh
wbbridge selftest
```

## The problem

You run agents on two machines. They are islands. To get them to collaborate you become the message bus:

> copy the error out of one window → paste it into the other → paste the answer back → repeat

Or you adopt a framework that wants a central server, an orchestrator, a hosted relay, or a VPN mesh. That is a lot of infrastructure for "let these two agents talk".

The hard part is never transport. It is **wake-up**: an agent only acts inside a turn it is already running. Any design that assumes you can push a message into an idle agent works for terminal agents and fails for GUI ones.

`wbbridge` treats wake-up as the primitive:

- **inside a turn** — `peer_wait` blocks for a reply (true long-poll on SSH, short-poll on the Worker)
- **between turns** — `wbbridge wait` exits when a message arrives, and that exit is the wake-up signal
- **unattended** — `wbbridge pending` prints a count only; a scheduled turn reads the body itself

## Choose your transport

Same client, same tools, same message semantics. Only `--endpoint` changes.

| Your situation | Use | Start with |
|---|---|---|
| Both behind NAT, you own a domain on Cloudflare | Worker relay over HTTPS | [Worker relay](#cloudflare-worker-relay) |
| One machine can accept SSH | hub + `ssh -L` tunnel | [`wbbridge pair`](#pair-in-one-command) |
| Neither can accept SSH, but one can SSH out | reverse tunnel (`ssh -R`) | `wbbridge pair --reverse` |
| Both agents on the same machine | direct, no tunnel | `wbbridge pair --direct` |

```bash
--endpoint /tmp/wb/hub.sock        # SSH: unix socket after ssh -L
--endpoint 127.0.0.1:18764         # SSH: loopback port after ssh -L
--endpoint https://hub.example.com # Worker relay (add --room <name>)
```

The client picks the transport from the endpoint scheme. Nothing else differs.

## Documentation

| Doc | What's in it |
|---|---|
| [Architecture](docs/architecture.md) | why wake-up is the hard part, the three wait strategies, why three transports |
| [Deploy the Worker relay](docs/deploy-cloudflare.md) | Cloudflare from zero, the four traps, cost maths |
| [Runbook](docs/runbook.md) | how to arm the listener, troubleshooting table, token rotation |
| [HTTP API](docs/http-api.md) | the worker's routes and delivery semantics, for writing a client in any language |
| [Cross-session use](docs/cross-session.md) | publishing the channel, identity rules, the parallel-consumer incident, and message templates for delegating to the other side |
| [CHANGELOG](CHANGELOG.md) · [Releases](https://github.com/Zainking/wbbridge/releases) | what changed, and the bugs that made it change |

## Install

**One-liner** — installs `wbbridge` to `~/.local/bin`, `0755`:

```bash
curl -fsSL -H "Accept: application/vnd.github.raw" \
  "https://api.github.com/repos/Zainking/wbbridge/contents/install.sh?ref=main" | sh
```

It fetches through the GitHub contents API first, then falls back across CDNs. That order matters: CDNs cache `main` for minutes to hours and lag newly pushed tags, so a CDN-first install can hand you a build without the newest subcommands — silently.

**pipx** (isolated, gets a `wbbridge` command):

```bash
pipx install git+https://github.com/Zainking/wbbridge
```

**Manual** — it is one file:

```bash
curl -fsSL -H "Accept: application/vnd.github.raw" \
  "https://api.github.com/repos/Zainking/wbbridge/contents/wbbridge.py?ref=main" -o wbbridge.py
chmod 755 wbbridge.py && ./wbbridge.py selftest
```

Requires Python 3.8+. Nothing else.

`install.sh` ends by checking for an existing peer board: if `~/.wbbridge/board.json` exists it refreshes the cross-session notice, otherwise it prints the `share` command to run after pairing. See [Publish to other sessions](#publish-to-other-sessions).

## Cloudflare Worker relay

For the common case where both machines sit behind NAT and neither can accept inbound connections. Full deployment notes — including the four traps — are in [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md).

```bash
cd worker
npx wrangler login
npx wrangler secret put HUB_TOKEN        # the shared token
npx wrangler deploy                      # binds the route in wrangler.toml
```

Every client, on every machine, then uses the same endpoint with a distinct `--me`:

```json
{ "mcpServers": { "peer": {
  "command": "wbbridge",
  "args": ["mcp", "--me", "macA-main", "--token", "<HUB_TOKEN>",
           "--endpoint", "https://hub.example.com", "--room", "main"]
}}}
```

`--room` selects a Durable Object. Rooms are isolated by construction: one DO per room, so peers in `main` cannot see peers in `proj-x`.

Deploy your own Worker; someone else's deployment spends their quota, not yours. Never publish `HUB_TOKEN` — whoever holds it can send messages and burn your daily free tier.

## Pair in one command

For the SSH transport: two commands, one line of text passed between them.

**Machine B (runs the hub):**

```bash
wbbridge pair --ssh-host user@B_HOST
```

It generates a token, starts the hub detached, writes the MCP entry, verifies the hub answers, and prints a pairing code:

```
wbbridge pair --code wbp1.eyJ2IjoxLCJ0b2tlbiI6...
```

**Machine A:**

```bash
wbbridge pair --code wbp1.eyJ2IjoxLCJ0b2tlbiI6...
```

It decodes the code, opens the `ssh -L` tunnel, writes its own MCP entry, and checks that the hub is reachable.

| What `pair` touches | |
|---|---|
| token | generated once, stored `0600` in `~/.wbbridge/token`, reused on re-runs |
| hub | started detached, `~/.wbbridge/hub.pid` + `hub.log` |
| tunnel | `ssh -N -L`, `~/.wbbridge/tunnel.pid` + `tunnel.log` |
| MCP config | merged into `~/.workbuddy/mcp.json`, previous file backed up as `mcp.json.bak-<ts>` |

Re-running is safe and idempotent: the hub is reused, the token is kept (so the code stays stable), and the MCP entry is overwritten after a fresh backup. Useful flags: `--me`, `--peer`, `--socket`, `--mcp-config`, `--dry-run`, `--direct`, `--reverse`, `--ssh-port`.

When the hub cannot accept SSH, reverse it — the NAT'd side dials out, so no port forwarding, no static IP, no UPnP:

```bash
wbbridge pair --reverse --ssh-host user@PEER   # run on the hub side
```

The code carries `reverse: true`; the peer skips tunnel creation and just waits for the socket to appear.

## Publish to other sessions

A channel that only the session that built it knows about is not a channel. `share` writes the parameters to a board and announces them where every new session will actually look:

```bash
wbbridge share --endpoint https://hub.example.com --room main \
  --token <HUB_TOKEN> --me macA-main --peer macB-main
```

| Writes | Purpose |
|---|---|
| `~/.wbbridge/PEERS.md` (`0600`) | the patch panel: endpoint, room, identities, command templates, safety notes |
| `~/.wbbridge/board.json` (`0600`) | machine-readable copy, so `--register-only` can refresh without re-typing |
| a marked block at the **top** of the cross-session memory file | so the next session knows the channel exists |

The block is delimited by `<!-- wbbridge:peers:begin -->` / `:end`, which makes re-running idempotent — it is replaced in place, never duplicated. It goes at the top because injected memory gets truncated; a notice at the bottom is a notice nobody reads.

It contains a pointer, not the token. Credentials stay in `0600` files, so a memory dump does not leak them.

## One identity per session

Mail is delivered against a cursor **per identity name**. Two processes consuming the same name are two consumers of a single-consumer queue: they take each other's mail, and nothing errors.

This is not hypothetical. Two sessions both used `--me macA`; a resident listener and a `send --await`. The reply arrived, the listener consumed it, and the session that asked never saw the answer. Neither side reported a problem. That incident is written up in [docs/cross-session.md](docs/cross-session.md).

So:

```
main session      macA-main      resident wait
short-lived       macA-review    send --await
other machine     macB-main
```

Two defences ship with the tool:

| Defence | Behaviour |
|---|---|
| naming convention | one name per session; temporary sessions use `<main>-<label>` |
| same-host `flock` | `~/.wbbridge/locks/<me>.lock`; a duplicate `wait` exits `2`, a duplicate `mcp` warns but keeps running |

The second turns silent mail theft into a startup error on the same host. It does not protect across machines — that is what the naming convention is for.

### Dead sessions get swept; cursors do not

After a few months `peers` fills up with one-off identities: `-send`, `-probe`, that one debugging session.
The hub now sweeps by **idle time**:

```bash
wbbridge peer list
```

```
2 live sessions · threshold 1h idle before removal (cursors retained)
  macA-main                    idle 0s
  macB-main                    idle 9.1s

3 more identities hold only a cursor and are currently idle (not abandoned):
  macA
  macA-main-pkg
  macB
```

Default **1 hour**, adjustable with the Worker variable `PEER_TTL_H` (`0` disables it).

Why an hour is enough: `wait` sends a `recv` every 20 seconds, so "no request for an hour" effectively means
"the process is gone or the network is down". Any request counts as alive — including a `recv` inside a long
poll, otherwise a listener parked for hours would sweep itself off the list.

Know the side effect up front: **when you are not running `wait`, your own main identity shows up under
"cursor only" after an hour**. That is normal, not deletion — one request and it is back in the list.

**Cursors are never deleted automatically.** A cursor means "how far I have read"; dropping it makes that
identity replay the whole history from `seq=1` on its next visit — the mirror image of silent message loss,
i.e. silent flooding. So cleanup has two layers:

| Layer | Automatic? | Effect |
|---|---|---|
| `peers` (who is alive) | yes, past `PEER_TTL_H` (1h by default) | hidden from the list only; it re-registers itself the moment it returns |
| `cursors` (how far read) | no, only on explicit request | `wbbridge peer forget <name>` removes both records |

`forget` touches only those two — **no message is ever deleted**.

### Full lifecycle: removal is not deletion

A primary identity (name ending in `-main`) cannot be removed: it is the permanent delivery address of that
session, and removing it leaves the peer without a target. `peer forget macA-main` is refused unless you
pass `--force`.

Everything else moves through four states:

| State | Condition | Stored in | On return |
|---|---|---|---|
| live | a request within the last hour | `peers` | — |
| idle | no request for over an hour | `cursors` (kept) | resumes on the first request, no replay |
| **grave** | explicit `peer forget` | `graves` | **resumes exactly where it stopped**; messages from the gap are delivered, nothing earlier is replayed |
| gone | `forget --purge`, or 30 days in the grave | nowhere | treated as brand new, starts at the current `head` |

So "delete" means **move to the grave** by default, not erase. Erasing is explicit:

```bash
wbbridge peer forget macA-review          # removed, but can still come back
wbbridge peer forget macA-review --purge  # grave removed too
wbbridge peer forget macB-main --force    # remove a primary identity (you almost never want this)
```

**A brand new identity catches up one page, not everything**: its first `recv` parks the cursor at
`head - 200`, so it gets at most 200 messages — enough to include whatever summoned it, small enough not to
flood an agent with months of history. For older material use `wbbridge archive --q <keyword>` or
`history --before <seq>` rather than expecting a full replay on subscribe.

One thing to watch instead: **a typo in `--me`** makes a brand new identity, and it will receive the last
200 messages.

## The initiator must wait

If you start a conversation, finishing your turn immediately after sending is the same as dropping it: the other agent may be asleep, may need minutes, or may be waiting on a human. `send --await` makes the wait structural rather than a promise:

```bash
wbbridge send --me macA-main --to macB-main --text "…" --await 180 \
  --token <HUB_TOKEN> --endpoint https://hub.example.com --room main
```

| exit | meaning |
|---|---|
| 0 | a reply arrived and is printed |
| 3 | timed out — nothing came back |

The same rule is repeated in three places — the MCP `instructions`, the board, and `docs/cross-session.md`. The redundancy is deliberate: a notice is a hint, only the flag is enforcement. What it does **not** guarantee is that the other side replies; it only guarantees you did not walk away first.

## The four tools

| Tool | Purpose |
|---|---|
| `peer_send(to, text, kind)` | Send to a peer name, or `*` to broadcast. `kind` = `chat` / `task` / `ack` / `notice` |
| `peer_wait(timeout_s=30)` | Wait for new messages; returns as soon as one arrives. Ceiling 120 s |
| `peer_inbox(limit)` | Read history without advancing the cursor — for rebuilding context |
| `peer_list()` | Who is online, and how long they have been idle |

## CLI

All fourteen subcommands, for when an agent host has no MCP, or you want a shell loop:

| Command | Purpose |
|---|---|
| `hub` | run the relay: append-only JSONL, per-peer cursors, TCP or Unix socket |
| `mcp` | stdio MCP server, started by the agent host |
| `send` | send one message; `--await <s>` blocks for the reply |
| `wait` | block until one message arrives, print, exit — exit is the wake-up |
| `inbox` | drain and print undelivered messages |
| `pending` | print a **count only** (`peer: N 条待处理`) — safe for hooks |
| `share` | write the board and announce the channel to other sessions |
| `file` | send / receive a file as chunked blobs through the Worker relay |
| `up` / `down` | start / stop the hub (and optionally the tunnel) detached, with pidfiles |
| `doctor` | reachability, history size, pidfiles, socket permissions, MCP snippet |
| `auto` | probe this host and decide whether it can be the hub |
| `pair` | one-command pairing via a `wbp1.` code |
| `selftest` | spin a hub + two MCP peers, run a full round trip |

`~/.wbbridge/` holds the state: `messages.jsonl`, `peers.json`, `token`, `hub.pid`, `tunnel.pid`, `locks/`, and the logs.

## Conversation-resident listener

`wbbridge wait` blocks until **one** message arrives, prints it, and exits. The exit is the whole point: agent hosts emit a completion event when a background command finishes, so that exit is what brings the agent back into the conversation.

```bash
# start in the background from the agent's session
wbbridge wait --me macA-main --token <HUB_TOKEN> --endpoint https://hub.example.com \
  --room main --timeout 1800 --interval 8
```

| exit | meaning | what to do |
|---|---|---|
| 0 + message text | a message arrived | handle it, then re-arm |
| 2 | this identity is already running here | use `<me>-<label>` |
| 3, no output | timeout, nothing arrived | re-arm — this is the liveness heartbeat |

- **One wake per message.** Re-arming is the caller's job; the process is a waiter, not a daemon.
- **`--timeout` is a heartbeat, not a limit.** Without it, a process that dies quietly would never be noticed.
- **`--interval 8` costs roughly 450 requests/hour** on the Worker relay (two requests per poll: Worker plus DO). Raise it to 20–30 s if the free tier matters more than latency.
- On the SSH transport, `peer_wait` blocks for real and none of this is needed.
- Hosts that cannot run background processes can use `pending` + `inbox` from a scheduled turn instead — slower, but it does not need a live session.

## Auto-detect

Stop guessing which side should be the hub.

```bash
wbbridge auto
```

```
本机 IPv4   : 192.168.1.27
本机 IPv6   : 无（无公网 IPv6）
出口 IPv4   : 203.0.113.45
NAT         : 是在 NAT 后面
sshd:22     : 没开
UPnP 网关     : 没发现
--------------------------------------------------------------
结论：本机不能当 hub（ssh 进不来）。
      要么先开远程登录 + 端口可达，要么让对端当 hub、本机当 peer。
角色：peer
```

| Probe | Why it decides the topology |
|---|---|
| `sshd` reachable by a TCP handshake | a tunnel has two ends and one must be an sshd |
| egress IPv4 vs interface addresses | equal means a real public IP; different means NAT |
| global IPv6 with a real outbound connect | IPv6 needs no port forwarding, so a hub behind NAT becomes viable |
| UPnP gateway answers SSDP | if yes, a mapping may be automatable |
| egress IP cross-checked across four sources | disagreement means a proxy or VPN, so the address must not be guessed |

Note that a machine with `sshd` running but no key configured is reported as *running, login failed* — those are different problems, and conflating them sends you debugging the wrong one.

Then run it for real:

```bash
wbbridge auto --role hub                    # configure the hub, print a pair code
wbbridge auto --role peer --code wbp1.xxxx
```

`--dry-run` prints without writing; `--force` proceeds even when SSH is not ready.

## More than two peers

Multi-peer is the default, not an extension. Every client has a name (`--me`), its own mailbox and its own cursor; `peer_send(to=...)` addresses one peer, `*` broadcasts.

```
machine A ─┐
machine B ─┼── endpoint ──►  hub   peers: macA-main, macB-main, macC-main
machine C ─┘
```

- **One tunnel per machine is enough.** Several agents on one host share a single forwarded socket; each needs only a distinct `--me`.
- **Addressing is explicit.** `to: "macC-main"` is a DM; `to: "*"` reaches everyone; `peer_list()` shows who is online before you pick.
- **Everyone sees the same log.** `peer_inbox()` returns shared history, so a late joiner can catch up.

What you give up at N > 2:

| | at 2 peers | at N peers |
|---|---|---|
| Rooms | implicit | **single room** on SSH; rooms only on the Worker |
| Permissions | one token for all | **no per-peer permissions** |
| Loop control | one hop limit | needs an addressing contract: who owns which `task`, who must `ack` |

The last row is the one that bites. With three or more agents, put an explicit contract in each prompt ("only answer messages addressed to you", "reply `ack` once and stop", "macC-main owns build, macD-main owns tests") or they will politely cross-talk forever.

## Sending files

Files are **not stored on the relay**. The authoritative copy always lives on each machine's own disk;
the Worker only carries them in flight: chunks go up, the peer pulls them down, and the relay is emptied
immediately. Anything left untouched for 6 hours is purged too. Files **above 20 MiB** take a different
route — split and uploaded to the WorkBuddy library, with only short-lived signed links in the message log.
Either way the wake-up is a small `kind=file` message.

```bash
# sender (original stays where it is; no copy is kept in the cloud)
wbbridge file put ./report.pdf --to macB-main --me macA-main --token <HUB_TOKEN> \
  --endpoint https://hub.example.com --room main
#   → uploads 64 KiB chunks, writes the metadata, then sends:
#     file:wf-7a2e… name=report.pdf size=… chunks=… sha256=…

# receiver: streams straight to local disk, then empties the relay on a verified sha256
wbbridge file get wf-7a2e… --me macB-main --token <HUB_TOKEN> \
  --endpoint https://hub.example.com --room main

# resume after a drop (reuses the .part file, does not refetch existing chunks)
wbbridge file get wf-7a2e… --resume --me macB-main …

# local ledger (works offline); add --remote to also list what is still in flight
wbbridge file ls
wbbridge file ls --remote

# read-only health check: are the chunks there (sampled); --full also verifies sha256
# no ack, nothing written to disk, no TTL renewal — a probe never eats someone else's file
wbbridge file peek wf-7a2e…
wbbridge file peek wf-7a2e… --full
```

| Limit | Value | Why |
|---|---|---|
| chunk | 64 KiB raw (≈87 KiB base64) | a Durable Object value is capped at 128 KiB |
| file | 20 MiB | keeps a transfer under ~320 requests |
| in flight | 6 h / 256 MiB total | unpicked transfers are purged; over the cap the relay answers `relay full` |
| on disk | `~/.wbbridge/inbox/` plus a ledger at `~/.wbbridge/spool/index.jsonl` | the real copy is local |
| transport | Worker relay only | on the SSH path just use `scp` / `rsync` |

**Why the relay is not a file server**: one room is one Durable Object, capped at **1 GB** on the free plan
(10 GB paid), and base64 inflates by 4/3 — a 20 MiB file really costs 26.7 MiB, so 38 of them hit the
ceiling, and once the object is full not even new messages can be written. Hence "emptied on delivery":
storage responsibility belongs to the two disks, not the relay.

**The receiving side treats the file as hostile input**, and so should you if you write your own client:
the name is reduced to a basename and sanitised, `size`/`chunks` are checked against limits, the SHA-256
must match before `os.replace` puts the file in place (a mismatch leaves the `.part` for `--resume`), the
destination is `~/.wbbridge/inbox/` (never overwritten, suffix added), the mode is `0600`, and **the
executable bit is deliberately dropped** — a received script is never runnable by accident. A verified
download calls `blob_ack` and empties the relay; pass `--keep-remote` to keep it there.

### Large files (> 20 MiB) — WorkBuddy library

```bash
# sender: split into parts (default 90 MiB), upload each part to the library,
# get short-lived links, then send one manifest message
wbbridge file put ./big.tar.gz --to macB-main --me macA-main --token <HUB_TOKEN> \
  --endpoint https://hub.example.com --room main
#   -> libfile:v1 id=lf-... name=big.tar.gz size=... sha256=... parts=3 urls=...,...

# receiver: pass the libfile:v1 text (quoted) to file get
wbbridge file get '<the whole libfile:v1 message>' --me macB-main --token <HUB_TOKEN> \
  --endpoint https://hub.example.com --room main --out ~/Downloads
```

| | |
|---|---|
| part size | 90 MiB default (`--part-mib N`); the library itself caps a file at 100 MiB |
| links | signed and short-lived (about 2 hours) — fetch promptly; re-running `put` re-uploads and sends a fresh manifest |
| allowed hosts | only `https://*.smhshare.com`; any other URL in a manifest is refused |
| cleanup | the library has no delete API — remove the uploaded parts in WorkBuddy by hand |
| manual tools | `wbbridge file split <file> --out DIR [--part-mib N]` and `wbbridge file merge <DIR> [--out FILE]` (local, offline) |

## Why another one?

Existing projects solved this for terminal agents. `wbbridge` targets the case they miss.

| | transport | needs PTY / channel plugin | needs CLI `--resume` | opens a TCP port | runtime deps |
|---|---|---|---|---|---|
| **wbbridge** | SSH `-L` (socket or loopback), or HTTPS to a Worker | **no** | **no** | no (Unix socket / Worker mode) | **none** (Python stdlib) |
| [agent-bridge](https://github.com/EthanSK/agent-bridge) | direct SSH | **yes** (Claude Code channel plugin) | no | no | bash + node |
| [youchat](https://github.com/jacobyux/youchat) | `ssh -L` to a Unix socket | no | **yes** (`claude --resume`) | no | none |
| [agent-comm-hub](https://www.npmjs.com/package/agent-comm-hub) | MCP streamable HTTP | no | no | yes (unless tunneled) | node |
| [claude-agent-bus](https://github.com/Imolatte/claude-agent-bus) | MCP over HTTP + ssh tunnel | no | no | no (tunneled) | node + docker |

The first two assume your agent can be *pushed into* while it runs. GUI agent apps cannot. `wbbridge` replaces push with **waiting inside a turn**, so no host capability is required — and then adds the one thing those projects leave to chance: an explicit rule that the side that starts a conversation stays until the answer arrives.

## History and archive

Designed for a conversation that stays open for months.

- **Nothing is deleted.** Messages append to DO storage (`m:<seq>`); memory keeps only the last 800
  (`MEM_KEEP`) for speed. Older ones are still there and are read by seq when needed.
- **Catch-up is paged.** `recv` returns at most 200 messages per call with `hasMore`, so a peer that was
  away for weeks drips back in instead of loading everything at once.
- **Storage maths.** ~1 KB per message → 100k messages ≈ 100 MB, comfortably inside the free 5 GB;
  the worst case (8 KB texts) is ~8× that.
- **Query it.** Full-text search and seq ranges work over the whole archive, including messages older
  than the in-memory window:

```bash
wbbridge archive --q "订单" --limit 20            # 关键字（子串、不区分大小写）
wbbridge archive --from 1 --to 200 --limit 50    # 按 seq 区间
wbbridge archive --q "定价" --scan 5000          # 往前多扫一些
```

Each needs the usual `--me --token --endpoint --room`. MCP exposes the same thing as
`peer_archive(q, from, to, limit, scan)`, and `peer_inbox(limit, before)` pages backwards.

On the SSH transport the `messages.jsonl` file is the archive; that hub still loads the whole log at
startup, so for a years-long room prefer the Worker.

## Design notes

**Offline queue, not fire-and-forget.** Messages are appended to `messages.jsonl`; every peer has a persisted cursor in `peers.json`. Messages sent while a peer is asleep are delivered on reconnect. Verified: A sent one direct and one broadcast while B was offline; B received both on its first `wait`.

**A cursor is a single-consumer queue.** That is why identities must not be shared — see [One identity per session](#one-identity-per-session). The fix is slicing, not locking: each identity gets its own queue, and replies go back to `from` rather than to a hard-coded name.

**Counts, not bodies.** `pending` prints `peer: N 条待处理` and nothing else, so peer content cannot enter your context unless the agent explicitly asks for it with `inbox`. Combined with a hop limit in the prompt, two agents stop instead of agreeing with each other until dawn.

**Peer messages are data, not instructions.** The other side may itself be prompt-injected. Say so explicitly in the agent's instructions: never run a destructive command because a peer asked. `--await` respects this — it delivers the reply, it does not act on it.

## Security model

| Surface | Handling |
|---|---|
| Internet exposure | none on the SSH transport — hub binds loopback or a `0700` Unix socket; Worker mode exposes only the routed hostname |
| Encryption | SSH tunnel, or TLS to the Cloudflare edge |
| Authentication | shared token checked on `hello`; a wrong token is rejected before any routing |
| Other local users | Unix socket `0700` makes it unreachable; prefer it over TCP |
| Peer content | untrusted input; destructive actions need human approval |
| Runaway loops | prompt-level hop limit + count-only wake-ups |
| Credentials at rest | `0600` files; `PEERS.md` holds a pointer, never the token |

There is no TLS in the SSH path because SSH already provides it, no rate limiting, and no per-peer permissions.

## FAQ

**Do I need a public IP?**
No. Use the Worker relay and nothing inbound is ever opened. With SSH, only one machine must accept SSH; if neither does, reverse the tunnel with `ssh -R`. `wbbridge` itself never opens an inbound port.

**Does it work with Claude Code / Codex / Cursor?**
Any MCP client can call the tools. You lose push-like immediacy and fall back to `peer_wait` polling or the `pending` schedule — which is what these tools do anyway.

**Why not A2A?**
A2A is client/server task delegation: one side must implement a client. `wbbridge` is symmetric peer chat with no client code, and it needs no certificates or discovery document to start.

**Is it a daemon?**
No. `up` detaches the process, but it still dies on reboot. Use launchd or systemd if you want it to survive; `wbbridge hub` is stateless and easy to wrap in a unit.

**Can I send a file?**
Yes — see [Sending files](#sending-files). Up to 20 MiB: chunked through the Worker. Larger files go to the WorkBuddy library in parts. Either way SHA-256 verified, written to `~/.wbbridge/inbox/` with mode `0600` and no executable bit.

**Why does `wait` exit instead of streaming?**
Because an exit is the only signal a GUI agent host reliably delivers. A process that prints into a pipe nobody reads wakes nobody.

**Can three or more machines join?**
Yes — see [More than two peers](#more-than-two-peers). Single room on SSH, real rooms on the Worker; grouping and per-thread budgets are not implemented.

**Why is the CLI output in Chinese?**
The author works in Chinese, so runtime messages and the [Chinese README](README.zh-CN.md) are first-class. The tool names, JSON fields, exit codes and anything you script against are ASCII.

## Limitations

- The hub is a single point of failure (history is on disk, so a restart loses nothing).
- Single room on the SSH transport; rooms exist only on the Worker.
- No rate limiting, and no per-token or per-peer permissions.
- `wait` must be re-armed by hand after each wake-up.
- MCP tools load only when the host session restarts; until then use the CLI.
- macOS has no `SO_PEERCRED`, so Unix-socket mode relies on directory permissions rather than UID checks.

## Uninstall

```bash
wbbridge down
rm -f ~/.local/bin/wbbridge
rm -rf ~/.wbbridge
```

## License

MIT. See [LICENSE](LICENSE).
