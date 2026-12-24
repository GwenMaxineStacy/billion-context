import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createInitialState, type CoreMessage } from "acp-kernel";
import { UnifiedStore } from "../src/storage/store.ts";
import { planIngest, planIngestDelta } from "../src/storage/ingest.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { acquireInFlight, getSession, markDirty, releaseInFlight, snapshotMessages } from "../src/session.ts";

function mkTempDb(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-deep-storage-"));
    return { dir, dbPath: path.join(dir, "index.db") };
}

function makeImageMessages(count: number, imageBytesEach: number): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        // Distinct 1 MiB base64 payload per image message so CAS stores distinct blobs
        const prefix = Buffer.from(`img-seed-${i}-`).toString("base64");
        const pad = String.fromCharCode(65 + (i % 26)).repeat(Math.max(0, imageBytesEach - prefix.length));
        const b64 = prefix + pad;
        msgs.push({
            id: `img-msg-${i}`,
            role: "user",
            contentType: "text",
            text: "[image]",
            wireIndex: i,
            imagePart: true,
            imageBase64: b64,
            imageMediaType: "image/png",
            rawResponseImagePart: { type: "input_image", image_url: `data:image/png;base64,${b64}` },
        } as unknown as CoreMessage);
    }
    return msgs;
}

function mkLegacySession(id: string, msgs: CoreMessage[]) {
    return {
        id,
        createdAt: 1_700_000_000_000,
        lastSeen: 1_700_000_001_000,
        state: createInitialState(),
        stats: { requests: 2, inputTokens: 0, outputTokens: 0, lastInputTokens: 0 },
        meta: { protocol: "responses", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000 },
        blockContents: new Map(),
        metadata: {},
        lastMessages: msgs,
    };
}

