import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Jimp } from "jimp";
import type { BiliMessage, ResponsesRequestBody } from "acp-kernel/wire";
import { dehydrateOlderImagesCore, dehydrateOlderImagesResponsesItems, emergencyDehydrateSessionImages } from "../src/image-dehydrate.js";
import { applyImageRescaleItems, applyImageRescalePass, executeReadOriginalImage } from "../src/image-rescale.js";
import {
    buildIncomingImageIndexFromCores, describeRestorable, pruneRetrieveImgExports,
    refreshIncomingImageIndexFromCores, writeRestoredImage,
} from "../src/image-restore.js";
import { patchResponsesInputWithToolImages, responsesToCoreWithToolImages } from "../src/responses-tool-output.js";
import { createSession } from "../src/session.js";

const root = mkdtempSync(join(tmpdir(), "b5-images-"));
process.env.XDG_STATE_HOME = root;
test.after(() => rmSync(root, { recursive: true, force: true }));

async function png(color: number) {
    const pixels = new Jimp({ width: 256, height: 256, color });
    return (await pixels.getBuffer("image/png", { deflateLevel: 0 })).toString("base64");
}
const red = await png(0xff0000ff);
const blue = await png(0x0000ffff);
assert.equal(red.length, blue.length);
const url = (data: string) => "data:image/png;base64," + data;
const image = (data: string) => ({ type: "input_image", image_url: url(data) });
const tool = (parts = [image(red), image(blue)]) => ({ type: "function_call_output", call_id: "shot", output: parts });
const seen: BiliMessage = { id: "seen", contentType: "text", role: "assistant", text: "ok" };
const log = () => {};
let serial = 0;

function fixture(msgs: BiliMessage[]) {
    const session = createSession("b5-images-" + ++serial);
    msgs.forEach((m, i) => session.state.messageRefs.byRaw[m.id] = "m" + String(i + 1).padStart(5, "0"));
    session.incomingImageIndex = buildIncomingImageIndexFromCores(msgs, session.state, session.id);
    session.metadata.imageDehydrateWatermarkRefSeq = 20;
    return { session, sessionId: session.id, log, toolArmed: true, maxImages: 2, maxDim: 128, originalMessages: msgs };
}

function responses(item: object) {
    const input = [item, { type: "message", role: "assistant", content: "seen" }];
    const projection = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
    const items = patchResponsesInputWithToolImages(projection, projection.msgs);
    assert.ok(Array.isArray(items));
    return { items, ctx: fixture(projection.msgs) };
}

type Context = ReturnType<typeof fixture>;

function pruneExpired(ctx: Context): number {
    // A newly created file's mtime can be ahead of Date.now() on Windows.
    // Exercise the real one-week TTL on known-old files, including the race
    // where the encoder has started but has not yet yielded a result.
    const expired = new Date("2000-01-01T00:00:00Z");
    for (const images of ctx.session.incomingImageIndex!.values()) {
        for (const entry of images) utimesSync(entry.path, expired, expired);
    }
    return pruneRetrieveImgExports(ctx.session.id);
}

function notes(out: unknown[]) {
    const found: string[] = [];
    JSON.stringify(out, (_, value) => {
        if (typeof value === "string") found.push(...value.split("\n").filter(s => s.startsWith("[bili][")));
        return value;
    });
    return found;
}

async function checkCalls(calls: (string | undefined)[], ctx: Context, expected: string[], pixels: string[]) {
    assert.deepEqual(calls, expected);
    for (const [i, call] of calls.entries()) {
        const parsed = /acp_read_original_image\("(m\d+)"(?:, index=(\d+))?\)/.exec(call!)!;
        const result = await executeReadOriginalImage({ ref: parsed[1], ...(parsed[2] && { index: Number(parsed[2]) }) }, ctx.session, log);
        assert.equal(result.outcome, "success");
        assert.ok(result.image?.base64 === pixels[i], "the displayed call returns its own original bytes");
    }
}

async function check(out: unknown[], ctx: Context, expected: string[], pixels = [red, blue]) {
    const calls = notes(out).map(s => s.match(/acp_read_original_image\([^)]+\)/)?.[0]);
    await checkCalls(calls, ctx, expected, pixels);
}

