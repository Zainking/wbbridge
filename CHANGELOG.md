# 变更记录

当前版本 **v1.7.0**。下面按版本倒序；每个 tag 在 GitHub 上也有对应的 Release。

| 版本 | 日期 | 改了什么 |
|---|---|---|
| **v1.7.0** | 2026-12-17 | 身份生命周期：删了还能回来 |
| **v1.6.1** | 2026-12-17 | 会话清理阈值改成 1 小时 |
| **v1.6.0** | 2026-12-17 | 死掉的会话按空闲时长清理 |
| **v1.5.1** | 2026-12-17 | 只读体检 `file peek` |
| **v1.5.0** | 2026-12-17 | 文件落本机，中转只做在途 |
| **v1.4.0** | 2026-12-17 | 消息只归档不删除，新增查档接口 |
| **v1.3.0** | 2026-12-17 | 大文件走 WorkBuddy 资料库 |
| **v1.2.0** | 2026-12-16 | 传文件：分块、校验、落盘 |
| **v1.1.5** | 2026-12-16 | 握手超时与并发加固 |
| **v1.1.4** | 2026-12-16 | 修 socket 传输下四条 CLI 断腿 |
| **v1.1.3** | 2026-12-16 | 文档按当前代码整体重写 |
| **v1.1.2** | 2026-12-16 | 安装源改 contents API 优先 |
| **v1.1.1** | 2026-12-16 | 重复 mcp 只告警不退出 |
| **v1.1.0** | 2026-12-16 | 跨会话可用 |
| **v1.0.1** | 2026-12-16 | install 钉版本 |
| **v1.0.0** | 2026-12-16 | 三条传输跑通，功能收敛 |
| **v0.3.4** | — | 新增 wait：阻塞到一条消息，打印并退出。|
| **v0.3.3** | — | 新增 inbox：读走未投递消息，供定时任务使用。|
| **v0.3.0** | — | 新增 Cloudflare Worker + Durable Object 中继…|
| **v0.2.0** | — | 新增 auto（环境探测与角色判断）。|
| **v0.1.1** | — | 新增 pair：配对码一键配对。|
| **v0.1.0** | — | 首版：单文件 hub + MCP 客户端，SSH/Unix socket 传输，…|

---

---

---

## v1.7.0 — 身份生命周期：删了还能回来

需求原文：「主身份是不可以删除的。除了主身份，其他身份断线了都可以删除。但是要做这个恢复机制，
断线一两个小时之后重新上线，还能用那个身份。」

- **主身份保护**：名字匹配 `/-main$/i` 的身份拒绝 `forget`（返回 `409 {protected:true}`），
  除非显式 `--force`。自动清扫本来就只动 `lastSeen`，碰不到游标。
- **移除＝搬进墓地，不是抹掉**：`forget` 把游标存进 `graves[id] = {cursor, head, ts}`，
  同名身份下次请求时自动复活，游标原样接上——断线期间的消息补上，更早的一条不重放。
- **`--purge` 才真删**，删完同名再来就是全新身份。
- **墓地 TTL 30 天 / 上限 200 条**（`GRAVE_TTL_H`、`GRAVE_MAX`），过期即真消失。
- **全新身份只补最近一页**：`hello` 的 `cursor` 与 `recv` 的默认 `since` 改为 `head - 200`。
  之前陌生名字会从 `seq=1` 全量补发，几千条历史直接灌进 agent。
  （一开始我设成 `head`，实测立刻暴露问题：新身份会**漏掉召唤它的那条消息**——`head` 表示"已读到"。
  退回 `0` 又会刷屏，所以取"最近一页"这个折中。）
- CLI：`peer forget <名字> [--purge] [--force]`；`peer list` 增加墓地段落与主身份提示。
- Python hub 同步（状态文件新增 `graves` 字段，旧状态文件向后兼容）。

单测：worker 9 项 + hub 6 项全 PASS（主身份识别/拒绝、进墓地、复活接上、purge、新身份从 head 起）。

## v1.6.1 — 会话清理阈值改成 1 小时

`wait` 每 20 秒发一次 `recv`，所以「一小时没有任何请求」已经等价于「监听断了」。7 天太宽松，
把默认值从 168h 改成 **1h**（`PEER_TTL_H` 仍可覆盖，`0` 关闭）。

- Worker 默认值、Python hub 默认值、两份 `wrangler.toml` 同步改。
- **措辞修正**：阈值变短后，不挂 `wait` 时自己的主身份也会进「只剩游标」那段。原文案写
  「确认不要了可以 forget」会诱导误删主身份，改为「当前不活跃（不代表已废弃）……别把自己的主身份删了」。
- 语义没变：`peers` 只是显示层，`cursors` 永不自动删，消息一条不动。

