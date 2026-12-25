import { createHash, createHmac } from "node:crypto";

/** Lowercase hex SHA-256 digest of a UTF-8 string or raw binary buffer. */
export function sha256Hex(bytes: string | Buffer | Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** Raw 32-byte SHA-256 digest for compact BLOB keys in SQLite v2 CAS. */
export function sha256Raw(bytes: string | Buffer | Uint8Array): Buffer {
    return createHash("sha256").update(bytes).digest();
}

/** Keyed 32-byte HMAC-SHA256 digest for encrypted CAS deduplication without
 *  leaking plaintext SHA-256 confirmation hashes on untrusted storage. */
export function hmacSha256Raw(key: Buffer, bytes: string | Buffer | Uint8Array): Buffer {
    return createHmac("sha256", key).update(bytes).digest();
}
