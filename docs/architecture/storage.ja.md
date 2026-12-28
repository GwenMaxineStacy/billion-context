# SQLite の書き込み権、移行、投影

[← リクエストと保存経路](../architecture.ja.md)

![統合ストレージモジュール](./assets/storage.en.svg)
(ビットマップフォールバック: [storage.en.png](./assets/storage.en.png))

## SQLite の書き込み登録、履歴の世代、独立した複製

v1 SQLite だけに保存する場合、原文のコミット後に常駐ビューから画像を外せます。対応する Responses 画像の使用量はヘッダー、長さ、パディングから復元します。メタデータの保存時は書き込みトランザクション内で履歴の世代と順序を確認します。複製の作成時は原文を順に読み、各メディアのダイジェストを検証します。

```mermaid
flowchart LR
    A[SQLite] -->|media header| B[Resident view]
    B -->|ordered transcript key| C{Current?}
    C -->|yes| D[Save metadata]
    C -->|no| E[Reject stale save]
    A -->|ordered rows| F[Verify media] --> G[Replica]
```

## 書き込み権

v1 を書き込み用に開くたびに `index.db.opens` に個別登録してから保守中か確認します。最初のプロセスは互換用の `index.db.lock` も保持します。最初のプロセスが終了しても他の書き込み元は残り得ます。オフライン修復と移行の前には、この登録方式を知らない旧プロセスも停止してください。

共有 SQLite ハンドルの書き込み登録はジャンクション経由でもプロセス終了まで保持します。専用ハンドルは正常に閉じた時点で登録を解除します。完全な `VACUUM` は開始時と各試行前に、同一プロセスを含む他の書き込みハンドルを確認します。オンライン保守には増分処理を利用できます。

`src/storage/writer-presence.ts` · `src/storage/store.ts` · `src/storage-backup-repair.ts`

## 共有ディレクトリからの復元

複数のデータベースが同じセッション ID とブロック ID を使うことがあります。v1 は JSONL にデータベース ID と毎回新しいレコード ID を書き、削除と同じ SQLite トランザクションで `kv_store` の内部領域に対応する記録を保存します。コミットに失敗して完全な行が残っても、記録が一致する新形式の行だけを復元します。追記、読み出し、置換はファイル単位で排他制御します。復元後にログを整理するため、整理が競合しても復元したデータは利用できます。

先にセッションを復元し、次に個別のブロックを復元します。v2 への移行前に未復元のアーカイブを戻してください。データベースのスナップショットには外部ログが含まれないため、対応する両方のログも保存し、複製ごとに別のディレクトリを使用します。旧形式にはデータベース ID がなく、最後の完全な一致行を選ぶため、ログはデータベース別に保管してください。

`src/storage/archive-log.ts` · `src/storage/migrate-v2.ts`

## 復元できるデータ

新規の v12 `index.db` は基本 3 表と egress 5 表で構成されます。旧投影で 12 表、egressPlane を有効にすると `egress_debug` が加わります。通常は有効時に計 9 表、無効時に 20 表です。別の v2 `bili.db` には STRICT 表が 12 個あります。既存の表は保持します。セッション行だけでは全メッセージの保存を証明できません。WS チェックポイントや常駐画像の解放には投影の検証が必要です。別に検証した画像ファイルからも原本を読めます。

折り畳み後の検証では、保存した元の末尾にカーネルの削除規則を適用し、残った最新のメッセージを対応付けます。生成した要約には一度だけ完全一致を認めます。行の欠落や本文の変更は検証に失敗します。

同じ場所に `bili.db` を公開する前に書き込み権を確認し、未対応の egress データを拒否し、SQLite の書き込み枠を確保してデータ版を再確認します。既存ファイルを置き換えずに公開するためハードリンクが必要です。

`src/storage/schema.ts` · `src/storage/shadow.ts` · `src/storage/ingest.ts` · `src/persist.ts` · `src/storage/migrate-v2.ts`

