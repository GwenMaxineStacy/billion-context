import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageEngine } from "../src/storage/engine.ts";
import { V2_TABLE_NAMES, STORAGE_V2_SCHEMA_VERSION } from "../src/storage/schema-v2.ts";
import { INLINE_BLOB_THRESHOLD_BYTES } from "../src/storage/blob-cas.ts";
import { migrateV1ToV2 } from "../src/storage/migrate-v2.ts";
import { UnifiedStore, sha256Hex } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { listBackendNames, openBackend } from "../src/storage/backend.ts";

test("pure-SQLite backend contract removes MySQL cleanly", async () => {
    assert.deepEqual(listBackendNames(), ["sqlite"]);
    await assert.rejects(() => openBackend("mysql", "mysql://localhost/db"), /unknown backend "mysql"/);
});

test("StorageEngine v2 creates all 10 STRICT tables, deduplicates inline vs external CAS blobs, and sweeps orphans", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-v2-engine-"));
    try {
        const engine = StorageEngine.open(dir);
        try {
            // Verify all 10 STRICT tables exist
            const tables = (engine.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string; sql: string }>)
                .filter((r) => !r.name.startsWith("sqlite_"));
            const names = new Set(tables.map((t) => t.name));
            for (const expected of V2_TABLE_NAMES) {
                assert.ok(names.has(expected), `missing v2 table ${expected}`);
            }
            for (const t of tables) {
                assert.ok(/\bSTRICT\b/i.test(t.sql), `table ${t.name} must be STRICT`);
            }
            assert.equal(engine.stats().schemaVersion, STORAGE_V2_SCHEMA_VERSION);

            // STRICT enforcement rejects invalid types
            assert.throws(() => {
                engine.db.prepare("INSERT INTO kv (namespace, key, value_json, updated_at) VALUES ('ns', 'k', '{}', 'not-an-int')").run();
            });

            // Small payload (<64 KiB) goes inline; large payload (>=64 KiB) goes to external binary CAS
            const smallBody = JSON.stringify({ role: "user", text: "hello inline" });
            const bigBinary = Buffer.alloc(INLINE_BLOB_THRESHOLD_BYTES + 4096, 0xab);

            const r1 = engine.commitTurn({
                session: { id: "s-1", protocol: "responses", label: "main", requests: 1, nextBlockId: 2 },
                upsertMessages: [
                    { rid: 1, pos: 1024, msgid: "m1", role: "user", tokens: 10, body: smallBody },
                    { rid: 2, pos: 2048, msgid: "m2", role: "assistant", tokens: 200, body: "{\"role\":\"assistant\"}", media: { data: bigBinary, mediaType: "image/png" } },
                ],
                upsertBlocks: [
                    { blockId: "b1", runId: "r1", tier: 1, status: "active", startSeq: 1, endSeq: 2, summary: "Summary b1", compressedTokens: 210 },
                ],
                upsertCcr: [
                    { ref: "m00001", kind: "tool-result", tokens: 50, chars: 200, head: "head", content: "full original content" },
                ],
                stateDomains: { nudge: { baselineTokens: 1000 }, epoch: { generation: 1 } },
                conversationBinding: { namespace: "codex", conversationId: "conv-1" },
            });
            assert.equal(r1.opSeq, 1);

            // Mid-history insert via floating-point pos (no O(tail) row shift!)
            const r2 = engine.commitTurn({
                session: { id: "s-1", requests: 2 },
                upsertMessages: [
                    { rid: 3, pos: 1536, msgid: "m-mid", role: "system", tokens: 5, body: "{\"role\":\"system\"}" },
                ],
            });
            assert.equal(r2.opSeq, 2);

            const loaded = engine.loadSession("s-1");
            assert.ok(loaded);
            assert.equal(loaded.header.requests, 2);
            assert.deepEqual(loaded.messages.map((m) => m.msgid), ["m1", "m-mid", "m2"]);
            assert.equal(loaded.messages[0]!.body.toString("utf8"), smallBody);
            assert.ok(loaded.messages[2]!.mediaHash);

            // External CAS file exists on disk with exact binary content (no base64 bloat)
            const blobPath = engine.resolveBlobPath(loaded.messages[2]!.mediaHash!);
            assert.ok(blobPath && existsSync(blobPath));
            assert.equal(readFileSync(blobPath).equals(bigBinary), true);

            // Zero-copy fork shares CAS hashes without duplicating blobs
            const blobCountBeforeFork = engine.stats().blobs;
            assert.equal(engine.forkSession("s-1", "s-fork", 2), true);
            assert.equal(engine.stats().blobs, blobCountBeforeFork);
            const forked = engine.loadSession("s-fork");
            assert.ok(forked);
            assert.deepEqual(forked.messages.map((m) => m.rid), [1, 2]);
            assert.equal(forked.blocks.length, 1);
            assert.equal(forked.ccr.length, 1);

            // Incremental prefix-affinity & KV & conversations
            engine.putAffinity("aff-1", "s-1", 10, { hashes: ["a", "b"] }, 100);
            engine.putAffinity("aff-2", "s-1", 12, { hashes: ["a", "b", "c"] }, 200);
            assert.equal(engine.getAffinity("aff-2")?.depth, 12);
            assert.equal(engine.pruneAffinities(1), 1);
            assert.equal(engine.listAffinities().length, 1);
            assert.equal(engine.lookupConversation("codex", "conv-1"), "s-1");
            engine.setKv("sys", "flag", { ok: true });
            assert.deepEqual(engine.getKv("sys", "flag"), { ok: true });

            // Deleting both sessions + mark-and-sweep GC reclaims all blobs & external files
            assert.equal(engine.deleteSession("s-1"), true);
            assert.equal(engine.deleteSession("s-fork"), true);
            const sweep = engine.maintain({ checkpoint: true });
            assert.ok(sweep.deletedRows >= 4);
            assert.equal(sweep.deletedFiles, 1);
            assert.ok(sweep.reclaimedBytes >= bigBinary.length);
            assert.equal(existsSync(blobPath), false);
            assert.equal(engine.stats().blobs, 0);
        } finally {
            engine.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("migrateV1ToV2 performs atomic zero-data-loss migration from legacy index.db without mutating source", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bili-v1-to-v2-"));
    const legacyDir = path.join(root, "legacy");
    const legacyStateDir = path.join(root, "legacy-state");
    const targetDir = path.join(root, "v2");
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(path.join(legacyStateDir, "retrieve", "img", "real-sess"), { recursive: true });
    mkdirSync(path.join(legacyStateDir, "retrieve", "img", "bili-test-leaked-123"), { recursive: true });

    try {
        const legacyDbPath = path.join(legacyDir, "index.db");
        const legacyStore = UnifiedStore.open(legacyDbPath);
        try {
            legacyStore.ingestSession({
                session: {
                    sessionId: "sess-alpha",
                    protocol: "openai",
                    origin: "https://api.example.com",
                    label: "alpha",
                    title: "Alpha Title",
                    createdAt: 1700000000000,
                    updatedAt: 1700000100000,
                    nextBlockId: 2,
                    nextRunId: 2,
                    metaJson: JSON.stringify({ protocol: "openai", label: "alpha" }),
                    statsJson: JSON.stringify({ requests: 5 }),
                    metadataJson: JSON.stringify({ customKey: "v1" }),
                    kstateJson: JSON.stringify({ nextBlockId: 2 }),
                    tailJson: JSON.stringify({ tailSeqs: [0, 1] }),
                    ccrJson: null,
                },
                messages: [
                    { seq: 0, msgId: "u1", ref: "m00001", refNum: 1, role: "user", kind: "text", content: JSON.stringify({ role: "user", content: "hello v1" }) },
                    { seq: 1, msgId: "a1", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: JSON.stringify({ role: "assistant", content: "hi from v1" }) },
                ],
                blocks: [
                    {
                        blockId: "b1",
                        ord: 0,
                        startSeq: 0,
                        endSeq: 1,
                        startRef: 1,
                        endRef: 2,
                        tier: 1,
                        summary: "Migrated summary b1",
                        summaryHash: sha256Hex("Migrated summary b1"),
                        one: null,
                        oneHash: null,
                        supersedesBlockId: null,
                        active: true,
                        createdAt: 1700000050000,
                        coveredHash: sha256Hex("u1,a1"),
                        payloadJson: JSON.stringify({ blockId: "b1", active: true, summary: "Migrated summary b1" }),
                    },
                ],
                refs: [],
                deadRefs: [],
                ccrEntries: [],
            });
            legacyStore.setKv("ops", "rollout", { cohort: "A" });
        } finally {
            legacyStore.close();
        }
        const rawLegacy = openSqliteDatabase(legacyDbPath).db;
        try {
            rawLegacy
                .prepare("INSERT OR REPLACE INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES (?, ?, ?, ?)")
                .run("codex", "thread-alpha", "sess-alpha", 1700000000000);
        } finally {
            rawLegacy.close();
        }

        const legacyBytesBefore = readFileSync(legacyDbPath);
        writeFileSync(
            path.join(legacyStateDir, "prefix-affinity.json"),
            JSON.stringify({ entries: [{ sessionId: "sess-alpha", tailHash: "deadbeef", depth: 2 }] }),
            "utf8",
        );
        const realImg = Buffer.alloc(INLINE_BLOB_THRESHOLD_BYTES + 128, 0x55);
        writeFileSync(path.join(legacyStateDir, "retrieve", "img", "real-sess", "shot.png"), realImg);
        writeFileSync(path.join(legacyStateDir, "retrieve", "img", "bili-test-leaked-123", "junk.png"), Buffer.from("junk"));

        const report = migrateV1ToV2({
            legacyIndexPath: legacyDbPath,
            legacyStateDir,
            targetDir,
            keepBackup: true,
        });

        assert.equal(report.ok, true);
        assert.equal(report.sessionsMigrated, 1);
        assert.equal(report.messagesMigrated, 2);
        assert.equal(report.blocksMigrated, 1);
        assert.ok(report.conversationsMigrated >= 1);
        assert.equal(report.affinitiesMigrated, 1);
        assert.equal(report.mediaFilesMigrated, 1);
        assert.equal(report.mediaDirsSkipped, 1);
        assert.ok(report.backupPath && existsSync(report.backupPath));
        // Original legacy file must remain byte-for-byte untouched
        assert.equal(readFileSync(legacyDbPath).equals(legacyBytesBefore), true);

        const v2 = StorageEngine.open(targetDir);
        try {
            const loaded = v2.loadSession("sess-alpha");
            assert.ok(loaded);
            assert.equal(loaded.header.title, "Alpha Title");
            assert.equal(loaded.messages.length, 2);
            assert.equal(loaded.blocks.length, 1);
            assert.equal(loaded.blocks[0]!.status, "active");
            assert.equal(loaded.blocks[0]!.summary, "Migrated summary b1");
            assert.equal(v2.lookupConversation("codex", "thread-alpha"), "sess-alpha");
            assert.deepEqual(v2.getKv("ops", "rollout"), { cohort: "A" });
            assert.equal(v2.getAffinity("deadbeef")?.sessionId, "sess-alpha");
            const mediaHex = v2.getKv<string>("migrated-media", "real-sess/shot.png");
            assert.ok(mediaHex);
            assert.equal(v2.readBlob(mediaHex)?.equals(realImg), true);
        } finally {
            v2.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
