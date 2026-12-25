/** WS audit §3.4 regressions: egressPlane mode keeps prefix-affinity chains
 *  durable across restarts by rebuilding them from the append-only egress
 *  flow, without violating KDD #25 (no prefix-affinity kv row, no legacy
 *  prefix-affinity.json, no new tables). */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_STORAGE_UNIFIED = "full";

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "ws-audit-egress-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");

import assert from "node:assert/strict";
import test from "node:test";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import {
    _resetAffinityPersistForTest,
    flushPrefixAffinity,
    hydrateAffinityUnified,
    hydratePrefixAffinity,
    reconstructPrefixAffinityFromEgress,
    scheduleAffinityPersist,
    type EgressAffinitySource,
} from "../src/affinity-persist.ts";
import { stateDir } from "../src/paths.ts";

const PARENT = "eg-affinity-parent";
const WIRE_TEXTS = [
    { role: "user", content: "turn one user message about the cache layer" },
    { role: "assistant", content: "turn one assistant reply about the cache layer" },
    { role: "user", content: "turn two user message about the rollout gate" },
    { role: "assistant", content: "turn two assistant reply about the rollout gate" },
    { role: "user", content: "turn three user message about the egress plane" },
    { role: "assistant", content: "turn three assistant reply about the egress plane" },
    { role: "user", content: "turn four user message about restart hydration" },
    { role: "assistant", content: "turn four assistant reply about restart hydration" },
];
const CONTINUATION = [...WIRE_TEXTS, { role: "user", content: "turn five brand new user message" }];

function core(id: string, role: "user" | "assistant", text: string, wireIndex: number): Record<string, unknown> {
    return { id, role, contentType: "text", text, wireIndex };
}

function flowRows() {
    const rows: { bytes: string; wireIndex: number }[] = [];
    const first = WIRE_TEXTS[0]!;
    const midpoint = Math.floor(first.content.length / 2);
    rows.push({ bytes: JSON.stringify(core("u1", "user", first.content.slice(0, midpoint), 0)), wireIndex: 0 });
    rows.push({ bytes: JSON.stringify(core("u1p1", "user", first.content.slice(midpoint), 0)), wireIndex: 0 });
    for (let i = 1; i < WIRE_TEXTS.length; i++) {
        const m = WIRE_TEXTS[i]!;
        rows.push({ bytes: JSON.stringify(core(`m${i}`, m.role as "user" | "assistant", m.content, i)), wireIndex: i });
    }
    return rows.map((r, i) => ({
        rid: i + 2,
        msgid: `msg-${i}`,
        type: "text",
        role: "user",
        bytes: r.bytes,
        opSeq: i + 1,
    }));
}

test("§3.4: reconstructPrefixAffinityFromEgress rebuilds split-element chains and reattaches a continuation", () => {
    prefixAffinity.forget(PARENT);
    const rows = flowRows();
    const source: EgressAffinitySource = {
        listEgressSessionIds: () => [PARENT],
        egressFlowInputs: (sessionId) => (sessionId === PARENT ? rows : []),
    };
    assert.equal(reconstructPrefixAffinityFromEgress(source), 1, "one chain reconstructed");
    const chain = prefixAffinity.peekChain(PARENT);
    assert.ok(chain, "chain noted in memory");
    assert.equal(chain!.depth, 8, "split user cores collapse into their single wire turn");
    assert.deepEqual(prefixAffinity.findResumeParent(CONTINUATION, "eg-affinity-child"), {
        sessionId: PARENT,
        sharedDepth: 8,
    });
    prefixAffinity.forget(PARENT);
});

test("§3.4: egress flow hydration survives restart and keeps KDD #25 storage dry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-audit-egress-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60_000 });
    _setStoreForTest(store);
    try {
        _resetAffinityPersistForTest();
        prefixAffinity.forget(PARENT);
        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "unified egress op-log store present");
        const conversation = WIRE_TEXTS.map((m, i) => core(`m${i}`, m.role as "user" | "assistant", m.content, i)) as never;
        recordEgressTurn({
            store: ustore!,
            sessionId: PARENT,
            prev: undefined,
            conversation,
            systemText: "system prompt",
            nowMs: 1_000_000,
        });

        _resetAffinityPersistForTest();
        prefixAffinity.forget(PARENT);
        hydratePrefixAffinity();
        assert.equal(prefixAffinity.peekChain(PARENT)?.depth, 8, "sync boot hydrate rebuilds from egress_flow I rows");

        _resetAffinityPersistForTest();
        prefixAffinity.forget(PARENT);
        await hydrateAffinityUnified();
        assert.equal(prefixAffinity.peekChain(PARENT)?.depth, 8, "unified hydrate rebuilds from egress_flow I rows");
        assert.deepEqual(prefixAffinity.findResumeParent(CONTINUATION, "eg-affinity-child"), {
            sessionId: PARENT,
            sharedDepth: 8,
        });

        scheduleAffinityPersist();
        await flushPrefixAffinity();
        assert.equal(await store.getKvAsync("prefix-affinity", "v1"), undefined, "KDD #25: no kv prefix-affinity row");
        assert.equal(
            existsSync(join(stateDir(), "prefix-affinity.json")),
            false,
            "KDD #25: no legacy prefix-affinity.json written",
        );
    } finally {
        _resetAffinityPersistForTest();
        _resetStoreForTest();
        store.closeQuietly();
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            /* Windows runner may still hold the sqlite handle briefly */
        }
        try {
            rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            /* harmless temp cleanup */
        }
    }
});
