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
//   POST /r/:room/blob_ack  {token, me, id, sha256}         -> {deleted}     （对端收妥，立刻腾空）
//   POST /r/:room/blob_list {token, me}                     -> {blobs}       （在途文件清单）
//   POST /r/:room/blob_del  {token, me, id}                 -> {deleted}
//
// 文件是「在途」不是「存储」：中转只暂留分块，对端 ack 或超过 BLOB_TTL 就清掉，
// 落盘副本永远在两端的本机磁盘（~/.wbbridge/spool）。
//
// 鉴权：环境变量 HUB_TOKEN（wrangler secret put HUB_TOKEN）。
// 房间隔离靠 DO，不靠 token —— 同一个 token 能进所有房间，需要分权请再拆。

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
}

const MAX_ROOMS_PATH = /^\/r\/([A-Za-z0-9_-]{1,64})\/(hello|send|recv|history|archive|stats|peers|forget|blob_put|blob_get|blob_meta|blob_ack|blob_list|blob_del)$/;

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

const MEM_KEEP = 800;     // 内存只放最近这么多条，仅作加速
const PAGE = 200;         // 单次 recv 最多返回这么多条
const BLOB_TTL = 6 * 3600 * 1000;    // 在途文件超过 6 小时无人 ack 就清掉
const BLOB_CAP = 256 * 1024 * 1024;  // 在途总量上限：中转不是网盘
const PEER_TTL_H_DEFAULT = 1;        // 会话多久没请求就从 peers 剔除（1 小时；wait 每 20s 轮询，所以 1h 足够；用 PEER_TTL_H 覆盖）
const GRAVE_TTL_H_DEFAULT = 720;     // 身份被移除后保留多久可复活（30 天）；超过就真没了，回来从当前 head 起收
const GRAVE_MAX = 200;               // 最多留这么多墓碑，防无限增长

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.loaded = false;
    this.msgs = [];
    this.head = 0;
    this.cursors = {};
    this.lastSeen = {};
    this.blobs = {};
    this.graves = {};
  }

  key(seq) {
    return 'm:' + seq;
  }

  async load() {
    if (this.loaded) return;
    const meta = (await this.state.storage.get('meta')) || {};
    this.head = Number(meta.head) || 0;
    this.cursors = (await this.state.storage.get('cursors')) || {};
    this.lastSeen = (await this.state.storage.get('lastSeen')) || {};
    this.blobs = (await this.state.storage.get('blobidx')) || {};
    this.graves = (await this.state.storage.get('graves')) || {};
    if (!this.head) {
      const stored = await this.state.storage.list({ prefix: 'm:' });
      let max = 0;
      for (const k of stored.keys()) {
        const n = Number(String(k).slice(2));
        if (Number.isFinite(n) && n > max) max = n;
      }
      this.head = max;
    }
    const from = Math.max(1, this.head - MEM_KEEP + 1);
    this.msgs = await this.readRange(from, this.head);
    this.loaded = true;
  }

  async saveMeta() {
    await this.state.storage.put('meta', { head: this.head });
    await this.state.storage.put('cursors', this.cursors);
    await this.state.storage.put('lastSeen', this.lastSeen);
  }

  async readRange(from, to) {
    const out = [];
    if (to < from) return out;
    const mem = new Map(this.msgs.map((m) => [m.seq, m]));
    const miss = [];
    for (let s = from; s <= to; s++) {
      const m = mem.get(s);
      if (m) out.push(m);
      else miss.push(s);
    }
    for (let i = 0; i < miss.length; i += 128) {
      const keys = miss.slice(i, i + 128).map((s) => this.key(s));
      const got = await this.state.storage.get(keys);
      for (const [, v] of got) {
        if (v) out.push(v);
      }
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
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
    const swept = this.sweepPeers(me);
    if (swept) await this.saveMeta();
    await this.revive(me);   // 有墓碑就原样复活（游标接上），没有就什么都不做

    if (op === 'hello') {
      await this.saveMeta();
      return json({
        ok: true,
        cursor: this.cursors[me] ?? Math.max(0, this.head - PAGE),
        head: this.head,
        first: Math.max(1, this.head - MEM_KEEP + 1),
        peers: this.peerList(),
        retired: this.retiredCount(),
        peerTtlH: this.peerTtlH(),
      });
    }

    if (op === 'send') {
      const text = String(body.text || '').trim();
      if (!text) return json({ ok: false, error: 'empty text' }, 400);
      const seq = this.head + 1;
      const msg = {
        seq,
        ts: Date.now(),
        from: me,
        to: String(body.to || '*').slice(0, 64),
        kind: String(body.kind || 'chat').slice(0, 16),
        text: text.slice(0, 8000),
      };
      await this.state.storage.put(this.key(seq), msg);
      this.msgs.push(msg);
      this.head = seq;
      if (this.msgs.length > MEM_KEEP) {
        this.msgs.splice(0, this.msgs.length - MEM_KEEP);
      }
      await this.saveMeta();
      return json({ ok: true, seq, head: this.head });
    }

    if (op === 'recv') {
      const since = Number(body.since ?? this.cursors[me] ?? Math.max(0, this.head - PAGE));
      const floor = this.msgs.length ? this.msgs[0].seq - 1 : this.head;
      if (since < floor) {
        const end = Math.min(floor, since + PAGE);
        const page = await this.readRange(since + 1, end);
        const batch = page.filter((x) => (x.to === me || x.to === '*') && x.from !== me);
        this.cursors[me] = end;
        await this.saveMeta();
        return json({ ok: true, msgs: batch, cursor: end, hasMore: end < floor, peers: this.peerList() });
      }
      const batch = this.msgs
        .filter((x) => x.seq > since && (x.to === me || x.to === '*') && x.from !== me)
        .slice(0, PAGE);
      if (batch.length) {
        this.cursors[me] = batch[batch.length - 1].seq;
        await this.saveMeta();
      }
      return json({
        ok: true,
        msgs: batch,
        cursor: this.cursors[me] ?? since,
        hasMore: batch.length === PAGE,
        peers: this.peerList(),
      });
    }

    if (op === 'history') {
      const limit = Math.min(Math.max(Number(body.limit || 20), 1), 500);
      const to = Math.min(Number(body.before ? body.before - 1 : this.head), this.head);
      const from = Math.max(1, to - limit + 1);
      const msgs = await this.readRange(from, to);
      return json({ ok: true, msgs, from, to, head: this.head });
    }

    if (op === 'archive') {
      const limit = Math.min(Math.max(Number(body.limit || 50), 1), 200);
      const to = Math.min(Number(body.to || this.head), this.head);
      const from = Math.max(1, Number(body.from || 1));
      const q = String(body.q || '').toLowerCase();
      const maxScan = Math.min(Math.max(Number(body.scan || 2000), 1), 20000);
      if (to < from) {
        return json({ ok: true, msgs: [], from, to, scanned: 0, next: null, head: this.head });
      }
      const hits = [];
      let end = to;
      let scanned = 0;
      while (end >= from && hits.length < limit && scanned < maxScan) {
        const start = Math.max(from, end - 127);
        const page = await this.readRange(start, end);
        scanned += end - start + 1;
        for (let i = page.length - 1; i >= 0; i--) {
          const m = page[i];
          if (!q || String(m.text || '').toLowerCase().includes(q)) {
            hits.push(m);
            if (hits.length >= limit) break;
          }
        }
        end = start - 1;
      }
      hits.reverse();
      return json({
        ok: true,
        msgs: hits,
        from,
        to,
        scanned,
        next: end >= from ? end : null,
        head: this.head,
      });
    }

    if (op === 'stats') {
      return json({
        ok: true,
        head: this.head,
        inMemory: this.msgs.length,
        firstInMemory: this.msgs.length ? this.msgs[0].seq : null,
        peers: Object.keys(this.lastSeen).length,
        retired: this.retiredCount(),
        graves: Object.keys(this.graves).length,
        peerTtlH: this.peerTtlH(),
        msgsOnDisk: this.head,
        blobBytes: this.blobTotal(),
        blobs: Object.keys(this.blobs).length,
        blobCap: BLOB_CAP,
        blobTtlH: BLOB_TTL / 3600000,
      });
    }

    if (op === 'peers') {
      return json({
        ok: true,
        peers: this.peerList(),
        retired: this.retiredCount(),
        retiredPeers: this.retiredNames(),
        graves: Object.keys(this.graves).length,
        gravesPeers: Object.keys(this.graves).sort().slice(0, 100),
        primarySuffix: '-main',
        peerTtlH: this.peerTtlH(),
        head: this.head,
      });
    }

    if (op === 'forget') {
      // 移除一个身份：默认搬进墓地（游标留着，随时能复活）；purge 才是真删。
      const id = String(body.id || '').slice(0, 64);
      if (!id) return json({ ok: false, error: 'need id' }, 400);
      if (this.isPrimary(id) && !body.force) {
        return json({
          ok: false,
          error: `主身份 ${id} 不可删除（真的要做请加 force）`,
          protected: true,
        }, 409);
      }
      const hadPeer = Object.prototype.hasOwnProperty.call(this.lastSeen, id);
      const hadCursor = Object.prototype.hasOwnProperty.call(this.cursors, id);
      const cursor = Number(this.cursors[id]);
      delete this.lastSeen[id];
      delete this.cursors[id];
      let graved = false;
      if (body.purge) {
        delete this.graves[id];
      } else if (hadCursor || this.graves[id]) {
        // 断线重连靠这条：记下它读到哪，回来原样接上
        this.graves[id] = {
          cursor: hadCursor ? cursor : Number(this.graves[id].cursor) || 0,
          head: this.head,
          ts: Date.now(),
        };
        graved = true;
        this.trimGraves();
      }
      await this.saveMeta();
      await this.saveGraves();
      return json({ ok: true, id, removed: { peer: hadPeer, cursor: hadCursor },
                    graved, purged: !!body.purge,
                    graves: Object.keys(this.graves).length });
    }

    // ---- 文件分块（blob）----
    // 中转只做「在途」（in-flight），不是存储：分块暂存 b:<id>:<idx>，
    // 对端 ack 或超过 BLOB_TTL 立刻清掉。长期副本在两端的本机磁盘。
    if (op === 'blob_put' || op === 'blob_get' || op === 'blob_meta' ||
        op === 'blob_ack' || op === 'blob_list' || op === 'blob_del') {

      if (op === 'blob_list') {
        const list = Object.values(this.blobs)
          .map((b) => ({
            id: b.id,
            name: b.name || '',
            size: b.size || 0,
            chunks: b.chunks || 0,
            bytes: b.bytes || 0,
            from: b.from || '',
            age_s: Math.round((Date.now() - (b.ts || 0)) / 1000),
            ttl_s: Math.round(BLOB_TTL / 1000),
          }))
          .sort((a, b) => b.age_s - a.age_s);
        return json({ ok: true, blobs: list, totalBytes: this.blobTotal(), cap: BLOB_CAP });
      }

      const id = String(body.id || '');
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) return json({ ok: false, error: 'bad id' }, 400);
      const cur = this.blobs[id] || null;

      if (op === 'blob_put') {
        const idx = Number(body.idx);
        if (!Number.isInteger(idx) || idx < 0 || idx > 4096) {
          return json({ ok: false, error: 'bad idx' }, 400);
        }
        const data = String(body.data || '');
        if (!data) return json({ ok: false, error: 'empty chunk' }, 400);
        if (data.length > 128 * 1024) return json({ ok: false, error: 'chunk too big' }, 413);
        if (this.blobTotal() + data.length > BLOB_CAP) {
          return json({ ok: false, error: 'relay full：在途文件太多，等对端取走，或改用资料库通道' }, 507);
        }
        await this.state.storage.put(`b:${id}:${idx}`, data);
        const e = cur || { id, ts: Date.now(), bytes: 0, chunks: 0, name: '', from: me };
        e.bytes = (Number(e.bytes) || 0) + data.length;
        this.blobs[id] = e;
        await this.saveBlobs();
        await this.armTtl();
        return json({ ok: true, id, idx, inFlight: this.blobTotal() });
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
          const e = cur || { id, ts: Date.now(), bytes: 0, from: me };
          e.chunks = chunks;
          e.size = size;
          e.name = meta.name;
          this.blobs[id] = e;
          await this.saveBlobs();
          await this.armTtl();
          return json({ ok: true, meta, inFlight: this.blobTotal() });
        }
        const meta = await this.state.storage.get(`b:${id}`);
        if (!meta) return json({ ok: false, error: 'no such blob（可能已被取走或过期）' }, 404);
        if (cur && !body.peek) { cur.ts = Date.now(); await this.saveBlobs(); }   // 有人来取就续命；peek 是只读体检，不续命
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

      if (op === 'blob_ack') {
        // 对端已落盘并校验通过：立刻腾空中转，这里不该再留任何副本
        const meta = await this.state.storage.get(`b:${id}`);
        const want = String(body.sha256 || '');
        if (!meta) return json({ ok: true, gone: true, note: '已不在中转' });
        if (want && meta.sha256 && want !== meta.sha256) {
          return json({ ok: false, error: 'sha256 不匹配，拒绝腾空' }, 409);
        }
        const freed = await this.purgeBlob(id, meta);
        return json({ ok: true, deleted: true, freed });
      }

      if (op === 'blob_del') {
        const meta = await this.state.storage.get(`b:${id}`);
        const freed = await this.purgeBlob(id, meta);
        return json({ ok: true, deleted: true, freed });
      }
    }

    return json({ ok: false, error: `unknown op ${op}` }, 400);
  }

  blobTotal() {
    let sum = 0;
    for (const v of Object.values(this.blobs)) sum += Number(v.bytes) || 0;
    return sum;
  }

  async saveBlobs() {
    await this.state.storage.put('blobidx', this.blobs);
  }

  async purgeBlob(id, meta) {
    const keys = [`b:${id}`];
    const n = meta && Number.isFinite(Number(meta.chunks)) ? Number(meta.chunks) : 0;
    for (let i = 0; i < Math.min(n, 4096); i++) keys.push(`b:${id}:${i}`);
    if (!n) {
      // 元信息缺失（半途失败的残留）：按分块前缀兜底扫
      const left = await this.state.storage.list({ prefix: `b:${id}:` });
      for (const k of left.keys()) keys.push(k);
    }
    // 单次 delete 的键数有上限，分批删
    for (let i = 0; i < keys.length; i += 100) {
      await this.state.storage.delete(keys.slice(i, i + 100));
    }
    const freed = Number(this.blobs[id] && this.blobs[id].bytes) || 0;
    delete this.blobs[id];
    await this.saveBlobs();
    return freed;
  }

  async armTtl() {
    const cur = await this.state.storage.getAlarm();
    if (cur === null) await this.state.storage.setAlarm(Date.now() + BLOB_TTL);
  }

  async alarm() {
    await this.load();   // alarm 跑在新实例上，索引得先从 storage 读回来
    const now = Date.now();
    let freed = 0;
    let next = null;
    for (const [id, b] of Object.entries(this.blobs)) {
      const expire = (Number(b.ts) || 0) + BLOB_TTL;
      if (now < expire) {
        next = next === null ? expire : Math.min(next, expire);
        continue;
      }
      const meta = await this.state.storage.get(`b:${id}`);
      freed += await this.purgeBlob(id, meta);
    }
    if (next !== null) await this.state.storage.setAlarm(next);
    console.log(`blob ttl sweep: freed ${freed}B, left ${Object.keys(this.blobs).length}`);
  }

  isPrimary(name) {
    return /-main$/i.test(String(name || ''));
  }

  graveTtlH() {
    const h = Number(this.env.GRAVE_TTL_H || GRAVE_TTL_H_DEFAULT);
    return Number.isFinite(h) && h > 0 ? h : GRAVE_TTL_H_DEFAULT;
  }

  async saveGraves() {
    await this.state.storage.put('graves', this.graves);
  }

  trimGraves() {
    const ids = Object.keys(this.graves);
    if (ids.length <= GRAVE_MAX) return;
    ids.sort((a, b) => (this.graves[a].ts || 0) - (this.graves[b].ts || 0));
    for (const k of ids.slice(0, ids.length - GRAVE_MAX)) delete this.graves[k];
  }

  async revive(name) {
    // 墓地过期先清：过期的身份回来就当全新身份，从当前 head 起收，不重放历史
    const ttl = this.graveTtlH() * 3600 * 1000;
    const now = Date.now();
    let dirty = false;
    for (const [k, v] of Object.entries(this.graves)) {
      if (now - (Number(v.ts) || 0) > ttl) {
        delete this.graves[k];
        dirty = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(this.cursors, name)) {
      if (dirty) await this.saveGraves();
      return false;
    }
    const g = this.graves[name];
    if (!g) {
      if (dirty) await this.saveGraves();
      return false;
    }
    // 原样接上：游标是它上次读到的地方，断线期间的消息会补上，更早的一条不重放
    this.cursors[name] = Number(g.cursor) || 0;
    delete this.graves[name];
    await this.saveMeta();
    await this.saveGraves();
    return true;
  }

  peerTtlH() {
    const h = Number(this.env.PEER_TTL_H || PEER_TTL_H_DEFAULT);
    return Number.isFinite(h) && h > 0 ? h : PEER_TTL_H_DEFAULT;
  }

  sweepPeers(keep) {
    const ttl = this.peerTtlH() * 3600 * 1000;
    const now = Date.now();
    let gone = 0;
    for (const [k, v] of Object.entries(this.lastSeen)) {
      if (k === keep) continue;
      if (now - (Number(v) || 0) > ttl) {
        delete this.lastSeen[k];
        gone++;
      }
    }
    return gone;
  }

  retiredNames() {
    const out = [];
    for (const k of Object.keys(this.cursors)) {
      if (!Object.prototype.hasOwnProperty.call(this.lastSeen, k)) out.push(k);
    }
    return out.sort().slice(0, 100);
  }

  retiredCount() {
    // 只清 lastSeen（谁还活着）；cursors 一律不自动删——删了会让回来的 peer 从 seq=1 重放历史
    let n = 0;
    for (const k of Object.keys(this.cursors)) {
      if (!Object.prototype.hasOwnProperty.call(this.lastSeen, k)) n++;
    }
    return n;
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
