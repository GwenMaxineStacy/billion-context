/**
 * Declarative HostDriver Registry (`src/hosts/registry.ts`).
 *
 * Single source of truth covering all 29 supported coding-agent clients
 * (27 `bili <client>` launchable entries + `zcode` and `commandcode` native /
 * custom-wire lanes). Replaces duplicated client lists, base-client mappings,
 * CA environment-variable tables, and default MITM host lists across
 * `launcher.ts`, `client-config.ts`, `plugin-install.ts`, and `cli.ts`.
 *
 * Cycle-free leaf: imports zero runtime server/launcher modules.
 */

type HostTransportKind = "mitm" | "base-url" | "native-plugin" | "hook" | "inline";
type CaEnvVarName = "NODE_EXTRA_CA_CERTS" | "SSL_CERT_FILE" | "REQUESTS_CA_BUNDLE" | "CURL_CA_BUNDLE";

interface HostDriverSpec {
    readonly id: string;
    readonly baseClient: string;
    readonly launchable: boolean;
    readonly transport: HostTransportKind;
    readonly caEnvVars: readonly CaEnvVarName[];
    readonly defaultMitmHosts: readonly string[];
    readonly supportsInline: boolean;
    readonly supportsPluginInstall: boolean;
}

/** Canonical ordered list of `bili <client>` launchable client identifiers
 *  (preserves exact CLI order and type union for `launcher.ts` & `cli.ts`). */
export const LAUNCH_CLIENTS = [
    "pi",
    "codex",
    "claude",
    "omp",
    "opencode",
    "hermes",
    "dsh",
    "codebuddy",
    "qoder",
    "trae",
    "jcode",
    "kimi",
    "gemini",
    "iflow",
    "qwen",
    "mcode",
    "aider",
    "copilot",
    "amp",
    "crush",
    "zed",
    "goose",
    "antigravity",
    "kiro",
    "pi-test",
    "pi-inline",
    "opencode-inline",
] as const;

export type ClientName = (typeof LAUNCH_CLIENTS)[number];

export type BaseClientName =
    | "claude"
    | "codex"
    | "pi"
    | "omp"
    | "opencode"
    | "hermes"
    | "dsh"
    | "codebuddy"
    | "qoder"
    | "trae"
    | "jcode"
    | "kimi"
    | "gemini"
    | "iflow"
    | "qwen"
    | "mcode"
    | "aider"
    | "copilot"
    | "amp"
    | "crush"
    | "zed"
    | "goose"
    | "antigravity"
    | "kiro";

const NODE_CA: readonly CaEnvVarName[] = ["NODE_EXTRA_CA_CERTS"];
const SSL_CA: readonly CaEnvVarName[] = ["SSL_CERT_FILE"];
const NODE_AND_SSL_CA: readonly CaEnvVarName[] = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
const PYTHON_CA: readonly CaEnvVarName[] = ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"];

