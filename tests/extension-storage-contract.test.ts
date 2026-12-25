import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedStore } from "../src/storage/store.ts";

const LIMIT = 4 * 1024 * 1024;

test("SQLite extension limits measure UTF-8 bytes before changing the existing value", () => {
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = mkdtempSync(join(tmpdir(), "extension-bytes-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        store.setKv("test", "value", "keep");
        const multibyte = "界".repeat(Math.ceil(LIMIT / 3));
        assert.throws(() => store.setKv("test", "value", multibyte), /exceeds.*bytes/);
        assert.equal(store.getKv("test", "value"), "keep");
        store.setKv("test", "boundary", "a".repeat(LIMIT - 2));
        assert.equal((store.getKv("test", "boundary") as string).length, LIMIT - 2);
        assert.throws(() => store.setKv("test", "boundary", "a".repeat(LIMIT - 1)), /exceeds.*bytes/);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
    }
});
