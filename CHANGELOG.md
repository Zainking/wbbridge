# 变更记录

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