const one = 'acp_read_original_image("m00001")';
const two = 'acp_read_original_image("m00002")';
const second = 'acp_read_original_image("m00001", index=2)';

for (const type of ["function_call_output", "custom_tool_call_output"]) {
    test(type + " cannot consume a user slot for identical bytes", async () => {
        for (const call_id of ["unindexed", "", undefined]) {
            const input = [
                { ...tool([image(red)]), type, call_id },
                { type: "message", role: "user", content: [image(red)] },
                { type: "message", role: "assistant", content: "seen" },
            ];
            const { msgs } = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
            const ctx = fixture(msgs);
            if (call_id) ctx.session.incomingImageIndex!.delete("m00001");
            for (const out of [dehydrateOlderImagesResponsesItems(input, ctx), await applyImageRescaleItems(input, ctx)]) {
                assert.ok(out[0] === input[0], "unresolved tool image must remain intact");
                await check(out, ctx, [two], [red]);
            }
        }
    });

    test(type + " with reused call ids needs a unique matching image slot", async () => {
        for (const last of [red, blue]) {
            const input = [
                { ...tool([image(red)]), type },
                { ...tool([image(last)]), type },
                { type: "message", role: "assistant", content: "seen" },
            ];
            const { msgs } = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
            const ctx = fixture(msgs);
            assert.equal(ctx.session.incomingImageIndex!.size, 2);
            for (const out of [dehydrateOlderImagesResponsesItems(input, ctx), await applyImageRescaleItems(input, ctx)]) {
                if (last === red) assert.ok(out === input, "ambiguous owners must retain both original images");
                else await check(out, ctx, [one, two]);
            }
        }
    });
}

for (const type of ["function_call_output", "custom_tool_call_output"]) {
    test(type + " retains ambiguous second images across dehydration and resizing", async () => {
        const input = [
            { ...tool([image(red), image(blue)]), type },
            { ...tool([image(blue), image(blue)]), type },
            { type: "message", role: "assistant", content: "seen" },
        ];
        const { msgs } = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
        const ctx = fixture(msgs);
        const dehydrated = dehydrateOlderImagesResponsesItems(input, ctx);
        await check(dehydrated, ctx, [one, two]);
        const out = await applyImageRescaleItems(dehydrated, ctx);
        assert.equal(notes(out).length, 2, "a retained second image has not become the first");
        await check(out, ctx, [one, two]);
        const replay = JSON.parse(JSON.stringify(out));
        const next = dehydrateOlderImagesResponsesItems(replay, ctx);
        assert.equal(notes(next).length, 2);
        assert.equal(notes(await applyImageRescaleItems(next, ctx)).length, 2);
    });

    test(type + " duplicate visible tool images with a missing index cannot both claim one original", async () => {
        const input = [
            { ...tool([image(red)]), type },
            { ...tool([image(red)]), type },
            { type: "message", role: "assistant", content: "seen" },
        ];
        const { msgs } = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
        for (const missing of ["m00001", "m00002"]) {
            const ctx = fixture(msgs);
            ctx.session.incomingImageIndex!.delete(missing);
            for (const out of [dehydrateOlderImagesResponsesItems(input, ctx), await applyImageRescaleItems(input, ctx)]) {
                assert.equal(notes(out).length, 0, "the only indexed slot cannot prove either owner");
            }
        }
    });
}

for (const type of ["function_call", "custom_tool_call"]) {
    test(type + " original-image exemption belongs to one exchange even when a call id recurs", async () => {
        for (const first of [true, false]) {
            const call = (original: boolean) => ({ type, name: original ? "acp_read_original_image" : "other", call_id: "shot", arguments: "{}", input: "" });
            const output = (data: string) => ({ ...tool([image(data)]), type: type + "_output" });
            const input = [call(first), output(red), call(!first), output(blue), { type: "message", role: "assistant", content: "seen" }];
            const { msgs } = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
            const ctx = fixture(msgs);
            for (const out of [dehydrateOlderImagesResponsesItems(input, ctx), await applyImageRescaleItems(input, ctx)]) {
                const at = first ? 1 : 3;
                assert.ok(out[at] === input[at], "original response remains byte-identical");
                assert.equal(notes(out).length, 1);
                await check(out, ctx, [first ? 'acp_read_original_image("m00004")' : two], [first ? blue : red]);
            }
        }
    });
}

