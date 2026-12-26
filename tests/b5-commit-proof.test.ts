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