[KDD 23–25](../egress-plane.md) · [#8167](../../tests/issue8167-lock-lifecycle.test.ts) · [v1 → v2](../../tests/storage-v2-authority.test.ts)

**egress プレーン（KDD #23/#24、#7439/#7577/#7591/#7773 — 出向会話 op log）。** `egress_flow`（SQLite レーンのみ、ゲート `rollout.features.egressPlane`）は各セッションの出向ビューの **append-only** I/D/U op log を保持し、行は自己完結（バイトは行に乗る、content CAS 不要）。flow のキーは `(session_id, op_seq)`（稠密な行カーソル、復旧/切り詰め鍵）、I 行はさらに `rid`（正規メッセージ番号、ワンショット）を持つ；フロンティアは flow 上の `MAX(rid)`。**`egress_state` は物化ライブビュー**（#7773）：PK `(session_id, rid)`、`pos` 順；各 append は同一トランザクション内で op を行に適用（I 挿入＋シフト、U その場更新、D 物理削除＋シフト）、サービスコピーは構造上ライブビューの大きさに有界 — ベース行も圧縮も op ミラーもない。ログと state キーの行アドレスは再発行されない稠密な `rid` で、msgid ではない（owner 裁定 2026-11-27、#7773 続行：msgid はカーネル同一性 — content-hash 代理・衝突可能・折りたたみ後にどの発生を指すか曖昧 — 、rid は自発行。D 端点 / U 目標 / I アンカーは全て rid を参照し、`idx_egress_state_msgid` が msgid 検索に供される）。egress-on セッションでは op log が**唯一の**正規メッセージ権威：出向バイトはそこから配信、pin チャネルは messages レジャーではなく物化 state を読む、ターンごとの統一 ingest は停止（messages は**遅延射影**に格下げ、ロールバック/web 読み取り/復元時に一括再構築）、セッション JSON エンベロープは bootstrap で凍結。復旧：state コピーが損傷したら**全履歴リプレイで再構築**しそのまま配信（flow が権威）；flow 自体がリプレイ不能なら `recoverEgressBase` が全履歴 walk を 1 度だけ実行（`egressFlowWalkBack`）— 最新健全プレフィックスまで尾を切り詰め；健全な点が皆無 ⇒ ターンはハード失敗（裁定 7439-5）で、クライアントバイトに劣化することはない。裁定 7439-2 は読み書き側を blocks テーブル本体に置く：`summary_bytes` がブロック要約をインライン化（読取り側はこれを優先、content CAS は legacy フォールバックのみ）、`start_msgid`/`end_msgid` は折りたたみ時にフローの msgid 座標へ一度だけ整列 — フロー記録セッションのみ、他は NULL。**#7581 がブロックライフサイクルログ**（`egress_block_flow`/`egress_block_state`）**を二重クロックで追加** — ブロックテーブルは自分自身を番号付けし、各行は `flow_op_seq` でフロークロックを指す；reap はそのブロックの最終スナップショットを携えた `D` 行で、state 行は物理削除（#7773）；フロークローク W の定点 fork：フロー行 `op_seq <= W`・ブロック行 `flow_op_seq <= W` をコピーし、**両 state テーブルを W までリプレイして物化**（任意のポイント可 — 「最新ベース未満」ゲートは廃止）；egress-on の checkpoint はこの定点 fork に退役。**#7617 は ID を統合**：egress-on の stage-0 は状態なし（`MAX(op_seq)`/flow の `MAX(rid)` からの境界、l1 カーソルも resync もない）、R3 故障 latch は `sessions.r3_latched_at`（legacy l1 列との二重キャリアで読替/クリア）、egress-on セッションは年齢 GC から除外され手動 archive は拒否（アーカイブ形式が op log を載せるまで）。**番号付け（2026-11-28 裁定、2026-11-29 再切り、[egress-plane.md](../egress-plane.md) §10）**：`rid` がカーネル引用番号そのもの（`mNNNNN` = m + rid、レンダリング時に派生；system 行は**センチネル rid 0** — アドレス不能、番号を消費しない）——2026-11-25 の `log_seq`/`num` 引用対は削除済み（二つの番号発行主体が衝突し op log を永久凍結した事故、§10 参照）。マルチパートメッセージは明示的な `part_num`（INT パート序号、head/単一パート行は `NULL`、wire id `<element>#pN` は読み取り時にレンダリング、2026-12-02 再切り）を持ち、コールドロードの overlay は element id とレンダリング済 wire id の両方にキーを付けるため、パート接尾のメッセージは再起動後も番号再発行されない（2026-11-29 裁定、2026-12-02 から INT）。全リクエストはレンダリング前に**rid 空間からカーネル番号へスタンプ**（`stampEgressRids`、4 レーン全て）— ライブ経路与冷復帰が同一番号空間になり、再起動はゼロバイト書き換え；`egress_state.op_seq` は各行の生産 flow op を記録（checkpoint 対応：任意の歴史 op を指せる）；arm 時の一括 backfill で op log が完全履歴になり、`refs` 書き込み経路は egress-on で退役、kstate overlay の refs 再構築が正当経路に。**構造不変条件（#7773 §6、毎回の書き込み後にアサート、両プレーン）**：flow 行数は減少しない・state 行数 == ライブビュー長さ・最大 value == 歴史上の最大単一行・行文字列はちょうど I/D/U（メッセージ）/ I/U/D（ブロック）— スイート `tests/egress-invariants-7773.test.ts`。全体：[PR #6785 ドキュメント §6](../pr-6785-unified-storage-and-flows.md#6-round-2) ・ブロック：[egress-block-flow.md](../egress-block-flow.md) ・一箇所：[egress-plane.md](../egress-plane.md)。

## 厳格な不変条件（これに触れる前に AGENTS.md を参照すること）

- メッセージ ID は決して再利用されない（カーネル契約）; `messages.msgId` は正規 ID である。
- 行の順序 = アイデンティティの担い手; フォールディング = 非アクティブマーク、物理削除ではない。
- アップグレードは純粋に追加的である; 破壊的な変更の前にロールバックドリルを行う。

## 主要なエントリ

`src/storage/schema.ts`（単一の DDL 真実の源） · `src/storage/store.ts`（行の読み書き） · `src/storage/ingest.ts`（バッチエントリ） · `src/persist.ts`（StateStore ラッパー） · `src/state-hydration.ts`（残存フィールドリスト）

## 関連

[message-identity](../message-identity.md) · [session-identity](../session-identity.md) · [egress-plane.md](../egress-plane.md) · [deprecations.md](../deprecations.md) · [#5643 進化提案 (PR #5873)](https://github.com/ranxianglei/billion-context/issues/5643)
