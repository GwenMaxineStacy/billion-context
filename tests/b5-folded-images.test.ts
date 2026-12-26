import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResponsesRequestBody } from "acp-kernel/wire";
import { buildIncomingImageIndexFromCores, pruneRetrieveImgExports } from "../src/image-restore.ts";
import { responsesToCoreWithToolImages as project, patchResponsesInputWithToolImages as patch } from "../src/responses-tool-output.ts";
import { getSession } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { rmrf } from "./tmp-rm.ts";
import * as media from "../src/server/folded-images.ts";

const dir = mkdtempSync(join(tmpdir(), "bili-folded-img-"));
process.env.XDG_STATE_HOME = dir;
process.env.XDG_DATA_HOME = dir;
_setStoreForTest(new SessionStore({ enabled: false, dir }));
test.after(() => rmrf(dir));

function setup(id: string, tool = false) {
    const session = getSession(id);
    const url = "data:image/png;base64," + Buffer.alloc(131072, 19).toString("base64");
    const part = { type: "input_image" as const, image_url: url, detail: "high" as const };
    const parts = [{ type: "input_text" as const, text: "caption" }, part];
    const body: ResponsesRequestBody = { model: "test", input: [tool
        ? { type: "function_call_output", call_id: "call1", output: parts }
        : { type: "message", role: "user", content: parts }] };
    const projection = project(body);
    const originalMessages = projection.msgs;
    const img = originalMessages.at(-1)!;
    session.state.messageRefs.byRaw[img.id] = "m00001";
    session.lastMessagesMediaSpilled = true;
    session.incomingImageIndex = buildIncomingImageIndexFromCores(originalMessages, session.state, id);
    session.state.blocks = [{ active: true, effectiveMessageIds: [img.id] } as typeof session.state.blocks[number]];
    const path = session.incomingImageIndex.get("m00001")![0]!.path;
    const prepared = { session, protocol: "responses" as const, originalMessages, processedMessages: originalMessages.slice(0, -1),
        judgeBaseline: originalMessages, responsesProjection: projection };
    const release = () => media.releaseFoldedResponseImages(prepared, body);
    return { session, part, body, path, projection, img, prepared, release };
}

for (const tool of [false, true]) test("folded image is file-backed, survives prune and replays exactly, tool=" + tool, () => {
    const { session, part, path, projection, img, body, release } = setup("exact-" + tool, tool);
    const input = JSON.stringify(body);
    const before = JSON.stringify(patch(projection, projection.msgs));
    const bytes = readFileSync(path);
    release();
    assert.equal(typeof Object.getOwnPropertyDescriptor(part, "image_url")?.get, "function", "raw overflow input still retains the base64");
    if (!tool) assert.equal(typeof Object.getOwnPropertyDescriptor(img.rawResponseImagePart!, "image_url")?.get, "function");
    utimesSync(path, 1, 1); // exceed both the normal TTL and the quota below
    assert.equal(pruneRetrieveImgExports(session.id, undefined, 1, 1), 0);
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(JSON.stringify(body), input);
    assert.equal(JSON.stringify(patch(projection, projection.msgs)), before);
    assert.deepEqual(project(body).msgs.map(m => m.id), projection.msgs.map(m => m.id));
    release();
    assert.equal(JSON.stringify(body), input);
    writeFileSync(path, Buffer.alloc(bytes.length, 1));
    assert.throws(() => JSON.stringify(body), /mismatch/);
});

test("an indexed export survives pruning before the first prepare, including a later refold", () => {
    const { session, part, body, img, path, prepared, release } = setup("active-exports");
    const before = JSON.stringify(body);
    session.lastMessagesMediaSpilled = false;
    session.metadata.egressAuthority = true;
    prepared.processedMessages.push(img);
    utimesSync(path, 1, 1); // exceed both the normal TTL and the quota below
    assert.equal(pruneRetrieveImgExports(session.id, undefined, 1, 1, session.incomingImageIndex), 0);
    assert.ok(readFileSync(path).length);
    release();
    assert.equal(Object.getOwnPropertyDescriptor(part, "image_url")?.get, undefined);
    prepared.processedMessages.pop();
    release();
    assert.equal(typeof Object.getOwnPropertyDescriptor(part, "image_url")?.get, "function");
    assert.equal(JSON.stringify(body), before);
    assert.equal(session.lastMessagesMediaSpilled, false);
});

for (const kind of ["live", "visible", "uncommitted", "missing", "changed", "noncanonical"]) test("keep original on " + kind, () => {
    const { session, part, img, path, prepared, release } = setup("retain-" + kind);
    if (kind === "live") session.state.blocks[0]!.active = false;
    if (kind === "visible") prepared.processedMessages.push(img);
    if (kind === "uncommitted") session.lastMessagesMediaSpilled = false;
    if (kind === "missing") unlinkSync(path);
    if (kind === "changed") writeFileSync(path, Buffer.alloc(readFileSync(path).length, 2));
    if (kind === "noncanonical") img.rawResponseImagePart!.image_url = part.image_url = part.image_url.replace(/=+$/, "");
    const expected = part.image_url;
    release();
    for (const p of [part, img.rawResponseImagePart!]) assert.equal(Object.getOwnPropertyDescriptor(p, "image_url")?.value === expected, true);
});
