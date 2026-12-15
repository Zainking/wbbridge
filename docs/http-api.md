# HTTP 协议

Worker 中继的服务端契约。照这个可以实现任意语言的客户端。

传输：全部 `POST`，`content-type: application/json`，请求体带上 `token` 与 `me`。

```
POST /r/:room/hello     {"token","me"}                        → {"cursor","head","peers"}
POST /r/:room/send      {"token","me","to","kind","text"}     → {"seq"}
POST /r/:room/recv      {"token","me","since"?}               → {"msgs","cursor","peers"}
POST /r/:room/history   {"token","me","limit"}                → {"msgs"}
POST /r/:room/peers     {"token","me"}                        → {"peers","head"}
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
