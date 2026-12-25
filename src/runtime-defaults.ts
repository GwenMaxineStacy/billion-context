/**
 * Zero-dependency default constants shared between knobs and transport/storage/log
 * modules so knobs.ts stays cycle-free.
 */

export const UPSTREAM_TIMEOUT_MS = 12 * 60 * 1000;
export const REPLAY_MAX_ATTEMPTS = 3;
export const REPLAY_BASE_DELAY_MS = 1500;
export const PROXY_KEEPALIVE_MAX_MS = 55_000;
export const WAL_JOURNAL_SIZE_LIMIT = 0;
export const LOG_RETENTION_TARGET_MS = 48 * 60 * 60 * 1000;
export const LOG_RETENTION_BUDGET_BYTES = 256 * 1024 * 1024;
