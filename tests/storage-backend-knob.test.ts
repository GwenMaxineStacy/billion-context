import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveBackendName, backendSelectionNotice, selectedBackendRaw, openBackend, listBackendNames } from "../src/storage/backend.ts";

/** Pure local SQLite storage backend selection contract. */

test("listBackendNames exposes sqlite only", () => {
    assert.deepEqual(listBackendNames(), ["sqlite"]);
});

test("resolveBackendName: unknown or removed backends fall back to sqlite", () => {
    assert.equal(resolveBackendName({ BILI_STORAGE_BACKEND: "sqlite" }, undefined), "sqlite");
    assert.equal(resolveBackendName(undefined, undefined), "sqlite");
    assert.equal(resolveBackendName({ BILI_STORAGE_BACKEND: "" }, ""), "sqlite");
    assert.equal(resolveBackendName({ BILI_STORAGE_BACKEND: "mysql" }, "sqlite"), "sqlite");
    assert.equal(resolveBackendName({ BILI_STORAGE_BACKEND: "oracle" }, undefined), "sqlite");
});

test("backendSelectionNotice: silent on sqlite, explicit on removed or unknown names", () => {
    assert.equal(backendSelectionNotice("sqlite"), undefined);
    const mysqlNotice = backendSelectionNotice("mysql");
    assert.ok(mysqlNotice && mysqlNotice.includes("mysql") && mysqlNotice.includes("sqlite"));
    assert.ok(backendSelectionNotice("oracle")!.includes("oracle"));
});

test("openBackend: sqlite opens; non-sqlite throws with valid backend list", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-backend-knob-"));
    try {
        const b = await openBackend("sqlite", path.join(dir, "index.db"));
        await b.close();

        await assert.rejects(() => openBackend("mysql", ""), (err: unknown) => {
            const msg = String((err as Error).message);
            return msg.includes("mysql") && msg.includes("sqlite");
        });

        await assert.rejects(() => openBackend("oracle", path.join(dir, "index.db")), (err: unknown) => {
            const msg = String((err as Error).message);
            return msg.includes("oracle") && msg.includes("sqlite");
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("lane-boot notice composition: raw non-sqlite selection is never silent", () => {
    const unknown = backendSelectionNotice(selectedBackendRaw({ BILI_STORAGE_BACKEND: "oracle" }, undefined));
    assert.ok(unknown && unknown.includes("oracle") && unknown.includes("valid"));
    assert.equal(backendSelectionNotice(selectedBackendRaw(undefined, undefined)), undefined);
    assert.equal(backendSelectionNotice(selectedBackendRaw({ BILI_STORAGE_BACKEND: "  SQLITE  " }, "mysql")), undefined);
});
