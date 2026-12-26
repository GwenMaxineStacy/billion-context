# Verified continuations and full replay

[← Request and storage paths](../architecture.md)

![Fastpaths module](./assets/fastpaths.en.svg)
(bitmap fallback: [fastpaths.en.png](./assets/fastpaths.en.png))

## How a turn continues

The loopback plugin turn uses `sinceSeq` and returns `x-bili-applied-seq`. On a 409 the client sends a full resync. The plugin envelope uses `create` for a full branch and `append` with an acknowledged element ID for a tail. A short list of message IDs may accompany a full body. Anthropic Threads has its own server-side mirror.

`src/incremental-lane.ts` · `src/server/envelope.ts` · `src/snapshot/stage0.ts` · `src/server/threads-lane.ts`

## Responses WS

For a Responses WS continuation, the checkpoint ID must match and output items must be echoable. An anchored render verifies the last stored row using its message ID, tool call ID and content signature. The adapter reserves prefix ordinals before assigning tail IDs, including ordinals inside folds. Two equal results from separate calls keep distinct references.

When verification fails, the proxy drops the checkpoint and returns HTTP 400 semantics in a `previous_response_not_found` frame. The client replays full input. A missing local checkpoint and an upstream rejection have separate diagnostics.

`src/responses-ws.ts` · `src/server/snapshot-render.ts` · `src/server/prepare-responses.ts` · [#4804](../../tests/issue4804-ws-delta-e2e.test.ts)

## Compatibility

The old PF rollout keys remain in the registry. The current server strips `x-bili-pf-delta` and has no corresponding delta decoder. Clients must use a supported protocol. The presence of a key cannot establish that the server accepts a truncated body.

`src/agent/pf-channel.ts` · `src/server/headers.ts` · `src/rollout.ts`