test("a spill with unchanged bytes follows the current call without rebinding an older index", async () => {
    const input = (id: string) => [
        { ...tool([image(red)]), call_id: id },
        { type: "message", role: "user", content: [image(red)] },
        { type: "message", role: "assistant", content: "seen" },
    ];
    const first = responsesToCoreWithToolImages({ input: input("old") } as ResponsesRequestBody);
    const ctx = fixture(first.msgs);
    const previous = ctx.session.incomingImageIndex!;
    const next = responsesToCoreWithToolImages({ input: input("new") } as ResponsesRequestBody);
    assert.equal(next.msgs[0].id, first.msgs[0].id);
    ctx.originalMessages = next.msgs;
    ctx.session.incomingImageIndex = buildIncomingImageIndexFromCores(next.msgs, ctx.session.state, ctx.session.id);
    assert.equal(ctx.session.incomingImageIndex.get("m00001")![0].toolCallId, "new");
    assert.equal(previous.get("m00001")![0].toolCallId, "old");
    const items = patchResponsesInputWithToolImages(next, next.msgs);
    assert.ok(Array.isArray(items));
    await check(await applyImageRescaleItems(items, ctx), ctx, [one, two], [red, red]);
    await check(dehydrateOlderImagesResponsesItems(items, ctx), ctx, [one, two], [red, red]);
    const cleared = buildIncomingImageIndexFromCores([{ ...next.msgs[0], toolCallId: undefined }], ctx.session.state, ctx.session.id);
    assert.equal(cleared.get("m00001")![0].toolCallId, undefined);
});

for (const pass of ["archive", "resize"]) {
    for (const carrier of ["message", "function_call_output", "custom_tool_call_output"]) {
        test(pass + " Responses " + carrier + " addresses each original within its own ref", async () => {
            const split = carrier === "message";
            const { items, ctx } = responses(split
                ? { type: carrier, role: "user", content: [image(red), image(blue)] }
                : { ...tool(), type: carrier });
            assert.deepEqual([...ctx.session.incomingImageIndex!.values()].map(images => images.length), split ? [1, 1] : [2]);
            const before = JSON.stringify(items);
            const out = pass === "archive" ? dehydrateOlderImagesResponsesItems(items, ctx) : await applyImageRescaleItems(items, ctx);
            await check(out, ctx, [one, split ? two : second]);
            if (pass === "archive") {
                assert.equal(notes(out)[1], "[bili][archived-image] 历史图片已归档/archived (png 256×256 256KB). Call " +
                    (split ? two : second) + " to restore lossless original if needed.");
            }
            assert.ok(JSON.stringify(items) === before);
        });
    }
}

test("stale, incomplete and missing tool indexes preserve original parts without borrowing the first image", async () => {
    for (const mode of ["short", "empty", "missing", "wrong", "expired"]) {
        const { items, ctx } = responses(tool());
        const entries = ctx.session.incomingImageIndex!.get("m00001")!;
        if (mode === "short") entries.pop();
        if (mode === "empty") ctx.session.incomingImageIndex!.clear();
        if (mode === "missing") delete ctx.session.incomingImageIndex;
        if (mode === "wrong") entries.reverse();
        if (mode === "expired") assert.equal(pruneExpired(ctx), 2);
        for (const out of [dehydrateOlderImagesResponsesItems(items, ctx), await applyImageRescaleItems(items, ctx)]) {
            assert.ok(JSON.stringify(out).includes(blue), mode + " must preserve the second original");
            assert.equal(notes(out).length, mode === "short" ? 1 : 0, mode);
        }
    }
});