/** Declarative 29-client driver registry (27 launchable + 2 native/wire lanes). */
const HOST_DRIVERS: Readonly<Record<string, HostDriverSpec>> = Object.freeze({
    pi: { id: "pi", baseClient: "pi", launchable: true, transport: "native-plugin", caEnvVars: NODE_CA, defaultMitmHosts: [], supportsInline: true, supportsPluginInstall: true },
    "pi-test": { id: "pi-test", baseClient: "pi", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
    "pi-inline": { id: "pi-inline", baseClient: "pi", launchable: true, transport: "inline", caEnvVars: [], defaultMitmHosts: [], supportsInline: true, supportsPluginInstall: true },
    codex: { id: "codex", baseClient: "codex", launchable: true, transport: "mitm", caEnvVars: SSL_CA, defaultMitmHosts: ["api.openai.com", "chatgpt.com"], supportsInline: false, supportsPluginInstall: false },
    claude: { id: "claude", baseClient: "claude", launchable: true, transport: "base-url", caEnvVars: NODE_CA, defaultMitmHosts: ["api.anthropic.com"], supportsInline: false, supportsPluginInstall: true },
    omp: { id: "omp", baseClient: "omp", launchable: true, transport: "native-plugin", caEnvVars: NODE_AND_SSL_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: true },
    opencode: { id: "opencode", baseClient: "opencode", launchable: true, transport: "native-plugin", caEnvVars: NODE_AND_SSL_CA, defaultMitmHosts: ["opencode.ai"], supportsInline: true, supportsPluginInstall: true },
    "opencode-inline": { id: "opencode-inline", baseClient: "opencode", launchable: true, transport: "inline", caEnvVars: [], defaultMitmHosts: ["opencode.ai"], supportsInline: true, supportsPluginInstall: true },
    hermes: { id: "hermes", baseClient: "hermes", launchable: true, transport: "mitm", caEnvVars: PYTHON_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
    dsh: { id: "dsh", baseClient: "dsh", launchable: true, transport: "native-plugin", caEnvVars: NODE_CA, defaultMitmHosts: ["api.deepseek.com"], supportsInline: false, supportsPluginInstall: true },
    codebuddy: { id: "codebuddy", baseClient: "codebuddy", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
    qoder: { id: "qoder", baseClient: "qoder", launchable: true, transport: "mitm", caEnvVars: NODE_AND_SSL_CA, defaultMitmHosts: ["api2-v2.qoder.sh"], supportsInline: false, supportsPluginInstall: false },
    trae: { id: "trae", baseClient: "trae", launchable: true, transport: "mitm", caEnvVars: NODE_AND_SSL_CA, defaultMitmHosts: ["console.enterprise.trae.cn"], supportsInline: false, supportsPluginInstall: false },
    jcode: { id: "jcode", baseClient: "jcode", launchable: true, transport: "mitm", caEnvVars: SSL_CA, defaultMitmHosts: ["api.z.ai"], supportsInline: false, supportsPluginInstall: false },
    kimi: { id: "kimi", baseClient: "kimi", launchable: true, transport: "hook", caEnvVars: NODE_CA, defaultMitmHosts: ["api.kimi.com", "api.kimi.ai"], supportsInline: false, supportsPluginInstall: true },
    gemini: { id: "gemini", baseClient: "gemini", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: ["generativelanguage.googleapis.com", "cloudcode-pa.googleapis.com"], supportsInline: false, supportsPluginInstall: false },
    iflow: { id: "iflow", baseClient: "iflow", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
    qwen: { id: "qwen", baseClient: "qwen", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: ["dashscope.aliyuncs.com"], supportsInline: false, supportsPluginInstall: false },
    mcode: { id: "mcode", baseClient: "mcode", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: ["agent.minimax.io"], supportsInline: false, supportsPluginInstall: false },
    aider: { id: "aider", baseClient: "aider", launchable: true, transport: "mitm", caEnvVars: PYTHON_CA, defaultMitmHosts: ["api.openai.com"], supportsInline: false, supportsPluginInstall: false },
    copilot: { id: "copilot", baseClient: "copilot", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: ["api.githubcopilot.com"], supportsInline: false, supportsPluginInstall: false },
    amp: { id: "amp", baseClient: "amp", launchable: true, transport: "mitm", caEnvVars: NODE_CA, defaultMitmHosts: ["ampcode.com"], supportsInline: false, supportsPluginInstall: false },
    crush: { id: "crush", baseClient: "crush", launchable: true, transport: "mitm", caEnvVars: SSL_CA, defaultMitmHosts: ["api.anthropic.com"], supportsInline: false, supportsPluginInstall: false },
    zed: { id: "zed", baseClient: "zed", launchable: true, transport: "mitm", caEnvVars: SSL_CA, defaultMitmHosts: ["cloud.zed.dev"], supportsInline: false, supportsPluginInstall: false },
    goose: { id: "goose", baseClient: "goose", launchable: true, transport: "mitm", caEnvVars: SSL_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
    antigravity: { id: "antigravity", baseClient: "antigravity", launchable: true, transport: "mitm", caEnvVars: NODE_AND_SSL_CA, defaultMitmHosts: ["cloudcode-pa.googleapis.com"], supportsInline: false, supportsPluginInstall: false },
    kiro: { id: "kiro", baseClient: "kiro", launchable: true, transport: "mitm", caEnvVars: SSL_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
    zcode: { id: "zcode", baseClient: "zcode", launchable: false, transport: "hook", caEnvVars: NODE_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: true },
    commandcode: { id: "commandcode", baseClient: "commandcode", launchable: false, transport: "base-url", caEnvVars: NODE_CA, defaultMitmHosts: [], supportsInline: false, supportsPluginInstall: false },
});

export function getHostDriver(name: string): HostDriverSpec | undefined {
    return HOST_DRIVERS[name];
}

export function listHostDrivers(): readonly HostDriverSpec[] {
    return Object.values(HOST_DRIVERS);
}

export function isLaunchClient(value: string): value is ClientName {
    const spec = HOST_DRIVERS[value];
    return spec !== undefined && spec.launchable;
}

export function baseClientName(client: ClientName): BaseClientName {
    return (HOST_DRIVERS[client]?.baseClient ?? client) as BaseClientName;
}

export function caEnvForHost(client: string, caPath: string): Record<string, string> {
    const spec = HOST_DRIVERS[client];
    if (!spec || spec.caEnvVars.length === 0) return {};
    const out: Record<string, string> = {};
    for (const key of spec.caEnvVars) out[key] = caPath;
    return out;
}
