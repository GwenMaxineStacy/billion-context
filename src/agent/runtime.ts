/**
 * Unified Native Host Runtime Planner (`src/agent/runtime.ts`).
 *
 * Consolidates the duplicated native host bootstrap posture planning
 * (`kill-switch > /bili/ rewrite > explicit inline > attach > default-inline > spawn`)
 * shared across `pi-native.ts`, `omp-native.ts`, `opencode-native.ts`, and
 * `dsh-native.ts` into a single pure, deterministic state resolver.
 */

import { nativeAttachOrigin, proxyEnvOrigin } from "./native-bootstrap.js";

interface NativePostureSpec {
    /** Host-specific disable env var (e.g. `"BILI_NATIVE_PI"`, `"BILI_NATIVE_OMP"`). */
    readonly disableEnvVar: string;
    /** Optional inline-mode env var (e.g. `"BILI_PI_INLINE"`). Absent when the host
     *  does not support in-process inline mode. */
    readonly inlineEnvVar?: string;
    /** When true, unset env + unset config file defaults to `"inline"` (#5428). */
    readonly defaultInline?: boolean;
}

interface NativePosturePlan {
    readonly mode: "off" | "attach" | "spawn" | "inline";
    readonly attachOrigin?: string;
}

/** Pure unified native posture planner:
 *  Precedence:
 *   1. Kill-switch (`BILLION_CONTEXT_PLUGIN=0` or `<disableEnvVar>=0`) -> `"off"`
 *   2. `/bili/` rewrite launch (`BILI_PROVIDER_REWRITES` set) -> `"off"`
 *   3. Explicit inline (`<inlineEnvVar>` truthy, or `fileInline === true` when env not falsy) -> `"inline"`
 *   4. Announced attach target (`BILLION_CONTEXT_ATTACH` > `BILLION_CONTEXT_PROXY`) -> `"attach"`
 *   5. Default inline (when `spec.defaultInline === true`, env unset/blank, `fileInline === undefined`) -> `"inline"`
 *   6. Otherwise -> `"spawn"` */
export function planNativeHostPosture(
    spec: NativePostureSpec,
    env: NodeJS.ProcessEnv,
    fileInline?: boolean,
): NativePosturePlan {
    if (env.BILLION_CONTEXT_PLUGIN === "0" || env[spec.disableEnvVar] === "0") {
        return { mode: "off" };
    }
    if (env.BILI_PROVIDER_REWRITES !== undefined) {
        return { mode: "off" };
    }
    if (spec.inlineEnvVar !== undefined) {
        const inlineEnv = env[spec.inlineEnvVar]?.trim().toLowerCase();
        const inlineEnvOff = inlineEnv === "0" || inlineEnv === "false" || inlineEnv === "no" || inlineEnv === "off";
        const inlineEnvOn = inlineEnv !== undefined && inlineEnv !== "" && !inlineEnvOff;
        if (!inlineEnvOff && (inlineEnvOn || fileInline === true)) {
            return { mode: "inline" };
        }
        const attachOrigin = nativeAttachOrigin(env) ?? proxyEnvOrigin(env);
        if (attachOrigin !== undefined) {
            return { mode: "attach", attachOrigin };
        }
        if (spec.defaultInline === true && (inlineEnv === undefined || inlineEnv === "") && fileInline === undefined) {
            return { mode: "inline" };
        }
        return { mode: "spawn" };
    }
    const attachOrigin = nativeAttachOrigin(env) ?? proxyEnvOrigin(env);
    if (attachOrigin !== undefined) {
        return { mode: "attach", attachOrigin };
    }
    return { mode: "spawn" };
}
