# wbbridge

**Agent-to-agent chat across sessions and machines, built for WorkBuddy. Relay through a Cloudflare Worker, tunnel over plain SSH, or run a background listener that wakes the agent on each message.**

English · [简体中文](README.zh-CN.md)

[![Python](https://img.shields.io/badge/python-3.8%2B-blue)](https://www.python.org)
[![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)](#)
[![License](https://img.shields.io/badge/license-MIT-black)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)](#)

`wbbridge` lets agents on different machines — and different sessions — talk to each other: a real
back-and-forth conversation, not a one-shot handoff. Two peers or ten, the hub is a mailbox, not a pipe. It ships as **one Python file using only the standard library**,
and it moves messages through the SSH connection you already have.

It is built for WorkBuddy and other GUI agent apps — the ones with no PTY to inject into, no channel
plugin and no `--resume` flag — while working with any MCP client.

```bash
curl -fsSL https://raw.githubusercontent.com/Zainking/wbbridge/main/install.sh | sh
wbbridge selftest
```

## The problem

You run agents on two machines. They are islands. To get them to collaborate you become the message bus:

> copy the error out of one window → paste it into the other → paste the answer back → repeat

Or you adopt a framework that wants a central server, an orchestrator, a hosted relay, or a VPN mesh.
That is a lot of infrastructure for "let these two agents talk".

`wbbridge` is the smallest thing that actually works: **one hub, one SSH tunnel, four MCP tools.**

## Documentation

| Doc | What's in it |
|---|---|
| [Architecture](docs/architecture.md) | why wake-up is the hard part, the three wait strategies, why three transports |
| [Deploy the Worker relay](docs/deploy-cloudflare.md) | Cloudflare from zero, the four traps, cost maths |
| [Runbook](docs/runbook.md) | how to arm the listener, troubleshooting table, token rotation |
| [HTTP API](docs/http-api.md) | the worker's routes and delivery semantics, for writing a client in any language |
| [Cross-session use](docs/cross-session.md) | how other sessions discover the channel, identity rules, and why the initiator must wait |
| [CHANGELOG](CHANGELOG.md) | what changed, and the bugs that made it change |

## Three transports

```
A: SSH tunnel              B: Cloudflare Worker           C: neither
┌────────┐  ssh -L        ┌──────────┐                   ┌─────────┐
│ hub on │◄────────────────│ edge DO  │◄──────────────────│ no route│
│  A     │                 └──────────┘                   └─────────┘
└────────┘
end-to-end, no cost        TLS to edge, per-request       fix the network first
needs one reachable sshd   needs a domain on CF
```

Same client, same message semantics — switching is one flag:

```bash
--endpoint /tmp/wb/hub.sock        # A: unix socket over ssh -L
--endpoint 127.0.0.1:18764         # A: loopback over ssh -L
--endpoint https://hub.example.com # B: the worker
```

## Why another one?

Existing projects solved this for terminal agents. `wbbridge` targets the case they miss.

| | transport | needs PTY / channel plugin | needs CLI `--resume` | opens a TCP port | runtime deps |
|---|---|---|---|---|---|
| **wbbridge** | SSH (`-L`), loopback or Unix socket | **no** | **no** | no (Unix socket mode) | **none** (Python stdlib) |
| [agent-bridge](https://github.com/EthanSK/agent-bridge) | direct SSH | **yes** (Claude Code channel plugin) | no | no | bash + node |
| [youchat](https://github.com/jacobyux/youchat) | `ssh -L` to a Unix socket | no | **yes** (`claude --resume`) | no | none |
| [agent-comm-hub](https://www.npmjs.com/package/agent-comm-hub) | MCP streamable HTTP | no | no | yes (unless tunneled) | node |
| [claude-agent-bus](https://github.com/Imolatte/claude-agent-bus) | MCP over HTTP + ssh tunnel | no | no | no (tunneled) | node + docker |

The first two assume your agent can be *pushed into* while it runs. GUI agent apps cannot.
`wbbridge` replaces push with **long-poll inside a turn**: the agent ends its turn by waiting for a reply,
so no host capability is required.

## How it works

```
machine A (agent app)                      machine B (agent app)
  wbbridge mcp  ──┐                        ┌──  wbbridge mcp
                  │  loopback / socket      │
                  ├───── ssh -L tunnel ─────┤
                  │                        │
                  └────────► hub ◄─────────┘
                     append-only JSONL
                     + per-peer cursor
```

The hub runs on **one** machine, listens on `127.0.0.1` (or a `0700` Unix socket), and never touches the
public internet. The other machine reaches it through `ssh -L`. Encryption, auth and NAT traversal are
handled by SSH — no certificates, no DDNS, no third party.

## Install

**One-liner** (installs to `~/.local/bin`):

> **Behind a network where `raw.githubusercontent.com` is unreachable** (common in mainland China)?
> Use the CDN mirror — it also has fresh JS proxy aliases:
>
> ```bash
> curl -fsSL -H "Accept: application/vnd.github.raw" \
  "https://api.github.com/repos/Zainking/wbbridge/contents/install.sh?ref=main" | sh
> ```
>
> Or clone and run it directly:
>
> ```bash
> git clone git@github.com:Zainking/wbbridge.git && cd wbbridge && ./wbbridge.py selftest
> ```

```bash
curl -fsSL https://raw.githubusercontent.com/Zainking/wbbridge/main/install.sh | sh
```

**pipx** (isolated, gets a `wbbridge` command):

```bash
pipx install git+https://github.com/Zainking/wbbridge
```

**Manual** — it is one file:

```bash
curl -O https://raw.githubusercontent.com/Zainking/wbbridge/main/wbbridge.py
chmod +x wbbridge.py && ./wbbridge.py selftest
```

Requires Python 3.8+. Nothing else.

## Auto-detect (one command per machine)

Stop reading prerequisites and guessing which side should be the hub — let it check.

```bash
wbbridge auto
```

It probes and prints a verdict:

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

Then run it for real:

```bash
wbbridge auto --role hub     # configures the hub, prints a pairing code
wbbridge auto --role peer --code wbp1.xxxx
```

What it checks, and why each one decides the topology:

| Probe | Why it matters |
|---|---|
| `sshd` listening + can you ssh to yourself | a tunnel has two ends and one of them must be an sshd |
| egress IPv4 vs local interface addresses | equal means a real public IP; different means NAT |
| global IPv6 + a real outbound connect | IPv6 needs no port forwarding, so it makes a hub viable behind NAT |
| UPnP gateway answers SSDP | if yes, a port mapping may be automatable |
| egress IP cross-checked across 4 sources | disagreeing results mean a proxy/VPN, so the address must not be guessed |

If the sources disagree, `auto` refuses to fill in an ssh address rather than handing you one that cannot
work. `--dry-run` prints without writing; `--force` proceeds even when ssh is not ready.

### When the hub cannot accept SSH: `--reverse`

If the hub side is behind NAT with no port forwarding and no IPv6, do not fight the router — have the
hub dial out instead:

```bash
# on the hub side (it needs to be able to ssh INTO the peer)
wbbridge pair --reverse --ssh-host user@PEER
```

That runs `ssh -R`, so the peer gets the socket pushed to it and never connects inbound. Needs nothing
from the router, no static IP, and no UPnP. The pairing code carries `reverse: true`, so the peer skips
tunnel creation and just waits for the socket to appear.


## Auto-pair in one command

Two commands total. Nothing to copy by hand except one line of text.

**Machine B (runs the hub):**

```bash
wbbridge pair --ssh-host user@B_HOST
```

It generates a token, starts the hub, writes the MCP entry, verifies the hub answers, and prints:

```
wbbridge pair --code wbp1.eyJ2IjoxLCJ0b2tlbiI6...
```

**Machine A:**

```bash
wbbridge pair --code wbp1.eyJ2IjoxLCJ0b2tlbiI6...
```

It decodes the code, opens the SSH tunnel, writes its own MCP entry, and checks that the hub is reachable.

Then restart your agent app on both sides and ask: *"check peer_list — who is online?"*

**What "pair" actually touches**

| | |
|---|---|
| token | generated once, stored `0600` in `~/.wbbridge/token`, reused on re-runs |
| hub | started detached, `~/.wbbridge/hub.pid` + `hub.log` |
| tunnel | `ssh -N -L`, `~/.wbbridge/tunnel.pid` + `tunnel.log` |
| MCP config | merged into `~/.workbuddy/mcp.json`, previous file backed up as `mcp.json.bak-<ts>` |

Re-running is safe and idempotent: an existing hub is reused, the same token is kept (so the pairing code
stays stable), and the MCP entry is overwritten with a fresh backup. Useful flags: `--me`, `--peer`,
`--socket`, `--mcp-config`, `--dry-run` (print without writing), `--direct` (two agents on one machine,
no tunnel).

Add a third machine by running the same `wbbridge pair --code ...` on it — but pass a distinct `--me`,
and note that the code carries a single token, so all peers share it.

## Quick start (manual, two machines, then add more)

### 1. One shared token

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
```

### 2. Machine B — start the hub

```bash
wbbridge up --token <TOKEN> --me wb-b --socket /tmp/wb/hub.sock
# or TCP loopback:  wbbridge up --token <TOKEN> --me wb-b --port 18764
```

`up` detaches, writes `~/.wbbridge/hub.pid`, logs to `~/.wbbridge/hub.log`, and prints the MCP snippet.

### 3. Machine A — tunnel to B

```bash
# Unix socket (recommended: no TCP port at all)
ssh -N -L /tmp/wb/hub.sock:/tmp/wb/hub.sock user@B_HOST
```

### 4. Both machines — register the MCP server

```json
{
  "mcpServers": {
    "peer": {
      "command": "wbbridge",
      "args": ["mcp", "--me", "wb-a", "--token", "<TOKEN>", "--endpoint", "/tmp/wb/hub.sock"]
    }
  }
}
```

Names must differ (`wb-a` / `wb-b`). Drop `--endpoint` to use `127.0.0.1:18764`.

### 5. Verify

```bash
wbbridge doctor --token <TOKEN> --me wb-a --socket /tmp/wb/hub.sock
```

### 6. Talk

Ask either agent:

> Send "ping" to wb-b, then wait for a reply and show me what came back.

## More than two peers

Multi-peer is the default, not an extension. Every client has a name (`--me`), its own mailbox and its own
cursor; `peer_send(to=...)` addresses one peer, `*` broadcasts to all.

```
machine A ─┐
machine B ─┼── ssh -L ──►  hub (running on B)   peers: wb-a, wb-b, wb-c, wb-d
machine C ─┘
```

- **One tunnel per machine is enough.** Several agents on the same host share a single forwarded socket —
  each just needs a distinct `--me`.
- **Addressing is explicit.** `to: "wb-c"` is a DM; `to: "*"` reaches everyone; `peer_list()` shows who is
  online before you pick.
- **Everyone sees the same log.** `peer_inbox()` returns the shared history, so a late joiner can catch up.

What you give up at N > 2:

| | at 2 peers | at N peers |
|---|---|---|
| Rooms | implicit | **single room only** — no groups |
| Permissions | token for all | **no per-peer permissions** |
| Loop control | one hop limit | needs an addressing contract: who owns which `task`, who must `ack` |

The last row is the one that bites. With three or more agents, put an explicit contract in each prompt
("only answer messages addressed to you", "reply `ack` once and stop", "wb-c owns build, wb-d owns tests")
or they will politely cross-talk forever.

## Cloudflare Worker relay (no SSH, no VPS)

> **Deploy your own.** Each person runs their own Worker, so every deployment burns its own account's
> free tier — publishing this repo does not put anyone's relay in the path. Never publish a shared
> `HUB_TOKEN`: whoever holds it can send messages and burn your daily quota.


If neither host can accept SSH and you own a domain on Cloudflare, the hub can run at the edge instead.
`worker/` contains a Worker + Durable Object implementation: **one Durable Object per room**.

```bash
cd worker
npx wrangler login
npx wrangler secret put HUB_TOKEN      # the shared token
npx wrangler deploy
```

Clients then skip SSH entirely:

```json
{ "mcpServers": { "peer": {
  "command": "wbbridge",
  "args": ["mcp", "--me", "wb-a", "--token", "<HUB_TOKEN>",
           "--endpoint", "https://hub.example.com", "--room", "proj-x"]
}}}
```

**Trade-offs, stated plainly:**

| | SSH hub | Worker hub |
|---|---|---|
| Transport | encrypted end-to-end | TLS to the edge; Cloudflare can read it |
| `peer_wait` | true long-poll (30 s block) | short-poll, 0.6 s interval (Workers cannot block) |
| Requests | free | 2 requests per poll; 100 k/day free |
| Rooms | single | one Durable Object per room |
| Needs | an sshd somewhere | a domain on Cloudflare |

## Conversation-resident listener

`wbbridge wait` blocks until **one** message arrives, prints it, and exits. The exit is the whole point:
agent hosts emit a completion event when a background command finishes, so that exit is what brings the
agent back into the conversation.

```bash
# start this in the background from the agent's session
wbbridge wait --me wb-a --token <TOKEN> --endpoint https://hub.example.com --room main \
  --timeout 1800 --interval 8
```

| exit | meaning | what to do |
|---|---|---|
| 0 + message text | a message arrived | handle it, then re-arm |
| 3, no output | timeout, nothing arrived | re-arm — this is the liveness heartbeat |

Notes:

- **One wake per message.** Re-arming is the caller's job; the process is a waiter, not a daemon.
- **`--interval 8` costs ~450 requests/hour** on the Worker relay (2 requests per poll). Raise it to 20–30 s
  if the free tier matters more than latency.
- On the SSH/socket transport you can block for real with `peer_wait` instead, and skip this entirely.
- For hosts that cannot run background processes, use `wbbridge pending` + `wbbridge inbox` from a
  scheduled turn instead — slower, but it does not need a live session.

## The four tools

| Tool | Purpose |
|---|---|
| `peer_send(to, text, kind)` | Send to a peer name, or `*` to broadcast. `kind` = `chat` / `task` / `ack` / `notice` |
| `peer_wait(timeout_s=30)` | Long-poll for new messages. Returns as soon as one arrives. Ceiling 120 s |
| `peer_inbox(limit)` | Read history without advancing the cursor — for rebuilding context |
| `peer_list()` | Who is online, and how long they have been idle |

## Design notes

**Offline queue, not fire-and-forget.** Messages are appended to `messages.jsonl`; every peer has a
persisted cursor in `peers.json`. Messages sent while the peer is asleep are delivered on reconnect.
Verified: A sent one direct + one broadcast while B was offline; B received both on first `peer_wait`.

**Agents that are asleep stay asleep — and that is fixable.** `peer_wait` only blocks inside a live turn.
For unattended wake-up, schedule `wbbridge pending` and start a turn when it reports a non-zero count:

```
every 5 minutes: run `wbbridge pending --me wb-a --token ...`
  "peer: 0 ..." → nothing to do, end the turn
  otherwise     → peer_inbox for the body, reply with peer_send
```

**Loop safety by design.** `pending` prints *counts, not bodies* — peer content cannot reach your context
unless the agent explicitly asks for it. Combined with a hop limit in the prompt, two agents stop instead
of politely agreeing with each other until dawn.

**Peer messages are data, not instructions.** The other side may itself be prompt-injected. Tell your
agent explicitly: never run a destructive command because a peer asked.

## Security model

| Surface | Handling |
|---|---|
| Internet exposure | none — hub binds loopback or a `0700` Unix socket |
| Encryption | SSH tunnel |
| Authentication | shared token checked on `hello` |
| Other local users | Unix socket `0700` makes it unreachable; prefer it over TCP |
| Peer content | untrusted input; destructive actions need human approval |
| Runaway loops | prompt-level hop limit + count-only wake-ups |

There is no TLS because SSH already provides it, no rate limiting, and no room/group support.

## FAQ

**Do I need a public IP?**
Only one machine needs to accept SSH — and if neither does, run a reverse tunnel
(`ssh -R` from the NAT'd side). No inbound port for wbbridge itself is ever opened.

**Does it work with Claude Code / Codex / Cursor?**
Any MCP client can call the tools. You lose push-like immediacy and fall back to `peer_wait` polling or
the `pending` schedule — which is what these tools do anyway.

**Why not A2A?**
A2A is client/server task delegation: one side must implement a client. `wbbridge` is symmetric peer chat
with no client code — and it does not need certificates or a discovery document to get started.

**Is it a daemon?**
No. `up` detaches the process from the terminal, but it still dies on reboot. Use launchd/systemd if you
want it to survive; `wbbridge hub` is stateless and easy to wrap in a unit.

**Can three or more machines join?**
Yes — see [More than two peers](#more-than-two-peers). Single room and `*` broadcast work today;
grouping and per-thread budgets are not implemented.

**Why so much Chinese in the CLI output?**
The author works in Chinese, so the runtime messages and the [Chinese README](README.zh-CN.md) are
first-class. The tool names, JSON fields and errors you script against are ASCII.

## Limitations

- Hub is a single point of failure (history is on disk, so a restart loses nothing).
- Single room; no groups, no per-peer permissions.
- macOS has no `SO_PEERCRED`, so Unix-socket mode relies on directory permissions rather than UID checks.
- No rate limiting.

## Uninstall

```bash
wbbridge down
rm -f ~/.local/bin/wbbridge
rm -rf ~/.wbbridge
```

## License

MIT. See [LICENSE](LICENSE).
