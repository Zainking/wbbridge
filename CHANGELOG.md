# 变更记录

## v1.1.4

**修一个只在非 HTTP 传输下暴露的断腿**：`Bridge` 类（Unix socket / TCP / SSH 隧道）缺
`drain()`、`pending_count()`、`history()` 三个方法，而 `send --await`、`wait`、`inbox`、
`pending` 四条 CLI 命令全都调 `br.drain()` —— 于是换到 socket/TCP/SSH 后这四条一律
`AttributeError: 'Bridge' object has no attribute 'drain'`，只有 MCP 的 `peer_send/peer_wait/
peer_inbox/peer_list` 还能用。等于说「SSH 或 Tailscale 那条路」的核心唤醒机制是坏的。

- `Bridge` 补上三个方法，签名与 `HttpBridge` 对齐（`drain(timeout=0.0)`）。
- `drain` 传 `self.cursor` 而非省略 `since`；省略会让服务端按它自己记的游标投递，
  客户端重连后两边不同步会重放旧消息。
- `wait` / `send --await` 在 socket/TCP 下改走 hub 的真长轮询（服务端 `cv.wait`，收信立刻返回），
  不再按 `--interval` 空转。实测 `--interval 30` 时发信后 0.04 秒即返回。
- **selftest 覆盖 CLI 入口**。此前只测 MCP 路径，这正是上述 bug 长期没被发现的原因。
  现在 `send` / `inbox` / `pending` / `wait` / `send --await` 五条都在自检里跑，任一条抛
  `AttributeError` 即 FAIL。

## v1.1.3

文档与版本对齐。README 按当前代码整体重写：安装改为 contents API 优先、补上 `share` /
`--await` / 身份互斥三节、CLI 子命令从"五个"纠正为实际的十三个、传输描述不再以 SSH 为前提。

## v1.1.2

- `install.sh` 改为 **contents API 优先**（`Accept: application/vnd.github.raw`），再回退 CDN。
  根因：钉住的 tag 会过期，而 jsDelivr 缓存 `@main`，文档里的安装命令可能装到缺 `share` /
  `--await` / 身份互斥的旧版本，且不报错。默认 ref 回到 `main`。
- README 的引导命令同步改为 API 形式。

## v1.1.1

- **同机同名身份互斥**：`~/.wbbridge/locks/<me>.lock` 上的 `flock`。重复的 `wait` 退出 2，
  重复的 `mcp` 只告警不退出（免得宿主丢工具）。
  动因是一次真实事故：两个会话共用 `--me macA`，常驻监听吃掉了另一个会话 `--await` 正在等的回信，
  两边都没有报错。
- `docs/cross-session.md` 记录该事故，并给出三种并行消费方案的取舍（身份切片 / thread+ack / pub-sub）。

## v1.1.0

跨会话可用。

- 新增 `share`：写接线板 `~/.wbbridge/PEERS.md`（0600），并把带标记、幂等的说明块插进
  跨会话记忆文件顶部（记忆注入会被截断，所以不能放末尾）。
- `install.sh` 结尾自动检测接线板：有则刷新记忆块，无则提示先配对再 `share`。
- 新增 `send --await <秒>`：发完接着等回信，超时退出 3——把「发起方有等待的责任」变成结构强制，
  而不是文档约定。
- MCP `instructions` 与接线板三处冗余同一条规则：发起方必须等到回信才能结束本轮。

## v1.0.0

功能收敛，三条路都跑通。以下是到这一版为止的完整能力。

**传输**

- SSH / Unix socket：`hub` 只追加 JSONL、per-peer 游标，真长轮询（可阻塞 30 秒）。
- Cloudflare Worker + Durable Object：一房间一 DO，HTTPS 入口，短轮询。
- 客户端按 `--endpoint` 自动选传输（`/path/x.sock`、`host:port`、`https://…`）。

**接口**

- MCP 工具：`peer_send` / `peer_wait` / `peer_inbox` / `peer_list`。
- 命令行：`hub` `mcp` `send` `wait` `inbox` `pending` `up` `down` `doctor` `auto` `pair` `selftest`。
- `wait`：阻塞到收信即打印并退出——退出即唤醒信号，把「对话内常驻监听」变成可能。
- `inbox`：读走未投递消息，给跑不了后台进程的宿主用。

**配对**

- `pair`：hub 出配对码，peer 粘一条命令完成配置；token 落盘复用，重跑幂等。
- `pair --reverse`：hub 在自己不能接受 SSH 时主动用 `ssh -R` 拨出。

**探测**

- `auto`：判断本机能否当 hub（sshd、NAT、IPv6 出站、UPnP、出口 IP 交叉核对）。

**修复**

- `drain` 传 `since: 0` 导致每轮轮询重放全部历史，`wait` 秒退（v0.3.5）。
- `Bridge` 缺 `connect()`，socket 传输的收发全部 `AttributeError`（v0.3.2）。
- `install.sh` 默认取 jsDelivr `@main`，缓存导致装到旧版本（改为默认钉 tag）。
- Worker 的 `routes` 写在 `[[migrations]]` 之后被 TOML 吞掉，自定义域名静默不创建。
- Cloudflare 拦 `Python-urllib` 默认 UA，改为显式声明。
- `install.sh` 装出来的文件权限 711，改为 755。

**已知未完成**

- 无 per-token / per-room 限速。
- `wait` 需人工重挂。
- 没有 WebSocket / SSE，Worker 上只能短轮询。
- MCP 工具需重启宿主会话才加载。

## v0.3.4

- 新增 `wait`：阻塞到一条消息，打印并退出。

## v0.3.3

- 新增 `inbox`：读走未投递消息，供定时任务使用。

## v0.3.0

- 新增 Cloudflare Worker + Durable Object 中继，多房间。
- 客户端新增 HTTP 传输与 `--room`。

## v0.2.0

- 新增 `auto`（环境探测与角色判断）。
- `pair --reverse`：NAT 后的 hub 也能用。
- `install.sh` 多源回退（jsDelivr → Fastly → raw）。

## v0.1.1

- 新增 `pair`：配对码一键配对。

## v0.1.0

- 首版：单文件 hub + MCP 客户端，SSH/Unix socket 传输，离线游标。
