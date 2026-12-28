import http from "node:http";
import { transcriptDigests } from "../storage/identity.js";
import type { AbsorbConfig, CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { defaultCountTokens, viableRanges } from "acp-kernel";
import { recordNudgeInject } from "../cache-ledger.js";
import { coreToResponses, injectResponsesDeveloperMessage, type BiliMessage, type ResponseInputItem, type ResponsesProjection, type ResponsesRequestBody } from "acp-kernel/wire";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import { resolveAbsorbSettings } from "../compress-settings.js";
import { effectivePromptCacheRouting, resolveCompressProtocol, type CompressSettings, type ProxyOptions } from "../config.js";
import { currentCalibrationFactor, strippedResponseIdWarning } from "../util.js";
import { applyReasoningDrop, diagNudge, diagTagSummary, deriveTitle, effectiveTokenCount, imageReserveFor, isAutoInjectedNotification, planReasoningDrop, reapOrphansLogged, resolveKnownOutputCeiling, stripKernelSummaries, usageGradeInputBaseline, warnResponsesReasoningPairs, type Prepared } from "./prepare-helpers.js";
import { isSubagentPrompt } from "../session-title.js";
import { collectSeparatorManifest, repairResponsesAssistantOrdering, type SeparatorSlot } from "./responses-ordering.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { buildDecisionPrompt, stripDecisionReasoningFields, type DecideConfig } from "../nudge-decide.js";
import { excludeDeadRefRanges } from "../acp-status.js";
import { mergeAdjacentConfigurationUpdates, patchResponsesInputWithToolImages as patchResponsesInput, responsesToCoreWithToolImages as responsesToCore } from "../responses-tool-output.js";
import { dropWhitespaceResponsesMessages, normalizeResponsesMessageItems, sanitizeResponsesInputIds } from "../responses-input-norm.js";
import { METADATA_LAST_RESPONSES_MODE, noteCanonicalSystemFingerprint, reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { buildAnchoredView, clearWsCommitAnchor, getCachedAnchoredTurn, wsTailSignature, maybeSnapshotView, noteAnchoredRender, setCachedAnchoredTurn, setWsCommitTailSig, SnapshotAnchorFallbackError, wsAnchoredPayload, WS_REPLAY_REQ_PROP } from "./snapshot-render.js";
import { FoundationRejectError } from "../snapshot/plane.js";
import { runStage0 } from "../snapshot/stage0.js";
import { featureEnabled } from "../rollout.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, MSGID_MODE_HEADER, applyMsgSeqStamps, incomingSeqsOf, validateMsgSeqs, wirePinGroups } from "../msgid-pin.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { nudgeSuppressed, pluginLaneDegraded } from "../session-self-heal.js";
import { breakerRescueGrant, compressBreakerArmed, withBreakerRescueSuffix } from "../compress-breaker.js";
import { absorbAbortedTurnGrowth, coveredRealHistoryIds, foldCoverage, markDirty, markNativeCompactionBoundary, nudgeStampsOf, reconcileNativeCompactionBoundary, REWRITE_MIN_INCOMING_TOTAL, restoreNudgeStamps, snapshotMessages, type PendingRetrieval, type Session } from "../session.js";
import { recordConflict } from "../conflict-watch.js";
import { ABSORB_TOOL_NAME, BILI_ACP_READONLY_TOOLS_RESPONSES, BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_TOOLS_RESPONSES_NO_RANGE, READ_ORIGINAL_IMAGE_TOOL_RESPONSES, RULE_TOOL_RESPONSES, absorbToolsFor, blockOpsTools, retrieveToolsFor } from "../compress-tool.js";
import { blockOpsEnabled, storeEffectiveBlockOps } from "../acp-block-ops.js";
import { absorbJudgeBaseline, applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, contentStoreOf, imageRescaleToolArmed, pruneExpiredRetrievals, reconcileReloadedRetrievals, retrieveToolName, snapshotPendingRetrievals } from "../store.js";
import { rulesEnabled, storeEffectiveRules } from "../rules-feature.js";
import { externalSummaryEnabled } from "../external-summary-surface.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { detectGenerationBoundary } from "../generation-boundary.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { estimateCoreMessages, estimateCoreMessagesUpper } from "../core-estimate.js";
import { hoistedJudgeBaseline, hoistTrappedToolItems } from "../tool-pair-order.js";
import { isStrictReasoningEcho, modelIdOf, normalizeStrictEchoResponsesInput } from "../strict-echo.js";
import { reconcileSystemAnchor } from "../system-anchor.js";
import { boundForgeSummaries, buildPromptForgeBody, buildTriggerForgeBody, carriesCodexLocalCompactionSummary, carriesNewCodexLocalCompactionSummary, codexCompactGate, codexCompactGatePre, codexCompactIntercepts, codexCompactMode, hasCompactionPrompt, hasCompactionTrigger, isCodexClient, isCodexHost, mergeForgedSummaries, nativeCompactionKey, normalizeForgedSummaries, replaceBiliCompactionItems, stripBiliCompactionItems, CODEX_COMPACT_HEALTH_RATIO, CODEX_FORGED_HANDOFF_HEADER, CODEX_LOCAL_COMPACTION_MIN_MISSING } from "../codex-compact.js";
import { estimateJsonBytes, estimateJsonBytesBounded, SAFE_WHOLE_STRING_BYTES, serializeJsonToBuffer } from "../large-json.js";
import type { ConversationIdentity } from "../session-id.js";
import { pckKeyAbated } from "../pck-probe.js";
import { reconcilePluginFoldCallIds } from "../plugin.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage } from "../marker/engine.js";
import { egressPlaneGateOn, imageRescaleEnabled, imageRescaleMaxDim, imageRetentionMaxImages, keepResponseId as knobKeepResponseId, noCompressPrompt as knobNoCompressPrompt, noInjectTool as knobNoInjectTool, renderNone as knobRenderNone } from "../knobs.js";
import { SessionStore, getStore } from "../persist.js";
import { inSyncPhase } from "../event-loop-watchdog.js";
import { dehydrateOlderImagesResponsesItems } from "../image-dehydrate.js";
import { applyImageRescaleItems } from "../image-rescale.js";
import { refreshIncomingImageIndexFromCores } from "../image-restore.js";
import { clampOutgoingOutput, countLoadedToolTokens, countSystemAndToolsTokens, dshLedgerFloorTokens, modelVisibleTools } from "./budget.js";
import { FORCE_TEXT_PROTOCOL, injectResponsesTool } from "./inject.js";
import { resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";
import { reconcileDshCheckpoint, reconcilePostTurnCompaction, reconcilePreTurnCompaction, shouldPreserveStateOnEmptyTurn } from "./compaction-lifecycle.js";
import { evaluateNudgePolicy, resolveInitialTakeoverConfig } from "./nudge-policy.js";
import { pluginAgentHeader } from "../plugin.js";
import { egressAuthorityArmed, requiresAuthorityTransform, egressBlockLedgerFor, egressTinyBudget, recordAuthorityTurn, resolveEgressAuthority, stampEgressRids } from "./egress-lane-io.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError } from "../storage/egress-record.js";
import { buildAck, checkAppendAnchor, checkAppendReplay, envelopePinHandoff, EnvelopeRejectError, ENV_ACK_HEADER, parseEnvelopeForLane, rebuildAppendPrefix, restampTailCores, stripEnvelopeField } from "./envelope.js";
import { recordOutboundTurnMetrics, resolveTurnNudge, stageCompressionSurface } from "./turn-prep-engine.js";

function previousToolNames(messages: readonly CoreMessage[], end = messages.length): Map<string, string> {
    const names = new Map<string, string>();
    for (let i = 0; i < end; i++) {
        const m = messages[i]!;
        if (m.contentType === "tool-call" && m.toolCallId && m.toolName) names.set(m.toolCallId, m.toolName);
    }
    return names;
}

export async function prepareResponses(
    parsed: ResponsesRequestBody,
    req: http.IncomingMessage,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    identity: ConversationIdentity,
    pluginMode: boolean,
    upstreamOrigin: string,
    nativeWindow: number,
    reasoning: CompressReasoningConfig | undefined,
    visibilityMarkers: boolean,
    billingUpstream?: string,
    decide?: DecideConfig,
    codexTakeoverArmed = false,
    codexTakeoverCatchupDone = false,
    firstPrepare = true,
): Promise<Prepared> {
    const sessionId = session.id;
    const wsAnchored = wsAnchoredPayload(req);
    // A full re-prepare must independently prove its own projection. Only
    // the verified anchored path reuses the same already-committed append.
    if (!wsAnchored) clearWsCommitAnchor(req);
    // Registration or a remembered binding can select plugin mode even
    // without a handshake marker. Plugins own their complete input.
    if (wsAnchored && pluginMode) throw new SnapshotAnchorFallbackError("anchor-plugin-switch");
    const inboundMessageCount = Array.isArray(parsed.input) ? parsed.input.length : 1;
    const stream = parsed.stream === true;
    // Plugin envelope (discussions/7978, 4-lane): strip both bili keys
    // UNCONDITIONALLY (upstream must never see them) + the same gate-off
    // drift 400 as every other lane. This lane ACCEPTS the envelope — the
    // v1 "OpenAI lane only" guard is gone (2026-12-04 owner ruling: all four
    // protocols ride the single id protocol). Entries are RESPONSES wire
    // items (message items + function_call/function_call_output typed items).
    const { envRaw, sysText: envSysText } = stripEnvelopeField(parsed as Record<string, unknown>, sessionId);
    if (firstPrepare) ++session.stats.requests;
    // #3222: #651's reasoning-drop plan, computed on the INBOUND history before
    // core.processTurn — see planReasoningDrop for why the post-turn view is too late.
    let reasoningPlan = new Set<string>();
    let responsesRebased = reconcilePreTurnCompaction(session, "responses", log);

    // Unlike the legacy text-template heuristic, an opaque native checkpoint
    // explicitly announces a replacement history even after old blocks were
    // reaped. Persist its identity so replay/restart cannot reset newer folds.
    const checkpoint = isCodexHost(req.headers) && !hasCompactionTrigger(parsed.input)
        ? nativeCompactionKey(parsed.input) : undefined;

    // A codex client echoes our forged compaction item back in the next
    // request; replace it with a plain summary-carrying user message so the
    // handoff rides the replayable history (kernel-compressible, retained by
    // codex's own user-message rule) instead of a foreign opaque blob. Real
    // OpenAI blobs carry no bili marker and pass through untouched.
    let echoReplaced = false;
    if (Array.isArray(parsed.input)) {
        const { items, replaced, dropped } = replaceBiliCompactionItems(parsed.input);
        if (replaced + dropped > 0) {
            // Only a real replacement carries a summary into the history; a
            // drop-only echo removed a marker blob without inserting one, so the
            // forge-time captured summaries must still be re-injected (#1064).
            if (replaced > 0) echoReplaced = true;
            log("info", `[${sessionId}] replaced ${replaced} echoed bili compaction item(s) with summary handoff message(s)${dropped > 0 ? `, dropped ${dropped} legacy marker item(s)` : ""}`);
            parsed.input = items as typeof parsed.input;
        }
    }

    let processedMessages: CoreMessage[] = [];
    // #6181 2×2: the msgid + ledger-seq dual-channel the plugin host rides
    // on the body (src/msgid-pin.ts) — read and STRIPPED before any
    // projection so the real upstream never sees a field it does not know.
    // (Same discipline as the openai twin.)
    let incomingMsgIds = (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    const incomingSeqsRaw = incomingSeqsOf(parsed);
    delete (parsed as unknown as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    delete (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    // #564/#2627: the ordering separators THIS turn's repair actually inserted,
    // recorded by the producer so provenance never has to be inferred from item
    // text later. Empty on the overwhelming majority of turns.
    let separatorSlots: SeparatorSlot[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let renderTailStart: number | undefined;
    let historyRebuilt = false;
    let egressArmed = false;
    let compressInjected = false;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let responsesProjection: ResponsesProjection | undefined;
    let rebuiltInput: ResponseInputItem[] | string = parsed.input;
    let toolsOut = parsed.tools;
    let transformOk = false;
    let codexForge: Prepared["codexForge"] | undefined;
    let responsesDevContent: string | undefined;
    let injectedForgedSummaries: string[] = [];
    let sysNotes: string[] = [];
    // #3713: billed tokens of the #1638-masked mid-history sys/dev items — they
    // ride the rebuilt input verbatim yet enter neither projection.msgs nor
    // projection.systemParts, so every projection-built estimator must add them
    // back explicitly (same extraction + chars/4 method as estimateWireOverhead).

    // #242: over-long input item ids (poisoned rollouts) 400 upstream on every
    // request; rewrite them to short deterministic ids before anything reads
    // or replays the input.
    // omp-style type-less user items must be typed before the projection
    // drops them (see normalizeResponsesMessageItems) — before id sanitize and
    // whitespace drop so those see the canonical form.
    const typedItems = normalizeResponsesMessageItems(parsed.input);
    if (typedItems > 0) {
        log("info", `[${sessionId}] stamped type:"message" on ${typedItems} type-less input item(s) before projection (omp wire form)`);
    }
    sanitizeResponsesInputIds(parsed.input);

    const droppedEmpty = dropWhitespaceResponsesMessages(parsed.input);
    if (droppedEmpty > 0) {
        log("info", `[${sessionId}] dropped ${droppedEmpty} whitespace-only message item(s) before projection (flattened-turn artifact)`);
    }

    const markerCounts = stripRawStage(parsed, "responses");
    logRawStripCounts(markerCounts, log, sessionId);

    // zed cloud wire: the response is NDJSON byte-passthrough, so an in-stream
    // acp loop is structurally unreachable (same reasoning as DSH #3177) — the
    // model-side compress surface (tools + standing prompt + nudge) is off.
    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    const shouldInject = opts.compress.injectTool && !zedLane;
    const injectTools = shouldInject && !pluginMode;
    // #3417: surface gating lives in lane-decisions (observed reachability
    // overrides the dsh default, #3401).
    const laneDecisions = resolveLaneDecisions({ protocol: "responses", pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, parsed, shouldInject, pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined });
    // Effective gate for the standing prompt + nudge: DSH reads as injectTool-off so it takes the same
    // stable tags-only developer slot as any non-injecting session (prefix cache stays append-stable).
    let compressSurfaceOn = laneDecisions.compressSurfaceOn;
    // Codex native remote-compact request: no compress prompt/tools (the model
    // produces the compaction itself), no acp tags, plain passthrough so the
    // response terminal state can gate the rebase marker.
    const isCompactionTrigger = hasCompactionTrigger(parsed.input);
    // #3477: codex compaction FORM (trigger / recognized local prompt / ordinary
    // turn), computed on the echo-replaced input (final for the request) BEFORE
    // processTurn so the post-turn archive below can gate on it. A compaction-
    // generation request is the compression mechanism itself and must NOT consume
    // an announced /__bili/plugin/compact boundary — only an ordinary turn may.
    // Reused at the forge branch instead of being re-derived there.
    const compactForm: "trigger" | "prompt" | undefined = isCompactionTrigger
        ? "trigger"
        : hasCompactionPrompt(parsed.input)
            ? "prompt"
            : undefined;
    // Route config is keyed by the upstream THIS request goes to (#286: a
    // session can outlive its first relay — session.meta.upstreamOrigin is
    // first-wins and would silently ignore the new relay's route settings).
    const codexTextHost = isCodexResponsesLite(req.headers, parsed) || isChatGptCodexUpstream(upstreamOrigin);
    const responsesTextProtocol = FORCE_TEXT_PROTOCOL ||
        resolveCompressProtocol(opts.routes, upstreamOrigin) === "marker" ||
        codexTextHost;
    const nativeCompactPrompt = compactForm === "prompt";
    if (nativeCompactPrompt) compressSurfaceOn = false;
    const renderTags: "text-only" | "none" = knobRenderNone() || isCompactionTrigger || nativeCompactPrompt ? "none" : "text-only";

    // Pre-decode / pre-kernel fast-path for trigger-form Codex compaction:
    // when the gate already passes with active blocks, forge directly from
    // session.state.blocks WITHOUT running responsesToCore, fold-reconcile, or
    // core.processTurn over a 100+ MiB compaction payload whose wire output is
    // discarded anyway (eliminates multi-second event-loop stalls on compact).
    if (compactForm === "trigger" && isCodexHost(req.headers)) {
        const fastCompactMode = codexCompactMode();
        const fastGate =
            codexCompactIntercepts(fastCompactMode) &&
            codexCompactGatePre(session, config.modelContextLimit);
        if (fastGate) {
            const summaries = session.state.blocks.filter((b) => b.active).map((b) => b.summary);
            const prevForged = session.metadata.codexForgedSummaries as string[] | undefined;
            const captured = mergeForgedSummaries(prevForged, session.state.blocks);
            if (captured.length !== (prevForged?.length ?? 0) || captured.some((s, i) => s !== prevForged?.[i])) {
                session.metadata.codexForgedSummaries = captured;
                markDirty(session);
            }
            const est = typeof parsed.input === "string"
                ? defaultCountTokens(parsed.input)
                : Math.max(1, Math.ceil(estimateJsonBytes(parsed.input ?? "") / 4));
            const rawTotal = session.stats.lastInputTokens > 0 ? session.stats.lastInputTokens : est;
            const forgeCeiling = config.modelContextLimit > 0
                ? Math.max(1, Math.floor(config.modelContextLimit * 0.5))
                : rawTotal;
            const total = rawTotal > forgeCeiling ? Math.min(est, forgeCeiling) : rawTotal;
            const forged = {
                kind: "trigger" as const,
                ...buildTriggerForgeBody(summaries.join("\n\n"), { inputTokens: total, outputTokens: 0, totalTokens: total }, stream),
            };
            // Like the slow compact path, this local reply did not ingest the
            // previous output or the trigger's new input. Only the retained
            // WS history can replay those items. Never stamp an older row.
            log("info", `[${sessionId}] codex compact intercepted (trigger form fast-path); forged ${stream ? "SSE" : "JSON"} with ${summaries.length} block summary(s), upstream not contacted`);
            return {
                body: "",
                session,
                processedMessages: [],
                originalMessages: [],
                judgeBaseline: undefined,
                responsesProjection: undefined,
                systemNotes: sysNotes,
                protocol: "responses",
                stream,
                compressInjected: false,
                pluginMode,
                mcpDialectNote: laneDecisions.mcpDialect,
                responsesTextProtocol,
                nudge: undefined,
                nudgeOutcome: undefined,
                prompts,
                surface,
                renderTags,
                resetAfterSuccess: false,
                codexForge: forged,
                dropReasoning: (msgs: BiliMessage[]) => applyReasoningDrop(msgs, reasoningPlan, log, sessionId),
            };
        }
    }

    // #5874 P2-final: in-request snapshot flush verdict (set after processTurn,
    // read at end-of-prepare to decide whether the debounce still needs a shot).
    let snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    let anchoredDeltaLanded = false;
    let emptyTurnPreserved = false;
    // #7064 §8 phase 2: x-bili-msgid-mode signal (set after stage 0 below).
    let msgidModeHeaders: Record<string, string> | undefined;
    let envDebug: { cmd: "create" | "append"; anchorId?: string; entries: number } | undefined;
    let attachedRetrievals: PendingRetrieval[] = [];
    let egressTurnRecorded = true;
    try {
        // [#1638] Position-preserve mid-history system/developer items for
        // plugin agents and native Codex. Both append developer
        // notifications mid-history and re-send them every turn; the kernel
        // hoists system/developer content from ANY position into
        // projection.systemParts, so the merged developer block injected at
        // the front of the rebuilt input churns every turn and breaks the
        // upstream prefix cache (sawtooth down to the instructions-only
        // residual). Marking the non-head items with an unknown type just for
        // the duration of responsesToCore keeps them out of systemParts and
        // puts them in the projection layout as coreId-less slots, which
        // patchResponsesInput re-emits verbatim in their original position —
        // the position-preserved semantics the openai-chat wire already has
        // (head-only hoist, kernel src/wire/openai.ts). Other proxy clients
        // retain their existing hoist behavior for strict upstreams (#377).
        // #2867: canonical incoming system/developer view — computed BEFORE the
        // in-place marking below re-types the mid items, and independent of
        // pluginMode by construction (kernel systemParts order mirrored:
        // instructions first, then every sys/dev item in wire order). This is
        // what the host SENT; the ledger pairs it with the forwarded-projection
        // fingerprint so a self-heal mode switch stops masquerading as a host
        // rewrite (#2867).
        const canonicalSysDev = canonicalResponsesSystem(parsed);
        const curMode: "plugin" | "proxy" = pluginMode ? "plugin" : "proxy";
        const prevMode = session.metadata[METADATA_LAST_RESPONSES_MODE] as "plugin" | "proxy" | undefined;
        session.metadata[METADATA_LAST_RESPONSES_MODE] = curMode;
        if (prevMode !== undefined && prevMode !== curMode) {
            const reason = curMode === "plugin"
                ? "plugin lane restored (live x-bili-plugin header)"
                : pluginLaneDegraded(session)
                    ? "self-heal degrade-to-proxy (#2155)"
                    : "plugin header absent (headerless client or pi-subagent channel fallback #2268)";
            log("info", `[${sessionId}] [responses] compression mode switched ${prevMode}→${curMode} (${reason}) — the forwarded system projection may change shape with it; any resulting prefix invalidation is attributed to this projection switch, not a host rewrite (#2867)`);
        }
        // #4166: the #1638 re-typing trick is retired. Position preservation
        // is codec-native now — responsesToCore turns mid-history
        // system/developer items into positioned sidecar cores (with refs,
        // fold coverage, and byte-stable verbatim re-emission) for EVERY
        // client, not just plugin/codex; the head prefix still hoists into
        // systemParts for strict single-system upstreams (#377).
        // Plugin envelope (discussions/7978, 4-lane) — MINIMAL BODY: an
        // envelope session's body carries ONLY x_bili_env + model + scalars
        // (+ x_bili_system) — NO vendor `input`. Entries are RESPONSES wire
        // items (message items + function_call / function_call_output typed
        // items — the wire is item-native, so the converter flows them all
        // through the normal path). Splice at the WIRE level:
        // create = the entries; append = the ledger's OWN rows up to and
        // including the anchor (coreToResponses rebuilds each core's run
        // byte-exact) + the tail. x_bili_system becomes parsed.instructions
        // (the lane's native system carrier). Legacy bodies (input present)
        // flow through untouched.
        const env = envRaw !== undefined ? parseEnvelopeForLane(envRaw, "responses", sessionId) : undefined;
        if (env !== undefined) envDebug = { cmd: env.cmd, anchorId: env.anchorId, entries: env.ids.length };
        let envSpliced: { prefixEls: number } | undefined;
        // Append-only override for the RECORD form (see the openai lane):
        // ledger prefix cores (element structure + client ids intact) + the
        // tail cores canonicalized alone — never the re-canonicalized
        // spliced wire (it would collapse the prefix's separate elements
        // and re-mint their client ids on every append).
        let envRecordMsgs: BiliMessage[] | undefined;
        if (env !== undefined && (!Array.isArray(parsed.input) || (parsed.input as unknown[]).length === 0)) {
            if (envSysText !== undefined) parsed.instructions = envSysText;
            const entries = env.entries.map((e) => e.msg as unknown as ResponseInputItem);
            if (env.cmd === "create") {
                parsed.input = entries;
            } else {
                const { prefix, prefixEls } = rebuildAppendPrefix(sessionId, env.anchorId!);
                envSpliced = { prefixEls };
                const pg = wirePinGroups(prefix);
                if (pg !== null) {
                    const tailConv = responsesToCore({ ...parsed, input: entries }, { prefixToolNames: previousToolNames(prefix) });
                    envRecordMsgs = [...prefix, ...restampTailCores(tailConv.msgs, pg.min + pg.size)];
                }
                parsed.input = [...coreToResponses(prefix), ...entries];
            }
            log("info", `[${sessionId}] envelope: minimal body spliced (${env.cmd}, ${(parsed.input as unknown[]).length} wire element(s) from ${env.cmd === "create" ? "entries" : "ledger+tail"})`);
        }
        // Verify the append BEFORE converting its tail. A new converter per
        // delta would restart identical tool results at ordinal zero and
        // alias both the historical ref and the wire layout slot. A re-prepare
        // must use the same prefix, even after the first pass saved the delta.
        const cachedAnchored = wsAnchored ? getCachedAnchoredTurn(req) : undefined;
        const receipt = wsAnchored?.transcript;
        // Re-entry is valid only for the same delta. Hash before conversion
        // so in-place edits also invalidate the cached canonical view.
        const deltaKey = wsAnchored ? transcriptDigests([parsed.input]).full : undefined;
        if (cachedAnchored && cachedAnchored.deltaKey !== deltaKey) throw new SnapshotAnchorFallbackError("anchor-input-changed");
        if (wsAnchored && (!receipt || receipt.sessionId !== sessionId)) throw new SnapshotAnchorFallbackError("anchor-unproven");
        // Read the pointers, coverage and bytes from one SQLite snapshot.
        // A re-prepare must see our own append, not a third party's new tail.
        const prefix = wsAnchored && receipt && !cachedAnchored
            ? getStore().readTranscript(sessionId, receipt.key, () => buildAnchoredView(session, [], wsAnchored.tailSig))
            : undefined;
        if (wsAnchored && !prefix && (!cachedAnchored || !getStore().readTranscript(sessionId, cachedAnchored.committedKey, () => true))) {
            throw new SnapshotAnchorFallbackError("anchor-transcript-changed");
        }
        if (prefix && !prefix.ok) throw new SnapshotAnchorFallbackError(prefix.reason);
        const anchoredBase = cachedAnchored ?? prefix;
        const prefixIds = anchoredBase?.prefixIds;
        // The cached view also includes the delta. Only earlier calls give delayed results their names.
        const prefixToolNames = anchoredBase ? previousToolNames(anchoredBase.view, anchoredBase.tailStart) : undefined;
        const projection = inSyncPhase("responses-project", () => responsesToCore(parsed, prefixIds ? { prefixIds, prefixToolNames } : undefined));
        if (checkpoint && checkpoint !== session.metadata.codexNativeCompactionKey) {
            const covered = coveredRealHistoryIds(session.state.blocks);
            const gap = foldCoverage(covered, projection.msgs.map(message => message.id));
            // A checkpoint may predate this process's first observation (for
            // example after an upgrade). Keep folds whose entire source still
            // exists; only missing coverage or an empty substrate needs rebasing.
            const rebase = covered.size === 0 || gap !== null;
            if (rebase) {
                markNativeCompactionBoundary(session);
                reconcileNativeCompactionBoundary(session);
                responsesRebased = true;
            }
            session.metadata.codexNativeCompactionKey = checkpoint;
            markDirty(session);
            log("info", `[${sessionId}] native opaque Responses checkpoint observed; ACP state ${rebase ? "rebased" : "retained (coverage intact)"}`);
        }
        responsesProjection = projection;
        // Client's own system text captured BEFORE the anchor reconciliation
        // below can replace systemParts — fingerprinting the post-anchor value
        // would track bili's managed text and hide client-side drift (#1930-3).
        const responsesClientSystem = joinResponsesSystemSections(projection.systemParts);
        // Compaction-trigger requests are the compression mechanism itself —
        // their payload shape must not gain anchor state or note items.
        if (opts.stableSystemAnchor && !pluginMode && !isCompactionTrigger) {
            const fresh = joinResponsesSystemSections(projection.systemParts);
            const outcome = reconcileSystemAnchor(session, "responses", fresh, sessionId, log);
            sysNotes = outcome.notes;
            if (outcome.outbound !== fresh) projection.systemParts = outcome.outbound ? [outcome.outbound] : [];
        }
        let { msgs } = projection;
        if (envRecordMsgs !== undefined) msgs = envRecordMsgs;
        originalMessages = msgs;
        // Envelope checks + pin handoff (same contract as the openai lane):
        // create → full list; append → [anchor, ...tail] short list — both
        // feed runStage0 below, which dispatches full vs incremental pin
        // exactly as the openai lane does (same shared stage-0 helper).
        if (env !== undefined) {
            checkAppendAnchor(env, sessionId);
            checkAppendReplay(env, sessionId);
            const handoff = envelopePinHandoff(env, msgs, sessionId, envSpliced?.prefixEls);
            incomingMsgIds = handoff.incomingMsgIds ?? handoff.incomingTailIds;
            log("info", `[${sessionId}] envelope: ${env.cmd} anchor=${env.anchorId ?? "-"} entries=${env.ids.length} — ids pinned ${env.cmd === "create" ? "positionally" : "anchored at the tail"}`);
        }
        // #6181 2×2: stamp the M2 seqs carrier onto the converted array
        // (parallel to input; malformed/absent → null → the M2 fast path is
        // disabled, the full-resend world-match path still works).
        const incomingSeqs: number[] | null =
            incomingSeqsRaw !== undefined && incomingSeqsRaw.length === msgs.length && validateMsgSeqs(incomingSeqsRaw, msgs.length).ok
                ? incomingSeqsRaw
                : null;
        if (incomingSeqs !== null) applyMsgSeqStamps(msgs, incomingSeqs);
        // #6181 2×2 stage 0 (brief 19544722): the SHARED pin + world-match
        // + kernel-input assembly (src/snapshot/stage0.ts — the SAME helper
        // as the openai lane, same red gate). Before processTurn, so an R3
        // FoundationRejectError carries zero kernel side effects.
        // #6564 note: the responses-wire pin that #6564 added inline here is
        // SUBSUMED by runStage0 (same validateMsgIds+applyMsgIdPin under the
        // pluginLaneServerHistory gate); the pinned `msgs` flows through the
        // render below to the kernel/store. No double-pin.
        const s0 = runStage0({
            sessionId,
            lane: "responses",
            msgs,
            incomingMsgIds,
            incomingSeqs,
            pluginMode,
            // Identity consolidation (discussions/7591): egress-on sessions
            // carry no conversations row — the in-memory metadata field is
            // the row's source of truth, use it instead of the store lookup.
            // Predicate mirrors the row write verbatim (ingest.ts namespace =
            // the pluginAgent when a non-empty string, else "proxy") so the
            // two cannot drift apart.
            convBound: session.metadata["egressAuthority"] === true ? (typeof session.metadata["pluginAgent"] === "string" && session.metadata["pluginAgent"] !== "") : undefined,
            log,
        });
        const egressSide = isCompactionTrigger || egressTinyBudget(parsed);
        egressArmed = egressAuthorityArmed({ session, pluginMode, pinned: s0.pinned !== null, sideRequest: egressSide });
        if (s0.pinned !== null) {
            msgs = s0.pinned;
            originalMessages = msgs;
        }
        // #7064 D3 (尾锚常活): the stage-0 cursor may have advanced BEFORE
        // processTurn — bump the session revision so the per-turn snapshot
        // flush below (snapFlush epoch proof) observes the advance. A fork
        // taken between the cursor write and the flush otherwise reads a
        // STALE parent revision and lands the child on the wrong lane.
        if (s0.anchorAdvanced) markDirty(session);
        // #7064 §8: the pin-mode signal (what the client may send NEXT
        // turn) rides this lane's response headers — the responses lane
        // has no watermark plane, so it is stamped independently of
        // x-bili-pf-seq (the client's pfIdTailForm reads mode only).
        // #6785 review fix: "incremental" is gated on the flag (the upgrade
        // never travels while it is off); the "full" DOWNGRADE travels even
        // when the flag is off — the rollback self-heal (an already
        // upgraded client must be told to send the full form again).
        if (s0.pinMode === "full" || (featureEnabled("pluginMsgIdIncremental") && s0.pinMode !== null)) {
            msgidModeHeaders = { [MSGID_MODE_HEADER]: s0.pinMode };
        }
        // #3756 snapshot render: outbound prefix from the unified transcript
        // (fold-time ids, immune to identity re-mints); live tail keeps the
        // client's bytes. No-op when the lane is inactive/degraded; the
        // reconcile call below still observes the CLIENT view.
        // #4804 WS delta continuation: the session layer short-circuited a
        // previous_response_id delta onto an augmented body ([...prevOutput,
        // ...newInput]) and stamped this request with the wsTailSignature of its
        // last converted message. The prefix renders from the unified
        // transcript, the whole converted body rides verbatim as tail — no
        // chain walk. A verification miss throws the typed fallback error;
        // the session layer turns it into the 400 the client answers with a
        // full replay (lossless recovery).
        const deltaMsgs: BiliMessage[] = msgs;
        let renderMsgs: BiliMessage[];
        if (wsAnchored) {
            if (cachedAnchored) {
                delete session.metadata["snapshotRenderDegradeReason"];
                renderTailStart = cachedAnchored.tailStart;
                anchoredDeltaLanded = true;
                renderMsgs = cachedAnchored.view;
            } else {
                const anchored = prefix!;
                delete session.metadata["snapshotRenderDegradeReason"];
                renderTailStart = anchored.tailStart;
                noteAnchoredRender(session, log);
                renderMsgs = [...anchored.view, ...deltaMsgs];
            }
        } else {
            ({ view: renderMsgs, tailStart: renderTailStart } = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log, replay: WS_REPLAY_REQ_PROP in req }));
        }
        // #7439 follow-up (C6), re-cut 2026-11-29: LIVE RID STAMP (system
        // row = sentinel rid 0; live and cold rebuild are one number space).
        // Same reference when off.
        renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined, session.state);
        // On anchored WS delta turns, `deltaMsgs` holds ONLY the 2-6 new items,
        // while `renderMsgs` is the full canonical conversation view. Every
        // whole-conversation pass (orphan GC, fold coverage, compaction checks,
        // preflight, #1195 overflow refold, refreshFolded) MUST observe the
        // canonical view — passing tail-only deltaMsgs reaps all active blocks
        // on delta turn 3 and truncates preflight/refold to 2 messages.
        const canonicalMsgs: BiliMessage[] = wsAnchored ? renderMsgs : msgs;
        originalMessages = canonicalMsgs;
        // #4241: the render lane replaced the view (reference-inequality is the
        // discriminator — maybeSnapshotView returns the SAME array when idle),
        // so the judged baseline is the rendered transcript, not the inbound.
        judgeBaseline = renderMsgs !== msgs ? renderMsgs : undefined;
        if (opts.debug) {
            log("info", `[${sessionId}] input items: ${Array.isArray(parsed.input) ? parsed.input.map((i: ResponseInputItem) => i.type).join(",") : "(string)"}`);
        }
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageReserveFor(session, "responses", parsed, opts, billingUpstream ?? upstreamOrigin));
        // Absorb markers ride in the kernel's processTurn output (gated by
        // config.absorb). The marker/text protocol has no native tool channel,
        // so strip absorb from the loop config there (both modes).
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        const absorbTools = absorbToolsFor(absorbBlock?.toolName ?? ABSORB_TOOL_NAME);
        const absorbActive = absorbBlock?.enabled === true && shouldInject && !isCompactionTrigger && !responsesTextProtocol;
        // #5765: block ops ride the hybrid function lane too (text protocol
        // included — unlike absorb they ARE function tools there).
        const blockOps = blockOpsTools();
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && shouldInject && !isCompactionTrigger;
        const rulesActive = rulesEnabled(config) && shouldInject && !isCompactionTrigger && !responsesTextProtocol;
        const codexLane = !isCompactionTrigger && isCodexHost(req.headers);
        const standingPrompt = compressSurfaceOn && !isCompactionTrigger && !knobNoCompressPrompt();
        const injectWireTools = standingPrompt && injectTools && !knobNoInjectTool();
        const compression = stageCompressionSurface({
            prompts, surface, visibilityMarkers,
            mcpDialectNote: laneDecisions.mcpDialect,
            blockOpsActive,
            protocolKind: responsesTextProtocol ? "hybrid" : "function",
            prompt: standingPrompt ? "standing"
                : !compressSurfaceOn && !isCompactionTrigger && !knobNoCompressPrompt() && !knobRenderNone() ? "tags" : "none",
            includeToolNotes: standingPrompt,
            clientTools: parsed.tools,
            buildTools: injectWireTools ? () => {
                // #1712: only CCR sessions support range-based decompression.
                const ccrOn = ccrEnabled(session);
                const declarations = responsesTextProtocol ? [
                    ...(ccrOn ? BILI_ACP_READONLY_TOOLS_RESPONSES : BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE),
                    ...(blockOpsActive ? blockOps.responses : []),
                ] : [
                    ...(ccrOn ? BILI_ACP_TOOLS_RESPONSES : BILI_ACP_TOOLS_RESPONSES_NO_RANGE),
                    ...(absorbActive ? [absorbTools.responses] : []),
                    ...(rulesActive ? [RULE_TOOL_RESPONSES] : []),
                    ...(ccrOn ? [retrieveToolsFor(retrieveToolName(session)).responses] : []),
                    ...(imageRescaleToolArmed(session) ? [READ_ORIGINAL_IMAGE_TOOL_RESPONSES] : []),
                    ...(blockOpsActive ? blockOps.responses : []),
                ];
                return injectResponsesTool(parsed.tools, declarations, surface?.toolPrompts, externalSummaryEnabled(config), parsed);
            } : undefined,
            loopWithoutTools: injectTools && !injectWireTools && !isCompactionTrigger && !nativeCompactPrompt,
            config: resolveInitialTakeoverConfig(
                session,
                ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined }),
                { codexLane },
            ),
            requireSuccess: !!wsAnchored || requiresAuthorityTransform(session, pluginMode, egressArmed, envRaw),
            sessionId, log,
        });
        const { loopConfig } = compression;
        const dshLane = !isCompactionTrigger && laneDecisions.profile.compactsClientSide; // #3417 registry property (dsh native compaction, #2432)
        if ((codexLane || dshLane) && session.state.blocks.some((b) => b.active)) {
            const coveredBeforeLocalCompact = coveredRealHistoryIds(session.state.blocks);
            const localGap = foldCoverage(coveredBeforeLocalCompact, canonicalMsgs.map((m) => m.id));
            // Use the same pre-turn ids for checkpoint novelty and authorship.
            if (dshLane && localGap && reconcileDshCheckpoint(session, canonicalMsgs, new Set(Object.keys(session.state.messageRefs.byRaw)), log, localGap)) {
                responsesRebased = true;
            } else if (localGap && codexLane && !echoReplaced && carriesCodexLocalCompactionSummary(canonicalMsgs)) {
                const missing = localGap.expected - localGap.matched;
                if (missing >= CODEX_LOCAL_COMPACTION_MIN_MISSING && missing * 2 >= localGap.expected) {
                    recordConflict(session, "native-compaction", `codex local auto-compaction: ${missing}/${localGap.expected} covered id(s) replaced by the compacted history; rebasing ACP state (#2372)`);
                    log("warn", `[${sessionId}] codex local auto-compaction detected (${localGap.matched}/${localGap.expected} covered ids retained) — rebasing ACP state onto the compacted history (#2372)`);
                    markNativeCompactionBoundary(session);
                    reconcileNativeCompactionBoundary(session);
                    responsesRebased = true;
                }
            }
        } else if (codexLane && !echoReplaced && session.stats.requests > 1) {
            // Post-compaction takeover on 0-block sessions: when a new Codex
            // conversation never accepted a nudge (0 active blocks) and Codex
            // triggers local auto-compaction, the old branch skipped rebase,
            // leaving lastNudgeShownTokens / selfHeal / emergencyNudgeGate
            // pinned at pre-compaction highs so billion-context stayed silent
            // until the next overflow. Detect a NEW Codex local compaction
            // summary when history shrank or prior pressure existed, and rebase.
            const knownIdsBeforeLocalCompact = new Set(Object.keys(session.state.messageRefs.byRaw));
            const hadPriorHistory =
                session.state.nudge.lastNudgeShownTokens > 0 ||
                session.stats.lastInputTokens > 0 ||
                knownIdsBeforeLocalCompact.size > canonicalMsgs.length;
            if (hadPriorHistory && carriesNewCodexLocalCompactionSummary(canonicalMsgs, knownIdsBeforeLocalCompact)) {
                recordConflict(session, "native-compaction", `codex local auto-compaction on 0-block session: new compaction summary detected; rebasing ACP state`);
                log("warn", `[${sessionId}] codex local auto-compaction detected on 0-block session — rebasing ACP state onto compacted history`);
                markNativeCompactionBoundary(session);
                reconcileNativeCompactionBoundary(session);
                responsesRebased = true;
            }
        }
        const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
        // #3477: snapshot the active fold blocks BEFORE processTurn's syncBlocks
        // deactivates the ones whose covered ids left the shortened history; the
        // post-turn archive below consumes the announced /__bili/plugin/compact
        // boundary (#395) against this pre-turn set. Mirrors the anthropic/openai/
        // google lanes — the responses lane was the only one missing the consumer.
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        // #3587: keep native Pi compress carrier identity — plugin lanes re-send
        // their own compress call pairs; reconcile their ids before the re-anchor.
        if (pluginMode && !isCompactionTrigger && !hasCompactionPrompt(parsed.input)) reconcilePluginFoldCallIds(session, canonicalMsgs);
        // [#1921] re-anchor fold coverage onto churned-but-same messages
        // before the #1195 snapshot, so covered ids surviving a client
        // re-serialization stay covered (src/fold-reconcile.ts).
        const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
        const reconcileOutcome = wsAnchored
            ? undefined
            : inSyncPhase("fold-reconcile", () => reconcileFoldCoverage(session, canonicalMsgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, canonicalMsgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) }));
        // On anchored WS delta turns where instructions/system items were
        // omitted from the delta body, keep the session's established system
        // prompt fingerprint intact instead of flapping 18739 -> 2 -> 18739.
        if (!isCompactionTrigger && !(wsAnchored && responsesClientSystem.trim().length === 0)) {
            noteSystemPromptFingerprint(session, responsesClientSystem, { sessionId, log });
            // #2867: the mode-independent twin — lets the ledger classify a
            // forwarded-system flip as host-side vs proxy-projection-side.
            noteCanonicalSystemFingerprint(session, canonicalSysDev);
        }
        // #1195: pre-turn snapshot of the fold's covered ids — syncBlocks inside
        // processTurn may deactivate fully-drifted blocks, erasing them.
        const foldCoveredBefore = session.stats.pendingFoldUsage === true
            ? coveredRealHistoryIds(session.state.blocks)
            : null;
        // #3222: BEFORE processTurn — its hide-compress-calls node removes
        // inactive call+result pairs inside, which would strip the anchors
        // this pass needs (the leak applies to the bare name too).
        reasoningPlan = planReasoningDrop(renderMsgs, reasoning, isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed)));
        // #4528: processTurn is the largest single synchronous pass over the
        // resent history; yield before it so UI/API requests that queued during
        // this turn are served, not frozen behind the whole turn.
        await yieldToEventLoop();
        let willInjectNudge = false;
        let emergencyPressureHeld = false;
        let decideTier1Arm = false;
        let stampEmergencyGate = false;
        let mediaCriticalOverride = false;
        emptyTurnPreserved = !wsAnchored && shouldPreserveStateOnEmptyTurn(renderMsgs, originalMessages, session, responsesRebased);
        if (emptyTurnPreserved) {
            log("info", `[${sessionId}] zero-message responses request on active session — preserving ${session.state.blocks.filter((b) => b.active).length} active block(s) and persisted transcript tail (kernel state untouched)`);
            processedMessages = [];
        } else {
        // #5293: re-anchor the nudge growth reference after a user-aborted turn (no-op otherwise).
        absorbAbortedTurnGrowth(session, tokenCount);
        // #6531: snapshot before the kernel pass so a 4xx reject of the
        // nudge-carrying request rolls the cadence back to pre-turn (lane
        // mirror of the anthropic-lane fix).
        nudgeStampsBefore = nudgeStampsOf(session);
        const turn = inSyncPhase("process-turn", () => core.processTurn({ messages: renderMsgs, state: session.state, config: loopConfig, tokenCount, tokenCountSource, renderTags, contentStore: contentStoreOf(session) }));
        session.state = turn.state;
        const nudgeHeldAfterReject = session.transient?.nudgeHeldAfterReject === true;
        if (nudgeHeldAfterReject || !compression.ready) restoreNudgeStamps(session, nudgeStampsBefore);
        adoptContentStore(session, turn.contentStore);
        // In-request ledger flush: the transcript up to THIS user message is
        // durable before the model call (#3397 durability-before-render) and
        // the stage-0 envelope / M2 evidence read a current ledger.
        // Transient compaction turns (`compactForm !== undefined`) append an
        // ephemeral `SUMMARIZATION_PROMPT` / `compaction_trigger` tail that
        // Codex discards right after compaction — never overwrite
        // `session.lastMessages` with it or trigger a synchronous multi-second
        // `path=full` SQLite ingest on the compaction turn itself.
        if (compactForm === undefined) {
            if (wsAnchored) {
                if (!cachedAnchored) {
                    // Avoid a second, unchecked full write from resident
                    // memory. Append under the same transcript comparison
                    // even if the previous raw array is still in flight.
                    const ok = getStore().ingestAnchoredDelta(session, deltaMsgs, (raw) => {
                        try { return wsTailSignature(JSON.parse(raw) as BiliMessage) === wsAnchored.tailSig; }
                        catch { return false; }
                    }, receipt!.key);
                    const committedKey = ok && getStore().committedTranscript(deltaMsgs);
                    if (!committedKey) throw new SnapshotAnchorFallbackError("anchor-delta-persist-miss");
                    // A later metadata flush must preserve the verified append.
                    session.lastMessages = undefined;
                    session.lastMessagesFolded = undefined;
                    session.lastMessagesMediaSpilled = undefined;
                    anchoredDeltaLanded = true;
                    snapFlush = { ok: true, epoch: session.revisionEpoch };
                    setCachedAnchoredTurn(req, {
                        committedKey, deltaKey: deltaKey!,
                        view: renderMsgs,
                        prefixIds: prefixIds!,
                        tailStart: renderTailStart ?? 0,
                        tailSig: wsAnchored.tailSig,
                    });
                }
            } else {
                snapshotMessages(session, deltaMsgs);
                snapFlush = await SessionStore.flushOrSkip(session);
            }
            const lastDeltaMsg = deltaMsgs[deltaMsgs.length - 1];
            // A successful envelope write, a queued write or a stale disk
            // adoption cannot stand in for this exact raw projection.
            if (lastDeltaMsg && !pluginMode && !cachedAnchored && snapFlush?.ok) {
                const key = getStore().committedTranscript?.(deltaMsgs);
                if (key) setWsCommitTailSig(req, wsTailSignature(lastDeltaMsg), { sessionId, key });
            }
        }
        // #4528: split the kernel pass from its post-processing scan passes so
        // each is a bounded synchronous stretch rather than one long block.
        await yieldToEventLoop();
        // The fold from last turn's compress has now materialized in state —
        // future usage reports are post-fold reality, drop the credit.
        session.stats.compressCreditTokens = 0;
        if (foldCoveredBefore !== null && !isCompactionTrigger && canonicalMsgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
            const gap = foldCoverage(foldCoveredBefore, canonicalMsgs.map((m) => m.id));
            if (gap) log("warn", `[${sessionId}] [acp-drift] fold coverage mismatch: ${gap.matched}/${gap.expected} covered message id(s) present in resent history — ${gap.expected - gap.matched} covered id(s) missing from resent history — mutation (content edit invalidates content-hash refs, fold silently lost) or client-side deletion/truncation (benign, message no longer on the wire); observability complement to the #1328 overflow rescue (#1195)`);
        }
        storeEffectiveAbsorb(session, loopConfig);
        storeEffectiveBlockOps(session, loopConfig);
        storeEffectiveRules(session, config);
        turn.messages = applyAbsorbView(turn.messages, session.state, loopConfig, tokenCount);
        ({ judgeBaseline, renderTailStart } = absorbJudgeBaseline(judgeBaseline, originalMessages, turn.messages, session.state, loopConfig, renderTailStart));
        turn.messages = attachSubagentSessions(turn.messages, session);
        if (turn.nudge) turn.nudge.compressibleRanges = filterDeadRanges(session, excludeDeadRefRanges(viableRanges(turn.nudge.compressibleRanges), session.state.deadRefs));
        nudge = turn.nudge;
        session.stats.contextTokens = tokenCount;
        session.stats.contextTokensSource = tokenCountSource;
        if (!session.meta.title || isAutoInjectedNotification(session.meta.title) || isSubagentPrompt(session.meta.title)) {
            const t = deriveTitle(canonicalMsgs);
            if (t) session.meta.title = t;
        }
        log("info", diagTagSummary(turn.messages, sessionId, renderTags));
        const nudgePolicy = evaluateNudgePolicy({
            session,
            nudge: turn.nudge,
            loopConfig,
            tokenCount,
            injectNudge: opts.compress.injectNudge,
            compressSurfaceOn: compression.ready && compressSurfaceOn,
            compactionTrigger: isCompactionTrigger,
            nudgeHeldAfterReject,
            decide,
            healthWindow: codexLane && codexCompactIntercepts() ? loopConfig.modelContextLimit * CODEX_COMPACT_HEALTH_RATIO : undefined,
            messages: renderMsgs,
        });
        const { decideFallbackOverride } = nudgePolicy;
        decideTier1Arm = nudgePolicy.decideTier1Arm;
        stampEmergencyGate = nudgePolicy.stampEmergencyGate;
        mediaCriticalOverride = nudgePolicy.mediaCriticalOverride;
        emergencyPressureHeld = nudgePolicy.emergencyPressureHeld;
        willInjectNudge = nudgePolicy.willInjectNudge;
        const caLine = recordNudgeObservation(sessionId, turn, tokenCount, config.modelContextLimit, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool));
        if (caLine) log("info", caLine);
        log("info", diagNudge(turn, sessionId, tokenCount, config.modelContextLimit, parsed.model, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool)));
        const ordered = repairResponsesAssistantOrdering(applyReasoningDrop(stripKernelSummaries(turn.messages, turn.state), reasoningPlan, log, sessionId), canonicalMsgs);
        processedMessages = ordered.messages;
        separatorSlots = ordered.slots;
        reconcilePostTurnCompaction({
            session,
            sessionId,
            knownRefsBefore,
            incomingMsgs: canonicalMsgs,
            activeBefore,
            reconcileOutcome,
            alreadyRebased: responsesRebased || compactForm !== undefined || wsAnchored !== undefined,
            skipArchive: compactForm !== undefined,
            attributeDshWitness: dshLane,
            log,
        });
        reapOrphansLogged(session, canonicalMsgs, log, sessionId);

        // Fast-path E2 Codex compaction interception (`trigger` and `#3008`
        // inline `prompt` forms): decide and forge BEFORE paying outbound wire
        // reconstruction (`patchResponsesInput`), Sharp `applyImageRescaleItems`,
        // `clampOutgoingOutput` (`imageReserveFor`), synchronous SQLite
        // `ingestRowsNow`, and multi-hundred-MiB `serializeJsonToBuffer(rebuilt)`
        // on an outbound payload that `codexForge` discards anyway.
        if (compactForm !== undefined) {
            const compactMode = codexCompactMode();
            const compactIntercepts = codexCompactIntercepts(compactMode);
            let uncoveredTextTokens = 0;
            if (config.modelContextLimit > 0 && originalMessages.length > 0) {
                const coveredIds = new Set<string>();
                for (const b of session.state.blocks) {
                    if (!b.active) continue;
                    for (const id of b.effectiveMessageIds) coveredIds.add(id);
                }
                const uncovered = coveredIds.size > 0
                    ? originalMessages.filter((m) => !coveredIds.has(m.id))
                    : originalMessages;
                uncoveredTextTokens = estimateCoreMessages(uncovered);
            }
            const promptForgeStaleBacklog =
                compactForm === "prompt" &&
                config.modelContextLimit > 0 &&
                uncoveredTextTokens >= config.modelContextLimit;
            const takeoverStaleBacklog =
                config.modelContextLimit > 0 &&
                uncoveredTextTokens >= config.modelContextLimit * CODEX_COMPACT_HEALTH_RATIO;
            if (promptForgeStaleBacklog && compactIntercepts && isCodexHost(req.headers)) {
                log("warn", `[${sessionId}] codex compact (prompt form) NOT forged: unfolded history (~${uncoveredTextTokens} tok) exceeds window (${config.modelContextLimit}) — forging stale block summaries would discard unsummarized turns; forwarding through overflow-refold pipeline`);
            }
            const promptCaughtUpWithBlocks =
                compactForm === "prompt" &&
                !promptForgeStaleBacklog &&
                config.modelContextLimit > 0 &&
                uncoveredTextTokens < config.modelContextLimit * CODEX_COMPACT_HEALTH_RATIO &&
                session.state.blocks.some((b) => b.active);
            const nativeTakeoverCatchUp =
                codexTakeoverArmed &&
                codexTakeoverCatchupDone &&
                !takeoverStaleBacklog &&
                session.state.blocks.some((b) => b.active);
            const gateReady = codexCompactGate(session, config.modelContextLimit, true);
            if (!promptForgeStaleBacklog
                && compactIntercepts
                && isCodexHost(req.headers)
                && (gateReady
                    || (!codexTakeoverArmed && promptCaughtUpWithBlocks)
                    || nativeTakeoverCatchUp)) {
                const summaries = boundForgeSummaries(session.state.blocks);
                const prevForged = session.metadata.codexForgedSummaries as string[] | undefined;
                const captured = mergeForgedSummaries(prevForged, session.state.blocks);
                if (captured.length !== (prevForged?.length ?? 0) || captured.some((s, i) => s !== prevForged?.[i])) {
                    session.metadata.codexForgedSummaries = captured;
                    markDirty(session);
                }
                if (compactForm === "prompt") {
                    session.metadata.codexPromptForgeLanded = true;
                    markDirty(session);
                }
                const est = processedMessages.length > 0
                    ? estimateCoreMessages(processedMessages)
                    : typeof parsed.input === "string"
                        ? defaultCountTokens(parsed.input)
                        : Math.ceil(estimateJsonBytes(parsed.input ?? "") / 4);
                const rawTotal = session.stats.lastInputTokens > 0
                    ? session.stats.lastInputTokens
                    : Math.max(est, 1);
                const forgeCeiling = config.modelContextLimit > 0
                    ? Math.max(1, Math.floor(config.modelContextLimit * 0.5))
                    : rawTotal;
                const total = rawTotal > forgeCeiling
                    ? Math.min(Math.max(est, 1), forgeCeiling)
                    : rawTotal;
                codexForge = compactForm === "trigger"
                    ? {
                        kind: "trigger",
                        ...buildTriggerForgeBody(summaries.join("\n\n"), { inputTokens: total, outputTokens: 0, totalTokens: total }, stream),
                    }
                    : {
                        kind: "prompt",
                        ...buildPromptForgeBody(summaries.join("\n\n"), { inputTokens: total, outputTokens: 0, totalTokens: total }, stream),
                    };
                transformOk = true;
                log("info", `[${sessionId}] codex compact intercepted (${compactForm} form); forged ${stream ? "SSE" : "JSON"} with ${summaries.length} block summary(s), upstream not contacted`);
                return {
                    body: "",
                    session,
                    processedMessages,
                    originalMessages,
                    judgeBaseline,
                    responsesProjection,
                    systemNotes: sysNotes,
                    protocol: "responses",
                    stream,
                    compressInjected: false,
                    pluginMode,
                    mcpDialectNote: laneDecisions.mcpDialect,
                    responsesTextProtocol,
                    nudge: undefined,
                    nudgeOutcome: undefined,
                    prompts,
                    surface,
                    renderTags,
                    resetAfterSuccess: false,
                    codexForge,
                    dropReasoning: (msgs: BiliMessage[]) => applyReasoningDrop(msgs, reasoningPlan, log, sessionId),
                };
            }
        }
        if (emergencyPressureHeld && nudgeOutcome === undefined) nudgeOutcome = "gated";
        }
        // [#1271/#1343] plugin mode CCR retrieval parity with Anthropic/OpenAI/Google.
        if (pluginMode && ccrEnabled(session)) {
            reconcileReloadedRetrievals(session);
            pruneExpiredRetrievals(session);
            attachedRetrievals = snapshotPendingRetrievals(session);
            if (attachedRetrievals.length > 0) processedMessages = [...processedMessages, ...attachedRetrievals.map((i) => i.injection)];
        }
        // #7398 all-lanes (ruling 7439-4): serve this turn's outbound core
        // from the egress op-log before the item rebuild — the recorded bytes
        // are this session's server truth. Compaction-generation turns
        // (trigger/prompt form) are transient, like title-gen, and are not
        // recorded nor served.
        let laneCore = processedMessages;
        // #7574: the swap (server authority) is armed by the ONE shared rule
        // (egressAuthorityArmed — same as the OpenAI lane). Every other main
        // turn is only recorded.
        if (!egressSide && egressPlaneGateOn()) {
            const st = getStore().egressOpLogStore();
            if (st) {
                const armed = egressArmed;
                const auth = resolveEgressAuthority({ session, st, sessionId, core: laneCore, log, armed });
                const recState = { ok: false };
                const served = recordAuthorityTurn(st, sessionId, auth, projection.systemParts.join("\n\n"), log, egressBlockLedgerFor(session), armed, envDebug?.cmd === "create", recState);
                egressTurnRecorded = recState.ok;
                if (served !== null) laneCore = served;
            }
        }
        rebuiltInput = patchResponsesInput(projection, laneCore);
        historyRebuilt = true;
        if (Array.isArray(rebuiltInput)) {
            const hoisted = hoistTrappedToolItems(rebuiltInput);
            if (hoisted !== rebuiltInput) {
                judgeBaseline = hoistedJudgeBaseline(judgeBaseline ?? originalMessages, renderTailStart ?? 0);
            }
            rebuiltInput = mergeAdjacentConfigurationUpdates(hoisted);
        }
        // #3400 + rolling old-image dehydration: the Responses steady path
        // rebuilds items from RAW parsed input, so dehydrate and rescale at
        // item level on outbound copies only. Refresh the incoming-image index
        // against post-processTurn refs first so Turn-T images already carry
        // their mNNNNN ref for lossless restore and stable prefix caching.
        if (!isCompactionTrigger && Array.isArray(rebuiltInput) && (imageRetentionMaxImages() > 0 || imageRescaleEnabled())) {
            if (originalMessages.length > 0) {
                session.incomingImageIndex = inSyncPhase("image-index", () => refreshIncomingImageIndexFromCores(
                    originalMessages,
                    session.state,
                    sessionId,
                    session.incomingImageIndex,
                ));
            }
            const toolArmedForImages = compression.ready && imageRescaleToolArmed(session);
            if (imageRetentionMaxImages() > 0) {
                rebuiltInput = dehydrateOlderImagesResponsesItems(rebuiltInput as unknown[], {
                    session,
                    sessionId,
                    log,
                    toolArmed: toolArmedForImages,
                    originalMessages,
                }) as ResponseInputItem[];
            }
            if (imageRescaleEnabled()) {
                rebuiltInput = (await applyImageRescaleItems(rebuiltInput as unknown[], {
                    session,
                    sessionId,
                    log,
                    maxDim: imageRescaleMaxDim(),
                    toolArmed: toolArmedForImages,
                })) as ResponseInputItem[];
            }
        }
        // Fallback path: when the echo did NOT come back this turn (client
        // dropped it / restarted), the history-borne handoff is absent and the
        // forge-time captured summaries are re-injected into the developer
        // message so the pre-compaction content is never lost. When the echo
        // DID come back (or the anchored WS delta continues a transcript that
        // already carries the handoff/echo), suppress re-injection so delta↔full
        // switches never churn developer bytes / settings_sha256 or duplicate
        // prompt-form compaction summaries.
        const historyCarriesForgedHandoff =
            echoReplaced ||
            canonicalMsgs.some((m) => (m.text ?? "").includes(CODEX_FORGED_HANDOFF_HEADER)) ||
            (session.metadata.codexPromptForgeLanded === true && carriesCodexLocalCompactionSummary(canonicalMsgs));
        if (!wsAnchored && compactForm === undefined) {
            if (historyCarriesForgedHandoff) {
                session.metadata.codexForgedEchoPresent = true;
            } else {
                delete session.metadata.codexForgedEchoPresent;
            }
        }
        const suppressForgedInjection =
            historyCarriesForgedHandoff ||
            (wsAnchored !== undefined && session.metadata.codexForgedEchoPresent === true);
        const rawForged = session.metadata.codexForgedSummaries as string[] | undefined;
        let forgedSummaries: string[] = [];
        if (!suppressForgedInjection && Array.isArray(rawForged) && rawForged.length > 0) {
            forgedSummaries = normalizeForgedSummaries(rawForged, session.state.blocks);
            if (forgedSummaries.length !== rawForged.length || forgedSummaries.some((s, i) => s !== rawForged[i])) {
                session.metadata.codexForgedSummaries = forgedSummaries;
                markDirty(session);
            }
        }
        injectedForgedSummaries = forgedSummaries;
        // The projection and any recovered handoff belong to the conversation,
        // so they survive a failed prompt or tool build. Join and insert once.
        const clientParts = [...projection.systemParts, ...forgedSummaries];
        const committed = compression.commit(willInjectNudge, hasPrompt =>
            detectGenerationBoundary(session, processedMessages, log) && !isCompactionTrigger && (hasPrompt || clientParts.length > 0));
        const head = [...clientParts, ...committed.parts];
        if (head.length > 0) {
            const devContent = joinResponsesSystemSections(head);
            if (forgedSummaries.length > 0) log("debug", `[${sessionId}] [inject] ${forgedSummaries.length} captured summary block(s) re-injected into developer message`);
            rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput, devContent, projection.headRole ?? "developer", projection.headInsertAfterDirectives);
            responsesDevContent = devContent;
        }
        ({ tools: toolsOut, compressInjected, willInjectNudge } = committed);
        if (sysNotes.length > 0) {
            const inputItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                ? [{ type: "message", role: "user", content: rebuiltInput }]
                : rebuiltInput;
            for (const text of sysNotes) {
                inputItems.push({ type: "message", role: "user", content: text });
            }
            rebuiltInput = inputItems;
        }
        // A nudge appended after a trailing `compaction_trigger` would break
        // the upstream's "must be the final input item" requirement and is
        // redundant — the native compact IS the compression. Otherwise injected
        // in BOTH modes (#451): plugin agents supply the ACP tools but have no
        // nudge channel of their own, so this proxy-side nudge is the proactive
        // trigger (preflight alone fires only at the hard limit). Ephemeral user
        // message — not persisted, prefix-cache-anchor safe.
        let cachedStableItems: ResponseInputItem[] | undefined;
        nudgeOutcome = await resolveTurnNudge({
            protocol: "responses",
            req,
            opts,
            session,
            config,
            prompts,
            surface,
            visibilityMarkers,
            nudge,
            willInjectNudge,
            emergencyPressureHeld,
            decideTier1Arm,
            stampEmergencyGate,
            tokenCount,
            mediaCriticalOverride,
            decide,
            log,
            buildSideBody: (ranges) => {
                // Mirror the post-try strict-echo repair on the stable prefix so
                // the side call's bytes match the main request's cache line.
                const stableItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                    ? [{ type: "message", role: "user", content: rebuiltInput }]
                    : normalizeStrictEchoResponsesInput([...rebuiltInput], isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed)), log, sessionId);
                cachedStableItems = stableItems;
                const sideBody: Record<string, unknown> = { ...parsed, input: [...stableItems, { type: "message", role: "user", content: buildDecisionPrompt(ranges) }], tools: toolsOut, stream: false, max_output_tokens: decide!.maxTokens };
                stripDecisionReasoningFields("responses", sideBody);
                return sideBody;
            },
            appendNudge: (wireText, kind, rawLength) => {
                const inputItems: ResponseInputItem[] = kind === "directive" && cachedStableItems !== undefined
                    ? [...cachedStableItems]
                    : typeof rebuiltInput === "string"
                        ? [{ type: "message", role: "user", content: rebuiltInput }]
                        : rebuiltInput;
                inputItems.push({ type: "message", role: "user", content: wireText });
                rebuiltInput = inputItems;
                if (kind === "directive") {
                    log("debug", `[${sessionId}] [inject] compress directive appended as trailing user turn`);
                } else {
                    log("debug", `[${sessionId}] [inject] ephemeral nudge appended as trailing user turn (${rawLength} chars)`);
                }
            },
        });
        transformOk = true;
    } catch (err) {
        // #4804: anchored snapshot render miss MUST propagate to ResponsesWsSession
        // so the WS layer drops its stale checkpoint and requests a clean full
        // replay instead of forwarding a partial delta body verbatim upstream.
        if (err instanceof SnapshotAnchorFallbackError) throw err;
        // #6181 B1: the R3 identity fault is a HARD reject, not a degrade —
        // rethrow it to the server funnel (400 + x-bili-snapshot:identity)
        // BEFORE the generic 503; zero kernel side effects by construction
        // (it throws before processTurn).
        if (err instanceof FoundationRejectError) throw err;
        // Envelope fault (malformed / re-anchor): hard 400 with the
        // x-bili-env-fault marker — the client re-sends `create`. Never
        // the generic forward (the envelope turn has no usable legacy
        // fallback: its authority IS the envelope).
        if (err instanceof EnvelopeRejectError) throw err;
        // Ruling 7439-5 (C3, PR #7684): an unreadable op-log on an armed turn
        // is a HARD fail (500 + x-bili-egress: unreadable) — the generic
        // forward below would send the CLIENT'S bytes, which the ruling
        // forbids (the openai lane already rethrows this exact error).
        if (err instanceof EgressAuthorityRejectError) throw err;
        if (err instanceof EgressInvariantFaultError) throw err;
        // An anchored request only carries the new tail. A failed transform
        // cannot fall through to the full-body pass-through below, even
        // when the failure came from an unexpected transcript read error.
        if (wsAnchored) {
            log("warn", `[${sessionId}] anchored transform failed (${err instanceof Error ? err.name : "unknown"}); refusing partial input`);
            throw new SnapshotAnchorFallbackError("anchor-transform-failed");
        }
        egressTurnRecorded = false;
        // The caller may supply only a delta. A failed transform cannot
        // serve those bytes as a complete conversation or acknowledge it.
        if (requiresAuthorityTransform(session, pluginMode, egressArmed, envRaw)) throw err;
        // Before reconstruction, stripping a native chain ID could silently
        // turn a delta into the entire upstream conversation (#1954).
        if (!historyRebuilt && !knobKeepResponseId() && typeof parsed.previous_response_id === "string" && parsed.previous_response_id.length > 0) throw err;
        log("warn", `[${sessionId}] kernel transform failed, forwarding ${historyRebuilt ? "rebuilt" : "original"} history: ${String(err)}`);
        if (!historyRebuilt) {
            processedMessages = [];
            judgeBaseline = undefined;
            renderTailStart = undefined;
        }
        // The top-level instructions field is stripped below. Lift input
        // directives only if the normal injection did not run to completion.
        if (responsesDevContent === undefined) {
            const head = historyRebuilt && responsesProjection
                ? joinResponsesSystemSections(responsesProjection.systemParts)
                : parsed.instructions;
            if (typeof head === "string" && head.trim()) {
                rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput, head,
                    historyRebuilt ? responsesProjection?.headRole ?? "developer" : "developer",
                    historyRebuilt ? responsesProjection?.headInsertAfterDirectives : undefined);
                responsesDevContent = head;
            }
        }
    }

    // E2 compaction forms were already evaluated and fast-returned inside the
    // `try` block above whenever `codexForge` applied; any non-forged compaction
    // (`BILI_CODEX_COMPACT=pass`, or stale-backlog catchup waiting for preflight
    // refold) reaches here with `codexForge === undefined`.

    // #1479: Responses-wire twin of the #762 repair — fold + kernel round-trip
    // can leave a tool-call run without its reasoning item. Repair BEFORE the
    // sentinel sees the array (a normalized body must not fire its own canary).
    if (Array.isArray(rebuiltInput)) rebuiltInput = normalizeStrictEchoResponsesInput(rebuiltInput, isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed)), log, sessionId);
    const rebuilt: ResponsesRequestBody = { ...parsed, input: rebuiltInput, tools: toolsOut };
    warnResponsesReasoningPairs(Array.isArray(rebuiltInput) ? rebuiltInput : [], log, sessionId);
    if (!isCompactionTrigger) {
        clampOutgoingOutput(rebuilt as Record<string, unknown>, "max_output_tokens", {
            systemText: responsesDevContent ?? (responsesProjection?.systemParts ?? []).join("\n"), tools: toolsOut, processedMessages,
            lastInputTokens: session.stats.lastInputTokens, lastInputTokensSource: session.stats.lastInputTokensSource,
            lastInputTokensOrigin: session.stats.lastInputTokensOrigin, lastInputTokensModel: session.stats.lastInputTokensModel, model: modelIdOf(parsed),
            nativeWindow, headroomWindow: config.modelContextLimit,
            imageTokens: imageReserveFor(session, "responses", rebuilt, opts, billingUpstream ?? upstreamOrigin),
            kFactor: currentCalibrationFactor(session.stats, session.metadata?.lastModel), kOrigin: session.stats.calibratedEstimateOrigin,
            origin: billingUpstream ?? upstreamOrigin, ledgerFloorTokens: dshLedgerFloorTokens(session.metadata),
            knownOutputCeiling: resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, billingUpstream ?? upstreamOrigin, opts.sessionHeader, modelIdOf(parsed))
        }, sessionId, log, (c) => { session.stats.lastOutputClamp = { ...c, at: Date.now() }; });
    }
    // Route with the upstream THIS request goes to — session.meta.upstreamOrigin
    // is first-wins and would keep injecting pck toward a relay we switched
    // away from (same class of bug as the compressProtocol fix above, #286).
    const promptCacheKey = resolvePromptCacheKey(
        rebuilt.prompt_cache_key,
        identity,
        effectivePromptCacheRouting(opts.promptCache),
        upstreamOrigin,
        sessionId,
    );
    if (promptCacheKey && !rebuilt.prompt_cache_key) rebuilt.prompt_cache_key = promptCacheKey;
    // #3813: mirror the OpenAI lane's #2645 ablation consult — once an egress
    // origin+model is A/B-confirmed to reject prompt_cache_key, drop it here too
    // (client-supplied or injected) so each turn stops re-paying a 400 + retry.
    if (pckKeyAbated(billingUpstream, upstreamOrigin, modelIdOf(parsed))) delete rebuilt.prompt_cache_key;
    // This adapter is stateless: we replay the FULL conversation in `input`.
    // Strip Responses' native chaining field so the upstream does not resolve
    // stored server-side state ON TOP of the input we already sent (which would
    // duplicate history for clients that use store:true + chaining). Empirically
    // codex sends store:false and never sets previous_response_id, so this is a
    // no-op for codex — kept defensively for any client that does chain. Set
    // ACP_KEEP_RESPONSE_ID=1 / compat.keepResponseId=true to preserve it (diagnostic only). `instructions`
    // was already lifted into the developer message at input[1]; forwarding it
    // again here double-sends it and violates the responses_lite contract
    // (top-level instructions must stay empty for code_mode tool exposure).
    // #1954: stripping is only lossless when input already holds the full
    // conversation. Warn when we strip a non-empty id so a native-chaining
    // (delta) continuation that loses its history is visible, not silent 200s.
    if (!knobKeepResponseId()) {
        const chainWarn = strippedResponseIdWarning(rebuilt.previous_response_id);
        if (chainWarn) log("warn", `[${sessionId}] ${chainWarn}`);
        delete rebuilt.previous_response_id;
    }
    delete rebuilt.instructions;
    // Same rationale as prepareOpenai: strip the OpenAI-host-only cache
    // directive; keep prompt_cache_key. Sent by hermes' codex transport and
    // by any PI_CACHE_RETENTION=long client.
    delete (rebuilt as Record<string, unknown>).prompt_cache_retention;
    // Log the final tools we forward upstream so we can confirm ACP tools are
    // present. Distinguishes "compress" (top-level function) from Codex
    // namespace items (type:namespace/custom).
    if (opts.debug) {
        const fwdTools = (Array.isArray(toolsOut) ? toolsOut : []).map((t) => {
            const r = t as Record<string, unknown>;
            const sub = Array.isArray(r.tools) ? `(${r.tools.length} sub)` : "";
            return `${r.type as string}:${(r.name as string) ?? "?"}${sub}`;
        });
        log("info", `[${sessionId}] responses forward tools=[${fwdTools.join(",")}] injectTool=${injectTools}${pluginMode ? " (plugin mode: wire injection suppressed)" : ""} NO_INJECT_TOOL=${knobNoInjectTool()} NO_COMPRESS_PROMPT=${knobNoCompressPrompt()}`);
    }
    // #532: measure the outbound developer(system)+tools overhead for the panel.
    // On this wire the leading system rides the injected developer message
    // outside the fold space; #4166 made mid-history sys/dev items real cores,
    // so the message estimators below classify them like every other message.
    const loadedToolTokens = countLoadedToolTokens(rebuilt);
    if (transformOk) {
        session.metadata.systemPromptTokens = countSystemAndToolsTokens(responsesDevContent ?? "", toolsOut) + loadedToolTokens;
        const catalogTokens = defaultCountTokens(JSON.stringify(toolsOut ?? []));
        const visibleTokens = defaultCountTokens(JSON.stringify(modelVisibleTools(toolsOut)));
        if (catalogTokens >= 50_000 || catalogTokens !== visibleTokens || loadedToolTokens > 0) {
            log("info", `[${sessionId}] tool-budget catalog~${catalogTokens} visible~${visibleTokens} loaded~${loadedToolTokens} instruction~${defaultCountTokens(responsesDevContent ?? "")} tokens (estimates; definitions preserved)`);
        }
    }
    // #728: record this turn's outbound payload upper bound as the fallback
    // token source for upstreams that never report usage (see effectiveTokenCount).
    // Compaction-trigger requests are the compression mechanism itself — no
    // incremental decision hangs off them, so don't leave a stale reading.
    if (!isCompactionTrigger) {
        // One tree walk shared by both calibers (see the anthropic lane).
        const imageReserve = imageReserveFor(session, "responses", rebuilt, opts, billingUpstream ?? upstreamOrigin);
        recordOutboundTurnMetrics({
            session,
            processedMessages,
            originalMessages,
            systemText: responsesDevContent ?? "",
            tools: toolsOut,
            imageReserve,
            extraOverheadTokens: loadedToolTokens,
            pairOrigin: (billingUpstream ?? upstreamOrigin) || undefined,
            probeMembership: false,
        });
    }
    // #3397 durability-before-render (see prepare-anthropic.ts): rows durable NOW, before the model call.
    // On an anchored WS delta turn where ingestAnchoredDelta already persisted the
    // verified tail append, skip ingestRowsNow/markDirty so a folded resident tail
    // never overwrites the unified transcript.
    if (!anchoredDeltaLanded && !emptyTurnPreserved && compactForm === undefined) {
        getStore().ingestRowsNow(session);
        // #5874 P2-final: the in-request snapshot flush above already persisted
        // this revision; re-arm the debounce only if the session mutated since
        // (stats probes land at the next flush) or the flush never landed.
        if (!snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch) markDirty(session);
    }
    // #564/#2627: ONE serialization of the outbound body. The same string is
    // both what we send and what the separator manifest binds to, so the claims
    // can never be attributed to a body that differs by even one byte.
    const sentBody: string | Buffer = estimateJsonBytesBounded(rebuilt, SAFE_WHOLE_STRING_BYTES + 1) > SAFE_WHOLE_STRING_BYTES
        ? serializeJsonToBuffer(rebuilt)
        : JSON.stringify(rebuilt);
    const separatorManifest = typeof sentBody === "string"
        ? collectSeparatorManifest(
            Array.isArray(rebuiltInput) ? rebuiltInput : undefined,
            separatorSlots,
            sentBody,
        )
        : undefined;
    if (nudgeOutcome === "injected") recordNudgeInject(session, nudge);
    return {
        body: sentBody,
        parsedBody: rebuilt,
        ...(wsAnchored ? { wsRenderedFrom: wsAnchored.tailSig } : {}),
        session,
        processedMessages,
        originalMessages,
        judgeBaseline,
        renderTailStart,
        ...(responsesDevContent !== undefined ? { injectedHead: {
            role: historyRebuilt ? responsesProjection?.headRole ?? "developer" : "developer", content: responsesDevContent,
        } } : {}),
        ...(separatorManifest !== undefined ? { separatorManifest } : {}),
        responsesProjection,
        ...(injectedForgedSummaries.length > 0 ? { responsesForgedSummaries: injectedForgedSummaries } : {}),
        ...(attachedRetrievals.length > 0 ? { attachedRetrievals } : {}),
        // Plugin envelope ack (4-lane): the client anchors its NEXT turn on
        // this ack (op_seq + element count) — unparseable/absent → re-create.
        responseExtraHeaders: (() => {
            const ack = envRaw !== undefined && egressTurnRecorded ? buildAck(sessionId) : undefined;
            return ack !== undefined ? { ...(msgidModeHeaders ?? {}), [ENV_ACK_HEADER]: ack } : msgidModeHeaders;
        })(),
        envDebug,
        systemNotes: sysNotes,
        protocol: "responses",
        stream,
        // Keep the normal text protocol and no-tool knob semantics on
        // successful transforms. A failed injection must not arm a loop.
        compressInjected,
        pluginMode,
        mcpDialectNote: laneDecisions.mcpDialect,
        responsesTextProtocol,
        nudge,
        nudgeOutcome,
        nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined,
        prompts,
        surface,
        renderTags,
        resetAfterSuccess: (isCompactionTrigger || nativeCompactPrompt) && codexForge === undefined,
        codexForge,
        dropReasoning: (msgs: BiliMessage[]) => applyReasoningDrop(msgs, reasoningPlan, log, sessionId),
    };
}


