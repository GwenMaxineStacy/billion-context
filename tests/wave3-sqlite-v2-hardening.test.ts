import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInitialState } from "acp-kernel";
import { StorageEngine } from "../src/storage/engine.ts";
import { SessionRepository } from "../src/storage/session-repository.ts";
import { V2_TABLE_NAMES } from "../src/storage/schema-v2.ts";
import { INLINE_BLOB_THRESHOLD_BYTES } from "../src/storage/blob-cas.ts";
import { migrateV1ToV2 } from "../src/storage/migrate-v2.ts";
import { UnifiedStore, sha256Hex } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { ENCRYPT_MAGIC } from "../src/encrypt.ts";
import { SessionStore } from "../src/persist.ts";
import { createSession } from "../src/session.ts";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { atomicWriteJson, claimStartingMarker } from "../src/instance.ts";

test("short writes finish JSON in bytes and a stalled write cannot replace the old record", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-short-json-"));
    const file = path.join(dir, "record.json");
    const write = fs.writeSync;
    let stall = false, attempts = 0;
    const stub = t.mock.method(fs, "writeSync", (fd: number, input: string | Buffer, offset: number, length: number) => {
        if (++attempts > 100) throw new Error("non-progressing write loop");
        if (stall && attempts > 1) return 0;
        const b = typeof input === "string" ? Buffer.from(input) : input;
        return write(fd, b, offset ?? 0, Math.min(5, typeof length === "number" ? length : b.length));
    });
    try {
        const value = { id: "中🌐文" };
        atomicWriteJson(value, file);
        assert.equal(readFileSync(file, "utf8"), JSON.stringify(value) + "\n");
        const marker = { token: "短写", host: "h", port: 9, pid: process.pid, startedAt: 10 };
        const start = path.join(dir, "start.json");
        assert.equal(claimStartingMarker(marker, start), true);
        assert.deepEqual(JSON.parse(readFileSync(start, "utf8")), marker);
        stall = true;
        attempts = 0;
        assert.throws(() => atomicWriteJson({ replacement: true }, file), /no progress/i);
        assert.equal(attempts, 2);
        assert.equal(readFileSync(file, "utf8"), JSON.stringify(value) + "\n");
        assert.equal(fs.readdirSync(dir).some(f => f.endsWith(".tmp")), false);
        const another = path.join(dir, "another.json");
        attempts = 0;
        assert.equal(claimStartingMarker(marker, another), false);
        assert.equal(existsSync(another), false, "no partial claim after interrupted write");
        assert.equal(fs.readdirSync(dir).some(f => f.endsWith(".tmp")), false);
        stall = false;
        assert.equal(claimStartingMarker(marker, another), true);
        assert.deepEqual(JSON.parse(readFileSync(another, "utf8")), marker);
    } finally {
        stub.mock.restore();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("external blob publication aborts immediately on zero progress, including missing-file repair", (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-short-cas-"));
    const engine = StorageEngine.open(dir);
    const bytes = randomBytes(INLINE_BLOB_THRESHOLD_BYTES + 11);
    const write = fs.writeSync;
    let attempts = 0, stall = true;
    const stub = t.mock.method(fs, "writeSync", (fd: number, buf: Buffer, off: number, len: number) => {
        if (++attempts > 3) throw new Error("non-progressing write loop");
        if (off === 0) return write(fd, buf, off, 3);
        return stall ? 0 : write(fd, buf, off, len);
    });
    syncBuiltinESMExports();
    try {
        const stalled = () => {
            attempts = 0;
            assert.throws(() => engine.blobs.put(bytes), /no progress/i);
            assert.equal(attempts, 2);
            assert.equal(fs.readdirSync(engine.blobsDir, { recursive: true }).some(f => f.includes(".tmp.")), false);
        };
        stalled();
        assert.equal(engine.db.prepare("SELECT hash FROM blobs").all().length, 0);
        attempts = 0;
        stall = false;
        const hash = engine.blobs.put(bytes);
        const file = engine.resolveBlobPath(hash);
        assert.ok(file);
        assert.deepEqual(readFileSync(file), bytes);
        rmSync(file);
        stall = true;
        stalled();
        assert.equal(existsSync(file), false);
    } finally {
        stub.mock.restore();
        syncBuiltinESMExports();
        engine.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 3A: SQLite v2 schema creates all 12 STRICT tables and all 7 FK child indexes on blobs(hash)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w3-schema-"));
    try {
        const engine = StorageEngine.open(dir);
        try {
            const tables = new Set(
                (engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
                    (r) => r.name,
                ),
            );
            assert.equal(V2_TABLE_NAMES.length, 12);
            for (const name of V2_TABLE_NAMES) {
                assert.ok(tables.has(name), `missing STRICT table ${name}`);
            }

            const indexes = new Set(
                (engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
                    (r) => r.name,
                ),
            );
            const requiredFkIndexes = [
                "idx_session_ops_payload_hash",
                "idx_session_messages_body_hash",
                "idx_session_messages_media_hash",
                "idx_session_blocks_summary_hash",
                "idx_session_blocks_detail_hash",
                "idx_session_ccr_content_hash",
                "idx_session_checkpoints_state_hash",
            ];
            for (const idx of requiredFkIndexes) {
                assert.ok(indexes.has(idx), `missing FK child index ${idx} (#5539 GC lockup protection)`);
            }
        } finally {
            engine.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 3A: native AES-256-GCM encryption inside SQLite v2 protects inline/external blobs and JSON domains", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w3-enc-"));
    const keyHex = randomBytes(32).toString("hex");
    const wrongKey = randomBytes(32);
    const prevKey = process.env.BILI_ENCRYPTION_KEY;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    try {
        process.env.BILI_ENCRYPTION_KEY = keyHex;
        process.env.BILI_STORAGE_UNIFIED = "v2";

        const secretInline = "TOP-SECRET-CREDENTIAL-sk-live-99999999";
        const secretExternal = Buffer.concat([
            Buffer.from("EXTERNAL-SECRET-TOKEN-XYZ-"),
            Buffer.alloc(INLINE_BLOB_THRESHOLD_BYTES + 2048, 0x42),
        ]);

        const store = new SessionStore({ dir, debounceMs: 0, enabled: true, v2: true });
        try {
            const repo = store.v2Repository();
            assert.ok(repo, "SessionStore must activate SessionRepository in v2 mode even when BILI_ENCRYPTION_KEY is set");
            assert.equal(repo.encrypted, true);

            const sess = createSession("enc-sess-1");
            sess.meta.protocol = "responses";
            sess.meta.title = "Encrypted Session";
            sess.stats.requests = 7;
            sess.metadata["secretNote"] = secretInline;
            sess.lastMessages = [
                { id: "msg-1", role: "user", contentType: "text", text: secretInline },
            ];
            sess.state.messageRefs = { byRaw: { "msg-1": "m00001" }, byRef: { m00001: "msg-1" } };

            await store.writeNow(sess);
            const extHash = repo.engine.putBlob(secretExternal, "application/octet-stream");
            const extPath = repo.engine.resolveBlobPath(extHash);
            assert.ok(extPath && existsSync(extPath));

            // External CAS file on disk must be BILIENC1 ciphertext with ZERO plaintext leakage
            const rawExtFile = readFileSync(extPath);
            assert.equal(rawExtFile.subarray(0, ENCRYPT_MAGIC.length).equals(ENCRYPT_MAGIC), true);
            assert.equal(rawExtFile.includes("EXTERNAL-SECRET-TOKEN-XYZ-"), false);

            // Raw SQLite columns must NOT contain plaintext secret
            const rawState = repo.engine.db
                .prepare("SELECT data_json FROM session_state WHERE session_id = ? AND domain = 'metadata'")
                .get("enc-sess-1") as { data_json: string };
            assert.ok(rawState.data_json.startsWith("BILIENC1:"));
            assert.equal(rawState.data_json.includes(secretInline), false);

            // Round-trip via SessionStore.loadSync decrypts transparently
            const loaded = store.loadSync("enc-sess-1");
            assert.ok(loaded);
            assert.equal(loaded.meta.title, "Encrypted Session");
            assert.equal(loaded.stats.requests, 7);
            assert.equal(loaded.metadata["secretNote"], secretInline);
            assert.equal(loaded.lastMessages?.[0]?.text, secretInline);
            assert.equal(loaded.state.messageRefs.byRaw["msg-1"], "m00001");
            assert.equal(repo.engine.readBlob(extHash)?.equals(secretExternal), true);
        } finally {
            store.closeQuietly();
        }

        // Opening the encrypted v2 DB with wrong key MUST fail decryption loudly
        const badEngine = StorageEngine.open(dir, { encryptionKey: wrongKey });
        try {
            assert.throws(() => badEngine.loadSession("enc-sess-1"));
        } finally {
            badEngine.close();
        }
    } finally {
        if (prevKey === undefined) delete process.env.BILI_ENCRYPTION_KEY;
        else process.env.BILI_ENCRYPTION_KEY = prevKey;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 3A: BlobCasStore.sweepUnreferenced protects checkpoint blobs and sweeps orphaned disk files + stale temps", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w3-gc-"));
    try {
        const engine = StorageEngine.open(dir);
        try {
            const cpPayload = Buffer.alloc(INLINE_BLOB_THRESHOLD_BYTES + 1024, 0x77);
            const cpHash = engine.saveCheckpoint({
                cpId: "cp-pinned-1",
                sessionId: "gone-session",
                seqAt: 10,
                blockSetHash: "abc",
                kind: "manual",
                pinned: true,
                label: "keep-me",
                statePayload: cpPayload,
            });
            const cpBlobPath = engine.resolveBlobPath(cpHash);
            assert.ok(cpBlobPath && existsSync(cpBlobPath));

            // Plant an orphaned CAS file (simulating a rolled-back transaction) and a stale temp file
            const orphanDir = path.join(engine.blobsDir, "aa", "bb");
            mkdirSync(orphanDir, { recursive: true });
            const orphanHex = "aabb" + "0".repeat(60);
            const orphanFile = path.join(orphanDir, orphanHex);
            writeFileSync(orphanFile, Buffer.from("orphan-bytes"));

            const staleTmp = path.join(orphanDir, `${orphanHex}.tmp.9999.1`);
            writeFileSync(staleTmp, Buffer.from("stale-tmp"));
            const oldTime = new Date(Date.now() - 10 * 60 * 1000);
            assert.equal(engine.maintain({ checkpoint: true }).orphanFilesDeleted, 0, "a writer may still be committing the new files");
            assert.equal(existsSync(orphanFile), true);
            utimesSync(orphanFile, oldTime, oldTime);
            utimesSync(staleTmp, oldTime, oldTime);

            const sweep = engine.maintain({ checkpoint: true });
            assert.equal(sweep.orphanFilesDeleted, 2, "must sweep both orphaned hex file and stale temp");
            assert.equal(existsSync(orphanFile), false);
            assert.equal(existsSync(staleTmp), false);

            // Pinned checkpoint blob MUST remain intact!
            assert.equal(existsSync(cpBlobPath), true);
            const loadedCp = engine.loadCheckpoint("cp-pinned-1");
            assert.ok(loadedCp);
            assert.equal(loadedCp.pinned, true);
            assert.equal(loadedCp.statePayload.equals(cpPayload), true);
        } finally {
            engine.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 3A: migrateV1ToV2 losslessly migrates real v1 columns (stats_json requests, archived status, one_hash, refs, dead_refs, checkpoints, ccr)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bili-w3-mig-"));
    try {
        const legacyDbPath = path.join(root, "index.db");
        const legacy = UnifiedStore.open(legacyDbPath);
        try {
            legacy.ingestSession({
                session: {
                    sessionId: "v1-full-sess",
                    protocol: "anthropic",
                    origin: "https://api.anthropic.com",
                    label: "main",
                    title: "Migrated V1",
                    createdAt: 1700000000000,
                    updatedAt: 1700000500000,
                    nextBlockId: 3,
                    nextRunId: 2,
                    metaJson: JSON.stringify({ protocol: "anthropic", label: "main" }),
                    statsJson: JSON.stringify({ requests: 19, tokensSaved: 88_000 }),
                    metadataJson: JSON.stringify({ tag: "keep-me" }),
                    kstateJson: JSON.stringify({ nextBlockId: 3, nextRunId: 2, nextRuleId: 4 }),
                    tailJson: JSON.stringify({ tailSeqs: [0, 1] }),
                    ccrJson: null,
                },
                messages: [
                    { seq: 0, msgId: "u0", ref: "m00001", refNum: 1, role: "user", kind: "text", content: JSON.stringify({ id: "u0", role: "user", contentType: "text", text: "first" }) },
                    { seq: 1, msgId: "a0", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: JSON.stringify({ id: "a0", role: "assistant", contentType: "text", text: "second" }) },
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
                        summary: "Block 1 summary",
                        summaryHash: sha256Hex("Block 1 summary"),
                        one: "Original one-level text",
                        oneHash: sha256Hex("Original one-level text"),
                        supersedesBlockId: null,
                        active: true,
                        createdAt: 1700000200000,
                        coveredHash: sha256Hex("u0,a0"),
                        payloadJson: JSON.stringify({ blockId: "b1", runId: "r2", active: true, summary: "Block 1 summary", compressedTokens: 1500, survivedCount: 3 }),
                    },
                ],
                refs: [
                    { ord: 0, rawId: "u0", ref: "m00001", refNum: 1 },
                    { ord: 1, rawId: "a0", ref: "m00002", refNum: 2 },
                    { ord: 2, rawId: "ghost", ref: "m00003", refNum: 3 },
                ],
                deadRefs: [{ ord: 0, ref: "m00003", refNum: 3, recordedAt: 1700000300000 }],
                ccrEntries: [
                    {
                        ord: 0,
                        key: "m00001",
                        content: JSON.stringify({ hash: "h1", kind: "tool-result", tokens: 500, chars: 2000, head: "tool head" }),
                        contentHash: sha256Hex(JSON.stringify({ hash: "h1", kind: "tool-result", tokens: 500, chars: 2000, head: "tool head" })),
                        origContent: "Full tool result payload from orig_hash",
                        origHash: sha256Hex("Full tool result payload from orig_hash"),
                    },
                ],
            });
        } finally {
            legacy.close();
        }
        // Mark archived + plant a checkpoint directly via SQLite
        const rawLegacy = openSqliteDatabase(legacyDbPath).db;
        try {
            rawLegacy.prepare("UPDATE sessions SET status = 'archived' WHERE session_id = ?").run("v1-full-sess");
            const cpPayload = JSON.stringify({ id: "v1-full-sess", version: 3 });
            const cpHash = sha256Hex(cpPayload);
            rawLegacy.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(cpHash, cpPayload.length, Buffer.from(cpPayload, "utf8"));
            rawLegacy.prepare("INSERT INTO checkpoints (cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
                "cp-v1-1",
                "v1-full-sess",
                1,
                "bsh-1",
                "manual",
                1700000400000,
                1,
                "pre-upgrade",
                cpHash,
            );
        } finally {
            rawLegacy.close();
        }

        // SessionRepository.open auto-migrates index.db -> bili.db on first open!
        const repo = SessionRepository.open(root, { autoMigrateFromV1: true });
        try {
            assert.equal(repo.migratedFromV1, true);
            assert.ok(existsSync(path.join(root, "bili.db")));
            assert.ok(existsSync(path.join(root, "index.db.pre-v2.bak")));

            const raw = repo.engine.loadSession("v1-full-sess");
            assert.ok(raw);
            assert.equal(raw.header.requests, 19, "must read requests from v1 stats_json");
            assert.equal(raw.header.nextRuleId, 4, "must read nextRuleId from v1 kstate_json");
            assert.equal(raw.header.archivedAt, 1700000500000, "must translate v1 status='archived' into archivedAt");
            assert.equal(raw.blocks.length, 1);
            assert.equal(raw.blocks[0]!.runId, "r2");
            assert.equal(raw.blocks[0]!.compressedTokens, 1500);
            assert.equal(raw.blocks[0]!.survivedCount, 3);
            assert.ok(raw.blocks[0]!.detail?.includes("Original one-level text"), "must preserve v1 one_hash content");
            assert.equal(raw.refs.length, 3, "must migrate all v1 refs");
            assert.equal(raw.refs.find((r) => r.ref === "m00003")?.deadAt, 1700000300000, "must preserve dead_refs tombstone");
            assert.equal(raw.ccr.length, 1);
            assert.equal(raw.ccr[0]!.kind, "tool-result");
            assert.equal(raw.ccr[0]!.content, "Full tool result payload from orig_hash");

            const cp = repo.loadCheckpoint("cp-v1-1");
            assert.ok(cp);
            assert.equal(cp.pinned, true);
            assert.equal(cp.label, "pre-upgrade");
            assert.equal(cp.statePayload.toString("utf8"), JSON.stringify({ id: "v1-full-sess", version: 3 }));

            // Hydrated Session via SessionRepository preserves ref ledger + CCR + metadata
            const hydrated = repo.loadSession("v1-full-sess");
            assert.ok(hydrated);
            assert.equal(hydrated.stats.requests, 19);
            assert.equal(hydrated.state.messageRefs.byRaw["u0"], "m00001");
            assert.ok(hydrated.state.deadRefs?.includes("m00003"));
            assert.equal(hydrated.contentStore?.byRef["m00001"]?.kind, "tool-result");
        } finally {
            repo.close();
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