test("P1.1: forced full re-ingest of existing image-heavy session must not rewrite existing content BLOBs into WAL", () => {
    const { dir, dbPath } = mkTempDb();
    const store = UnifiedStore.open(dbPath);
    try {
        // Disable autocheckpoint so we observe EXACT WAL bytes written by a single full re-ingest!
        (store as unknown as { db: { exec: (sql: string) => void } }).db.exec("PRAGMA wal_autocheckpoint = 0");
        const msgs = makeImageMessages(12, 1024 * 1024); // 12 distinct ~1 MiB base64 images = ~12 MiB media
        const legacy = mkLegacySession("wal-amp-test", msgs);
        const plan1 = planIngest(legacy as never);
        assert.equal(store.ingestSession(plan1), true);

        const walBefore = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
        const t0 = performance.now();
        // Second full ingest with ZERO changed rows (simulating path=full re-ingest)
        const plan2 = planIngest(legacy as never);
        assert.equal(store.ingestSession(plan2), true);
        const elapsedMs = performance.now() - t0;
        const walAfter = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
        const walGrowth = walAfter - walBefore;

        console.log(`[P1.1-MEASURE] walBefore=${walBefore} walAfter=${walAfter} walGrowth=${walGrowth}B elapsed=${elapsedMs.toFixed(1)}ms`);
        // Before fix: ~24-48 MiB WAL growth from +1/-1 refcount rewrites on 12x 1 MiB blobs!
        // After fix: <= 256 KiB (only sessions/metadata row, zero content/message_media writes)
        assert.ok(walGrowth <= 256 * 1024, `expected WAL growth <= 256 KiB on unchanged full re-ingest, got ${walGrowth} bytes`);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P1.2: #4506 tombstone reactivation restores message_media cleanly and never double-bumps refcount on duplicate media hashes", () => {
    const { dir, dbPath } = mkTempDb();
    const store = UnifiedStore.open(dbPath);
    try {
        const b64 = "Z".repeat(4096);
        const imgMsg: CoreMessage = {
            id: "reactivate-img",
            role: "user",
            contentType: "text",
            text: "[image]",
            imagePart: true,
            imageBase64: b64,
            imageMediaType: "image/png",
            rawResponseImagePart: { type: "input_image", image_url: `data:image/png;base64,${b64}` },
        } as unknown as CoreMessage;
        const textMsg: CoreMessage = { id: "t1", role: "user", contentType: "text", text: "keep" };

        // 1. Ingest both messages
        assert.equal(store.ingestSession(planIngest(mkLegacySession("react-4506", [textMsg, imgMsg]) as never), undefined, { completeLog: true }), true);
        // 2. Rewind (completeLog=true without imgMsg) -> retires imgMsg and releases its message_media
        assert.equal(store.ingestSession(planIngest(mkLegacySession("react-4506", [textMsg]) as never), undefined, { completeLog: true }), true);
        // 3. Redo (imgMsg returns) -> must reactivate AND restore message_media + content bytes
        assert.equal(store.ingestSession(planIngest(mkLegacySession("react-4506", [textMsg, imgMsg]) as never), undefined, { completeLog: true }), true);

        const loaded = store.getMessages("react-4506");
        assert.equal(loaded.length, 2);
        const restored = JSON.parse(loaded[1].content) as { imageBase64?: string };
        assert.equal(restored.imageBase64, b64, "reactivated message must hydrate exact original imageBase64");

        // Verify exact refcount === actual FK count across messages + message_media
        const db = (store as unknown as { db: { prepare: (s: string) => { all: () => Array<{ hash: string; refcount: number; actual: number }> } } }).db;
        const drift = db.prepare(`
            SELECT c.hash, c.refcount,
                (SELECT COUNT(*) FROM messages WHERE content_hash = c.hash) +
                (SELECT COUNT(*) FROM message_media WHERE media_hash = c.hash) +
                (SELECT COUNT(*) FROM blocks WHERE summary_hash = c.hash) +
                (SELECT COUNT(*) FROM blocks WHERE one_hash = c.hash) +
                (SELECT COUNT(*) FROM ccr_entries WHERE content_hash = c.hash) +
                (SELECT COUNT(*) FROM ccr_entries WHERE orig_hash = c.hash) AS actual
            FROM content c
            WHERE c.refcount <> actual
        `).all();
        assert.deepEqual(drift, [], `content refcount drift detected: ${JSON.stringify(drift)}`);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P1.3: planIngestDelta stays on path=delta when only volatile wireIndex shifts on boundary message", () => {
    const { dir } = mkTempDb();
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full" }, (r) => r as never);
    assert.ok(shadow, "shadow must open");
    try {
        const m0 = { id: "m0", role: "user", contentType: "text", text: "hello", wireIndex: 0 } as unknown as CoreMessage;
        const m1 = { id: "m1", role: "assistant", contentType: "text", text: "world", wireIndex: 1 } as unknown as CoreMessage;
        const legacy1 = mkLegacySession("wire-index-delta", [m0, m1]);
        shadow.record(legacy1 as never, { lastMessages: [m0, m1] });
        const deltasBefore = shadow.stats.deltaIngests;

        // Turn 2: boundary m1 has shifted wireIndex (1 -> 2), plus new m2 appended
        const m1Shifted = { id: "m1", role: "assistant", contentType: "text", text: "world", wireIndex: 2 } as unknown as CoreMessage;
        const m2 = { id: "m2", role: "user", contentType: "text", text: "next", wireIndex: 3 } as unknown as CoreMessage;
        const legacy2 = mkLegacySession("wire-index-delta", [m0, m1Shifted, m2]);
        shadow.record(legacy2 as never, { lastMessages: [m0, m1Shifted, m2] });

        assert.equal(shadow.stats.deltaIngests, deltasBefore + 1, "wireIndex shift on boundary must still hit path=delta");
    } finally {
        shadow.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P1.4: mid-turn markDirty while inFlight>0 and lastMessagesFolded=true must defer until snapshotMessages so tail_json is not clobbered", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-tail-guard-"));
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const ss = new SessionStore({ enabled: true, dir });
    _setStoreForTest(ss);
    try {
        const s = getSession("tail-guard-sess");
        const rawTurn1: CoreMessage[] = Array.from({ length: 10 }, (_, i) => ({
            id: `raw-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `turn1-msg-${i}`,
        }));
        snapshotMessages(s, rawTurn1);
        ss.ingestRowsNow(s);

        // Simulate inter-turn foldResidentTail shrinking lastMessages to a 2-msg folded shadow
        s.lastMessages = rawTurn1.slice(-2);
        s.lastMessagesFolded = true;

        // Turn 2 begins: inFlight > 0, and s0.anchorAdvanced triggers markDirty BEFORE snapshotMessages!
        acquireInFlight(s);
        markDirty(s);
        // Yield to event loop (simulating prepare-responses's await yieldToEventLoop() before snapshotMessages!)
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setTimeout(r, 20));

        // Verify stored tail_json was NOT clobbered to length 2 while folded!
        const store = (ss as unknown as { shadow?: { sync?: UnifiedStore } }).shadow?.sync;
        const markBeforeSnap = store?.ingestWatermark(s.id);
        assert.ok(markBeforeSnap && markBeforeSnap.tailSeqs.length === 10, `expected raw tailSeqs length 10 preserved during mid-turn folded markDirty, got ${markBeforeSnap?.tailSeqs.length}`);

        // Now snapshotMessages arrives with raw Turn 2 (12 msgs)
        const rawTurn2: CoreMessage[] = [
            ...rawTurn1,
            { id: "raw-10", role: "user", contentType: "text", text: "turn2-user" },
            { id: "raw-11", role: "assistant", contentType: "text", text: "turn2-asst" },
        ];
        snapshotMessages(s, rawTurn2);
        releaseInFlight(s);
        await new Promise((r) => setTimeout(r, 30));
        const markAfterSnap = store?.ingestWatermark(s.id);
        assert.equal(markAfterSnap?.tailSeqs.length, 12, "deferred save must land full 12-msg raw tail after snapshotMessages");
    } finally {
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        (ss as unknown as { shadow?: { close?: () => void } }).shadow?.close?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("P1.5: getMessages(rawSplit: true) avoids hydrating media BLOBs while BatchedViewVerification verifies cleanly", () => {
    const { dir, dbPath } = mkTempDb();
    const store = UnifiedStore.open(dbPath);
    try {
        const msgs = makeImageMessages(4, 256 * 1024);
        const legacy = mkLegacySession("raw-split-verify", msgs);
        assert.equal(store.ingestSession(planIngest(legacy as never)), true);

        const rawRows = store.getMessages("raw-split-verify", { rawSplit: true });
        assert.equal(rawRows.length, 4);
        for (const r of rawRows) {
            assert.ok(r.content.length < 4096, `rawSplit row should stay tiny (<4 KiB), got ${r.content.length}`);
            assert.ok(r.content.includes("$media"), "rawSplit row should retain $media CAS pointer");
        }
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
