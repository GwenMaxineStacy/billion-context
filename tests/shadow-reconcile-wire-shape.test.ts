import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UnifiedShadow, VERIFY_EVERY_INGESTS } from "../src/storage/shadow.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { identityOfStoredContent, stripVolatileWireItemMetadata } from "../src/storage/identity.ts";
import type { LegacySessionLike } from "../src/storage/ingest.ts";
import type { CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmBestEffort(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // Windows SQLite handle release best-effort
    }
}

const T_CREATED = 1_700_000_000_000;
const T_SEEN = 1_700_000_000_500;

/** Upstream responses-output reasoning shape observed in production retired rows. */
function upstreamReasoning(id: string, text: string, wireIndex: number): CoreMessage {
    return {
        id,
        role: "assistant",
        contentType: "reasoning",
        text,
        wireIndex,
        rawResponsesItem: {
            id: "rs_18f465a5b920a18000002356",
            status: "completed",
            summary: [{ text, type: "summary_text" }],
            type: "reasoning",
        },
    } as unknown as CoreMessage;
}

/** Client-replayed input reasoning shape observed in production live rows. */
function replayedReasoning(id: string, text: string, wireIndex: number): CoreMessage {
    return {
        id,
        role: "assistant",
        contentType: "reasoning",
        text,
        wireIndex,
        rawResponsesItem: {
            type: "reasoning",
            id: "rs_18f465a5b920a18000002356",
            summary: [{ type: "summary_text", text }],
            content: null,
            encrypted_content: null,
            internal_chat_message_metadata_passthrough: { turn_id: "01a2abf1-c618-75c1-a3c2-aa43f2ef2696" },
        },
    } as unknown as CoreMessage;
}

