import http from "node:http";
import {
    anthropicToCore,
    googleToCore,
    openaiToCore,
    type AnthropicRequestBody,
    type GoogleRequestBody,
    type OpenAIRequestBody,
    type ResponsesRequestBody,
} from "acp-kernel/wire";
import {
    APIG_RESIGN_CREDENTIAL_HEADER,
    APIG_RESIGN_HEADER,
    resignApig,
} from "../apig-resign.js";
import { findRoute, type ProxyOptions } from "../config.js";
import {
    estimateCoreMessages,
    estimateCoreMessagesUpper,
    estimateRawBodyBreakdown,
    type RawBodyBreakdown,
} from "../core-estimate.js";
import { BILI_INTERNAL_SIDE_CALL_HEADER, fetchWithTimeout } from "../fetch-util.js";
import { parseJsonBodySafe } from "../large-json.js";
import { hostIdForLog, maskHostPortForLog, maskUrlForDiagnostics } from "../log-mask.js";
import { log as loggerLog } from "../logger.js";
import { readMitmUpstream } from "../mitm.js";
import { DECIDE_TIMEOUT_MS, extractDecisionText, parseDecision, recordDecision, type DecisionOutcome } from "../nudge-decide.js";
import { responsesToCoreWithToolImages as responsesToCore } from "../responses-tool-output.js";
import { markDirty, type Session } from "../session.js";
import { conversationHeaderSource } from "../session-id.js";
import { extractSummaryFromSse } from "../summary-wire.js";
import { BILI_TUNNEL_HEADER, classifyIp, parseIpLiteral } from "../tunnel-guard.js";
import type { SkippedProxyInfo } from "../upstream-fail.js";
import { proxyDispatcher, resolveProxyDecision, type UpstreamProxyDecision } from "../upstream-proxy.js";
import { isLoopbackAddress, type WireProtocol } from "../util.js";
import { estimateWireOverhead } from "./budget.js";
import { BILI_HOP_HEADER } from "./context-window.js";
import { connectionNamedHeaders, stripRemoteCompactionBetaFeature, UPSTREAM_HOP_HEADERS } from "./headers.js";
import { imagePriorTokensFor, imageReserveFor, inboundResignCredential, type Prepared } from "./prepare-helpers.js";

export const DOOMED_PROBE_BYTES_PER_TOKEN = 7.5;
export const DOOMED_PROBE_ABSOLUTE_BYTES = 2_000_000;

export interface PreflightFailFast {
    failFast: true;
    status: number;
    message: string;
    retryable: boolean;
    respond: boolean;
}

export function isPreflightFailFast(outcome: Prepared | PreflightFailFast): outcome is PreflightFailFast {
    return "failFast" in outcome;
}

export function resolveUpstream(_opts: ProxyOptions, reqUrl: string, req?: http.IncomingMessage): { upstream: string; rewrittenUrl: string; explicitProtocol?: WireProtocol; tunnel?: boolean } | undefined {
    const mitmUpstream = readMitmUpstream(req?.socket);
    if (mitmUpstream) {
        const mitmKey = mitmUpstream.replace(/^https:\/\//, "mitm://");
        return { upstream: mitmUpstream, rewrittenUrl: mitmKey + (reqUrl ?? "") };
    }
    const KNOWN_PROTOCOLS = ["responses", "anthropic", "openai", "google"] as const;
    if (reqUrl.startsWith("/bili/")) {
        let rest = reqUrl.slice(6);
        let explicitProtocol: WireProtocol | undefined;
        for (const p of KNOWN_PROTOCOLS) {
            const prefix = `${p}/`;
            if (rest.startsWith(prefix + "http://") || rest.startsWith(prefix + "https://")) {
                explicitProtocol = p;
                rest = rest.slice(prefix.length);
                break;
            }
        }
        if (rest.startsWith("http://") || rest.startsWith("https://")) {
            try {
                const u = new URL(rest);
                return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: rest, explicitProtocol, tunnel: true };
            } catch {
                // malformed embedded URL
            }
        }
    }
    if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
        try {
            const u = new URL(reqUrl);
            return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: reqUrl, tunnel: true };
        } catch {
            // malformed absolute URL
        }
    }
    return undefined;
}

type ForwardTarget = {
    upstreamUrl: string;
    headers: Record<string, string>;
    proxyUrl: string | undefined;
    skippedProxy?: SkippedProxyInfo;
};

