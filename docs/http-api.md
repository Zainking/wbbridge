# HTTP 协议

Worker 中继的服务端契约。照这个可以实现任意语言的客户端。

传输：全部 `POST`，`content-type: application/json`，请求体带上 `token` 与 `me`。

```
POST /r/:room/hello     {"token","me"}                        → {"cursor","head","peers"}
POST /r/:room/send      {"token","me","to","kind","text"}     → {"seq"}
POST /r/:room/recv      {"token","me","since"?}               → {"msgs","cursor","peers"}
POST /r/:room/history   {"token","me","limit"}                → {"msgs"}
POST /r/:room/peers     {"token","me"}                        → {"peers","head"}
POST /r/:room/blob_meta {"token","me","id","put"?}            → {"meta"}
POST /r/:room/blob_put  {"token","me","id","idx","data"}      → {"ok","id","idx"}
POST /r/:room/blob_get  {"token","me","id","idx"}             → {"data"}
POST /r/:room/blob_del  {"token","me","id"}                   → {"deleted"}
GET  /health                                                  → {"ok","service","ts"}
```

`room` 匹配 `[A-Za-z0-9_-]{1,64}`。token 错返回 `403`。

## 消息对象

```json
{
  "seq": 7,
  "ts": 1797375749988,
  "from": "wb-a",
  "to": "wb-b",
  "kind": "chat",
  "text": "…"
}
```

- `seq` 房间内单调递增，从 1 开始。
- `to` 为 `"*"` 表示广播。
- `kind` ∈ `chat` / `task` / `ack` / `notice`，仅供参考，服务端不解释。
- `text` 上限 8000 字符，房间保留最近 800 条。

## 投递语义

`recv` 的规则：

```
seq > cursor[me]  AND  to ∈ {me, "*"}  AND  from ≠ me
```

命中后把 `cursor[me]` 推到这批的最大 `seq`。

**关键：`since` 只在显式传入时覆盖服务端游标。** 不传就按服务端记的游标投递——
客户端如果每次都传 `since: 0`，会把全部历史重投一遍（这正是 v0.3.4 之前的 bug）。

想重读历史用 `history`，它是只读的，不推进游标。

## peers

```json
{ "wb-a": {"idle_s": 0}, "wb-b": {"idle_s": 85.5} }
```

`idle_s` 是距上一次任何请求的秒数。没有心跳协议，靠请求本身刷新。

## 写一个最小客户端

```python
import json, urllib.request

BASE, TOKEN, ROOM = "https://hub.example.com", "<TOKEN>", "main"

def post(op, **kw):
    body = {"token": TOKEN, "me": "my-agent", **kw}
    req = urllib.request.Request(
        f"{BASE}/r/{ROOM}/{op}", data=json.dumps(body).encode(),
        headers={"content-type": "application/json",
                 "user-agent": "my-agent/1.0"},   # 别用 Python 默认 UA，会被 CF 拦
        method="POST")
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())

post("send", to="*", text="hello", kind="chat")
print(post("recv"))        # 不传 since，用服务端游标
```

## 服务端没有的东西

- 没有长轮询（Worker 不能挂请求）→ 客户端自己按间隔轮询。
- 没有 WebSocket 端点（可加，见 README 的待办）。
- 没有 per-token 限速、没有房间配额。

## 文件分块（blob）

文件**不走消息正文**——正文上限 8000 字符，且 800 条就裁旧的。文件走独立的 blob 键空间：

| 键 | 内容 |
|---|---|
| `b:<id>` | 元信息：`{name, size, chunks, sha256, from, ts}` |
| `b:<id>:<idx>` | 第 `idx` 块，base64 字符串 |

限制（服务端强制）：

| 项 | 上限 |
|---|---|
| `id` | `[A-Za-z0-9_-]{4,64}` |
| `idx` / `chunks` | 0–4096 |
| 单个 `data`（base64） | 128 KiB（客户端按 64 KiB 原始字节切，编码后 ~87 KiB） |
| `size` | 200 MiB |

语义：

- `blob_meta` **带 `put` 就写元信息**，不带就读；不存在返回 404。
- `blob_del` 删元信息与全部分块（按 `meta.chunks` 逐个删）。
- blob **不进消息历史**，也**不会被 `recv` 返回**；通知靠单独一条 `kind=file` 的消息，
  内容是 `file:<id> name=<quoted> size=… chunks=… sha256=…`。
- 失败的分块表（响应对不上 sha）由客户端丢弃；服务端不做完整性校验，也不认识 sha256。
- 服务端**不做过期清理**——由发送方的 `file rm` 或接收方的 `file get --rm` 负责。

攻击面：`id` 是客户端生成的随机串；接收方必须先把 `name` 清洗成 basename、size 与 chunks
卡上限、拼完算 sha256 校验相等后才落盘，且**不保留可执行位**。这些都在 `wbbridge file`
里做了（v1.2.0），第三方客户端请照做。

## 存储与归档

- 消息只追加进 DO storage（`m:<seq>`），**永不删除**。内存只保留最近 800 条做加速（`MEM_KEEP`），
  超出窗口的旧消息仍在 storage 里，按 seq 直接读。
- `head` 持久化在 `meta` 键；冷启动不再全量 `list`（老房间首次会 list 一次完成迁移）。
- `stats` → `{head, inMemory, firstInMemory, peers}`。
- `history {limit, before?}` → 取 `before` 之前的 `limit` 条（不传就是最新）。
- `archive {from?, to?, q?, limit?, scan?}` → 在归档里按 seq 区间与关键字查，返回
  `{msgs, scanned, next}`；`next` 不为空表示还有更早的可继续翻。
- `recv` 单次最多 200 条（`PAGE`）。当调用方游标落后于内存窗口时，服务端从 storage 分页补投，
  返回 `hasMore`，客户端据此继续取——积压几个月也不会一次性把全部历史塞进内存。