export function prepareResponsesCompact(
    body: Buffer,
    parsed: ResponsesRequestBody,
    session: Session,
    req: http.IncomingMessage,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    codexTakeoverArmed = false,
    codexTakeoverCatchupDone = false,
    firstPrepare = true,
): Prepared {
    if (firstPrepare) ++session.stats.requests;
    // #6539 KDD #17: the msgid carriers ride the body on the PLUGIN-lane
    // chained rounds that take THIS verbatim path (the main /responses
    // pipeline strips them in prepareResponses; this function bypasses it,
    // so the strip must live here too). Mutate `parsed` (same as the main
    // pipeline) and force a rebuilt body whenever a field was present —
    // the raw-buffer fallback would otherwise forward the carrier verbatim.
    const hadMsgIdFields =
        Object.prototype.hasOwnProperty.call(parsed, MSG_IDS_BODY_FIELD) ||
        Object.prototype.hasOwnProperty.call(parsed, MSG_SEQS_BODY_FIELD);
    delete (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    delete (parsed as unknown as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    // A bili-forged compaction item is never for the upstream (it carries our
    // sentinel blob) — strip it on every forwarding path, same as the normal
    // /responses pipeline does.
    const cleaned = Array.isArray(parsed.input) ? stripBiliCompactionItems(parsed.input) : parsed.input;
    const stripped = hadMsgIdFields || (Array.isArray(parsed.input) && cleaned.length !== parsed.input.length);
    const forgeBody: ResponsesRequestBody = { ...parsed, input: cleaned };
    const base: Prepared = {
        body: stripped ? serializeJsonToBuffer(forgeBody) : body,
        session,
        processedMessages: [],
        originalMessages: [],
        protocol: "responses",
        stream: parsed.stream === true,
        compressInjected: false,
        resetAfterSuccess: true,
    };
    // #332: gate preconditions BEFORE the transform — when they fail the
    // request passes through verbatim without running processTurn (no state
    // mutation as a side effect of a compact that will not be intercepted).
    // #3686: host policy, not wire profile — declared plugin hosts are exempt.
    const compactMode = codexCompactMode();
    if (!codexCompactIntercepts(compactMode) || !isCodexHost(req.headers) || !Array.isArray(parsed.input)) {
        return base;
    }
    const gatePre = codexCompactGatePre(session, config.modelContextLimit);
    const takeoverWithoutBlocks = compactMode === "takeover" && !session.state.blocks.some((b) => b.active);
    if (!gatePre && !takeoverWithoutBlocks && !codexTakeoverArmed) {
        return base;
    }
    // The state commit below is all-or-nothing: every non-forge path restores
    // the pre-turn state so a passthrough compact is not raced against a
    // half-applied fold (the upstream's own compaction boundary is handled by
    // markNativeCompactionBoundary + rebase instead).
    const prevState = session.state;
    const prevStore = session.contentStore;
    const prevStoreDirty = session.contentStoreDirty === true;
    // E2 endpoint form: /responses/compact. When the gate passes, run the same
    // fold pipeline as a normal turn and forge the compacted history as
    // {"output": [...]} — a deterministic handoff to the ACP state instead of a
    // foreign compaction blob.
    let transformOk = false;
    try {
        const projection = inSyncPhase("responses-project", () => responsesToCore(forgeBody));
        // The forged handoff is one-shot with no tool channel: strip absorb so
        // no [ACP absorb] instruction bakes into the forged history, and run
        // the absorb view so absorbed pairs stay hidden in it (wire parity).
        const compactConfig = ccrLoopConfig(session, { ...config, absorb: undefined });
        const turn = inSyncPhase("process-turn", () => core.processTurn({ messages: projection.msgs, state: session.state, config: compactConfig, tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) }));
        session.state = turn.state;
        adoptContentStore(session, turn.contentStore);
        transformOk = true;
        if (projection.msgs.length > 0 && imageRetentionMaxImages() > 0) {
            session.incomingImageIndex = refreshIncomingImageIndexFromCores(projection.msgs, session.state, session.id, session.incomingImageIndex);
        }
        const needsCatchupFirst =
            !gatePre &&
            (codexTakeoverArmed || takeoverWithoutBlocks) &&
            !codexTakeoverCatchupDone;
        if (needsCatchupFirst) {
            // Expose the projected messages, minted refs, and projection to
            // handle.ts's catch-up preflight + emergency image dehydration so
            // `bili` folds any unsummarized backlog into reversible SQLite
            // blocks first and re-enters prepareResponsesCompact to forge locally.
            return {
                ...base,
                originalMessages: projection.msgs,
                processedMessages: turn.messages,
                responsesProjection: projection,
            };
        }
        let uncoveredCompactTextTokens = 0;
        if (config.modelContextLimit > 0 && projection.msgs.length > 0) {
            const coveredIds = new Set<string>();
            for (const b of session.state.blocks) {
                if (!b.active) continue;
                for (const id of b.effectiveMessageIds) coveredIds.add(id);
            }
            const uncovered = coveredIds.size > 0
                ? projection.msgs.filter((m) => !coveredIds.has(m.id))
                : projection.msgs;
            uncoveredCompactTextTokens = estimateCoreMessages(uncovered);
        }
        const takeoverReadyToForge =
            codexTakeoverArmed &&
            codexTakeoverCatchupDone &&
            session.state.blocks.some((b) => b.active) &&
            !(config.modelContextLimit > 0 && uncoveredCompactTextTokens >= config.modelContextLimit * CODEX_COMPACT_HEALTH_RATIO);
        if (!takeoverReadyToForge && !codexCompactGate(session, config.modelContextLimit, transformOk)) {
            session.state = prevState;
            session.contentStore = prevStore;
            session.contentStoreDirty = prevStoreDirty;
            return base;
        }
        const viewed = applyAbsorbView(turn.messages, turn.state, compactConfig, usageGradeInputBaseline(session));
        const processed = repairResponsesAssistantOrdering(stripKernelSummaries(viewed, turn.state), projection.msgs).messages;
        let output = patchResponsesInput(projection, processed);
        if (typeof output === "string") {
            session.state = prevState;
            session.contentStore = prevStore;
            session.contentStoreDirty = prevStoreDirty;
            return base;
        }
        output = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(output));
        if (imageRetentionMaxImages() > 0 && Array.isArray(output)) {
            output = dehydrateOlderImagesResponsesItems(output as unknown[], {
                session,
                sessionId: session.id,
                log,
                toolArmed: imageRescaleToolArmed(session),
                originalMessages: projection.msgs,
            }) as ResponseInputItem[];
        }
        snapshotMessages(session, projection.msgs);
        markDirty(session);
        log("info", `[${session.id}] codex compact intercepted (endpoint); forged history with ${output.length} item(s), upstream not contacted`);
        return { ...base, resetAfterSuccess: false, codexForge: { kind: "endpoint", body: JSON.stringify({ output }), contentType: "application/json" } };
    } catch (err) {
        session.state = prevState;
        session.contentStore = prevStore;
        session.contentStoreDirty = prevStoreDirty;
        log("warn", `[${session.id}] codex compact forge failed (${String(err)}); passing through to upstream`);
        return base;
    }
}