const loggedUpstreamProxyDecisions = new Set<string>();
function logUpstreamProxyDecision(opts: ProxyOptions, upstreamUrl: string | undefined, decision: UpstreamProxyDecision): void {
    if (!upstreamUrl) return;
    let host = upstreamUrl;
    try {
        host = new URL(upstreamUrl).host;
    } catch {
        /* keep the raw url as the key */
    }
    const key = `${host}|${decision.proxy ?? ""}|${decision.source}`;
    if (loggedUpstreamProxyDecisions.has(key)) return;
    loggedUpstreamProxyDecisions.add(key);
    const via = decision.proxy ? `via ${maskUrlForDiagnostics(decision.proxy)}` : "direct";
    if (opts.log) loggerLog("info", `[upstream-proxy] ${maskHostPortForLog(host)} ${via} (source=${decision.source})`);
}

export function forwardUpstreamUrl(req: http.IncomingMessage, opts: ProxyOptions, route: ReturnType<typeof resolveUpstream>): string {
    const reqUrl = req.url ?? "";
    const isAbsoluteUrl = /^https?:\/\//i.test(reqUrl);
    const rewritten = route ? route.rewrittenUrl : isAbsoluteUrl ? reqUrl : opts.upstream + reqUrl;
    return rewritten.replace(/^mitm:\/\//, "https://");
}

export function buildForwardTarget(
    req: http.IncomingMessage,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    affinity?: string,
    hopMarker?: string,
): ForwardTarget {
    const upstreamUrl = forwardUpstreamUrl(req, opts, route);
    const headers: Record<string, string> = {};
    const reqConnNamed = connectionNamedHeaders(req.headers["connection"]);
    for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (UPSTREAM_HOP_HEADERS.has(lower) || reqConnNamed.has(lower) || v === undefined) continue;
        if (lower === APIG_RESIGN_HEADER || lower === APIG_RESIGN_CREDENTIAL_HEADER) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    if (hopMarker !== undefined) headers[BILI_HOP_HEADER] = hopMarker;
    if (route?.tunnel) {
        let destLoopback = false;
        let destAdminPath = false;
        try {
            const du = new URL(upstreamUrl);
            const lit = parseIpLiteral(du.hostname.replace(/^\[|\]$/g, ""));
            destLoopback = lit !== null && classifyIp(lit) === "loopback";
            const dp = du.pathname;
            destAdminPath = dp === "/__bili/" || dp.startsWith("/__bili/") || dp === "/__acp/" || dp.startsWith("/__acp/");
        } catch {
            // unparseable upstream URL — stamp defensively
        }
        if (!(isLoopbackAddress(req.socket.remoteAddress) && destLoopback && destAdminPath)) headers[BILI_TUNNEL_HEADER] = "1";
    }
    headers["host"] = new URL(upstreamUrl).host;
    stripRemoteCompactionBetaFeature(headers);
    const convSource = conversationHeaderSource(req.headers);
    if (affinity && (!convSource || convSource.name === "x-bili-plugin-conversation")) {
        headers["x-session-id"] = affinity;
    }
    const decision = resolveProxyDecision(opts.routes, opts.proxy, route?.rewrittenUrl ?? upstreamUrl, opts.proxyFallback);
    logUpstreamProxyDecision(opts, upstreamUrl, decision);
    return { upstreamUrl, headers, proxyUrl: decision.proxy, skippedProxy: decision.skippedProxy };
}

export async function runNudgeDecision(args: {
    req: http.IncomingMessage;
    opts: ProxyOptions;
    protocol: "anthropic" | "openai" | "google" | "responses";
    sideBody: Record<string, unknown>;
    session: Session;
    log: (level: string, msg: string) => void;
}): Promise<DecisionOutcome> {
    const { req, opts, protocol, sideBody, session, log } = args;
    let outcome: DecisionOutcome;
    try {
        const route = resolveUpstream(opts, req.url ?? "", req);
        const target = buildForwardTarget(req, opts, route);
        let url = target.upstreamUrl;
        if (protocol === "google" && url.includes(":streamGenerateContent")) {
            url = url.replace(":streamGenerateContent", ":generateContent");
        }
        const bodyStr = JSON.stringify(sideBody);
        const headers: Record<string, string> = { "content-type": "application/json", ...target.headers, [BILI_INTERNAL_SIDE_CALL_HEADER]: "1" };
        const resignCtx = inboundResignCredential(req.headers, opts, target.upstreamUrl);
        if (resignCtx !== undefined) {
            try {
                resignApig(headers, resignCtx, "POST", target.upstreamUrl, bodyStr, findRoute(opts.routes, target.upstreamUrl));
            } catch (err) {
                log("warn", `[acp-decide] session=${session.id} re-sign failed; sending the previous signature: ${String(err)}`);
            }
        }
        const { response, clearTimer } = await fetchWithTimeout(url, { method: "POST", headers, body: bodyStr, dispatcher: proxyDispatcher(target.proxyUrl) }, DECIDE_TIMEOUT_MS);
        try {
            if (!response.ok) {
                outcome = { kind: "failed", detail: `HTTP ${response.status}` };
            } else {
                const text = await response.text();
                let json: Record<string, unknown> | null = null;
                try {
                    json = JSON.parse(text) as Record<string, unknown>;
                } catch {
                    json = null;
                }
                outcome = parseDecision(json !== null ? extractDecisionText(protocol, json) : extractSummaryFromSse(protocol, text));
            }
        } finally {
            clearTimer();
        }
    } catch (e) {
        outcome = { kind: "failed", detail: String(e) };
    }
    recordDecision(session.metadata, outcome.kind !== "failed");
    markDirty(session);
    log(
        outcome.kind === "failed" ? "warn" : "info",
        `[acp-decide] session=${session.id} ${protocol}: ${outcome.kind === "failed" ? outcome.detail : outcome.kind === "yes" ? `yes${outcome.range ? ` (${outcome.range})` : ""}` : "no"}`,
    );
    return outcome;
}

export function outboundPayloadBreakdown(
    prepared: Prepared,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    reqUrl: string,
): { textEstimate: number; overheadEstimate: number; imageTokens: number; payloadEstimate: number; armEstimate: number } {
    const billingUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(reqUrl) ? reqUrl : opts.upstream);
    const imageBody = prepared.parsedBody !== undefined ? prepared.parsedBody : prepared.body;
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, imageBody, opts, billingUpstream);
    const msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const textEstimate = estimateCoreMessages(msgs);
    const overheadEstimate = estimateWireOverhead(prepared.protocol, (prepared.parsedBody as Record<string, unknown> | undefined) ?? prepared.body);
    const armEstimate = Math.max(textEstimate, estimateCoreMessagesUpper(msgs)) + overheadEstimate + imageTokens;
    return { textEstimate, overheadEstimate, imageTokens, payloadEstimate: textEstimate + overheadEstimate + imageTokens, armEstimate };
}

