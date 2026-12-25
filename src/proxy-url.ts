import { redactProxyUrl } from "./upstream-fail.js";

export type ParsedHttpProxy = {
    url: string;
    host: string;
    port: number;
    protocol: "http:" | "https:";
    authorization?: string;
};

export function defaultPort(protocol: string): number {
    return protocol === "https:" ? 443 : 80;
}

function hostIsLoopback(host: string): boolean {
    const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
    return normalized === "localhost" ||
        normalized === "0.0.0.0" ||
        normalized === "::" ||
        normalized === "::1" ||
        normalized === "0:0:0:0:0:0:0:1" ||
        normalized.startsWith("127.") ||
        normalized.startsWith("::ffff:127.") ||
        /^::ffff:7f[0-9a-f]{2}:/.test(normalized);
}

function proxyAuthorization(url: URL): string | undefined {
    if (!url.username && !url.password) return undefined;
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

export function parseHttpProxy(proxy?: string, biliPort?: number): ParsedHttpProxy | undefined {
    if (!proxy || typeof proxy !== "string" || !proxy.trim()) return undefined;
    const candidate = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(proxy.trim()) ? proxy.trim() : `http://${proxy.trim()}`;
    let url: URL;
    try {
        url = new URL(candidate);
    } catch {
        return undefined;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return undefined;
    const port = url.port ? Number.parseInt(url.port, 10) : defaultPort(url.protocol);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    if (biliPort && hostIsLoopback(url.hostname) && port === biliPort) {
        throw new Error(`upstream proxy would loop back into bili: ${redactProxyUrl(url.href)}`);
    }
    return {
        url: url.href,
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port,
        protocol: url.protocol,
        ...(proxyAuthorization(url) ? { authorization: proxyAuthorization(url) } : {}),
    };
}

export function unsupportedProxyScheme(proxy?: string): string | undefined {
    if (!proxy || typeof proxy !== "string" || !proxy.trim()) return undefined;
    const candidate = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(proxy.trim()) ? proxy.trim() : `http://${proxy.trim()}`;
    let url: URL;
    try {
        url = new URL(candidate);
    } catch {
        return undefined;
    }
    return url.protocol === "http:" || url.protocol === "https:" ? undefined : url.protocol.replace(/:$/, "");
}

export function validateHttpProxy(proxy: string | undefined, biliPort?: number): void {
    if (!proxy?.trim()) return;
    const scheme = unsupportedProxyScheme(proxy);
    if (scheme) {
        throw new Error(`upstream proxy uses unsupported scheme "${scheme}" (${redactProxyUrl(proxy)}) — only http:// and https:// proxies are supported; for Clash/mihomo use the same mixed port over http:// (e.g. http://127.0.0.1:7890)`);
    }
    if (!parseHttpProxy(proxy, biliPort)) {
        throw new Error(`upstream proxy must be an HTTP/HTTPS proxy origin: ${redactProxyUrl(proxy)}`);
    }
}