## v1.6.0 — 死掉的会话按空闲时长清理

用了两个月，`peers` 里堆满一次性身份（`-send`、`-probe`、某次排查的会话），永远不消失。

- **`lastSeen` 自动清扫**：超过 `PEER_TTL_H` 小时（默认 168 = 7 天，`0` 关闭）没请求就剔除。
  每次请求顺手扫一遍，`keep` 传自己，不会被自己扫掉。
- **任何请求都算活着**，包括长轮询里的 `recv`。原来只有 `hello` 刷新 `last_seen` —— 挂机几小时的监听
  会被自己的清扫误杀，这是实测抓出来的（Python hub 侧一并修了）。
- **游标一律不自动删**：删了下次回来从 `seq=1` 重放全部历史。所以清理分两层——`peers` 自动，
  `cursors` 只在显式 `forget` 时。
- 新 op `forget {id}` + CLI `wbbridge peer list` / `wbbridge peer forget <名字>`；
  `peers`/`hello`/`stats` 增 `retired`、`retiredPeers`、`peerTtlH`。
- `wrangler.toml` 增 `[vars] PEER_TTL_H` 示例。

实测（把阈值临时压到 61 秒）：`peers` 从一堆身份清到只剩当时在轮询的两台；
`retired` 从 4 → forget `macA-send` → 3，消息 head 仍是 51 条一条未动。

## v1.5.1 — 只读体检 `file peek`

v1.5.0 的 `file get` 是**消费行为**：取完就 ack 腾空。用它做通道体检会把对方要取的文件吃掉
（真实事故：seq=30/31 两个 blob 被本机 selftest 取走，另一台后来 404 并误判为 worker 故障）。
所以补一个不消费的读法。

- `wbbridge file peek <id>`：读元信息 + 抽样 3 块（首/中/尾）验证存在与 base64 可解。
- `wbbridge file peek <id> --full`：全量拉取并流式计算 sha256 与声明比对，**但不落盘**。
- 两者都**不发 ack、不写本地、不续 TTL**——`blob_meta` 新增 `"peek": true` 语义：
  普通读会刷新 `ts`（有人来取就续命），peek 读不刷新。

实测（隔离 peer，避免被对端取走）：age 14s → 抽样 peek → 22s → `--full` → 33s，
全程在途未清、age 单调增长（TTL 未续），`--full` sha256 与声明一致。

## v1.5.0 — 文件落本机，中转只做在途

起因：DO storage 被当成文件存储用，而免费版**单对象只有 1 GB**（账号 5 GB），base64 膨胀
4/3 —— 20 MiB 的文件实占 26.7 MiB，38 个就顶到天花板，且存满后连新消息都写不进去。

- **文件正本只在本机磁盘**。`file get` 边下边写 `.part`，不再把 20 MiB 攒在内存里；
  sha256 通过才 `os.replace` 落盘，失败保留 `.part`。
- **取走即腾空**：`file get` 校验通过后自动 `blob_ack`，中转立刻删掉该 id 的全部分块
  （`--keep-remote` 可保留）。
- **中转 TTL = 6 小时**：`blob_put` 排 DO alarm，`alarm()` 清扫过期在途 blob 并按最早一个重排程；
  `blob_meta` 被读取时刷新 `ts`（有人来取就续命）。消息永不参与这个 TTL。
- **在途总量闸门 256 MiB**（`BLOB_CAP`）：超过返回 `507 relay full`，不把 DO 当网盘。
- **本机台账** `~/.wbbridge/spool/index.jsonl` + `file ls`（离线可查，`--remote` 再看中转在途）。
- `--resume` 断点续传：按 `.part` 已有长度换算块号，前缀参与 sha256，续上后整体校验仍成立。
- 新 op：`blob_ack`、`blob_list`；`/stats` 增 `blobBytes` / `blobs` / `blobCap` / `blobTtlH`。
- 兼容：旧客户端仍可 put/get（`blob_meta` 读到的 `ts` 续命、`blob_del` 仍无条件腾空），
  只是不会自动 ack，靠 TTL 兜底。

实测（房间 `main`，1.5 MiB / 24 块）：put → 在途 2.0 MiB（4/3 膨胀与预期一致）→
`file get` 落盘 sha256 一致 → `blob_ack` → 在途 0 B；`--resume` 用 10 块前缀续传同样 sha256 一致；
TTL alarm 单测（伪造 storage）验证：过期 blob 的元信息与分块全部删除、未过期的保留并重排程、消息不受影响。

## v1.4.0 — 消息只归档不删除，新增查档接口

按「这个对话常年在开」重做存储：不删消息，改成归档 + 查档。

