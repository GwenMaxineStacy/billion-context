import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BiliMessage } from "acp-kernel/wire";
import { createSession, snapshotMessages } from "../src/session.ts";
import { SessionStore } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { VERIFY_EVERY_INGESTS } from "../src/storage/shadow.ts";
import { rmrf } from "./tmp-rm.ts";

for (const writer of ["off", "on"]) test(`a metadata-only commit cannot prove a recoverable transcript or raw image (jsonWriter=${writer})`, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "core-only-proof-"));
    const env = process.env;
    process.env = { ...env, BILI_PERSIST: "1", BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_STORAGE_UNIFIED: "full" };
    delete process.env.BILI_TEST_FORCE_FULL_DDL;
    process.env.BILI_STORAGE_JSON_WRITER = writer;
    const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    t.after(async () => {
        await store.closeQuietlyAsync();
        process.env = env;
        rmrf(dir);
    });
    const session = createSession("core-only");
    session.inFlight = 1;
    const data = Buffer.alloc(65536, 21).toString("base64");
    const messages: BiliMessage[] = [{ id: "img", role: "user", text: "[image]", contentType: "text",
        rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data } } }];
    snapshotMessages(session, messages);
    store.ingestRowsNow(session);
    const canRead = store.unifiedReads();
    await store.closeQuietlyAsync();
    const disk = UnifiedStore.open(path.join(dir, "index.db"), undefined, { legacyTables: false });
    try {
        assert.equal(disk.hasLegacyTables(), false);
        assert.ok(disk.getSessionRow(session.id), "the core session row did commit");
        assert.equal(disk.getMessages(session.id).length, 0);
    } finally { disk.close(); }
    assert.equal(session.lastMessagesMediaSpilled, false);
    assert.equal(session.lastMessages === messages, true);
    assert.equal(canRead, false);
});

for (const route of ["ingest", "flush", "debounce"] as const) {
    test(`failed SQLite ${route} preserves retryable raw media and cannot claim durability`, async (t) => {
        const dir = mkdtempSync(path.join(tmpdir(), "bili-ingest-media-"));
        const env = { ...process.env };
        process.env.BILI_PERSIST = "1";
        delete process.env.BILI_STORAGE_UNIFIED;
        delete process.env.BILI_STORAGE_JSON_WRITER;
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        t.after(() => {
            store.closeQuietly();
            for (const k of ["BILI_PERSIST", "BILI_STORAGE_UNIFIED", "BILI_STORAGE_JSON_WRITER"]) {
                if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
            }
            rmrf(dir);
        });
        const session = createSession("media-retry-" + route);
        session.inFlight = 1;
        const data = Buffer.alloc(65536, 42).toString("base64");
        const source = { type: "base64", media_type: "image/png", data };
        const messages: BiliMessage[] = [{ id: "img1", role: "user", text: "[image]", contentType: "text", rawAnthropicBlock: { type: "image", source } }];
        snapshotMessages(session, messages);
        const original = session.lastMessages;
        const fail = t.mock.method(UnifiedStore.prototype, "ingestSession", () => { throw new Error("injected write failure"); });
        if (route === "ingest") {
            store.ingestRowsNow(session);
        } else if (route === "flush") {
            assert.equal((await store.flushSessionNow(session)).ok, false);
        } else {
            store.scheduleSave(session);
            assert.equal(await store.afterNextFlush(session.id), false);
        }
        assert(fail.mock.callCount() > 0);
        assert.notEqual(session.lastMessagesMediaSpilled, true);
        assert.equal(session.lastMessages === original, true);
        assert.equal((session.lastMessages?.[0] as BiliMessage).rawAnthropicBlock, messages[0]!.rawAnthropicBlock);
        fail.mock.restore();
        store.ingestRowsNow(session);
        assert.equal(session.lastMessagesMediaSpilled, true);
        const reopened = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const rows = reopened.getMessages(session.id);
            assert.equal(rows.length, 1);
            assert.deepEqual(JSON.parse(rows[0]!.content).rawAnthropicBlock.source, source);
        } finally {
            reopened.close();
        }
    });
}

for (const mutate of [false, true]) {
    test(`after the SQLite spill a sampled save checks the actual media and live fields (text edit=${mutate})`, async (t) => {
        const env = process.env;
        process.env = { ...env, BILI_PERSIST: "1", BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_ROLLOUT_EGRESS_PLANE: "0" };
        t.after(() => { process.env = env; });
        const dir = mkdtempSync(path.join(tmpdir(), "bili-media-proof-"));
        const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
        t.after(() => { store.closeQuietly(); rmrf(dir); });
        const session = createSession("image-proof");
        session.inFlight = 1;
        const url = "data:image/png;base64," + "Y".repeat(65536);
        const messages: BiliMessage[] = [
            { id: "photo", role: "user", text: "[image]", contentType: "text", rawResponseImagePart: { type: "input_image", image_url: url } },
            { id: "answer", role: "assistant", text: "ok", contentType: "text" },
        ];
        snapshotMessages(session, messages);
        store.ingestRowsNow(session);
        const shadow = store["shadow"]!;
        assert.equal(shadow.stats.verifySamples, 1);
        assert.equal(session.lastMessagesMediaSpilled, true);
        const resident = session.lastMessages![0]!;
        assert.equal(Object.hasOwn(resident, "rawResponseImagePart"), false);
        if (mutate) resident.text = "different text";
        for (let i = 0; i < VERIFY_EVERY_INGESTS; ++i) store.ingestRowsNow(session);
        assert.equal(shadow.stats.verifySamples, 2);
        assert.equal(shadow.stats.verifyDrift, mutate ? 1 : 0);
        assert.equal(shadow.driftedSessions.has(session.id), mutate);
    });
}

