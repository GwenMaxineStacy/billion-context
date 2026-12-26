# 续传校验与全量重放

[← 请求路径与存储](../architecture.zh-CN.md)

![快路径模块](./assets/fastpaths.zh-CN.svg)
（位图备选：[fastpaths.zh-CN.png](./assets/fastpaths.zh-CN.png)）

## 如何续接一轮请求

回环插件请求使用 `sinceSeq`，响应返回 `x-bili-applied-seq`，收到 409 后客户端全量同步。插件信封通过 `create` 建立完整分支，通过 `append` 和已确认的元素 ID 追加。完整请求体也可以只带短 ID 列表。Anthropic Threads 使用单独的服务端镜像。

信封要求同时启用 `egressPlane` 和 `pluginEnvelope`，两者默认关闭。HTTP 400 可能报告 `envelope_malformed`、`envelope_reanchor` 或 `egress_identity`。客户端清除待确认状态，下一轮信封用 `create` 重发。版本不兼容时需要先解决版本差异。

`src/agent/envelope-client.ts` · `src/rollout.ts`

`src/incremental-lane.ts` · `src/server/envelope.ts` · `src/snapshot/stage0.ts` · `src/server/threads-lane.ts`

## Responses WS

Responses WS 续传要求检查点 ID 匹配且输出项可回送。按锚点渲染时，代理核对末行消息 ID、工具调用 ID 和内容签名。适配器先预留前缀里的序号，包括折叠范围内的序号，再为增量分配 ID。不同调用返回相同文本时也各有独立引用。

只核对末行无法证明内存前缀仍含所有图片。当前缀已经折叠、移除了图片或消息顺序发生变化时，代理在 SQLite 中重新核验锚点并只追加新消息。成功后丢弃旧的内存快照。

锚点校验失败时，代理丢弃检查点，返回带 400 状态的 `previous_response_not_found` 帧，客户端全量重放。诊断会区分本地检查点缺失和上游拒绝。

`src/responses-ws.ts` · `src/server/snapshot-render.ts` · `src/server/prepare-responses.ts` · [#4804](../../tests/issue4804-ws-delta-e2e.test.ts)

## 兼容项

注册表仍保留旧 PF 开关。当前服务端会剥离 `x-bili-pf-delta`，没有与之对应的增量解码逻辑。客户端要使用受支持的协议，不能仅凭存在配置项就截短请求体。

`src/agent/pf-channel.ts` · `src/server/headers.ts` · `src/rollout.ts`
