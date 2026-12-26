import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { responsesToCoreWithToolImages, patchResponsesInputWithToolImages } from "../src/responses-tool-output.ts";
import { stripLargeMediaSidecars } from "../src/image-note.ts";
import { rememberPluginMessages } from "../src/plugin.ts";
import { getSession } from "../src/session.ts";
import { _setStoreForTest, SessionStore } from "../src/persist.ts";
import { buildIncomingImageIndexFromCores } from "../src/image-restore.ts";
import { identitySig } from "../src/server/snapshot-render.ts";
import { rmrf } from "./tmp-rm.ts";

const dir = mkdtempSync(join(tmpdir(), "bili-resident-"));
process.env.XDG_STATE_HOME = dir;
process.env.XDG_DATA_HOME = dir;
_setStoreForTest(new SessionStore({ enabled: false, dir }));
test.after(() => rmrf(dir));

function project(bytes: string) {
    return responsesToCoreWithToolImages({
        model: "test",
        input: [{ type: "message", role: "user", content: [
            { type: "input_text", text: "caption" },
            { type: "input_image", image_url: "data:image/png;base64," + bytes },
        ] }],
    });
}

// JSON and for…in skip Symbol properties. A detached caption must not
// indirectly keep an entire group of sibling images reachable.
function reachableImageBytes(root: unknown): number {
    const todo = [root];
    const seen = new Set<object>();
    let n = 0;
    while (todo.length) {
        const obj = todo.pop();
        if (obj === null || typeof obj !== "object" || seen.has(obj)) continue;
        seen.add(obj);
        for (const k of Reflect.ownKeys(obj)) {
            const v = Reflect.get(obj, k);
            if (typeof v === "string" && v.startsWith("data:image/")) n += v.length;
            else if (v !== null && typeof v === "object") todo.push(v);
        }
    }
    return n;
}

test("resident copies detach projection ownership even when the only survivor is a caption", () => {
    const p = project("A".repeat(9 * 1024 * 1024));
    const [caption, image] = p.msgs;
    assert.ok(caption && image?.imagePart);
    const patched = patchResponsesInputWithToolImages(p, p.msgs);
    const s = getSession("media");
    rememberPluginMessages(s.id, [caption], p.msgs);
    const pm = s.transient?.pluginMessages;
    assert.ok(pm);
    assert.equal(reachableImageBytes(pm.processed), 0);
    assert.equal(reachableImageBytes(pm.original), 0);
    assert.equal(reachableImageBytes(stripLargeMediaSidecars([caption])), 0);
    const trimmed = stripLargeMediaSidecars(p.msgs);
    assert.equal(reachableImageBytes(trimmed), 0);
    assert.deepEqual(trimmed.map(m => m.id), p.msgs.map(m => m.id));
    assert.deepEqual(patchResponsesInputWithToolImages(p, p.msgs), patched);
    assert.ok(reachableImageBytes(p.msgs) > 9 * 1024 * 1024);
    const small = project("AQID").msgs;
    rememberPluginMessages(s.id, small, small);
    assert.ok(reachableImageBytes(s.transient?.pluginMessages?.processed) > 0);
});

test("an image in a split Responses carrier contributes its bytes to the WS anchor", () => {
    const img = (v: string) => project(v).msgs[1]!;
    assert.notEqual(identitySig(img("AQID")), identitySig(img("AQIE")));
    assert.equal(identitySig(img("AQID")), identitySig(img("AQID")));
});

test("spill cache does not replace changed content under a stable host id with the old image", () => {
    const s = getSession("stable");
    const image = (mid: string) => "A".repeat(48) + mid + "A".repeat(48);
    function spill(b64: string) {
        const msg = { ...project(b64).msgs[1]!, id: "stable" };
        s.state.messageRefs.byRaw[msg.id] = "m00001";
        const entry = buildIncomingImageIndexFromCores([msg], s.state, s.id).get("m00001")?.[0];
        assert.ok(entry);
        assert.deepEqual(readFileSync(entry.path), Buffer.from(b64, "base64"));
        return entry;
    }
    const first = spill(image("AAAA"));
    assert.equal(spill(image("AAAA")).path, first.path);
    assert.notEqual(spill(image("BBBB")).path, first.path);
});

test("public snapshot cap counts serialized UTF-8, applies to append and replace, and zero disables it", () => {
    const s = getSession("fork");
    s.metadata.pluginAgent = "pi";
    const env = process.env.BILI_PUBLIC_SNAPSHOT_CAP_BYTES;
    const a: CoreMessage = { id: "u", role: "user", contentType: "text", text: "世界".repeat(40) };
    const b = { ...a, id: "v" };
    const save = (limit: number, messages: CoreMessage[]) => {
        process.env.BILI_PUBLIC_SNAPSHOT_CAP_BYTES = String(limit);
        rememberPluginMessages(s.id, messages, messages);
        return s.pluginSnapshot?.length;
    };
    try {
        const bytes = Buffer.byteLength(JSON.stringify([a]));
        assert.equal(save(0, [a]), undefined);
        assert.equal(save(bytes - 1, [a]), undefined);
        assert.equal(save(bytes, [a]), 1);
        assert.equal(s.metadata.publicSnapshotBytes, bytes);
        assert.equal(save(bytes, [a, b]), undefined);
        assert.equal(save(2 * bytes, [a, b]), 2);
        assert.equal(save(2 * bytes, [a, b]), 2);
        assert.equal(save(0, [a, b]), undefined);
        assert.equal(save(0, [a, { ...b, text: "other" }]), undefined);
        assert.equal(save(2 * bytes, [a, b]), 2);
    } finally {
        if (env === undefined) delete process.env.BILI_PUBLIC_SNAPSHOT_CAP_BYTES;
        else process.env.BILI_PUBLIC_SNAPSHOT_CAP_BYTES = env;
    }
});