- Worker 去掉「超过 800 条删最老」。消息永久留在 DO storage（`m:<seq>`），内存只保留最近 800 条
  作加速（`MEM_KEEP`）；`head` 持久化进 `meta`，冷启动不再全量 list（老房间首次 list 一次即可迁移）。
- `recv` 分页：单次最多 200 条并带 `hasMore`；游标落后于内存窗口时从 storage 分页补投，
  离线几周也不会一次性把历史灌进内存。
- 新接口：`stats`；`archive {from,to,q,limit,scan}`（整份归档按关键字/区间检索）；`history` 支持 `before`。
- 客户端：新增 `wbbridge archive`；MCP 新工具 `peer_archive`；`peer_inbox` 支持 `before`；
  HTTP `drain` 按 `hasMore` 自动翻页。
- Python hub：新增 `archive`（扫 `messages.jsonl`）与 `history before`；但启动仍整体载入日志，
  常年的房间建议走 Worker（已在 README 限制里写明）。
- 实测（本地 harness 把内存窗口调成 5 条）：发 12 条后 `stats` head=12 / inMemory=5；
  `recv` 从 0 分页取回 seq 1-7 与 8-12；`archive q=needle` 命中已被挤出内存的 seq 7；
  `history before=4` 返回 1-3。线上 27 条老数据迁移后读写正常。

同一版还补了**身份铁律**（发起消息永远发给对方的 `-main`，一次性会话不挂 `wait`）：

**新增身份铁律：发起消息永远发给对方的 `-main`。** 长期监听身份才用 `-main`（如
`macB-main`）；`-send` / `-probe` 等一次性会话只"发一条就走"、**不挂 `wait` 监听**，
把消息发给它们等于投进一个没人收的邮箱，消息静默丢失。

- `docs/cross-session.md` 增「④ 发送铁律：发起找对方的 `-main`」，含正/误对照表。
- MCP `instructions`、跨会话记忆块、`PEERS.md` 接线板模板各补一条，确保每个 agent 启动即读到。
- 配套：回信回到 `from`（而非硬编码 `-main`），依赖发起方 `--await` 同步等待——两者是一对。

## v1.3.0 — 大文件走 WorkBuddy 资料库

大文件通道：超过 20 MiB 的文件走 WorkBuddy 资料库。

- `wbbridge file put` 按大小自动分流：≤ 20 MiB 仍走 Worker blob（64 KiB 分块、sha256 校验）；
  > 20 MiB 改为切块（默认 90 MiB/块，`--part-mib N`）→ 逐块调资料库 CLI 上传
  （`drive/upload_drive_file.py`）→ 取签名短链（`drive/get_download_link.py`）→
  发一条 `libfile:v1 id=… name=… size=… sha256=… parts=N urls=…` 的 manifest 消息。
- `wbbridge file get '<manifest>'` 识别 `libfile:` 前缀：逐块下载拼回 → 校验 sha256 → 落 inbox（0600）。
  URL 只允许 `https://*.smhshare.com`（防 SSRF），声明大小上限 2 GiB。
- 新增本地工具 `wbbridge file split <file>` / `merge <dir-or-part>`（`--part-mib`）。
- 限制：资料库单文件 100 MiB；签名链接约 2 小时有效；资料库无删除 API，上传的分块需手动清理；
  分块清单在 `~/.wbbridge/…` 不存在，只有 manifest 消息（在房间历史里）。
- 修复：下载优先用 curl（本机 urllib 到 smhshare 挂起；curl 1.9 s 下完 8 MiB）。

实测：21 MiB 文件 → 3 块 × 8 MiB → 3 条短链 → 接收端 `file get '<manifest>'` →
落盘 sha256 与源一致（c4caa079…）。

## v1.2.0 — 传文件：分块、校验、落盘

**传文件**。Worker 加 `blob_*` 四个操作，客户端加 `file put / get / rm`。

走独立键空间，不进消息正文（正文上限 8000 字符、只留 800 条，文件会把它冲掉）：

| 键 | 内容 |
|---|---|
| `b:<id>` | 元信息 `{name, size, chunks, sha256, from, ts}` |
| `b:<id>:<idx>` | 第 idx 块，base64 |

- 块 64 KiB 原始字节（base64 后 ≈87 KiB，卡在 DO 单值 128 KiB 之下）；单文件上限 20 MiB。
- 到站后发一条 `kind=file` 的短消息（`file:<id> name=… size=… chunks=… sha256=…`），
  对端的 `wait` 照常被叫醒，唤醒链路零改动。
- 接收端把文件当不可信输入：文件名降到 basename 再清洗、`size`/`chunks` 卡上限、
  sha256 相等才落盘、落在 `~/.wbbridge/inbox/`（不覆盖，重名加后缀）、`0600`、**不给可执行位**。
- `file get --rm` 校验通过后删云端副本；`file rm <id>` 单独清理。
- 服务端不做过期清理、不做完整性校验（不认识 sha256），这两件事在客户端。

