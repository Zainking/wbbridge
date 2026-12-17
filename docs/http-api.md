# HTTP 协议

Worker 中继的服务端契约。照这个可以实现任意语言的客户端。

传输：全部 `POST`，`content-type: application/json`，请求体带上 `token` 与 `me`。

```
POST /r/:room/hello     {"token","me"}                        → {"cursor","head","peers"}
POST /r/:room/send      {"token","me","to","kind","text"}     → {"seq"}
POST /r/:room/recv      {"token","me","since"?}               → {"msgs","cursor","peers"}
POST /r/:room/history   {"token","me","limit"}                → {"msgs"}
POST /r/:room/peers     {"token","me"}                        → {"peers","retired","retiredPeers","peerTtlH","head"}
POST /r/:room/forget    {"token","me","id","purge"?,"force"?}   → {"removed","graved","graves"}
POST /r/:room/blob_meta {"token","me","id","put"?}            → {"meta"}
POST /r/:room/blob_put  {"token","me","id","idx","data"}      → {"ok","id","idx"}
POST /r/:room/blob_get  {"token","me","id","idx"}             → {"data"}
POST /r/:room/blob_ack  {"token","me","id","sha256"}          → {"deleted","freed"}
POST /r/:room/blob_list {"token","me"}                         → {"blobs","totalBytes","cap"}
POST /r/:room/blob_del  {"token","me","id"}                    → {"deleted","freed"}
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

- blob 是**在途（in-flight）**，不是存储。中转只做搬运，正本在两端的本机磁盘
  （`~/.wbbridge/inbox/`，台账 `~/.wbbridge/spool/index.jsonl`）。
- `blob_meta` **带 `put` 就写元信息**，不带就读（读时刷新 `ts`，等于「有人来取就续命」）；
  不存在返回 404，客户端应提示「已被取走或过期，让对端重发」。
- **`blob_meta` 加 `"peek": true` 是只读体检**：不刷新 `ts`、不续 TTL、不触发任何清理，
  配合 `blob_get` 抽样或全量校验就能确认在途完整性，而**不会消费**文件（`file peek` 用的就是它）。
  不加 `peek` 的普通读＝「我可能要取」，会续命；两者语义要分清。
- `blob_ack` 是接收方落盘并校验 sha256 之后的确认：对得上才腾空，对不上返回 `409` 且不删。
  这是**默认路径**——取走即腾空。
- `blob_del` 无条件腾空（发送方 `file rm`、接收方 `--keep-remote` 的反向操作）。
  两者都按 `meta.chunks` 逐个删键，删不动的按 `b:<id>:` 前缀兜底扫。
- **TTL 6 小时**：`blob_put` 会排一个 DO alarm，`alarm()` 清掉 `ts + 6h` 已过的在途 blob，
  再按最早一个重新排程。消息永不过期，alarm 只清 blob。
- **在途总量上限 256 MiB**：超过直接 `507 relay full`，避免把 DO 当网盘。免费版单对象上限
  1 GB、账号 5 GB，base64 膨胀 4/3，所以这个闸门比看上去更必要。
- `blob_list` 返回在途清单（id / name / size / bytes / from / age_s / ttl_s）与总量。
- blob **不进消息历史**，也**不会被 `recv` 返回**；通知靠单独一条 `kind=file` 的消息，
  内容是 `file:<id> name=<quoted> size=… chunks=… sha256=…`。
- 服务端不做完整性校验（不认识 sha256，只在 `blob_ack` 时做字符串比对）；失败的分块表由客户端丢弃。

攻击面：`id` 是客户端生成的随机串；接收方必须先把 `name` 清洗成 basename、size 与 chunks
卡上限、边下边写 `.part` 并在 sha256 相等后才 `os.replace` 落盘，且**不保留可执行位**。
这些都在 `wbbridge file` 里做了（v1.5.0），第三方客户端请照做。

## 存储与归档

- 消息只追加进 DO storage（`m:<seq>`），**永不删除**。内存只保留最近 800 条做加速（`MEM_KEEP`），
  超出窗口的旧消息仍在 storage 里，按 seq 直接读。
- `head` 持久化在 `meta` 键；冷启动不再全量 `list`（老房间首次会 list 一次完成迁移）。
- **会话清理分两层**：`lastSeen`（谁还活着）超过 `PEER_TTL_H` 小时（默认 1）没请求就剔除，每次请求顺手扫一遍
  （`forget` 的 `keep` 是自己，不会被自己扫掉）；`cursors`（读到哪了）**永不自动删**——删了下一次
  回来会从 `seq=1` 重放全部历史。要清游标只能显式 `forget`。
- 任何一次 POST 都刷新 `lastSeen[me]`，包括长轮询里的 `recv`；否则挂机数小时的监听会被自己误杀。
- `forget` 默认**不真删**：把 `cursors[id]` 搬进 `graves[id] = {cursor, head, ts}`，再删 `lastSeen[id]`。
  同名身份下次请求时自动复活（`cursors[id] = grave.cursor`，墓碑清掉）——这就是断线重连。
  `{"purge": true}` 才连墓碑一起删；`{"force": true}` 才允许删主身份。
- **主身份保护**：`id` 匹配 `/-main$/i` 时直接 `409 {protected:true}`，除非带 `force`。
- `graves` 有 TTL（`GRAVE_TTL_H`，默认 720 小时＝30 天）与上限（200 条），过期即真消失。
- **新身份从 `head` 起收**：`hello` 返回的 `cursor` 与 `recv` 的默认 `since` 都落在当前 `head`，
  所以陌生名字不会收到全量历史。翻旧账用 `archive` / `history`。
- `retired` = 只剩游标、已不在 `lastSeen` 的身份数；`retiredPeers` 给名字（最多 100 个）。
- **文件不进归档**：`m:` 只放消息，`b:` 只放分块且在途（6 小时 TTL / ack 即清）。所以
  「存档」的容量盘子只有消息，几百万条也才几十 MB；文件越多不会挤占消息空间。
- 额度提醒（SQLite 后端，官方限制）：**单对象 1 GB / 账号 5 GB（免费版）**，付费版 10 GB/对象、
  账号不限。写满时 `put` 抛 `SQLITE_FULL`，读和删仍可用——数据可抢救，不会静默损坏。
- `stats` → `{head, inMemory, firstInMemory, peers, msgsOnDisk, blobBytes, blobs, blobCap, blobTtlH}`。
- `history {limit, before?}` → 取 `before` 之前的 `limit` 条（不传就是最新）。
- `archive {from?, to?, q?, limit?, scan?}` → 在归档里按 seq 区间与关键字查，返回
  `{msgs, scanned, next}`；`next` 不为空表示还有更早的可继续翻。
- `recv` 单次最多 200 条（`PAGE`）。当调用方游标落后于内存窗口时，服务端从 storage 分页补投，
  返回 `hasMore`，客户端据此继续取——积压几个月也不会一次性把全部历史塞进内存。
