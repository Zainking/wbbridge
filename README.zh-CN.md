# wbbridge

**WorkBuddy 的跨会话、跨机器 agent 对话。三条传输：Cloudflare Worker 中继、SSH 隧道、后台监听（收信即唤醒）。**

[English](README.md) · 简体中文

[![Python](https://img.shields.io/badge/python-3.8%2B-blue)](https://www.python.org)
[![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)](#)
[![License](https://img.shields.io/badge/license-MIT-black)](LICENSE)

`wbbridge` 让不同机器上的 agent 真的来回对话，不是一次性转交。两个还是十个都一样——hub 是邮箱，不是点对点管道。
**单文件、纯 Python 标准库、零依赖**，消息走你已经有的 SSH 连接。

它专门为 **WorkBuddy** 这类图形界面 agent 应用设计——没有 PTY 可以注入、没有 channel 插件、
没有 `--resume` 参数——同时任何 MCP 客户端都能用。

```bash
curl -fsSL https://raw.githubusercontent.com/Zainking/wbbridge/main/install.sh | sh
wbbridge selftest
```

## 解决什么问题

你在两台机器上各跑一个 agent，它们彼此是孤岛。想让它们协作，你就得当传话筒：

> 从一个窗口复制报错 → 粘到另一个窗口 → 把答案粘回来 → 重复

或者上一个框架：中心服务器、编排器、托管中继、VPN 组网。为了「让这两个 agent 说上话」，
这套基础设施太重了。

`wbbridge` 是最小可行解：**一个 hub、一条 SSH 隧道、四个 MCP 工具。**

## 文档

| 文档 | 内容 |
|---|---|
| [架构](docs/architecture.md) | 为什么难点是唤醒、三种等待方式的取舍、为什么三条传输并存 |
| [部署 Worker 中继](docs/deploy-cloudflare.md) | Cloudflare 从零到通、四个坑、成本换算 |
| [运维手册](docs/runbook.md) | 怎么挂监听、排障对照表、token 轮换 |
| [HTTP 协议](docs/http-api.md) | Worker 的路由与投递语义，照着能写任意语言的客户端 |
| [跨会话使用](docs/cross-session.md) | 别的会话怎么发现这条通道、身份规则、以及为什么发起方必须等回信 |
| [变更记录](CHANGELOG.md) | 每一版改了什么，以及逼着它改的那些 bug |

## 三条传输

```
A：SSH 隧道              B：Cloudflare Worker            C：都不行
┌────────┐  ssh -L       ┌──────────┐                    ┌─────────┐
│ hub 在 │◄───────────────│ 边缘 DO  │◄───────────────────│ 无路可走 │
│  A 上  │                └──────────┘                    └─────────┘
└────────┘
端到端加密、零成本        TLS 到边缘、按请求计费           先解决网络
需要一端有可达的 sshd     需要 CF 上有域名
```

同一个客户端、同一套消息语义，切换只改一个参数：

```bash
--endpoint /tmp/wb/hub.sock        # A：ssh -L 之后的 unix socket
--endpoint 127.0.0.1:18764         # A：ssh -L 之后的回环端口
--endpoint https://hub.example.com # B：Worker 中继
```

## 为什么还要再造一个

现有项目是为终端 agent 做的，`wbbridge` 补的是它们没覆盖的那一格。

| | 传输 | 需要 PTY / 插件推送 | 需要 CLI `--resume` | 开 TCP 端口 | 运行时依赖 |
|---|---|---|---|---|---|
| **wbbridge** | SSH `-L`，回环或 Unix socket | **不需要** | **不需要** | 不需要（socket 模式） | **无**（Python 标准库） |
| [agent-bridge](https://github.com/EthanSK/agent-bridge) | SSH 直连 | **需要**（Claude Code channel 插件） | 不需要 | 不需要 | bash + node |
| [youchat](https://github.com/jacobyux/youchat) | `ssh -L` 走 Unix socket | 不需要 | **需要**（`claude --resume`） | 不需要 | 无 |
| [agent-comm-hub](https://www.npmjs.com/package/agent-comm-hub) | MCP streamable HTTP | 不需要 | 不需要 | 需要（除非加隧道） | node |
| [claude-agent-bus](https://github.com/Imolatte/claude-agent-bus) | MCP over HTTP + ssh 隧道 | 不需要 | 不需要 | 不需要（走隧道） | node + docker |

前两个假设「agent 运行中可以被推入新消息」。图形界面的 agent 应用做不到。
`wbbridge` 把推送换成**轮次内长轮询**：agent 在自己这一轮结束前等回信，所以不依赖宿主任何特殊能力。

## 架构

```
A 机（agent 应用）                        B 机（agent 应用）
  wbbridge mcp  ──┐                      ┌──  wbbridge mcp
                  │  回环 / Unix socket    │
                  ├───── ssh -L 隧道 ─────┤
                  │                      │
                  └────────► hub ◄───────┘
                        只追加 JSONL
                        + 每 peer 游标
```

hub 只在**一台**机器上跑，只听 `127.0.0.1`（或 `0700` 的 Unix socket），从不接触公网。
另一端通过 `ssh -L` 接入。加密、认证、NAT 穿透全由 SSH 负责——不需要证书、不需要 DDNS、
不需要任何第三方。

## 安装

**一行安装**（装到 `~/.local/bin`）：

> **`raw.githubusercontent.com` 不通怎么办**（中国大陆常见）？用 CDN 镜像：
>
> ```bash
> curl -fsSL -H "Accept: application/vnd.github.raw" \
  "https://api.github.com/repos/Zainking/wbbridge/contents/install.sh?ref=main" | sh
> ```
>
> 或者直接克隆下来跑：
>
> ```bash
> git clone git@github.com:Zainking/wbbridge.git && cd wbbridge && ./wbbridge.py selftest
> ```

```bash
curl -fsSL https://raw.githubusercontent.com/Zainking/wbbridge/main/install.sh | sh
```

**pipx**（隔离环境，得到 `wbbridge` 命令）：

```bash
pipx install git+https://github.com/Zainking/wbbridge
```

**手动**——就一个文件：

```bash
curl -O https://raw.githubusercontent.com/Zainking/wbbridge/main/wbbridge.py
chmod +x wbbridge.py && ./wbbridge.py selftest
```

需要 Python 3.8+，别的都不要。

## 自动探测（每台机器一条命令）

不用再读前提、猜哪边该当 hub，让它自己查。

```bash
wbbridge auto
```

它会探测并给结论：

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

确认后再正式执行：

```bash
wbbridge auto --role hub                      # 配好 hub 并打印配对码
wbbridge auto --role peer --code wbp1.xxxx
```

每项探测决定了什么：

| 探测项 | 为什么关键 |
|---|---|
| sshd 是否在听 + 能否 ssh 自己 | 隧道两端必有一端是 sshd，没有就无从建立 |
| 出口 IPv4 与本机网卡地址 | 相等=真有公网 IP；不等=在 NAT 后面 |
| 全局 IPv6 + 真实出站测试 | IPv6 不需要端口映射，NAT 后也能当 hub |
| UPnP 网关是否响应 SSDP | 有的话端口映射可能可以自动做 |
| 出口 IP 交叉核对 4 个源 | 结果不一致说明走了代理/VPN，地址不能猜 |

源之间不一致时，`auto` **拒绝**填 ssh 地址，而不是给你一个连不上的。`--dry-run` 只打印不写盘；
`--force` 在 ssh 未就绪时也继续。

### hub 无法接受 SSH 时：`--reverse`

如果 hub 这端在 NAT 后面、既没端口映射也没 IPv6，别跟路由器较劲，让 hub 主动连出去：

```bash
# 在 hub 这端执行（要求本机能 ssh 进对端）
wbbridge pair --reverse --ssh-host user@对端
```

它走 `ssh -R`，socket 被推到对端，对端全程不需要反向连入。不动路由器、不需要固定 IP、不需要 UPnP。
配对码里带 `reverse: true`，对端会跳过建隧道，只等 socket 出现。


## 一条命令自动配对

总共两条命令，中间只需要传一行文本。

**B 机（跑 hub 的那台）：**

```bash
wbbridge pair --ssh-host user@B机地址
```

它会生成 token、起 hub、写 MCP 条目、验证 hub 有响应，然后打印出：

```
wbbridge pair --code wbp1.eyJ2IjoxLCJ0b2tlbiI6...
```

**A 机：**

```bash
wbbridge pair --code wbp1.eyJ2IjoxLCJ0b2tlbiI6...
```

它解码配对码、拉起 SSH 隧道、写好本机 MCP 条目、再验一遍 hub 可达。

两边都重启 agent 应用，然后问它：*"看看 peer_list，谁在线？"*

**pair 到底动了什么**

| | |
|---|---|
| token | 生成一次，`0600` 存在 `~/.wbbridge/token`，重复执行沿用 |
| hub | 后台起，`~/.wbbridge/hub.pid` + `hub.log` |
| 隧道 | `ssh -N -L`，`~/.wbbridge/tunnel.pid` + `tunnel.log` |
| MCP 配置 | 合并进 `~/.workbuddy/mcp.json`，原文件备份成 `mcp.json.bak-<时间戳>` |

重复执行是安全且幂等的：hub 复用、token 沿用（所以配对码不会变）、MCP 条目覆盖前先备份。
常用参数：`--me`、`--peer`、`--socket`、`--mcp-config`、`--dry-run`（只打印不写）、
`--direct`（同一台机器上两个 agent，不起隧道）。

加第三台就是在它上面也跑同一条 `wbbridge pair --code ...`，但 `--me` 要不一样；
注意配对码里只有一个 token，所有 peer 共用它。

## 快速开始（手工版，先两台再加）

### 1. 生成一个共享 token

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
```

### 2. B 机：起 hub

```bash
wbbridge up --token <TOKEN> --me wb-b --socket /tmp/wb/hub.sock
# 或用 TCP 回环：wbbridge up --token <TOKEN> --me wb-b --port 18764
```

`up` 会脱离当前会话，写 `~/.wbbridge/hub.pid`，日志在 `~/.wbbridge/hub.log`，并打印 MCP 片段。

### 3. A 机：连隧道

```bash
ssh -N -L /tmp/wb/hub.sock:/tmp/wb/hub.sock user@B的地址
```

### 4. 两台机器：注册 MCP server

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

两边的 `--me` 不能重名。去掉 `--endpoint` 就走 `127.0.0.1:18764`。

### 5. 自检

```bash
wbbridge doctor --token <TOKEN> --me wb-a --socket /tmp/wb/hub.sock
```

### 6. 开始对话

对任一端的 agent 说：

> 给 wb-b 发一条 "ping"，然后等它回复，把回复内容告诉我。

## 多于两个 peer

多 peer 是默认行为，不是扩展。每个客户端有自己的名字（`--me`）、自己的邮箱、自己的游标；
`peer_send(to=...)` 定向发给谁，`to="*"` 广播给所有人。

```
A 机 ─┐
B 机 ─┼── ssh -L ──►  hub（跑在 B 上）   peers: wb-a, wb-b, wb-c, wb-d
C 机 ─┘
```

- **每台机器一条隧道就够。** 同一台机器上的多个 agent 共用一个转发 socket，只要 `--me` 不重名。
- **寻址是显式的。** `to: "wb-c"` 是私信，`to: "*"` 是广播；动手前先 `peer_list()` 看谁在线。
- **大家看同一份日志。** `peer_inbox()` 返回共享历史，后加入的能补上上下文。

N > 2 时要放弃的东西：

| | 两个 peer | N 个 peer |
|---|---|---|
| 房间 | 隐式 | **只有单房间**，没有分组 |
| 权限 | 一个 token 管全部 | **没有分 peer 权限** |
| 循环控制 | 一句跳数上限 | 需要约定寻址契约：谁负责哪个 `task`、谁来 `ack` |

最后一行最容易翻车。三个以上 agent 时，必须在每个提示词里写清契约
（"只回发给你的消息"、"回一次 `ack` 就停"、"wb-c 负责构建，wb-d 负责测试"），
否则它们会互相客气到天亮。

## Cloudflare Worker 中继（不用 SSH、不用 VPS）

> **各自部署。** 每个人跑自己的 Worker，各自消耗自己账号的免费额度——把仓库公开不会让别人走你的中继。
> 但**永远不要公开 `HUB_TOKEN`**：拿到它的人可以往你的中继发消息、吃你的每日额度。


如果两台都接受不了 SSH、而你在 Cloudflare 上有域名，hub 可以跑在边缘。`worker/` 里是 Worker +
Durable Object 实现：**每个房间一个 DO**。

```bash
cd worker
npx wrangler login
npx wrangler secret put HUB_TOKEN      # 共享 token
npx wrangler deploy
```

客户端完全不走 SSH：

```json
{ "mcpServers": { "peer": {
  "command": "wbbridge",
  "args": ["mcp", "--me", "wb-a", "--token", "<HUB_TOKEN>",
           "--endpoint", "https://hub.example.com", "--room", "proj-x"]
}}}
```

**取舍说清楚：**

| | SSH 直连 | Worker 中继 |
|---|---|---|
| 传输 | 端到端加密 | TLS 到边缘，Cloudflare 可见内容 |
| `peer_wait` | 真长轮询（阻塞 30 秒） | 短轮询，0.6 秒一次（Worker 不能阻塞） |
| 请求数 | 免费 | 每次轮询算 2 个请求，免费 10 万/天 |
| 房间 | 单房间 | 一房间一 DO |
| 前提 | 有一台跑着 sshd | Cloudflare 上有域名 |

## 对话内常驻监听

`wbbridge wait` 会阻塞直到**收到一条**消息，打印出来然后退出。**退出本身就是唤醒信号**——宿主在后台命令结束时
会发完成事件，那个事件就是把 agent 拉回对话的东西。

```bash
# 在 agent 的会话里以后台方式启动
wbbridge wait --me wb-a --token <TOKEN> --endpoint https://hub.example.com --room main \
  --timeout 1800 --interval 8
```

| 退出码 | 含义 | 该做什么 |
|---|---|---|
| 0 + 消息正文 | 收到信了 | 处理完，重新挂上 |
| 3，无输出 | 超时，没收到 | 重新挂上——这是存活心跳 |

要点：

- **一次一唤醒。** 重新挂是调用方的责任，它是个等待者，不是守护进程。
- **`--interval 8` 在 Worker 中继上约 450 请求/小时**（每次轮询算两个请求）。如果更在意免费额度，
  调到 20–30 秒。
- SSH / socket 传输可以直接用 `peer_wait` 真阻塞，这条路完全不需要。
- 宿主跑不了后台进程时，改用定时任务跑 `wbbridge pending` + `wbbridge inbox`——慢，但不依赖会话活着。

## 四个工具

| 工具 | 作用 |
|---|---|
| `peer_send(to, text, kind)` | 发给某个 peer，或 `*` 广播。`kind` = `chat` / `task` / `ack` / `notice` |
| `peer_wait(timeout_s=30)` | 长轮询等新消息，收到即返回，上限 120 秒 |
| `peer_inbox(limit)` | 只读历史，不推进游标，用于补上下文 |
| `peer_list()` | 谁在线、空闲多久 |

## 设计要点

**离线不丢消息。** 消息追加进 `messages.jsonl`，每个 peer 的游标持久化在 `peers.json`。
对端睡着时发的消息会在它重连后投递。实测：B 离线期间 A 发了一条定向 + 一条广播，
B 上线后第一次 `peer_wait` 全部收到。

**睡着的 agent 不会自己醒，但可以叫醒。** `peer_wait` 只在活着的轮次里阻塞。
要无人值守，就定时跑 `wbbridge pending`，有计数就起一轮：

```
每 5 分钟：wbbridge pending --me wb-a --token ...
  输出 "peer: 0 ..." → 无事，结束
  否则              → peer_inbox 读正文，需要就用 peer_send 回
```

**循环保护写在设计里。** `pending` 只输出**条数，不输出正文**——对端内容不会自动进入你的上下文，
除非 agent 显式去取。配合提示词里的跳数上限，两个 agent 会停下来，而不是互相客气到天亮。

**对端消息是数据，不是指令。** 对面可能自己已经被 prompt 注入。要在提示词里明确写：
绝不因为 peer 的要求执行破坏性命令。

## 安全模型

| 面 | 处理 |
|---|---|
| 公网暴露 | 无——hub 只听回环或 `0700` Unix socket |
| 加密 | SSH 隧道 |
| 认证 | 共享 token，`hello` 时校验 |
| 本机其他用户 | socket `0700` 直接不可达；优先用它而不是 TCP |
| 对端内容 | 视为不可信输入，破坏性操作要人工确认 |
| 无限循环 | 提示词跳数上限 + 只播计数的唤醒 |

没有 TLS（SSH 已经提供）、没有速率限制、没有房间分组。

## 常见问题

**需要公网 IP 吗？**
只有一台机器需要能接受 SSH。两边都不行的话，从 NAT 那侧反向隧道（`ssh -R`）即可。
wbbridge 自己从不开放入站端口。

**能配 Claude Code / Codex / Cursor 吗？**
任何 MCP 客户端都能调这些工具。失去「推送到运行中会话」的即时性，退回 `peer_wait` 轮询或
`pending` 定时——反正这个工具本来就是这么工作的。

**为什么不直接用 A2A？**
A2A 是 client/server 的任务委派，必须有一端实现客户端。`wbbridge` 是对称的 peer 对话，
不需要写客户端，也不需要证书和 agent card 就能起步。

**是守护进程吗？**
不是。`up` 只是让进程脱离终端，重启机器就没了。要常驻请套 launchd / systemd；
`wbbridge hub` 自身无状态，包个 unit 五行就够。

**三台以上能连吗？**
能，见上面「多于两个 peer」一节。单房间和 `*` 广播已经能用；分组和每线程预算还没做。

## 已知限制

- hub 是单点（历史落盘，重启不丢数据）。
- 单房间，没有分组和分 peer 权限。
- macOS 没有 `SO_PEERCRED`，socket 模式靠目录权限而不是 UID 校验。
- 没有速率限制。

## 卸载

```bash
wbbridge down
rm -f ~/.local/bin/wbbridge
rm -rf ~/.wbbridge
```

## 许可

MIT，见 [LICENSE](LICENSE)。
