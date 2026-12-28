# SQLite 写入权、迁移与投影

[← 请求路径与存储](../architecture.zh-CN.md)

![统一存储模块](./assets/storage.zh-CN.svg)
（位图备选：[storage.zh-CN.png](./assets/storage.zh-CN.png)）

## SQLite 写入登记、会话版本与完整副本

仅使用 v1 SQLite 保存时，原始记录提交后才可从常驻视图移除内嵌图片。重新加载受支持的 Responses 图片时，只需要图片头、载荷长度和填充信息即可恢复用量估算。保存元数据时在写事务内核对会话记录的版本及顺序。导出副本时按顺序读取原文，逐项验证媒体摘要。

```mermaid
flowchart LR
    A[SQLite] -->|media header| B[Resident view]
    B -->|ordered transcript key| C{Current?}
    C -->|yes| D[Save metadata]
    C -->|no| E[Reject stale save]
    A -->|ordered rows| F[Verify media] --> G[Replica]
```

## 谁可以写入

每次可写打开 v1 都会先在 `index.db.opens` 下独立登记，再检查维护任务。首个进程还持有兼容文件 `index.db.lock`。首个进程退出后，其他进程仍可能写入。离线修复或迁移必须排除全部参与登记的写入者。旧进程可能只识别兼容文件，维护前也要停掉。

共享 SQLite 句柄和写入登记一起保留到进程退出，通过目录联接打开时也一样。私有句柄成功关闭后才释放登记。完整 `VACUUM` 在准入和每次尝试前都检查其他写入句柄，包括同一进程内的其他句柄。在线维护可用增量模式。

`src/storage/writer-presence.ts` · `src/storage/store.ts` · `src/storage-backup-repair.ts`

## 在共享目录中恢复归档

两个数据库可能在同一目录中使用相同的会话编号和块编号。v1 每次归档会在 JSONL 写入库标识和新的记录标识，并在清理数据的同一 SQLite 事务中把对应凭据写入 `kv_store` 的内部命名空间。提交中断可能留下完整的日志行，只有凭据匹配才能恢复新记录。各库追加、读取和替换日志时共用文件互斥。恢复先提交，再清理日志。清理遇忙时数据已可用，日志里可能保留已消费的记录。

先恢复会话，再恢复其中单独归档的块。迁移到 v2 前先恢复待处理的归档。数据库快照不包含外部日志，备份时应配套保存两份日志，恢复出的各副本应使用独立目录。旧格式没有库标识，只能选取最后一条匹配且完整的记录，旧日志应分库存放。

`src/storage/archive-log.ts` · `src/storage/migrate-v2.ts`

## 哪些字节能恢复

新建的 v12 `index.db` 包含三张核心表和五张 egress 表。启用旧投影再建十二张表，开启 egressPlane 则创建 `egress_debug`。按默认建表规则，开启该选项时共九张，关闭时共二十张。独立的 v2 `bili.db` 有十二张 STRICT 表。打开已有库会保留原有表。存在会话行不能证明消息已完整写入。WS 检查点和释放驻留媒体前要核验消息投影。独立校验过的图片导出也能提供原始字节。

校验折叠快照时，先按内核规则裁剪库中的原始尾段，再对齐最新保留的消息。生成的摘要要完全匹配，且每条只能匹配一次。缺行或正文改变仍会触发校验失败。

原地发布 `bili.db` 前，迁移先检查源库写入权，拒绝不支持的 egress 数据，取得 SQLite 写入预留后再核验数据版本。发布使用硬链接，目标已存在时拒绝覆盖。文件系统不支持硬链接时，这条发布路径无法完成。

`src/storage/schema.ts` · `src/storage/shadow.ts` · `src/storage/ingest.ts` · `src/persist.ts` · `src/storage/migrate-v2.ts`

