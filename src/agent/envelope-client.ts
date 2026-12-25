// Plugin envelope (discussions/7978) — the CLIENT side of the single id
// protocol, extracted from the pi extension (src/agent/pi.ts) into its own
// module so the state machine is unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// The client ships its wire elements (one entry per non-system wire
// element; ids proven by the host's own id seam) in the body under
// `x_bili_env`; the server re-canonicalizes, aligns against the egress
// ledger and acks the tail in `x-bili-ack` ("<op_seq>,<element count>").
//
// Recovery (owner ruling 2026-12-04: the envelope is the ONLY id protocol
// — NO fallback to the legacy full-resend msgid stamp, NO permanent
// disable): after any failed turn the previous ack is FORGOTTEN (next turn
// re-sends `create`, which converges the ledger). A 400 +
// `x-bili-env-fault: envelope_malformed` (payload unacceptable — client/
// server version skew, an uncarriable shape) is NOT silently escaped to a
// legacy lane: the ack is forgotten (the next create retries the protocol)
// AND the fault is surfaced through `lastError` so the host logs it loudly
// — a session stuck 400ing is now visible by construction instead of
// hiding on a legacy lane it cannot reach. `envelope_reanchor` is likewise
// recoverable (ledger drift, a fresh create re-anchors).

export interface EnvEntry {
    id: string;
    msg: unknown;
}

export interface EnvPayload {
    v: 1;
    cmd: "create" | "append";
    /** append only — the id of the last entry the server last ACKED (the
     *  anchor is an id, not a re-sent row: the server looks it up in its
     *  own live ledger — owner ruling 2026-11-30). */
    anchorId?: string;
    /** create: the full branch. append: ONLY the entries after the anchor
     *  (the anchor row's bytes stay in the server's ledger, never re-sent). */
    entries: EnvEntry[];
}

type SessionEnvelopeFsm =
    | { readonly state: "idle" }
    | { readonly state: "awaiting_ack"; readonly pendingLastId: string; readonly prevAck?: { seq: number; lastId: string } }
    | { readonly state: "acked"; readonly seq: number; readonly lastId: string };

export class EnvelopeClientState {
    /** sid -> explicit per-session envelope FSM (idle -> awaiting_ack -> acked). */
    private sessions = new Map<string, SessionEnvelopeFsm>();

    constructor(private ackCap = 4096) {}

    private setSession(sid: string, next: SessionEnvelopeFsm): void {
        this.sessions.delete(sid);
        this.sessions.set(sid, next);
        if (this.sessions.size > this.ackCap) {
            const oldest = this.sessions.keys().next().value;
            if (oldest !== undefined) this.sessions.delete(oldest);
        }
    }

    /** The `x_bili_env` body field for the OUTBOUND request of `sid`, or
     *  undefined when there is nothing to send (no entries).
     *
     * append when the last-acked id sits strictly mid-branch (`at > 0` — prefix
     * proof that prior entries were not compacted away — and `at < len - 1`);
     * create otherwise (fresh session, branch shrank, index-0 anchor, no ack yet,
     * or anchor vanished). */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        const cur = this.sessions.get(sid);
        const ack = cur?.state === "acked"
            ? { seq: cur.seq, lastId: cur.lastId }
            : cur?.state === "awaiting_ack"
                ? cur.prevAck
                : undefined;
        const at = ack !== undefined ? entries.findIndex((e) => e.id === ack.lastId) : -1;
        if (ack !== undefined && at > 0 && at < entries.length - 1) {
            const tail = entries.slice(at + 1);
            this.setSession(sid, { state: "awaiting_ack", pendingLastId: tail[tail.length - 1].id, prevAck: ack });
            return { v: 1, cmd: "append", anchorId: ack.lastId, entries: tail };
        }
        this.setSession(sid, { state: "awaiting_ack", pendingLastId: entries[entries.length - 1].id, ...(ack ? { prevAck: ack } : {}) });
        return { v: 1, cmd: "create", entries };
    }

    /** The last response fault observed for a sid (status + fault header),
     *  cleared on the next 200 — "" = none/healthy. */
    lastError = "";

    /** Record (or reset) the ack from a response. Only consulted when `sid` is
     *  in `awaiting_ack`; a stray/legacy response never corrupts state. */
    noteResponse(sid: string, status: unknown, headers: Record<string, unknown> | undefined): void {
        const cur = this.sessions.get(sid);
        if (!cur || cur.state !== "awaiting_ack") return;
        const lastId = cur.pendingLastId;
        if (status !== 200) {
            const fault = typeof headers?.["x-bili-env-fault"] === "string" ? headers["x-bili-env-fault"] : "";
            this.lastError = `status=${String(status)}${fault ? ` fault=${fault}` : ""}`;
            this.sessions.delete(sid);
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+,\d+$/.test(ack)) {
            this.sessions.delete(sid);
            return;
        }
        const seq = Number(ack.split(",")[0]);
        if (!Number.isInteger(seq) || seq <= 0) {
            this.sessions.delete(sid);
            return;
        }
        this.setSession(sid, { state: "acked", seq, lastId });
        this.lastError = "";
    }
}
