/**
 * Zero-dependency longest-URL-prefix matcher shared by config, compat-roles,
 * and compat-drop so route helpers never form import cycles with config.ts.
 */

export function findRouteKey<T>(routes: Record<string, T>, upstreamUrl: string | undefined): string | undefined {
    if (!upstreamUrl) return undefined;
    let bestKey = "";
    for (const key of Object.keys(routes)) {
        if (upstreamUrl === key || upstreamUrl.startsWith(key + "/")) {
            if (key.length > bestKey.length) bestKey = key;
        }
    }
    return bestKey || undefined;
}

export function findRoute<T>(routes: Record<string, T>, upstreamUrl: string | undefined): T | undefined {
    const key = findRouteKey(routes, upstreamUrl);
    return key ? routes[key] : undefined;
}
