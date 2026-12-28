import http from "node:http";
import type { Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { buildBlockOpsSystemPrompt, renderNudgeText } from "acp-kernel";
import type { ProxyOptions } from "../config.js";
import {
    buildAbsorbSystemPrompt,
    buildAcpTagsOnlyPrompt,
    buildCompressHybridSystemPrompt,
    buildCompressSystemPrompt,
    withFirstSightDrain,
    withMarkerIntegrityNote,
    withMcpDialectNote,
    withProjectAttribution,
    withSummaryBudgetNote,
} from "../compress-tool.js";
import { absorbToolName } from "../absorb.js";
import { GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { withBreakerRescueSuffix } from "../compress-breaker.js";
import { estimateCoreMessages, estimateCoreMessagesUpper } from "../core-estimate.js";
import { conversationPromptSections, externalSummaryEnabled, messageTimestampSections } from "../external-summary-surface.js";
import { buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange, type DecideConfig } from "../nudge-decide.js";
import { emitNudgeInjected, type nudgeDebugMeta } from "../nudge-debug.js";

type NudgeDebugMeta = ReturnType<typeof nudgeDebugMeta>;
import { collectRequestIds, probeRequestMembership } from "../request-membership.js";
import type { Session } from "../session.js";
import { countSystemAndToolsTokens, stampEmergencyNudgeGate } from "./budget.js";
import { runNudgeDecision } from "./upstream-target.js";

interface StandingPromptOptions {
    prompts: Prompts;
    surface?: PackSurface;
    config: Config;
    visibilityMarkers: boolean;
    mcpDialectNote: boolean;
    blockOpsActive: boolean;
    /** `"hybrid"` for Responses text-protocol hosts; `"function"` everywhere else. */
    protocolKind?: "function" | "hybrid";
}

/** Single canonical builder for the standing ACP system prompt shared across
 *  all 4 prepare lanes (`inject.ts`, `prepare-openai.ts`, `prepare-google.ts`,
 *  `prepare-responses.ts`) and the round-2 compress-loop rebuild (`relay.ts`).
 *
 *  Keeping one wrapping order (`buildCompress*Prompt` → `withSummaryBudgetNote`
 *  → `withMarkerIntegrityNote` → `withMcpDialectNote` → `withProjectAttribution`)
 *  guarantees byte-identical prefix anchors across steady turns and round-2
 *  re-requests (#3298, #4344, #6922). */
export function buildStandingCompressPrompt(opts: StandingPromptOptions): string {
    const externalOn = externalSummaryEnabled(opts.config);
    const kind = opts.protocolKind ?? "function";
    const convSections = conversationPromptSections(opts.surface?.promptSections, externalOn);
    const base = kind === "hybrid"
        ? buildCompressHybridSystemPrompt(opts.prompts, messageTimestampSections(convSections, "hybrid"))
        : buildCompressSystemPrompt(opts.prompts, messageTimestampSections(convSections));
    return withProjectAttribution(
        withMcpDialectNote(
            withMarkerIntegrityNote(
                withSummaryBudgetNote(base, externalOn),
                opts.visibilityMarkers,
            ),
            opts.mcpDialectNote,
            opts.blockOpsActive,
        ),
    );
}

/** Single canonical builder for the #1881 tags-only NEVER-echo prompt used
 *  when render tags are visible but the compress surface is off. */
export function buildTagsOnlyStandingPrompt(
    prompts: Prompts,
    surface: PackSurface | undefined,
    protocolKind: "function" | "hybrid" = "function",
): string {
    return buildAcpTagsOnlyPrompt(
        protocolKind,
        prompts,
        messageTimestampSections(surface?.promptSections, protocolKind === "hybrid" ? "hybrid" : undefined),
    );
}

interface CompressionSurfaceOptions<T> extends StandingPromptOptions {
    clientTools: T[] | undefined;
    /** Only proxy-owned tables have a builder. Never read a plugin's tool overrides. */
    buildTools?: () => T[];
    prompt: "standing" | "tags" | "none";
    includeToolNotes: boolean;
    /** Responses diagnostics can suppress the wire table independently of the loop. */
    loopWithoutTools?: boolean;
    requireSuccess: boolean;
    sessionId: string;
    log: (level: string, msg: string) => void;
}

/** Stage both fallible builders before processTurn: if either fails, even the
 *  history renderer must avoid new absorb instructions and CCR placeholders.
 *  Keep the client's head out of this transaction. The lane attaches the
 *  committed sections in its native shape, once, at its egress boundary. */
export function stageCompressionSurface<T>(opts: CompressionSurfaceOptions<T>) {
    const { clientTools, buildTools, config } = opts;
    let staged: { tools: T[] | undefined; prefix: string[]; suffix: string[] } | undefined;
    try {
        if (buildTools && clientTools !== undefined && !Array.isArray(clientTools)) {
            throw new TypeError("expected tools array");
        }
        const tools = buildTools ? buildTools() : clientTools;
        const prefix: string[] = [];
        if (opts.prompt === "standing") {
            prefix.push(buildStandingCompressPrompt(opts));
        } else if (opts.prompt === "tags") {
            // #1881: the NEVER-echo prohibition follows the rendered tags.
            const tags = buildTagsOnlyStandingPrompt(opts.prompts, opts.surface, opts.protocolKind);
            if (tags) prefix.push(tags);
        }
        const suffix: string[] = [];
        if (opts.includeToolNotes) {
            if (config.absorb?.enabled) suffix.push(buildAbsorbSystemPrompt(absorbToolName(config)));
            if (opts.blockOpsActive) suffix.push(buildBlockOpsSystemPrompt(opts.protocolKind ?? "function"));
        }
        staged = { tools, prefix, suffix };
    } catch (err) {
        // Authority and incremental callers cannot silently accept a partial transform.
        if (opts.requireSuccess) throw err;
        opts.log("warn", `[${opts.sessionId}] compression injection failed, keeping client head and tools: ${String(err)}`);
    }
    return {
        ready: staged !== undefined,
        loopConfig: staged ? config : { ...config, absorb: undefined, ccr: undefined },
        commit(willInjectNudge: boolean, generationBoundary: (hasPrompt: boolean) => boolean) {
            if (!staged) {
                return { parts: [], tools: clientTools, compressInjected: false, willInjectNudge: false };
            }
            // #4305 depends on the processed history. Preserve its byte position
            // between the standing section and the optional tool instructions.
            const parts = [...staged.prefix];
            if (generationBoundary(parts.length > 0)) parts.push(GENERATION_BOUNDARY_NOTE);
            parts.push(...staged.suffix);
            return {
                parts,
                tools: staged.tools,
                compressInjected: buildTools !== undefined || opts.loopWithoutTools === true,
                willInjectNudge,
            };
        },
    };
}

type TurnNudgeOutcome = "injected" | "vetoed" | "skipped" | "gated" | undefined;

interface ResolveTurnNudgeOptions {
    protocol: "anthropic" | "openai" | "google" | "responses";
    req: http.IncomingMessage;
    opts: ProxyOptions;
    session: Session;
    config: Config;
    prompts: Prompts;
    surface?: PackSurface;
    visibilityMarkers: boolean;
    nudge: NudgeDecision | undefined;
    willInjectNudge: boolean;
    emergencyPressureHeld: boolean;
    /** Pre-evaluated tier-1 decide arm from `evaluateNudgePolicy` (already gates
     *  out `tokenCriticalOverride` AND `mediaCriticalOverride`). */
    decideTier1Arm?: boolean;
    /** Commit `session.metadata.emergencyNudgeGate` strictly when this turn
     *  actually delivers `"injected"` (never on vetoed/skipped rounds). */
    stampEmergencyGate?: boolean;
    /** Token count backing `stampEmergencyGate`. */
    tokenCount?: number;
    /** True when >= 64 MiB compressible inline media forced P1 urgency even
     *  though token-only usage stayed below the token emergency bar. */
    mediaCriticalOverride?: boolean;
    decide?: DecideConfig;
    /** Optional pre-nudge metadata for `emitNudgeInjected` debug telemetry. */
    nudgeMeta?: NudgeDebugMeta;
    /** Whether to append `withSummaryBudgetNote` on the nudge payload (default true;
     *  Google wire previously omitted it — set `includeSummaryBudgetNote: false`
     *  only when byte parity with legacy Google fixtures requires it). */
    includeSummaryBudgetNote?: boolean;
    log: (level: string, msg: string) => void;
    /** Build the protocol-specific side-call request body for the T1 decide arm. */
    buildSideBody: (ranges: NonNullable<NudgeDecision["compressibleRanges"]>) => Record<string, unknown>;
    /** Append the finalized ephemeral nudge wire text onto the protocol's rebuilt payload. */
    appendNudge: (wireText: string, kind: "fallback" | "directive" | "advisory", rawLength: number) => void;
}

function decorateNudgeText(
    raw: string,
    session: Session,
    reason: NudgeDecision["reason"],
    externalOn: boolean,
    visibilityMarkers: boolean,
    includeSummaryBudgetNote: boolean,
): string {
    const drained = withFirstSightDrain(raw, reason, externalOn);
    const budgeted = includeSummaryBudgetNote ? withSummaryBudgetNote(drained, externalOn) : drained;
    return withBreakerRescueSuffix(session, withMarkerIntegrityNote(budgeted, visibilityMarkers));
}

/** Single canonical 3-branch nudge resolver (`fallback` / `decide` side-call /
 *  `advisory` + `emergencyPressureHeld -> "gated"`) shared by all four protocol
 *  prepare lanes (#2228, #3004). */
export async function resolveTurnNudge(params: ResolveTurnNudgeOptions): Promise<TurnNudgeOutcome> {
    const {
        protocol,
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
        nudgeMeta,
        includeSummaryBudgetNote = true,
        log,
        buildSideBody,
        appendNudge,
    } = params;

    if (!willInjectNudge || !nudge) {
        return emergencyPressureHeld ? "gated" : undefined;
    }

    const sessionId = session.id;
    const externalOn = externalSummaryEnabled(config);
    const useDecide = decide !== undefined && (
        decideTier1Arm !== undefined
            ? decideTier1Arm
            : (nudge.tier === 1 && nudge.breakdown.emergencyOverride !== 1)
    );

    // When >= 64 MiB compressible inline media triggered P1 critical override
    // while token-only usage was still below the token emergency bar, escalate
    // the rendered nudge decision so the model receives urgent language instead
    // of an optional efficiency hint.
    const effectiveNudge: NudgeDecision =
        mediaCriticalOverride && nudge.breakdown.emergencyOverride !== 1
            ? {
                  ...nudge,
                  shouldInject: true,
                  tier: nudge.tier ?? 1,
                  breakdown: { ...nudge.breakdown, emergencyOverride: 1 },
              }
            : nudge;
    const commitDelivered = (): "injected" => {
        if (stampEmergencyGate && typeof tokenCount === "number") {
            stampEmergencyNudgeGate(session, tokenCount);
        }
        return "injected";
    };

    if (useDecide && ladderMode(session.metadata) === "fallback") {
        consumeFallback(session.metadata);
        try {
            const rendered = renderNudgeText(effectiveNudge, prompts, surface?.nudgeSections, protocol);
            if (!rendered.text) return "skipped";
            const wireText = decorateNudgeText(rendered.text, session, effectiveNudge.reason, externalOn, visibilityMarkers, includeSummaryBudgetNote);
            appendNudge(wireText, "fallback", rendered.text.length);
            if (nudgeMeta) emitNudgeInjected({ sessionId, protocol, kind: "fallback", text: wireText, ts: Date.now(), ...nudgeMeta });
            return commitDelivered();
        } catch {
            return "skipped";
        }
    }

    if (useDecide) {
        const ranges = effectiveNudge.compressibleRanges ?? [];
        const sideBody = buildSideBody(ranges);
        const outcome = await runNudgeDecision({ req, opts, protocol, sideBody, session, log });
        if (outcome.kind === "yes") {
            const span = resolveDecisionRange(outcome, ranges);
            if (!span) {
                log("info", `[${sessionId}] [acp-decide] yes but no live range left to target — skipping injection`);
                return "skipped";
            }
            const directive = buildDirectiveText(span.startRef, span.endRef, outcome.topic);
            const wireText = decorateNudgeText(directive, session, effectiveNudge.reason, externalOn, visibilityMarkers, includeSummaryBudgetNote);
            appendNudge(wireText, "directive", directive.length);
            if (nudgeMeta) emitNudgeInjected({ sessionId, protocol, kind: "directive", text: wireText, ts: Date.now(), ...nudgeMeta });
            return commitDelivered();
        }
        log("info", `[${sessionId}] [acp-decide] tier-1 nudge arm not injected (${outcome.kind === "failed" ? `decision failed: ${outcome.detail}` : "model declined"}) — nothing sent this round`);
        return "vetoed";
    }

    try {
        const rendered = renderNudgeText(effectiveNudge, prompts, surface?.nudgeSections, protocol);
        if (!rendered.text) return "skipped";
        const wireText = decorateNudgeText(rendered.text, session, effectiveNudge.reason, externalOn, visibilityMarkers, includeSummaryBudgetNote);
        appendNudge(wireText, "advisory", rendered.text.length);
        if (nudgeMeta) emitNudgeInjected({ sessionId, protocol, kind: "advisory", text: wireText, ts: Date.now(), ...nudgeMeta });
        return commitDelivered();
    } catch {
        return "skipped";
    }
}

interface OutboundTurnMetricsOptions {
    session: Session;
    processedMessages: CoreMessage[];
    originalMessages: CoreMessage[];
    systemText: string;
    tools: unknown;
    imageReserve: number;
    /** Extra pre-counted tool tokens (e.g. Responses loaded tools). */
    extraOverheadTokens?: number;
    pairOrigin?: string;
    /** Envelope/header message IDs for #4805 request-membership probing. */
    incomingMsgIds?: unknown;
    /** Message array fed to `collectRequestIds` (defaults to `processedMessages` or `originalMessages`). */
    membershipMessages?: CoreMessage[];
    /** Whether to run `probeRequestMembership` (default true). */
    probeMembership?: boolean;
}

/** Shared post-prepare metering helper (#728, #1933 F1, #4805, #5952) so all
 *  four protocol lanes record identical text/upper/membership metrics. */
export function recordOutboundTurnMetrics(params: OutboundTurnMetricsOptions): void {
    const msgs = params.processedMessages.length > 0 ? params.processedMessages : params.originalMessages;
    const overhead = countSystemAndToolsTokens(params.systemText, params.tools) + (params.extraOverheadTokens ?? 0);
    params.session.stats.localInputEstimate = estimateCoreMessagesUpper(msgs) + overhead + params.imageReserve;
    params.session.stats.lastLocalTextEstimate = estimateCoreMessages(msgs) + overhead;
    if (params.pairOrigin) params.session.stats.lastLocalTextEstimateOrigin = params.pairOrigin;
    if (params.probeMembership !== false) {
        const probeMsgs = params.membershipMessages ?? msgs;
        probeRequestMembership(
            params.session,
            collectRequestIds(params.incomingMsgIds, probeMsgs),
            params.session.stats.localInputEstimate ?? 0,
        );
    }
}