export function isChatGptCodexUpstream(upstream: string | undefined): boolean {
    if (!upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "chatgpt.com";
    } catch {
        return false;
    }
}

export function isCodexResponsesLite(headers: http.IncomingHttpHeaders, _body: ResponsesRequestBody): boolean {
    // additional_tools is NOT a lite signal: codex always sends it and it coexists
    // with injected `tools` (verified end-to-end). Only the explicit header counts.
    if (headers["x-openai-internal-codex-responses-lite"] !== undefined) return true;
    return false;
}

export function shouldInjectPromptCacheKey(
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
): boolean {
    if (routing === "enabled") return true;
    if (routing === "disabled" || !upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "api.openai.com";
    } catch {
        return false;
    }
}

export function resolvePromptCacheKey(
    explicit: string | undefined,
    identity: ConversationIdentity,
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
    sessionId?: string,
): string | undefined {
    if (explicit?.trim()) {
        // #5079: a body key echoing the conversation id whose binding did NOT
        // come from that very field is bili's own emission (PI_CACHE_RETENTION=
        // long clients, hermes' codex transport) — subject to the routing
        // switch. A key that IS the binding (promoted identity) is client-
        // owned and always forwards.
        const biliOwned = sessionId !== undefined && identity.source !== "prompt-cache-key" && explicit.trim() === sessionId;
        if (biliOwned && routing === "disabled") return undefined;
        return explicit;
    }
    if (!identity.clientProvided || !shouldInjectPromptCacheKey(routing, upstream)) return undefined;
    return identity.value;
}