interface OutboundContextEstimates {
    upperBound: number;
    textOverhead: number;
    imageTokens: number;
    /** Stable non-EMA image prior (used by adjacent-turn delta calibration so
     *  consecutive identical-image turns match even while learnedImageCosts updates). */
    imagePriorTokens: number;
}

export function outboundContextEstimates(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): OutboundContextEstimates {
    let msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const project = (value: unknown): void => {
        switch (prepared.protocol) {
            case "anthropic": msgs = anthropicToCore(value as AnthropicRequestBody).msgs; break;
            case "openai": msgs = openaiToCore(value as OpenAIRequestBody).msgs; break;
            case "responses": msgs = responsesToCore(value as ResponsesRequestBody).msgs; break;
            case "google": msgs = googleToCore(value as GoogleRequestBody).msgs; break;
        }
    };
    let raw: string | Record<string, unknown>;
    if (parsed === undefined) {
        try { project(JSON.parse(wireBody)); } catch { /* preserve prepared projection */ }
        raw = wireBody;
    } else if (parsed !== null) {
        // Avoid redundant full wire→core re-projection when `parsed` is the exact
        // object prepare already built into `prepared.processedMessages`.
        if (parsed !== prepared.parsedBody || prepared.processedMessages.length === 0) {
            try { project(parsed); } catch { /* preserve prepared projection */ }
        }
        raw = parsed;
    } else {
        raw = "";
    }
    const overhead = estimateWireOverhead(prepared.protocol, raw);
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, raw, opts, upstream);
    const imagePriorTokens = imagePriorTokensFor(prepared.protocol, raw, opts, upstream);
    return {
        upperBound: estimateCoreMessagesUpper(msgs) + overhead + imageTokens,
        textOverhead: estimateCoreMessages(msgs) + overhead,
        imageTokens,
        imagePriorTokens,
    };
}

export function outboundContextEstimate(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): number {
    return outboundContextEstimates(prepared, wireBody, opts, upstream, parsed).upperBound;
}

const routeMissWarned = new Set<string>();

export function _resetRouteMissWarnedForTest(): void {
    routeMissWarned.clear();
}

