// wbbridge-hub —— Cloudflare Worker + Durable Objects
//
// 每个房间 = 一个 Durable Object（idFromName(room)），消息和游标都存在 DO 里。
// 只跑 HTTP：Worker 拿不到任意 TCP，所以 SSH 隧道那套在这里不适用。
//
// 路由：
//   GET  /health
//   POST /r/:room/hello    {token, me}                      -> {cursor, peers}
//   POST /r/:room/send     {token, me, to, kind, text}      -> {seq}
//   POST /r/:room/recv     {token, me, since, timeout}      -> {msgs, cursor}
//   POST /r/:room/history  {token, me, limit}               -> {msgs}
//   POST /r/:room/peers    {token, me}                      -> {peers}
//   POST /r/:room/blob_meta {token, me, id, put?}           -> {meta}       （put 时写入元信息）
//   POST /r/:room/blob_put  {token, me, id, idx, data}      -> {ok}
//   POST /r/:room/blob_get  {token, me, id, idx}            -> {data}
//   POST /r/:room/blob_del  {token, me, id}                 -> {deleted}
//
// 鉴权：环境变量 HUB_TOKEN（wrangler secret put HUB_TOKEN）。
// 房间隔离靠 DO，不靠 token —— 同一个 token 能进所有房间，需要分权请再拆。

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
}

