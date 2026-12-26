import { test } from "node:test";
import assert from "node:assert/strict";
import {
    _resetKeepaliveForTest, _setKeepaliveSchedulerForTest,
    keepaliveStatusFor, noteSuccessfulForward,
} from "../src/cache-keepalive.ts";

test("keepalive checks rotation before the byte cap, preserving only same-key snapshots", () => {
    const enabled = process.env.BILI_CACHE_KEEPALIVE;
    const pending = new Set<unknown>();
    process.env.BILI_CACHE_KEEPALIVE = "1";
    _resetKeepaliveForTest();
    _setKeepaliveSchedulerForTest({
        schedule: (fn) => { pending.add(fn); return fn; },
        cancel: (id) => pending.delete(id),
    });
    const sid = "oversized";
    const arm = (key: string, wireBody: string) => noteSuccessfulForward({
        sessionId: sid, protocol: "anthropic", reqMethod: "POST",
        sidePassthrough: false, resignLane: false, wireBody,
        upstreamUrl: "https://example.invalid/v1/messages",
        headers: { "x-api-key": key }, dispatcher: undefined, routes: undefined,
    });
    try {
        const small = '{"messages":[],"cache_control":{"type":"ephemeral"}}';
        const oversized = '{"messages":[],"system":"' + "x".repeat(64 * 1024 * 1024) + '"}';
        arm("a", small);
        const first = keepaliveStatusFor(sid);
        assert.ok(first);
        arm("a", '{"messages":[]}');
        arm("a", oversized);
        assert.deepEqual(keepaliveStatusFor(sid), first);
        assert.equal(pending.size, 1);
        arm("b", oversized);
        assert.equal(keepaliveStatusFor(sid), undefined);
        assert.equal(pending.size, 0);
        arm("b", small);
        assert.equal(pending.size, 1);
        arm("c", '{"system":"' + "字".repeat(22_369_622) + '","messages":[],"cache_control":{"type":"ephemeral"}}');
        assert.equal(keepaliveStatusFor(sid), undefined);
        assert.equal(pending.size, 0);
    } finally {
        _resetKeepaliveForTest();
        if (enabled === undefined) delete process.env.BILI_CACHE_KEEPALIVE;
        else process.env.BILI_CACHE_KEEPALIVE = enabled;
    }
});