[KDD 23–25](../egress-plane.md) · [#8167](../../tests/issue8167-lock-lifecycle.test.ts) · [v1 → v2](../../tests/storage-v2-authority.test.ts)

**egress 平面（KDD #23/#24，#7439/#7577/#7591/#7773——出站会话 op log）。** `egress_flow`（仅 SQLite 车道，gate `rollout.features.egressPlane`）存每个会话出站视图的**append-only** I/D/U op log；行自包含（字节随行走，不经内容 CAS）。flow 以 `(session_id, op_seq)` 为主键（稠密行游标，恢复/截断键），I 行另带 `rid`——正史消息编号，一次性；前沿 = flow 上的 `MAX(rid)`。**`egress_state` 是物化 live 视图**（#7773）：PK `(session_id, rid)`、按 `pos` 排序；每次 append 在同一事务内把 op 应用到行上（I 插入 + 后移、U 就地改、D 物理删 + 前移），服务副本构造上以 live 视图大小为界——没有 base 行、没有压实、没有 op 镜像。日志与 state 主键的行寻址一律用稠密、永不重发的 `rid`，永不 msgid（owner 裁定 2026-11-27，#7773 后续：msgid 是内核身份——内容 hash 代理、可能冲突、折叠后分不清指哪一次；rid 是我们自己派的；D 端点 / U 目标 / I 锚点全引用 rid，`idx_egress_state_msgid` 负责 msgid 查找）。对 egress-on 会话，op log 是**唯一**正史消息权威：出站字节从它 serve，pin 通道读物化 state 而非 messages 账本，逐轮统一 ingest 停止（messages 降级为**惰性投影**，回滚/web 读/恢复时一次性重建），会话 JSON 信封在 bootstrap 冻结。恢复：state 副本损坏时**全史重放重建**后照常服务（flow 是正史）；flow 本身不可重放时，`recoverEgressBase` 走一趟全史 walk（`egressFlowWalkBack`）——最新健康前缀截掉尾部；无健康点 ⇒ 整轮硬失败（裁定 7439-5），绝不降级到客户端字节。裁定 7439-2 把读写侧落到 blocks 表自身：`summary_bytes` 内联压缩块摘要（读端优先用它，内容 CAS 只对遗留行保留回落），`start_msgid`/`end_msgid` 在折叠时一次性对齐到流水的 msgid 坐标——只有被流水记录的会话有值，其余保持 NULL。**#7581 增加块生命周期日志**（`egress_block_flow`/`egress_block_state`），**双时钟**——块表自己编号，每行经 `flow_op_seq` 指向流水时钟；reap = 一条 `D` 行带该块终态全量快照、state 行物理删除（#7773）；流水水位 W 的点位 fork：流水行拷 `op_seq <= W`、块行拷 `flow_op_seq <= W`，然后**重放到 W 物化两张 state 表**（任意点位均可——「低于最新 base」门已废除）；egress-on 的 checkpoint 退役，改用该点位 fork。**#7617 身份收拢**：egress-on 的 stage-0 无状态（前沿来自 `MAX(op_seq)`/flow 的 `MAX(rid)`，无 l1 游标、无 resync），R3 故障 latch 落 `sessions.r3_latched_at`（与 legacy l1 列双载体读/清），egress-on 会话整体排除出年龄 GC、手动 archive 被拒（直到归档格式携带 op log）。**编号（2026-11-28 裁定、2026-11-29 重切，[egress-plane.zh-CN.md](../egress-plane.zh-CN.md) §10）：** `rid` 就是内核引用号（`mNNNNN` = m + rid，渲染时派生；system 行是**哨兵 rid 0**——不可寻址、不耗号）——2026-11-25 的 `log_seq`/`num` 引用号对已删（两个发号人会相撞、把 op log 永久冻死，事故见 §10）；每个请求渲染前还**从 rid 空间给内核编号盖戳**（`stampEgressRids`，四个 lane 全上），活路径与冷重建是同一个编号、重启改写零字节；`egress_state.op_seq` 记录每行的生产 flow op（为 checkpoint 预备：可指任意历史 op）；多 part 消息带显式 `part_num`（INT part 序号，head/单 part 行为 `NULL`；wire id `<element>#pN` 读取时渲染，2026-12-02 重切），冷加载 overlay 对 element id 与渲染出的 wire id 都注册键，part 带缀的消息重启后永不重发号（2026-11-29 裁定，2026-12-02 起为 INT）；arm 时一次性回填让 op log 成为完整历史，`refs` 写路径对 egress-on 退役，kstate overlay 的 refs 重建成为正当路径。**结构不变量（#7773 §6，每次写入后断言，两平面）：** flow 行数只增 · state 行数 == live 视图长度 · 最大 value == 历史最大单行 · 行字母表恰为 I/D/U（消息）/ I/U/D（块）——套件 `tests/egress-invariants-7773.test.ts`。**用量事件流（owner 裁定 2026-11-27）：** `egress_usage`（第 5 张 egress 表，独立时钟）把内存 cache ledger 的变更记成 append-only M/S/F 事件流，egress-on 会话重启后靠重放重建 ledger（详见 [egress-plane.zh-CN.md](../egress-plane.zh-CN.md) §12）。完整梳理：[PR #6785 文档 §6](../pr-6785-unified-storage-and-flows.zh-CN.md) · 块：[egress-block-flow.md](../egress-block-flow.zh-CN.md) · 一站式：[egress-plane.md](../egress-plane.zh-CN.md)。

## 硬不变量（动手前先读 AGENTS.md）

- 消息 id 永不复用（内核契约）；`messages.msgId` 是规范 id——KDD #23 例外：egress-on 会话的正史消息权威是 op log 的 I 行（`egress_flow.msgid` + `rid`），messages 行是惰性投影。
- 行序 = 身份载体；折叠 = inactive 标记，不是物理删除。
- 升级纯加性；破坏性变化前先回滚演练。

## 关键入口

`src/storage/schema.ts`（DDL 唯一事实源） · `src/storage/store.ts`（行读写） · `src/storage/ingest.ts`（批量入口） · `src/persist.ts`（StateStore 封装） · `src/state-hydration.ts`（存活字段清单）

## 相关

[message-identity](../message-identity.zh-CN.md) · [session-identity](../session-identity.zh-CN.md) · [egress-plane.md](../egress-plane.zh-CN.md) · [deprecations.md](../deprecations.zh-CN.md) · [#5643 演进提案（PR #5873）](https://github.com/ranxianglei/billion-context/issues/5643)