function plainMsg(i: number): CoreMessage {
    return { id: `h_plain_${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: `turn payload ${i}` } as CoreMessage;
}

function mkLegacySession(id: string, lastMessages: CoreMessage[]): LegacySessionLike {
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    lastMessages.forEach((m, idx) => {
        const ref = `m${String(idx + 1).padStart(5, "0")}`;
        byRaw[m.id] = ref;
        byRef[ref] = m.id;
    });
    return {
        id,
        createdAt: T_CREATED,
        lastSeen: T_SEEN,
        meta: { protocol: "responses" },
        stats: { requests: lastMessages.length },
        metadata: {},
        state: {
            blocks: [],
            messageRefs: { byRaw, byRef },
            nextBlockId: 1,
            nextRunId: 1,
        } as unknown as LegacySessionLike["state"],
        blockContents: new Map(),
        lastMessages,
        lastMessagesFolded: false,
    };
}

test("reasoning wire-shape churn and positional stamps preserve identity and digest", () => {
    const upstream = upstreamReasoning("h_b25fac211a65a6c1", "WS progressing well. Storage no response yet. Wait.", 6);
    const replayed = replayedReasoning("h_b25fac211a65a6c1", "WS progressing well. Storage no response yet. Wait.", 41);

    assert.equal(
        identityOfStoredContent(JSON.stringify(upstream)),
        identityOfStoredContent(JSON.stringify(replayed)),
        "upstream response output and client replay of the same reasoning item share one storage identity",
    );
    const normalize = (m: CoreMessage): unknown => {
        const { wireIndex: _wireIndex, ledgerSeq: _ledgerSeq, ...rest } = stripVolatileWireItemMetadata(m) as unknown as Record<string, unknown>;
        return rest;
    };
    assert.deepEqual(normalize(upstream), normalize(replayed), "digest normalizer treats both wire shapes as identical");

    // Semantic changes must still be observable.
    const tampered = replayedReasoning("h_b25fac211a65a6c1", "WS progressing well. Storage no response yet. Wait.", 41);
    ((tampered as unknown as { rawResponsesItem: { summary: { text: string }[] } }).rawResponsesItem.summary[0]!).text = "different summary";
    assert.notEqual(
        identityOfStoredContent(JSON.stringify(replayed)),
        identityOfStoredContent(JSON.stringify(tampered)),
        "semantic reasoning text change must still alter identity",
    );
    const failed = replayedReasoning("h_b25fac211a65a6c1", "WS progressing well. Storage no response yet. Wait.", 41);
    ((failed as unknown as { rawResponsesItem: { status: string } }).rawResponsesItem.status) = "failed";
    assert.notEqual(normalize(replayed), normalize(failed), "non-completed status must remain distinct");
});

test("UnifiedShadow: replayed reasoning wire shape below watermark produces zero DIGEST DRIFT", () => {
    const dir = tmpdir("bili-shadow-reasoning-shape-");
    let shadow: UnifiedShadow | null = null;
    try {
        shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow", BILI_ROLLOUT_EGRESS_PLANE: "0" }, (r) => r as LegacySessionLike);
        assert.ok(shadow);

        const sid = "sess-reasoning-shape";
        const text = "WS progressing well. Storage no response yet. Wait.";
        const history: CoreMessage[] = [upstreamReasoning("h_b25fac211a65a6c1", text, 6), plainMsg(1)];
        shadow.record(mkLegacySession(sid, [...history]));
        assert.equal(shadow.stats.verifySamples, 1);
        assert.equal(shadow.stats.verifyDrift, 0);

        // Client replay of the same logical turn: new wire shape + position stamps.
        history[0] = replayedReasoning("h_b25fac211a65a6c1", text, 41);
        history.push(plainMsg(2));
        shadow.record(mkLegacySession(sid, [...history]));
        assert.equal(shadow.stats.deltaIngests, 1, "boundary identity match still takes the O(1) delta fast path");

        while (shadow.stats.verifySamples < 2) {
            history.push(plainMsg(history.length + 10));
            shadow.record(mkLegacySession(sid, [...history]));
        }
        assert.equal(shadow.stats.verifySamples, 2);
        assert.equal(shadow.stats.verifyDrift, 0, "sampled verify must not drift on equivalent reasoning wire shapes");
        assert.equal(shadow.stats.lastError, null);
    } finally {
        shadow?.close();
        rmBestEffort(dir);
    }
});

test("UnifiedShadow: wireIndex/ledgerSeq stamp churn on the boundary row produces zero DIGEST DRIFT and clears healed lastError", () => {
    const dir = tmpdir("bili-shadow-wireindex-");
    let shadow: UnifiedShadow | null = null;
    try {
        shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow", BILI_ROLLOUT_EGRESS_PLANE: "0" }, (r) => r as LegacySessionLike);
        assert.ok(shadow);

        const sid = "sess-wireindex";
        let history: CoreMessage[] = [plainMsg(0), plainMsg(1)];
        shadow.record(mkLegacySession(sid, [...history]));
        assert.equal(shadow.stats.verifyDrift, 0);

        // A host edit now invalidates the prefix immediately. Induce actual
        // read-back drift by replacing the stored bytes behind an existing key.
        const db = openSqliteDatabase(path.join(dir, "index.db")).db;
        try {
            const row = db.prepare("SELECT hash, bytes FROM content WHERE hash=(SELECT content_hash FROM messages WHERE session_id=? ORDER BY seq LIMIT 1)").get(sid) as { hash: string; bytes: Uint8Array };
            db.prepare("UPDATE content SET bytes=? WHERE hash=?").run(Buffer.from(JSON.stringify({ ...plainMsg(0), text: "tampered" })), row.hash);
            for (let i = 0; i < VERIFY_EVERY_INGESTS; i++) {
                history.push(plainMsg(history.length + 10));
                shadow.record(mkLegacySession(sid, [...history]));
            }
            assert.equal(shadow.stats.verifyDrift, 1);
            assert.ok(shadow.stats.lastError?.startsWith("digest drift for "));
            db.prepare("UPDATE content SET bytes=? WHERE hash=?").run(row.bytes, row.hash);
            assert.equal(shadow.record(mkLegacySession(sid, history)), true);
            assert.equal(shadow.stats.lastError, null);
            assert.ok(!shadow.driftedSessions.has(sid));
        } finally { db.close(); }
        // Re-open a fresh shadow instance (like restarting the live service)
        // and verify that wireIndex/ledgerSeq stamp churn alone never drifts.
        shadow.close();
        shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow", BILI_ROLLOUT_EGRESS_PLANE: "0" }, (r) => r as LegacySessionLike);
        assert.ok(shadow);
        assert.equal(shadow.stats.lastError, null);
        shadow.record(mkLegacySession(sid, [plainMsg(0), plainMsg(1)]));
        assert.equal(shadow.stats.verifyDrift, 0);
        shadow.record(mkLegacySession(sid, [plainMsg(0), { ...plainMsg(1), wireIndex: 77, ledgerSeq: 999 } as CoreMessage]));
        const deltasBeforeStamps = shadow.stats.deltaIngests;
        shadow.record(mkLegacySession(sid, [plainMsg(0), { ...plainMsg(1), wireIndex: 77, ledgerSeq: 999 } as CoreMessage, { ...plainMsg(2), wireIndex: 88, ledgerSeq: 1000 } as CoreMessage]));
        assert.ok(shadow.stats.deltaIngests > deltasBeforeStamps, "position-stamp-only boundary change still takes delta");
        assert.equal(shadow.stats.verifyDrift, 0, "position stamps alone must never cause digest drift");
    } finally {
        shadow?.close();
        rmBestEffort(dir);
    }
});
