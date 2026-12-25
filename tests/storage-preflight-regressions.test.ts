import { test } from "node:test";
import * as assert from "node:assert/strict";
import { egressReplay } from "../src/storage/egress-state.ts";
import { adoptContentStore } from "../src/store.ts";
import { lazyContentStore } from "../src/session.ts";
import type { Session } from "../src/session.ts";
import type { MessageContentStore } from "acp-kernel";

test("egressReplay carries sysIn through insert and update ops", () => {
    const inserted = egressReplay([], [
        {
            type: "I",
            rid: 1,
            msgid: "sys-1",
            after: null,
            tokens: 3,
            typeTag: "text",
            bytes: "{\"text\":\"assembled\"}",
            sysIn: "raw system prompt",
        },
    ]);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0]?.sysIn, "raw system prompt");

    const updated = egressReplay(inserted, [
        {
            type: "U",
            rid: 1,
            msgid: "sys-1",
            bytes: "{\"text\":\"updated\"}",
            sysIn: "new raw system prompt",
        },
    ]);
    assert.equal(updated[0]?.sysIn, "new raw system prompt");

    const preserved = egressReplay(updated, [
        { type: "U", rid: 1, msgid: "sys-1", bytes: "{\"text\":\"updated again\"}" },
    ]);
    assert.equal(preserved[0]?.sysIn, "new raw system prompt");
});

test("adoptContentStore same-store fast path does not touch a folded proxy", () => {
    let loads = 0;
    const folded = lazyContentStore("same-store", () => {
        loads++;
        return null;
    }, new Set(["m00001"]));
    const session = { id: "same-store", contentStore: folded } as unknown as Session;
    assert.doesNotThrow(() => adoptContentStore(session, folded));
    assert.equal(loads, 0);
    assert.equal(session.contentStore, folded);
});

test("lazyContentStore hasRef answers from known refs without hydrating", () => {
    let loads = 0;
    const folded = lazyContentStore("known-refs", () => {
        loads++;
        return { version: 1, byHash: { h: "payload" }, byRef: { m00001: { hash: "h" } } } as unknown as MessageContentStore;
    }, new Set(["m00001"]));
    assert.equal(folded.hasRef?.("m00001"), true);
    assert.equal(folded.hasRef?.("m00002"), false);
    assert.equal(loads, 0);
});