实测（房间 `filetest`，1 MiB + 123 字节 = 17 块）：上传 → 通知 → 下载 → sha256 一致 → `--rm` 删除；
三个攻击面各测一次——`../../../../tmp/pwned.sh` 被清洗成 inbox 里的 basename、`size=30MB` 的
元信息被客户端拒收、内容篡改被 sha256 拦下且不落盘。

## v1.1.5 — 握手超时与并发加固

两处加固，针对「本机到 Cloudflare 边缘间歇性握手失败」这个实测出来的问题。

**背景**：连续三个 1 小时监听窗口里，轮询失败率 6%–7%，错误集中在
`_ssl.c:1015: The handshake operation timed out` 与 `RemoteDisconnected`。
把间隔从 8 秒放宽到 20 秒后请求数减了 60%，失败次数却一样——说明失败是阵发的，
与请求量无关。

**加固一：连接复用**

`HttpBridge` 改用 `http.client` 的 keep-alive 连接，不再每次轮询重新握手（原来走
`urllib.urlopen`，一个请求一条 TLS）。实测同一进程连发 8 次只出现 2 个 socket。
代价是要自己处理代理：`http.client` 不像 `urllib` 那样自动认 `http(s)_proxy`，
所以补了 `_proxy_for()`（含 `no_proxy` 匹配）与 `set_tunnel()`；同时**显式指定
`Host` 头**——走隧道时 `http.client` 默认拿代理地址当 Host，而 Cloudflare 按 Host
路由，不指定就会打到错的地方。

**加固二：快速重试 + 退避**

- `wait` / `send --await` / MCP `peer_wait` 遇错不再等 `2×interval` 或直接退出：
  先 2 秒重试，连续失败才指数退避（上限 30 秒），恢复后打印一行「已恢复」。
  `send --await` 原来一次失败就 `exit 1`，等于把「发起方必须等」半途废掉，改为连续 8 次才退出。
- `_post` 内部重试从 2 次加到 3 次。
- **握手超时与请求超时分开**：新连接给 20 秒（实测握手 0.5–6.4 秒，用 8 秒卡会把「慢」
  误判成「断」，这正是第一版补丁导致 `pending` 误报 `peer: 离线` 的原因）；
  已建立的连接才用 12 秒读超时。

**验证**：6 分钟 / 18 次轮询，失败 0 次（此前同条件是 1–2 次）；`selftest` 仍 PASS。

## v1.1.4 — 修 socket 传输下四条 CLI 断腿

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

## v1.1.3 — 文档按当前代码整体重写

文档与版本对齐。README 按当前代码整体重写：安装改为 contents API 优先、补上 `share` /
`--await` / 身份互斥三节、CLI 子命令从"五个"纠正为实际的十三个、传输描述不再以 SSH 为前提。

## v1.1.2 — 安装源改 contents API 优先

- `install.sh` 改为 **contents API 优先**（`Accept: application/vnd.github.raw`），再回退 CDN。
  根因：钉住的 tag 会过期，而 jsDelivr 缓存 `@main`，文档里的安装命令可能装到缺 `share` /
  `--await` / 身份互斥的旧版本，且不报错。默认 ref 回到 `main`。
- README 的引导命令同步改为 API 形式。

## v1.1.1 — 重复 mcp 只告警不退出

- **同机同名身份互斥**：`~/.wbbridge/locks/<me>.lock` 上的 `flock`。重复的 `wait` 退出 2，
  重复的 `mcp` 只告警不退出（免得宿主丢工具）。
  动因是一次真实事故：两个会话共用 `--me macA`，常驻监听吃掉了另一个会话 `--await` 正在等的回信，
  两边都没有报错。
- `docs/cross-session.md` 记录该事故，并给出三种并行消费方案的取舍（身份切片 / thread+ack / pub-sub）。

## v1.1.0 — 跨会话可用

跨会话可用。

- 新增 `share`：写接线板 `~/.wbbridge/PEERS.md`（0600），并把带标记、幂等的说明块插进
  跨会话记忆文件顶部（记忆注入会被截断，所以不能放末尾）。
- `install.sh` 结尾自动检测接线板：有则刷新记忆块，无则提示先配对再 `share`。
- 新增 `send --await <秒>`：发完接着等回信，超时退出 3——把「发起方有等待的责任」变成结构强制，
  而不是文档约定。
- MCP `instructions` 与接线板三处冗余同一条规则：发起方必须等到回信才能结束本轮。

## v1.0.1 — install 钉版本

`install.sh` 原先钉的 tag 在重写历史时被删掉了，拉取直接 404。改为钉 `v1.0.1`。

## v1.0.0 — 三条传输跑通，功能收敛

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
