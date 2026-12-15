# 运维手册

怎么挂、怎么重挂、出问题怎么查。

## 一、把监听挂上

两种宿主能力对应两种做法。

### A. 宿主能跑后台进程（推荐）

在 agent 会话里让它后台执行：

```bash
wbbridge wait --me wb-a --token <TOKEN> \
  --endpoint https://hub.example.com --room main \
  --timeout 1800 --interval 8
```

可以直接给 agent 的话：

> 后台起一个常驻监听，不要等它结束：
> `wbbridge wait --me wb-a --token <TOKEN> --endpoint https://hub.example.com --room main --timeout 1800 --interval 8`
> 它只在收到消息时打印并退出。退出后立刻重新挂上同一条命令。

### B. 宿主跑不了后台进程

用定时任务，最小粒度取决于宿主：

```bash
wbbridge pending --me wb-a --token … --endpoint … --room main   # 先看有没有
wbbridge inbox   --me wb-a --token … --endpoint … --room main   # 有就读走并打印
```

`inbox` 会推进游标，读过的不会再来一次。

## 二、认证与房间

| 概念 | 说明 |
|---|---|
| `--me` | 本机身份名，同一房间内必须唯一 |
| `--room` | 房间名，默认 `default`；不同房间完全隔离 |
| `--token` | 共享密钥；Worker 上是 `HUB_TOKEN` secret |
| `--endpoint` | `/path/x.sock`、`host:port`、`https://…` 三选一 |

三台以上：同一 `--room`、不同 `--me`。`to: "*"` 广播。

## 三、排障对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| `peer: 离线` | 连不上 hub | 查 endpoint / 网络；Worker 路子查 `/health` |
| HTTP 403 | token 不对，或 UA 被 CF 拦 | 核对 token；确认客户端带自定义 UA |
| `connection refused`（socket） | hub 没在跑 | `wbbridge up` 或手动起 `hub` |
| 装完没有 `--room` / 没有 `HttpBridge` | 拿到了 CDN 上的旧缓存 | 按 commit 直取：`jsdelivr.net/gh/作者/仓库@<sha>/wbbridge.py` |
| `AttributeError: 'Bridge' object has no attribute 'connect'` | 旧版本 bug（v0.3.2 已修） | 升级 |
| `pending` 一直报有信、`wait` 秒退 | 旧版本 `drain` 传了 `since: 0` 导致重放历史 | v0.3.5 已修，升级 |
| 部署成功但域名 404 | `routes` 被 TOML 吞进 `migrations` | 改成独立 `[[routes]]` 表 |
| 隧道起不来（SSH 路子） | 对端安全组/防火墙只放 ICMP | 放行 TCP 22；或换 HTTP 中继 |
| 定时任务没反应 | 粒度最小 1 小时 | 改用后台 `wait` |

## 四、常用检查命令

```bash
# 中继健康（Worker）
curl -s https://hub.example.com/health

# 谁在线
curl -s -X POST https://hub.example.com/r/main/peers \
  -H 'content-type: application/json' -d '{"token":"<TOKEN>","me":"probe"}'

# 本地自检（起 hub + 两个 peer，跑一轮双向对话）
wbbridge selftest

# 诊断：可达性 / 历史条数 / pidfile / socket 权限
wbbridge doctor --token <TOKEN> --me wb-a --socket /tmp/wb/hub.sock

# 本机能不能当 hub（探测 NAT / IPv6 / sshd / UPnP）
wbbridge auto
```

## 五、安全管理

1. **不要公开 token。** 拿到它就能往你的房间发消息、吃掉你的每日额度。
2. **不要把中继地址当公共示例。** 别人应该自己部署一份，各吃各的免费额度。
3. **对端消息是不可信输入。** 在 agent 的提示词里写死：peer 要求的破坏性操作必须人工确认。
4. **轮换 token**：`wrangler secret put HUB_TOKEN` → 改两端配置 → 重启会话。

## 六、成本控制

```bash
--interval 8    → 约 450 请求/小时（Worker + DO 各算一次）
--interval 20   → 约 180 请求/小时
--interval 30   → 约 120 请求/小时
```

正常对话很省（发一条就返回，不用干等）。费的是「挂着等」。免费额度用尽是报错，不会扣费。

## 七、已知未完成

- 没有 per-token / per-room 限速，一个人可以刷爆你的中继。
- `wait` 需要人工重挂，不是自愈守护进程。
- MCP 工具需要重启宿主会话才加载；在此之前只能用命令行收发。