for (const fault of ["drift", "retired", "changed", "corrupt", "truncated", "idle", "clone", "plugin", "peer", "equal-peer", "equal-media-peer", "cold-corrupt", "small", "text"]) {
    test("a projected transcript keeps its own ordered raw generation: " + fault, async t => {
        const env = process.env;
        process.env = { ...env, BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_ROLLOUT_EGRESS_PLANE: "0", BILI_PERSIST_TAIL_TOKENS: "1" };
        const dir = mkdtempSync(path.join(tmpdir(), "generation-"));
        const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
        t.after(async () => { await store.closeQuietlyAsync(); process.env = env; rmrf(dir); });
        const session = createSession("tail-proof", { protocol: "responses" });
        session.inFlight = 1;
        const raw: BiliMessage[] = [
            { id: "first", role: "user", text: "[image]", contentType: "text",
                rawResponseImagePart: { type: "input_image", image_url: "data:image/png;base64," + Buffer.alloc(fault === "small" ? 2048 : 16384, 5).toString("base64") } },
            { id: "last", role: "assistant", text: "a tail too long to fit", contentType: "text" },
        ];
        if (fault === "text" || fault === "peer" || fault === "equal-peer") raw[0] = { id: "first", role: "user", text: "plain", contentType: "text" };
        if (fault === "plugin") {
            session.metadata.publicSnapshotRetained = true;
            session.pluginSnapshot = structuredClone(raw);
        }
        snapshotMessages(session, raw);
        store.ingestRowsNow(session);
        const shadow = store["shadow"]!;
        const db = shadow["sync"]!["db"];
        if (fault === "cold-corrupt") {
            db.prepare("UPDATE content SET bytes=? WHERE hash IN (SELECT media_hash FROM message_media)").run(Buffer.from("damaged"));
        }
        const live = store.loadSync(session.id, session.meta, "resident")!;
        assert.ok(live);
        if (fault === "small") {
            assert.deepEqual(live.lastMessages, raw);
            const cp = await store.createReplica(session.id, { resident: live });
            assert.deepEqual(JSON.parse((await shadow.checkpointStateAsync(cp.cp_id)).stateJson).messages, raw);
            return;
        }
        if (fault === "peer" || fault === "equal-peer" || fault === "equal-media-peer") {
            const peer = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
            try {
                const later = peer.loadSync(session.id)!;
                later.inFlight = 1;
                later.stats.requests++;
                snapshotMessages(later, [...raw, { id: "new", role: "assistant", text: "new", contentType: "text" }]);
                if (fault !== "peer") {
                    live.inFlight = 1;
                    live.stats.requests++;
                    snapshotMessages(live, [...raw, { id: "rival", role: "assistant", text: "rival", contentType: "text" }]);
                    assert.equal(live.stats.requests, later.stats.requests);
                    assert.equal(live.state.nextBlockId, later.state.nextBlockId);
                }
                await peer.writeNow(later);
                await assert.rejects(store.writeNow(live), /projection not committed/);
                if (fault !== "peer") {
                    snapshotMessages(live, [...live.lastMessages!]);
                    await assert.rejects(store.writeNow(live), /projection not committed/);
                }
                assert.equal(peer.loadSync(session.id)?.lastMessages?.at(-1)?.id, "new");
            } finally { await peer.closeQuietlyAsync(); }
            return;
        }
        if (fault === "plugin") {
            session.inFlight = 0;
            store["foldResidentTail"](session);
            session.metadata.update = true;
            await store.writeNow(session);
            const restored = store.loadSync(session.id)!;
            assert.equal(restored.metadata.update, true);
            assert.deepEqual(restored.pluginSnapshot, raw);
            assert.deepEqual(restored.lastMessages, raw);
            return;
        }
        if (fault === "text") {
            const cp = await store.createReplica(session.id, { resident: live });
            const frozen = JSON.parse((await shadow.checkpointStateAsync(cp.cp_id)).stateJson);
            assert.deepEqual(frozen.messages, raw);
            return;
        }
        assert.ok(live.lastMessagesMediaSpilled);
        live.inFlight = 1;
        if (fault === "drift") shadow.driftedSessions.add(session.id);
        if (fault === "retired") db.prepare("UPDATE messages SET retired_at=1 WHERE msg_id='first'").run();
        if (fault === "changed") db.prepare("UPDATE sessions SET tail_json=json_set(tail_json,'$.tailSeqs',json('[2,1]'))").run();
        if (fault === "corrupt") db.prepare("UPDATE content SET bytes=? WHERE hash IN (SELECT media_hash FROM message_media)").run(Buffer.from("damaged"));
        if (fault === "idle") {
            live.inFlight = 0;
            store["foldResidentTail"](live);
        }
        if (fault === "clone") live.lastMessages = structuredClone(live.lastMessages);
        const copy = () => store.createReplica(session.id, { resident: live });
        if (fault === "drift" || fault === "retired" || fault === "changed") {
            await assert.rejects(store.writeNow(live), /projection not committed/);
            if (fault === "drift") assert.deepEqual(store.loadSync(session.id)?.lastMessages, raw);
            return;
        }
        if (fault === "corrupt" || fault === "cold-corrupt") {
            await assert.rejects(copy(), /media|transcript/i);
            await assert.rejects(store.createReplica(session.id), /media|transcript/i);
            return;
        }
        const cp = await copy();
        const frozen = JSON.parse((await shadow.checkpointStateAsync(cp.cp_id)).stateJson);
        assert.deepEqual(frozen.messages, raw);
        assert.equal(frozen.messagesFolded, false);
    });
}

