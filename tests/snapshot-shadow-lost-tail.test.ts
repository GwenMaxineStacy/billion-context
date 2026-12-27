process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "shadow";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import { maybeSnapshotView, classifyShadowForTest } from "../src/server/snapshot-render.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(tmpdir(), "bili-snap-shadow-")), "no-config.json");
process.env.BILI_ROLLOUT_SNAPSHOT_RENDER = "0";
process.env.BILI_SNAPSHOT_SHADOW = "1";

function msg(id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage {
    return { id, role, contentType: "text", text } as BiliMessage;
}

let nextId = 0;

function render(blocks: { blockId: string; active: boolean; effectiveMessageIds: string[] }[], client: BiliMessage[], rows: BiliMessage[]): Session {
    const rawRows = rows.map((m, i) => ({ seq: i + 1, msgId: m.id, content: JSON.stringify(m) }));
    const inWindow = (seq: number, intervals: readonly [number, number][]) => intervals.some(([a, b]) => seq >= a && seq <= b);
    const fake = {
        unifiedTailSeqs: () => rawRows.map((r) => r.seq),
        unifiedTailViewRows: () => rawRows,
        unifiedMessageIdRows: () => rawRows.map(({ seq, msgId }) => ({ seq, msgId })),
        unifiedUncoveredRows: (_id: string, intervals: readonly [number, number][]) => rawRows.filter((r) => !inWindow(r.seq, intervals)),
    };
    _setStoreForTest(fake as unknown as SessionStore);
    nextId++;
    const session = { id: `sess-shadow-${nextId}`, state: { blocks }, metadata: {} } as unknown as Session;
    const view = maybeSnapshotView(session, client, { sessionId: session.id }).view;
    assert.equal(view, client, "shadow lane must never alter outbound bytes");
    return session;
}

test("classifier keeps pure lost-tail contract when no transcript context is supplied", () => {
    const c = classifyShadowForTest({
        view: [msg("h_r1", "a"), msg("h_r2", "b")],
        clientMsgs: [msg("h_r1", "a"), msg("h_r2", "b"), msg("h_m1", "c"), msg("h_m2", "d"), msg("h_t1", "e")],
        coveredClientIds: new Set(["h_r1", "h_r2"]),
    });
    assert.equal(c.lostTail, 3);
});

test("snapshot-shadow: host-rewritten messages below the seam are not mechanical lost-tail", () => {
    const rows: BiliMessage[] = [];
    for (let i = 0; i < 12; i++) rows.push(msg(`h_${i}`, `message ${i}`));
    const covered = new Set(["h_0", "h_1", "h_2"]);
    const client = rows.map((m) => ({ ...m }));
    // Host re-keys a folded message and rewrites two uncovered messages while
    // the chain remains anchored on the unchanged tail.
    client[1] = msg("h_rekeyed_1", "message 1");
    client[5] = msg("h_replaced_5", "rewritten 5");
    client[6] = msg("h_replaced_6", "rewritten 6");

    const session = render([{ blockId: "b1", active: true, effectiveMessageIds: [...covered] }], client, rows);
    const blob = session.metadata["snapshotShadow"] as { errors: number; lastClass: string; lastErrors?: string[] };
    assert.equal(blob.lastClass, "watch", `expected clean shadow observation, got ${JSON.stringify(blob)}`);
    assert.equal(blob.errors, 0);
    assert.equal(blob.lastErrors, undefined);
});

test("snapshot-shadow: a genuine server-side loss of a renderable transcript row is still reported", () => {
    // Client vouches for h_0..h_11; the stored transcript still has every row
    // except h_5 (dropped by the server), so classifyShadowForTest sees a
    // client message absent from the would-be view that has no transcript
    // backing and no fold coverage — a genuine mechanical loss.
    const rows: BiliMessage[] = [];
    for (let i = 0; i < 12; i++) rows.push(msg(`h_${i}`, `message ${i}`));
    const covered = new Set(["h_0", "h_1", "h_2"]);
    const client = rows.map((m) => ({ ...m }));
    const fakeRows = rows.filter((m) => m.id !== "h_5");
    const rawRows = fakeRows.map((m, i) => ({ seq: i + 1, msgId: m.id, content: JSON.stringify(m) }));
    const fake = {
        unifiedTailSeqs: () => rawRows.map((r) => r.seq),
        unifiedTailViewRows: () => rawRows,
        unifiedMessageIdRows: () => rawRows.map(({ seq, msgId }) => ({ seq, msgId })),
        unifiedUncoveredRows: () => rawRows,
    };
    _setStoreForTest(fake as unknown as SessionStore);
    nextId++;
    const session = { id: `sess-shadow-real-${nextId}`, state: { blocks: [{ blockId: "b1", active: true, effectiveMessageIds: [...covered] }] }, metadata: {} } as unknown as Session;
    assert.equal(maybeSnapshotView(session, client, { sessionId: session.id }).view, client);
    const blob = session.metadata["snapshotShadow"] as { errors: number; lastClass: string; lastErrors?: string[] };
    // h_5 was never in the stored transcript, so the snapshot lane cannot be
    // blamed for it (the legacy path would also render only what it had).
    assert.equal(blob.lastClass, "watch");
    const c = classifyShadowForTest({
        view: [],
        clientMsgs: [msg("h_5", "message 5")],
        coveredClientIds: covered,
        prefixIds: new Set<string>(),
        prefixSigs: new Set<string>(),
    });
    assert.equal(c.lostTail, 0, "host-injected message with no stored row has no transcript evidence of loss");

    const storedPrefix = new Set<string>(["h_5"]);
    const realLoss = classifyShadowForTest({
        view: [msg("h_0", "message 0")],
        clientMsgs: [msg("h_5", "message 5")],
        coveredClientIds: covered,
        prefixIds: storedPrefix,
        prefixSigs: new Set<string>(["user|text||message 5"]),
    });
    assert.equal(realLoss.lostTail, 1, "a stored renderable row missing from the view is a true lost tail");
});

test("snapshot-shadow: covered messages re-keyed or dropped by the host count as suppressed, not lost", () => {
    const rows: BiliMessage[] = [];
    for (let i = 0; i < 8; i++) rows.push(msg(`h_${i}`, `message ${i}`));
    const client = rows.map((m) => ({ ...m }));
    client[1] = msg("h_rekeyed_1", "message 1");
    client.splice(2, 1); // host deleted covered h_2
    const session = render([{ blockId: "b1", active: true, effectiveMessageIds: ["h_0", "h_1", "h_2"] }], client, rows);
    const blob = session.metadata["snapshotShadow"] as { errors: number; lastClass: string };
    assert.equal(blob.lastClass, "watch");
    assert.equal(blob.errors, 0);
});

test("snapshot-shadow: dropped live tail messages at/above clientJoin are NEVER masked as host rewrites", () => {
    const client = [msg("h_0", "ok"), msg("h_1", "body 1"), msg("h_2", "body 2"), msg("h_tail_new", "ok")];
    const covered = new Set(["h_0"]);
    const c = classifyShadowForTest({
        view: [msg("h_1", "body 1"), msg("h_2", "body 2")],
        clientMsgs: client,
        coveredClientIds: covered,
        coveredClientSigCounts: new Map([["user|text||ok", 1]]),
        clientJoin: 3,
        prefixIds: new Set(["h_1", "h_2"]),
        prefixSigs: new Set(["user|text||body 1", "user|text||body 2"]),
    });
    assert.equal(c.lostTail, 1, "uncovered tail message above clientJoin must report lostTail even if its text matches a covered message");
    assert.equal(c.suppressed, 1, "covered h_0 still counts as suppressed");
});

test("snapshot-shadow: a brand-new tail message repeating earlier text does not hijack the seam and drop stored rows", () => {
    const rows: BiliMessage[] = [
        msg("h_0", "u0"),
        msg("h_1", "a0", "assistant"),
        msg("h_2", "u1"),
        msg("h_3", "same reply", "assistant"),
        msg("h_4", "u2"),
        msg("h_5", "same reply", "assistant"),
        msg("h_6", "u3"),
    ];
    // Brand-new assistant reply h_7 repeats "same reply" and h_8 is new user turn.
    const client: BiliMessage[] = [...rows, msg("h_7", "same reply", "assistant"), msg("h_8", "u4")];
    const session = render([{ blockId: "b1", active: true, effectiveMessageIds: ["h_0", "h_1"] }], client, rows);
    const blob = session.metadata["snapshotShadow"] as { errors: number; lastClass: string; lastErrors?: string[] };
    assert.equal(blob.lastClass, "watch", `seam must anchor on exact h_6, not hijack onto h_5: ${JSON.stringify(blob)}`);
    assert.equal(blob.errors, 0);
});