const MAX_ROOMS_PATH = /^\/r\/([A-Za-z0-9_-]{1,64})\/(hello|send|recv|history|peers|blob_put|blob_get|blob_meta|blob_del)$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'wbbridge-hub', ts: Date.now() });
    }

    const m = url.pathname.match(MAX_ROOMS_PATH);
    if (!m) return json({ ok: false, error: 'not found' }, 404);

    const [, room, op] = m;
    const id = env.ROOM.idFromName(room);
    const stub = env.ROOM.get(id);

    // 原样转发到 DO，只把路径换成 /op
    const inner = new Request(`https://room/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: request.method === 'POST' ? await request.text() : '{}',
    });
    return stub.fetch(inner);
  },
};

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.loaded = false;
    this.msgs = [];        // 升序，内存里一份，写时同步落盘
    this.cursors = {};     // me -> 已投递到的 seq
    this.lastSeen = {};    // me -> ts
  }

  async load() {
    if (this.loaded) return;
    const stored = await this.state.storage.list({ prefix: 'm:' });
    this.msgs = [...stored.values()].sort((a, b) => a.seq - b.seq);
    this.cursors = (await this.state.storage.get('cursors')) || {};
    this.lastSeen = (await this.state.storage.get('lastSeen')) || {};
    this.loaded = true;
  }

  async saveMeta() {
    await this.state.storage.put('cursors', this.cursors);
    await this.state.storage.put('lastSeen', this.lastSeen);
  }

  async fetch(request) {
    await this.load();

    const url = new URL(request.url);
    const op = url.pathname.slice(1);

    let body = {};
    if (request.method === 'POST') {
      body = await request.json().catch(() => ({}));
    }

    const want = this.env.HUB_TOKEN;
    if (want && body.token !== want) {
      return json({ ok: false, error: 'bad token' }, 403);
    }

    const me = (body.me || 'anonymous').slice(0, 64);
    this.lastSeen[me] = Date.now();

    if (op === 'hello') {
      await this.saveMeta();
      return json({ ok: true, cursor: this.cursors[me] || 0, head: this.msgs.length, peers: this.peerList() });
    }

    if (op === 'send') {
      const text = String(body.text || '').trim();
      if (!text) return json({ ok: false, error: 'empty text' }, 400);
      const seq = (this.msgs.length ? this.msgs[this.msgs.length - 1].seq : 0) + 1;
      const msg = {
        seq,
        ts: Date.now(),
        from: me,
        to: String(body.to || '*').slice(0, 64),
        kind: String(body.kind || 'chat').slice(0, 16),
        text: text.slice(0, 8000),
      };
      this.msgs.push(msg);
      await this.state.storage.put(`m:${seq}`, msg);
      await this.saveMeta();

      // 简单裁剪：超过 800 条删最老的，控制 DO 体积
      if (this.msgs.length > 800) {
        const drop = this.msgs.splice(0, this.msgs.length - 800);
        await this.state.storage.delete(drop.map((x) => `m:${x.seq}`));
      }
      return json({ ok: true, seq });
    }

    if (op === 'recv') {
      const since = Number(body.since ?? this.cursors[me] ?? 0);
      const batch = this.msgs.filter(
        (x) => x.seq > since && (x.to === me || x.to === '*') && x.from !== me
      );
      if (batch.length) {
        this.cursors[me] = batch[batch.length - 1].seq;
        await this.saveMeta();
      }
      // 刻意不做服务端等待：Worker 有 wall-clock 限制，短轮询交给客户端。
      return json({
        ok: true,
        msgs: batch,
        cursor: this.cursors[me] || since,
        peers: this.peerList(),
      });
    }

    // ---- 文件分块（blob）----
    // 单个值 128 KiB 上限，所以客户端按 64 KiB 原始字节 = ~87 KiB base64 切块。
    // 块存在 b:<id>:<idx>，元信息在 b:<id>，与消息的 m: 前缀互不干扰。
    if (op === 'blob_put' || op === 'blob_get' || op === 'blob_meta' || op === 'blob_del') {
      const id = String(body.id || '');
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) return json({ ok: false, error: 'bad id' }, 400);

      if (op === 'blob_put') {
        const idx = Number(body.idx);
        if (!Number.isInteger(idx) || idx < 0 || idx > 4096) {
          return json({ ok: false, error: 'bad idx' }, 400);
        }
        const data = String(body.data || '');
        if (!data) return json({ ok: false, error: 'empty chunk' }, 400);
        if (data.length > 128 * 1024) return json({ ok: false, error: 'chunk too big' }, 413);
        await this.state.storage.put(`b:${id}:${idx}`, data);
        return json({ ok: true, id, idx });
      }

      if (op === 'blob_meta') {
        if (body.put && typeof body.put === 'object') {
          const m = body.put;
          const size = Number(m.size) || 0;
          const chunks = Number(m.chunks) || 0;
          if (size > 200 * 1024 * 1024) return json({ ok: false, error: 'file too large' }, 413);
          if (!Number.isInteger(chunks) || chunks < 0 || chunks > 4096) {
            return json({ ok: false, error: 'bad chunks' }, 400);
          }
          const meta = {
            id,
            name: String(m.name || 'file').slice(0, 200),
            size,
            chunks,
            sha256: String(m.sha256 || '').slice(0, 80),
            from: me,
            ts: Date.now(),
          };
          await this.state.storage.put(`b:${id}`, meta);
          return json({ ok: true, meta });
        }
        const meta = await this.state.storage.get(`b:${id}`);
        if (!meta) return json({ ok: false, error: 'no such blob' }, 404);
        return json({ ok: true, meta });
      }

      if (op === 'blob_get') {
        const idx = Number(body.idx);
        if (!Number.isInteger(idx) || idx < 0 || idx > 4096) {
          return json({ ok: false, error: 'bad idx' }, 400);
        }
        const data = await this.state.storage.get(`b:${id}:${idx}`);
        if (data === undefined) return json({ ok: false, error: 'no such chunk' }, 404);
        return json({ ok: true, id, idx, data });
      }

      if (op === 'blob_del') {
        const meta = await this.state.storage.get(`b:${id}`);
        const keys = [`b:${id}`];
        const n = meta && meta.chunks ? meta.chunks : 4097;
        for (let i = 0; i < n; i++) keys.push(`b:${id}:${i}`);
        await this.state.storage.delete(keys);
        return json({ ok: true, deleted: true });
      }
    }

    if (op === 'history') {
      const limit = Math.min(Number(body.limit || 20), 200);
      return json({ ok: true, msgs: this.msgs.slice(-limit) });
    }

    if (op === 'peers') {
      return json({ ok: true, peers: this.peerList(), head: this.msgs.length });
    }

    return json({ ok: false, error: `unknown op ${op}` }, 400);
  }

  peerList() {
    const now = Date.now();
    const out = {};
    for (const [k, v] of Object.entries(this.lastSeen)) {
      out[k] = { idle_s: Math.round((now - v) / 100) / 10 };
    }
    return out;
  }
}