test("a failed spill does not compact later images into earlier slots or poison the retry", async () => {
    const { ctx, items } = responses(tool());
    const { session, originalMessages } = ctx;
    const initial = session.incomingImageIndex!;
    const first = initial.get("m00001")![0].path;
    unlinkSync(first);
    mkdirSync(first);
    session.incomingImageIndex = buildIncomingImageIndexFromCores(originalMessages, session.state, session.id);
    assert.equal(session.incomingImageIndex.size, 0);
    assert.ok(dehydrateOlderImagesResponsesItems(items, ctx) === items);
    const refreshed = refreshIncomingImageIndexFromCores(originalMessages, session.state, session.id, initial);
    assert.equal(refreshed.has("m00001"), false, "refresh must invalidate a previous generation after a failed spill");
    rmdirSync(first);
    session.incomingImageIndex = refreshIncomingImageIndexFromCores(originalMessages, session.state, session.id, session.incomingImageIndex);
    await check(dehydrateOlderImagesResponsesItems(items, ctx), ctx, [one, second]);
});

test("same-size replacement fails closed, then warm and cold spills repair the file", async () => {
    const { ctx, items } = responses(tool());
    const { session, originalMessages } = ctx;
    const entry = session.incomingImageIndex!.get("m00001")![0];
    writeFileSync(entry.path, Buffer.from(blue, "base64"));
    assert.equal((await executeReadOriginalImage({ ref: "m00001" }, session, log)).outcome, "failure");
    assert.equal(session.metadata.imageRescaleReads, undefined);
    assert.ok(JSON.stringify(dehydrateOlderImagesResponsesItems(items, ctx)).includes(red));
    session.incomingImageIndex = buildIncomingImageIndexFromCores(originalMessages, session.state, session.id);
    await check(dehydrateOlderImagesResponsesItems(items, ctx), ctx, [one, second]);
    writeFileSync(entry.path, Buffer.from(blue, "base64"));
    const path = writeRestoredImage("m00001", 0, { mediaType: "image/png", b64: red, bytes: entry.bytes }, session.id);
    assert.equal(path, entry.path);
    assert.ok(readFileSync(path).toString("base64") === red);
});

test("missing legacy digests require actual bytes, and pruned files disappear from listings and receipts", async () => {
    const { ctx, items } = responses({ type: "message", role: "user", content: [image(red)] });
    const index = ctx.session.incomingImageIndex!;
    const entry = { ...index.get("m00001")![0] };
    delete entry.sha256;
    index.set("m00001", [entry]);
    await check(dehydrateOlderImagesResponsesItems(items, ctx), ctx, [one], [red]);
    writeFileSync(entry.path, Buffer.from(blue, "base64"));
    assert.ok(dehydrateOlderImagesResponsesItems(items, ctx) === items);
    assert.equal((await executeReadOriginalImage({ ref: "m00001" }, ctx.session, log)).outcome, "failure");
    assert.deepEqual(describeRestorable(index), []);
    assert.equal(pruneExpired(ctx), 1);
    assert.deepEqual(describeRestorable(index), []);
    assert.equal(dehydrateOlderImagesResponsesItems(items, { ...ctx, toolArmed: false }), items);
});

test("invalid explicit indexes never default or round to the first original", async () => {
    const { ctx } = responses(tool());
    for (const index of [0, -1, 1.2, NaN, "2", null, 3]) {
        assert.equal((await executeReadOriginalImage({ ref: "m00001", index }, ctx.session, log)).outcome, "failure");
    }
});