// #1359: which absorb block governs a session, by lane. Proxy lane keeps the
// per-request merged block (provider/model overrides apply); plugin lane uses
// the base block so the manifest's advertised name and the gate's adjudicated
// name always agree — provider/model absorb.* overrides are proxy-lane-only.
export function effectiveAbsorbBlock(pluginMode: boolean, config: Config, baseAbsorb?: CompressSettings["absorb"]): AbsorbConfig | undefined {
    return pluginMode ? resolveAbsorbSettings(baseAbsorb) : config.absorb;
}

// #5765: plugin-mode twin of effectiveAbsorbBlock — in plugin mode the
// per-request kernel Config does not carry the host-resolved blockOps block
// (the plugin manifest resolves it from the raw host settings), so fall back
// to the raw setting; proxy mode reads the resolved per-request Config.
export function effectiveBlockOpsEnabled(pluginMode: boolean, config: Config, baseBlockOps?: CompressSettings["blockOps"]): boolean {
    return pluginMode ? baseBlockOps?.enabled === true : blockOpsEnabled(config);
}

// #2867: canonical incoming system/developer view of a Responses body — the
// top-level instructions first (mirroring the kernel's responsesToCore
// systemParts order), then EVERY system/developer item in wire order, with
// text extracted exactly like the kernel's messageContent (string passthrough,
// input_text/output_text parts joined by "\n"). Mode-independent by
// construction: it never consults pluginMode or the projection, so a self-heal
// degrade cannot move it — only a real change to what the host sent can. The
// ledger pairs its fingerprint with the forwarded-projection one to classify a
// forwarded-system flip as host-side vs proxy-projection-side (#2867).
export function canonicalResponsesSystem(body: ResponsesRequestBody): Array<{ role: string; text: string }> {
    const out: Array<{ role: string; text: string }> = [];
    if (typeof body.instructions === "string" && body.instructions.trim()) {
        out.push({ role: "instructions", text: body.instructions });
    }
    if (!Array.isArray(body.input)) return out;
    for (const rawItem of body.input) {
        const item = rawItem as { type?: unknown; role?: unknown; content?: unknown };
        if ((item.type === undefined || item.type === "message") && (item.role === "system" || item.role === "developer")) {
            out.push({ role: String(item.role), text: canonicalPartText(item.content) });
        }
    }
    return out;
}

function canonicalPartText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => {
        const p = part as { type?: unknown; text?: unknown };
        return (p.type === "input_text" || p.type === "output_text") && typeof p.text === "string" ? p.text : "";
    }).join("\n");
}