test("a replay does not load a second copy of historical images into the resident pool", async (t) => {
    const env = process.env;
    process.env = { ...env, BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_ROLLOUT_EGRESS_PLANE: "0" };
    const dir = mkdtempSync(path.join(tmpdir(), "cold-media-"));
    const writer = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    let reader: SessionStore | undefined;
    t.after(async () => {
        await reader?.closeQuietlyAsync();
        await writer.closeQuietlyAsync();
        process.env = env;
        rmrf(dir);
    });
    const session = createSession("cold-images", { protocol: "responses" });
    session.inFlight = 1;
    const raw: BiliMessage[] = Array.from({ length: 66 }, (_, i): BiliMessage => {
        const inline = { type: "input_image" as const, image_url: "data:image/png;base64," + Buffer.alloc(32768, i).toString("base64") };
        const remote = { type: "input_image", image_url: "https://example.invalid/photo" + (i % 3 ? "" : "?sig=temporary") };
        return {
            id: "img" + i, role: "user", text: "[image]", contentType: "text",
            ...(i % 2 ? { rawResponseImagePart: inline } : {
                rawResponsesItem: { role: "user", content: i % 4 ? [remote, inline] : [inline, remote] },
            }),
        };
    });
    raw.push({ id: "last", role: "user", text: "keep my caption", contentType: "text" });
    snapshotMessages(session, raw);
    writer.ingestRowsNow(session);
    const expected = session.lastMessages!;
    assert.equal(session.lastMessagesMediaSpilled, true);
    await writer.closeQuietlyAsync();

    reader = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    const reads = t.mock.method(reader["shadow"]!["sync"]! as any, "getContent");
    const before = process.resourceUsage().maxRSS;
    const live = await reader.loadAsync(session.id, session.meta, "resident");
    t.diagnostic("process peak RSS (KiB) before/after resident replay " + before + "/" + process.resourceUsage().maxRSS +
        ", getContent calls " + reads.mock.callCount());
    assert.ok(live);
    assert.equal(live.lastMessagesMediaSpilled, true);
    assert.equal(live.lastMessagesFolded, false);
    assert.deepEqual(live.lastMessages, expected, "same accounting, roles and IDs as a committed hot tail");
    assert.equal(reads.mock.callCount(), 0, "reading a projection must not hydrate all 66 payloads");
    reads.mock.restore();
    live.inFlight = 1;
    live.stats.requests++;
    await reader.writeNow(live);
    const shadow = reader["shadow"]!;
    assert.equal(shadow.stats.verifyDrift, 0);
    assert.ok(shadow.stats.verifyOk > 0);
    assert.deepEqual(reader.loadSync(session.id)?.lastMessages, raw);
    assert.deepEqual((await reader.loadAsync(session.id))?.lastMessages, raw);
    const cp = await reader.createReplica(session.id, { resident: live });
    const replica = JSON.parse((await shadow.checkpointStateAsync(cp.cp_id)).stateJson);
    assert.deepEqual(replica.messages, raw, "a frozen copy owns all of its pixels");
    shadow.driftedSessions.add(session.id);
    await assert.rejects(reader.writeNow(live), /projection not committed/);
    assert.deepEqual(reader.loadSync(session.id)?.lastMessages, raw, "a failed preserve must never replace raw bytes with accounting notes");
    const replacement = raw.slice(-1);
    snapshotMessages(live, replacement);
    assert.equal(live.lastMessagesMediaSpilled, false);
    await reader.writeNow(live);
    assert.deepEqual(reader.loadSync(session.id)?.lastMessages, replacement);
});