const anthropic = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
const google = (data: string) => ({ inlineData: { mimeType: "image/png", data } });
const openai = (data: string) => ({ type: "image_url", image_url: { url: url(data) } });
for (const [name, fields] of Object.entries({
    anthropic: { rawAnthropicBlock: anthropic(red) },
    anthropicTool: { rawAnthropicBlock: { type: "tool_result", content: [anthropic(red), anthropic(blue)] } },
    google: { rawGoogleParts: [google(red), google(blue)] },
    openai: { rawOpenaiContentParts: [openai(red), openai(blue)] },
    responses: { rawResponsesItem: tool() },
    bare: { imageBase64: red, imageMediaType: "image/png" },
})) {
    test(name + " retains pixels after eviction and only advertises verified originals", async () => {
        const msgs: BiliMessage[] = [{ id: "a", role: "user", contentType: "text", text: "", ...fields }, seen];
        const ctx = fixture(msgs);
        const count = ctx.session.incomingImageIndex!.get("m00001")!.length;
        for (const out of [dehydrateOlderImagesCore(msgs, ctx), await applyImageRescalePass(msgs, ctx)]) {
            const calls = [...new Set(notes(out).map(s => s.match(/acp_read_original_image\([^)]+\)/)?.[0]))];
            await checkCalls(calls, ctx, [one, second].slice(0, count), [red, blue]);
        }
        const local = JSON.stringify(dehydrateOlderImagesCore(msgs, { ...ctx, toolArmed: false }));
        assert.ok(local.includes("local=") && !local.includes("acp_read_original_image"));
        assert.equal(pruneExpired(ctx), count);
        assert.ok(dehydrateOlderImagesCore(msgs, ctx) === msgs);
        assert.equal((await applyImageRescalePass(msgs, ctx))[0] === msgs[0], true);
        ctx.session.metadata.imageDehydrateWatermarkRefSeq = 0;
        assert.equal(emergencyDehydrateSessionImages(ctx.session, msgs, 0, log).archivedCount, 0);
    });
}

test("Responses does not advertise a file evicted during asynchronous encoding", async () => {
    const { ctx, items } = responses(tool());
    const pending = applyImageRescaleItems(items, ctx);
    assert.equal(pruneExpired(ctx), 2);
    const out = await pending;
    assert.ok(JSON.stringify(out) === JSON.stringify(items));
});

test("Google nested tool images stay original and do not count as archived when untouched", async () => {
    const msgs: BiliMessage[] = [{
        id: "response", role: "tool", contentType: "tool-result", text: "",
        rawGoogleParts: [{ functionResponse: { name: "shot", response: {}, parts: [google(red)] } }],
    }, seen];
    const ctx = fixture(msgs);
    ctx.session.metadata.imageDehydrateWatermarkRefSeq = 0;
    assert.ok(dehydrateOlderImagesCore(msgs, ctx) === msgs);
    assert.ok((await applyImageRescalePass(msgs, ctx))[0] === msgs[0]);
    assert.equal(emergencyDehydrateSessionImages(ctx.session, msgs, 0, log).archivedCount, 0);
    const restored = await executeReadOriginalImage({ ref: "m00001" }, ctx.session, log);
    assert.ok(restored.image?.base64 === red);
});

test("a truncated second file is repaired at the same position without duplicating the first", async () => {
    const { ctx, items } = responses(tool());
    const { session, originalMessages } = ctx;
    const index = session.incomingImageIndex!;
    const entries = index.get("m00001")!;
    writeFileSync(entries[1].path, Buffer.from(blue, "base64").subarray(0, 32));
    assert.equal((await executeReadOriginalImage({ ref: "m00001", index: 2 }, session, log)).outcome, "failure");
    session.incomingImageIndex = refreshIncomingImageIndexFromCores(originalMessages, session.state, session.id, index);
    assert.equal(session.incomingImageIndex.get("m00001")!.length, 2);
    await check(await applyImageRescaleItems(items, ctx), ctx, [one, second]);
});

test("duplicate Responses pixels retain separate user refs and a tool's own slots", async () => {
    const input = [
        { type: "message", role: "user", content: [image(red), image(red)] },
        tool([image(red), image(red)]),
        { type: "message", role: "assistant", content: "seen" },
    ];
    const projection = responsesToCoreWithToolImages({ input } as ResponsesRequestBody);
    const items = patchResponsesInputWithToolImages(projection, projection.msgs);
    assert.ok(Array.isArray(items));
    const ctx = fixture(projection.msgs);
    for (const out of [dehydrateOlderImagesResponsesItems(items, ctx), await applyImageRescaleItems(items, ctx)]) {
        await check(out, ctx, [one, two, 'acp_read_original_image("m00003")', 'acp_read_original_image("m00003", index=2)'], [red, red, red, red]);
    }
});
