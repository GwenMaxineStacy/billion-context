import { createHash, createHmac } from "node:crypto";
import { loadNativeCore } from "../native/loader.js";

/** Lowercase hex SHA-256 digest of a UTF-8 string or raw binary buffer.
 *  Delegates large buffers (>= 4 KiB) to the loaded Rust N-API native core
 *  when available, transparently falling back to Node's built-in crypto. */
export function sha256Hex(bytes: string | Buffer | Uint8Array): string {
    const native = loadNativeCore();
    if (native !== null) {
        const buf = typeof bytes === "string"
            ? (bytes.length >= 4096 ? Buffer.from(bytes, "utf8") : null)
            : (bytes.byteLength >= 4096 ? (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) : null);
        if (buf !== null) return native.sha256Hex(buf);
    }
    return createHash("sha256").update(bytes).digest("hex");
}

/** Raw 32-byte SHA-256 digest for compact BLOB keys in SQLite v2 CAS. */
export function sha256Raw(bytes: string | Buffer | Uint8Array): Buffer {
    const native = loadNativeCore();
    if (native !== null) {
        const buf = typeof bytes === "string"
            ? (bytes.length >= 4096 ? Buffer.from(bytes, "utf8") : null)
            : (bytes.byteLength >= 4096 ? (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) : null);
        if (buf !== null) return native.sha256Raw(buf);
    }
    return createHash("sha256").update(bytes).digest();
}

/** Keyed 32-byte HMAC-SHA256 digest for encrypted CAS deduplication without
 *  leaking plaintext SHA-256 confirmation hashes on untrusted storage. */
export function hmacSha256Raw(key: Buffer, bytes: string | Buffer | Uint8Array): Buffer {
    return createHmac("sha256", key).update(bytes).digest();
}