export function warnRouteMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    knownKeys: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || knownKeys.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (routeMissWarned.has(key)) return false;
    routeMissWarned.add(key);
    const hosts = knownKeys.map((k) => hostIdForLog(k));
    let msg = `[route] no provider route matched ${hostIdForLog(origin)} (model=${model}) — its per-provider settings (context/compress/…) are IGNORED; known providers keys: ${hosts.join(", ")}. Add a matching key to the providers block in ~/.config/billion-context/billion-context.json.`;
    if (origin.startsWith("mitm://")) {
        const host = origin.slice("mitm://".length);
        const siblings: string[] = [];
        let hasMitmTwin = false;
        for (const k of knownKeys) {
            let u: URL;
            try { u = new URL(k); } catch { continue; }
            if (u.protocol === "https:" && u.host === host) siblings.push(k);
            else if (u.protocol === "mitm:" && u.host === host) hasMitmTwin = true;
        }
        if (siblings.length > 0 && !hasMitmTwin) {
            const twin = `mitm://${hostIdForLog(`https://${host}`)}`;
            msg += ` Scheme mismatch: your settings sit under ${siblings.map((s) => hostIdForLog(s)).join(", ")} but MITM-lane lookups use "${twin}" — add that key (the https:// entries keep serving /bili/-embedded requests).`;
        }
    }
    log("warn", msg);
    return true;
}

const modelNameMissWarned = new Set<string>();

export function _resetModelNameMissWarnedForTest(): void {
    modelNameMissWarned.clear();
}

export function warnModelNameMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    declaredNames: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || declaredNames.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (modelNameMissWarned.has(key)) return false;
    modelNameMissWarned.add(key);
    const shown = declaredNames.slice(0, 8).join(", ");
    const more = declaredNames.length > 8 ? `, … (+${declaredNames.length - 8})` : "";
    log("warn", `[route] providers key ${hostIdForLog(origin)} matched but model=${model} is not among its declared per-model entries [${shown}${more}] — its context/output/compress overrides are IGNORED. If the client renames model ids (/ . → -), declare that spelling too; otherwise add "${model}" under the providers key.`);
    return true;
}

export function buildWindowShrinkNote(args: {
    reason: "operator" | "codex" | undefined;
    limit: number;
    nativeWindow?: number;
    routeMissedConfigured?: boolean;
    upstreamEndpoint?: string;
    knownKeys?: string[];
}): string {
    if (args.reason === undefined || args.nativeWindow === undefined || args.limit >= args.nativeWindow) return "";
    const head = ` Note: bili's effective window ${args.limit} is below the model's full window ${args.nativeWindow} — `;
    if (args.reason === "operator") {
        return head + `your compress.modelContextLimit setting overrides it; if the upstream actually serves the larger window, raise or remove that setting (hot-reloaded, no session restart needed).`;
    }
    if (args.routeMissedConfigured) {
        const up = args.upstreamEndpoint ? hostIdForLog(args.upstreamEndpoint) : "this upstream";
        const keys = (args.knownKeys ?? []).map((k) => hostIdForLog(k)).join(", ");
        return head + `it was aligned down to codex's own window perception, and your upstream (${up}) matched NO configured providers key${keys ? ` — your pinned context/modelContextLimit sit under: ${keys}` : ""}. Add a providers entry for this upstream so the pinned window applies here.`;
    }
    return head + `it was aligned down to codex's own window perception; set compress.modelContextLimit explicitly if your upstream serves the larger window.`;
}

interface MeasuredOutbound {
    tokens: number;
    breakdown: RawBodyBreakdown;
}

export function measuredBreakdownClause(b: RawBodyBreakdown): string {
    return `messages ~${b.messages.toLocaleString("en-US")} · tools[] ~${b.tools.toLocaleString("en-US")} · system ~${b.system.toLocaleString("en-US")} · other ~${b.other.toLocaleString("en-US")}`;
}

/** The opt-in COUNT limit measures protocol items, never split cores.
 *  Unknown wire shapes have no proven count and cannot justify a refusal.
 *  Prepared.parsedBody is reusable only for the bytes it serialized. */
export function outboundMessageCount(prepared: Pick<Prepared, "protocol" | "body" | "parsedBody">, wire = prepared.body): number | undefined {
    let value: unknown = wire === prepared.body ? prepared.parsedBody : undefined;
    if (value === undefined) {
        try { value = parseJsonBodySafe(wire); } catch { return undefined; }
    }
    if (!value || typeof value !== "object") return undefined;
    const key = prepared.protocol === "responses" ? "input" : prepared.protocol === "google" ? "contents" : "messages";
    const items = (value as Record<string, unknown>)[key];
    if (Array.isArray(items)) return items.length;
    return key === "input" && typeof items === "string" ? 1 : undefined;
}

export function measuredOutbound(prepared: { body: string | Buffer; parsedBody?: unknown }): MeasuredOutbound | undefined {
    let parsed: unknown = prepared.parsedBody;
    if (parsed === undefined) {
        try {
            parsed = parseJsonBodySafe(prepared.body);
        } catch {
            return undefined;
        }
    }
    const breakdown = estimateRawBodyBreakdown(parsed);
    return { tokens: breakdown.total, breakdown };
}
