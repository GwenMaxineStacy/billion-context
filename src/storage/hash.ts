import { createHash } from "node:crypto";

/** Lowercase hex SHA-256 digest of a UTF-8 string or raw binary buffer. */
export function sha256Hex(bytes: string | Buffer | Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** Raw 32-byte SHA-256 digest for compact BLOB keys in SQLite v2 CAS. */
export function sha256Raw(bytes: string | Buffer | Uint8Array): Buffer {
    return createHash("sha256").update(bytes).digest();
}
