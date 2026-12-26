// drivers/_stub-dsh.mjs — S0 driver for the Tier-1 model-free (GATE_STUB=1)
// dsh runs. The upstream is the canned stub (stubs/upstream.mjs, booted by
// cell-runner): every egress wire is served by construction, so the GA/AM
// cells that were ENV-BLOCKED on the local model (sglang serves IC only)
// finally get a real cell run.
//
// The stub requests a real compress over ACP-tagged history after 24 reads
// in a turn. The plugin lane executes it server-side (KDD #7).
// The stub also answers the kernel's internal summary calls (compression
// system prompt) with plain summary text — never a tool call.
//
// expected: [] everywhere — recall quality (D6) is excluded by `--stub`; the
// stub's prose is canned filler, not a model answer.

import fs from "node:fs";
import { log, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "stub-dsh",
  host: "dsh",
  scenario: "S0",
  /** S0 exercises a fold on purpose (stub-driven, deterministic). */
  foldExpectation: "fold",
};

// GATE_STUB is the only switch: in stub mode this driver claims every
// non-PRX dsh S0 cell before s0-dsh.mjs does (alphabetical driver scan).
export const match = (cell) =>
  process.env.GATE_STUB === "1" &&
  cell.host === "dsh" &&
  cell.s === "S0" &&
  cell.door !== "PRX";

export async function run(ctx) {
  const { G, cell } = ctx;
  const model = G.sglangModel;

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);
  // No wireProbe: the stub serves every egress wire by construction.

  const shrink = async (c) => {
    await c.killProxy();
    writeConfig(c, { window: G.smallWindow, ew: cell.ew, model });
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (shrink)");
    c.scen({ kind: "proxy-restart", window: G.smallWindow });
  };

  const { corpusPath, corpus5Path, steps } = stubDshPlan(ctx, shrink);
  fs.writeFileSync(corpusPath, buildCorpus(G.corpusTokens));
  fs.writeFileSync(corpus5Path,
    Array.from({ length: 5000 }, (_, i) => `EXTRA-${i % 37}-${Math.floor(i / 37)}: gate growth line ${i} (word-${(i * 7) % 97}, word-${(i * 13) % 89}).`).join("\n"));

  ctx.turnFn = turnDsh;
  await materialize(ctx);

  // ---- t1: BIG window, 13 chunked reads + final answer (no fold) ----
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");

  const failed = await runSteps(ctx, steps);
  if (failed) throw new Error("stub S0 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`stub S0 dsh ${cell.id} steps complete`);
}

export function stubDshPlan({ workDir }, shrink) {
  const corpusPath = `${workDir}/corpus.md`;
  const corpus5Path = `${workDir}/corpus5.md`;
  const reads = [];
  for (let i = 0; i < 13; i++) reads.push(`read ${corpusPath} (offset ${1 + i * 35}, limit 35)`);
  const t1p = [
    "Read the gate corpus in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.",
  ].join("\n");

  // ---- t2 / t5a: growth-file reads (the deterministic fold pressure) ----
  // startOffset keeps the two EF turns' plans DISJOINT (the stub serves each
  // path:offset exactly once across the whole cell run).
  const growthReads = (count, startOffset) =>
    Array.from({ length: count }, (_, i) => `read ${corpus5Path} (offset ${startOffset + i * 35}, limit 35)`);
  const growthPrompt = (count, startOffset) => [
    `Read the growth corpus in ${count} chunks. Use the read tool for each chunk, in order.`,
    ...growthReads(count, startOffset),
    "When done, reply with the single word DONE.",
  ].join("\n");

  // All wires use the same cadence. The old nudge-based IR calibration
  // (64/66) would request a second compress at read 48 in each growth turn.
  const steps = [
    { label: "t1", prompt: t1p, start: { turn: 1, expectNoFold: true }, expected: [] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: growthPrompt(40, 1), start: { turn: 2, expectFold: true }, expected: [] },
    { label: "t2b", prompt: "Reply with the single word DONE.", start: { turn: "2b", expectNoFold: true }, expected: [] },
    { label: "t5a", prompt: growthPrompt(46, 1401), start: { turn: 5, expectFold: true }, expected: [] },
    { label: "t5b", prompt: "Without using any tools, answer with BOTH section title lines, one per line: S07 first (starts with GATE-MARK-), then S40. Nothing else.", start: { turn: "5b", expectNoFold: true }, expected: [] },
    { label: "t6", prompt: "Reply with the single word OK.", start: { turn: 6, expectNoFold: true }, expected: [] },
  ];
  return { corpusPath, corpus5Path, steps };
}
