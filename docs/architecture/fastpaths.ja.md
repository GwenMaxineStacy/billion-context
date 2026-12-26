# 継続の検証と全件再送

[← リクエストと保存経路](../architecture.ja.md)

![Fastpaths module](./assets/fastpaths.en.svg)
(ビットマップフォールバック: [fastpaths.en.png](./assets/fastpaths.en.png))

## ターンの継続

ループバックのプラグインは `sinceSeq` を送って `x-bili-applied-seq` を受け取ります。409 なら全体を再同期します。エンベロープの `create` で全体を登録し、`append` と確認済みの要素 ID で追記します。本文全体に短い ID リストを添えることもできます。Anthropic Threads は独自のミラーを使います。

エンベロープには `egressPlane` と `pluginEnvelope` が必要です。既定では両方とも無効です。HTTP 400 は `envelope_malformed`、`envelope_reanchor`、`egress_identity` を返す場合があります。クライアントは確認待ちの状態を消去し、次回は `create` で送信します。バージョンの不一致は解消する必要があります。

`src/agent/envelope-client.ts` · `src/rollout.ts`

`src/incremental-lane.ts` · `src/server/envelope.ts` · `src/snapshot/stage0.ts` · `src/server/threads-lane.ts`

## Responses WS

Responses WS の継続ではチェックポイント ID が一致し、出力を再送できる必要があります。末尾のメッセージ ID、ツール呼び出し ID、内容の署名を照合します。折り畳んだ範囲を含む既存の連番を予約してから差分に ID を付けるため、同一内容を返した別の呼び出しにも個別の参照が付きます。

末尾の行だけでは、メモリ上の履歴にすべての画像が残っているか判断できません。折り畳み、画像の退避、順序の変更があれば、SQLite でアンカーを再確認して差分だけを追記します。成功後に古いメモリ上の履歴を破棄します。

照合に失敗するとチェックポイントを破棄し、状態 400 の `previous_response_not_found` フレームを返します。クライアントは入力全体を再送します。ローカルの欠落と上流での拒否は別々に記録します。

`src/responses-ws.ts` · `src/server/snapshot-render.ts` · `src/server/prepare-responses.ts` · [#4804](../../tests/issue4804-ws-delta-e2e.test.ts)

## 互換性

旧 PF キーは登録されています。現在のサーバーは `x-bili-pf-delta` を取り除き、これに対応する差分を復号しません。キーの存在だけで本文を省略せず、サポートされる経路を利用してください。

`src/agent/pf-channel.ts` · `src/server/headers.ts` · `src/rollout.ts`
