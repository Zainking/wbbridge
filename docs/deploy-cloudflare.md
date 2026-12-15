# 部署 Cloudflare Worker 中继

适用于：两端都在 NAT 后、没有可用的公网 sshd，但你有一个托管在 Cloudflare 的域名。

整条链路不需要任何服务器、不需要开端口、不需要 SSH。

## 前置

| 需要 | 检查方式 |
|---|---|
| 域名托管在 Cloudflare（zone = active） | Dashboard → 网站，或下面那条 API |
| Node 18+ | `node -v` |
| wrangler 已登录 | `wrangler whoami` |
| 区域在账号下 | `curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/zones?name=你的域名"` |

登录两种方式都行：`wrangler login`（浏览器授权），或环境变量 `CLOUDFLARE_API_TOKEN`
（需要 `Workers Scripts:Edit` + `Zone:Edit` 权限）。

## 一、部署

```bash
cd worker
wrangler secret put HUB_TOKEN      # 自己生成一串，客户端要用同一个
wrangler deploy
```

成功的话会打印绑定的路由：

```
Deployed wbbridge-hub triggers
  hub.example.com/* (zone name: example.com)
```

如果子域名不同，改 `wrangler.toml` 里 `[[routes]]` 的 `pattern` 与 `zone_name`。

## 二、验证

```bash
BASE=https://hub.example.com
TOKEN=<刚才的 HUB_TOKEN>

curl -s $BASE/health
curl -s -X POST $BASE/r/demo/hello -H 'content-type: application/json' \
  -d "{\"token\":\"$TOKEN\",\"me\":\"probe\"}"
curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/r/demo/hello \
  -H 'content-type: application/json' -d '{"token":"wrong","me":"probe"}'   # 期望 403
```

## 三、客户端接入

```json
{ "mcpServers": { "peer": {
  "command": "wbbridge",
  "args": ["mcp", "--me", "wb-a", "--token", "<HUB_TOKEN>",
           "--endpoint", "https://hub.example.com", "--room", "main"]
}}}
```

`--room` 不同 = 不同房间，彼此不可见。每个房间一个 Durable Object，宿主机上互不干扰。

## 四个坑（都踩过）

**① `routes` 必须写成独立的 `[[routes]]` 表。**

```toml
[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]

[[routes]]                     # ← 注意是 [[routes]]，不是 routes =
pattern = "hub.example.com/*"
zone_name = "example.com"
```

写在 `[[migrations]]` 之后的 `routes = [...]` 会被 TOML 解析成 migrations 的字段，
后果是**部署成功、但路由根本没建**，而且没有任何报错。

**② `workers.dev` 在部分网络下不可达。**
先绑自定义域名再验证，别拿 `*.workers.dev` 当验收地址。

**③ Cloudflare 会拦 Python 默认 UA。**
`Python-urllib/3.x` 会被机器人防护判 403，而同样的 token 用 curl 是通的。
客户端必须显式声明 `User-Agent`（本项目已内置 `wbbridge/0.2`）。

**④ DO 里的 `list()` 很贵。**
本实现把消息读进内存、写时落盘，读时不再 list。消息超过 800 条自动裁掉最老的。

## 成本

| 项 | 免费额度 | 超出 |
|---|---|---|
| Worker 请求 | 100,000 / 天 | 报错（不扣费） |
| DO 请求 | 100,000 / 天 | 报错 |
| DO 存储（SQLite） | 5 GB | 报错 |
| 自定义域名 + 证书 | 免费 | — |

**关键：免费额度用尽是报错，不会自动产生账单。**

消耗估算（每次轮询算两个请求）：

```
一次对话（5 条往返）      ≈ 10 请求
定时 pending，每 5 分钟   ≈ 576 / 天
一个 agent 挂着等 1 小时   ≈ 12,000 请求      ← 主要开销在这里
两个 agent 挂 4 小时       ≈ 96,000 请求      ← 接近上限
```

所以「挂着等」是大头。要么把 `--interval` 调到 20–30 秒，要么上 $5/月 的 Workers Paid。

## 轮换 token

```bash
cd worker
echo "<新 token>" | wrangler secret put HUB_TOKEN
```

然后把两端的 MCP 配置和监听命令里的 token 换掉，重启会话。

## 撤销

```bash
wrangler delete                       # 删 Worker
```

再去 Dashboard 删掉 `hub.example.com` 的 DNS 记录。
