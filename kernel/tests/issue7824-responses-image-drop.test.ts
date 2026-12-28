/**
 * #7824 — coreToResponses silently dropped images when one user run spanned
 * MULTIPLE distinct raw input items: the merge read image parts only from the
 * FIRST carrier's content, so every image (or whole item) from a later item
 * vanished — no error, no log. The Responses wire is a list; the fix emits
 * each distinct raw item verbatim, and an image core without any source part
 * now THROWS instead of vanishing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  coreToResponses,
  patchResponsesInput,
  responsesToCore,
} from "../src/wire/responses.js";

import { deriveCanonicalMessageId } from "../src/wire/identity.js";

const IMG_A = "data:image/png;base64,QUJD";
const IMG_B = "data:image/png;base64,RURG";

for (const type of ["function_call_output", "custom_tool_call_output"]) {
  test(type + " round-trips old JSON projections, opaque arrays, and interleaved anonymous results", () => {
    const output = [
      { type: "input_text", text: "A" },
      { type: "input_image", image_url: IMG_A },
      { type: "input_text", text: "B" },
      { type: "input_image", image_url: IMG_B },
    ];
    const item = { type, output };
    const projection = responsesToCore({ input: [item] });
    const fresh = projection.msgs[0]!;
    const legacy = { ...fresh, text: JSON.stringify(output) };
    for (const message of [legacy, fresh]) {
      assert.deepEqual(patchResponsesInput(projection, [message]), [item]);
      assert.deepEqual(coreToResponses([message]), [item]);
      assert.deepEqual(coreToResponses([{ ...message, toolCallId: "changed" }]), [{ ...item, call_id: "changed" }]);
    }
    const opaque = { type, call_id: "x", output: [...output, { type: "input_file", file_id: "file-1" }] };
    const unknown = responsesToCore({ input: [opaque] });
    assert.deepEqual(coreToResponses(unknown.msgs), [opaque]);
    assert.deepEqual(patchResponsesInput(unknown, unknown.msgs), [opaque]);
  });

  test(type + " separates tool captions from pixels while keeping the existing id and wire", () => {
    const output = [
      { type: "input_text", text: "雪\n\ud800" },
      { type: "input_image", detail: "low", image_url: IMG_A },
      { type: "input_text", text: "caption 2" },
      { image_url: IMG_B, type: "input_image" },
    ];
    const item = { type, call_id: "same", output };
    const projection = responsesToCore({ input: [item, item] }, { prefixToolNames: new Map([["same", "view"]]) });
    const [a, b] = projection.msgs;
    const expected = deriveCanonicalMessageId("tool", "tool-result", JSON.stringify(output), { toolName: "view" });
    assert.equal(a!.id, expected);
    assert.notEqual(a!.id, b!.id);
    assert.equal(a!.text, "雪\n\ud800\ncaption 2");
    assert.equal(a!.rawResponsesItem, item);
    assert.deepEqual(coreToResponses(projection.msgs), [item, item]);
    const edited = { ...b!, text: "shorter" };
    const changed = { ...item, output: [{ ...output[0], text: "shorter" }, output[1], output[3]] };
    assert.deepEqual(patchResponsesInput(projection, [a!, edited]), [item, changed]);
    assert.deepEqual(coreToResponses([edited]), [changed]);
    assert.deepEqual(coreToResponses([{ ...a!, text: "" }]), [{ ...item, output: [output[1], output[3]] }]);
    const replacement = { ...item, output: [output[0], { ...output[1], image_url: IMG_B }, ...output.slice(2)] };
    const next = responsesToCore({ input: [replacement] }, { prefixToolNames: new Map([["same", "view"]]) });
    assert.notEqual(a!.id, next.msgs[0]!.id);
  });
}

test("two single-image user items in one run: BOTH images survive verbatim", () => {
  const itemA = {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: IMG_A }],
  };
  const itemB = {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: IMG_B }],
  };
  const out = coreToResponses(responsesToCore({ input: [itemA, itemB] }).msgs);
  // Before the fix this was ONE message with two "[image]" input_text parts
  // — both payloads gone.
  assert.deepEqual(out, [itemA, itemB]);
});

test("text item + image item in one run: text AND image survive", () => {
  const itemT = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "hello" }],
  };
  const itemI = {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: IMG_B }],
  };
  const out = coreToResponses(responsesToCore({ input: [itemT, itemI] }).msgs);
  assert.deepEqual(out, [itemT, itemI]);
});

test("single-item [text, image] run stays on the fullCover byte path", () => {
  const item = {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "T" },
      { type: "input_image", image_url: IMG_A },
    ],
  };
  const core = responsesToCore({ input: [item] });
  // split cores: text core has no sidecar, image core is bound at parse
  assert.equal(core.msgs[0]?.text, "T");
  const imgCore = core.msgs[1] as { rawResponseImagePart?: unknown; imagePart?: boolean };
  assert.equal(imgCore.imagePart, true);
  assert.deepEqual(imgCore.rawResponseImagePart, {
    type: "input_image",
    image_url: IMG_A,
  });
  assert.deepEqual(coreToResponses(core.msgs), [item]);
});

test("image core with no source part at all: throw, never a silent drop", () => {
  const raw = {
    type: "message",
    role: "user",
    content: [{ type: "input_image", image_url: IMG_A }],
  };
  // Legacy-shaped cores: imagePart flag + raw item, but no per-message
  // binding (pre-fix persisted state), and two of them against one image
  // part — the old cursor exhausted on the second.
  const legacy = () => ({
    id: "m00001",
    role: "user",
    contentType: "text",
    text: "[image]",
    imagePart: true,
    rawResponsesItem: raw,
  });
  assert.throws(
    () => coreToResponses([legacy(), legacy()] as never),
    /refusing to drop content/,
  );
});
