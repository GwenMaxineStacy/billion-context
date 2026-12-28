import { createHash } from "node:crypto";

/** SHA-256-derived short id — kept verbatim from the proxy so message ids
 *  stay byte-identical across the extraction (re-keying would orphan every
 *  downstream map keyed on these ids). */
export function hashId(s: string | Iterable<string>): string {
  const hash = createHash("sha256");
  if (typeof s === "string") hash.update(s, "utf8");
  else for (const part of s) hash.update(part, "utf8");
  return hash.digest("hex").slice(0, 16);
}

/** How a conversation's identity was derived (kept verbatim from the proxy's
 *  session-id.ts — only the TYPE moves; session-key derivation stays in the
 *  proxy, which owns multi-tenant state). */
export type ConversationIdentity = {
  value: string;
  source:
    | "header"
    | "body-session"
    | "metadata-session"
    | "previous-response"
    | "content-fingerprint"
    | "generated";
  clientProvided: boolean;
};
