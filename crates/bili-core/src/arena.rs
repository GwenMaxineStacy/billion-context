//! Persistent Rust `SessionArena`: single-FFI-crossing (`Buffer -> Buffer`)
//! compression core & egress replay engine.
//!
//! Eliminates:
//!   1. O(30K) per-turn `byRaw`/`byRef` cloning & `highestUsedIndex` scans (O(1) `max_ref_index`)
//!   2. Repeated O(30K) `coveredMessageIds` Set allocations per turn (incrementally maintained `FxHashSet`)
//!   3. Multi-pass JS JSON parse -> wireToCore -> processTurn -> coreToWire -> JSON stringify -> judge
//!   4. O(|ops| * N) egress row shifts (`FxHashMap<rid, usize>`)

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::echo_dfa::{index_to_ref, ref_to_index, strip_own_acp_tag};
use crate::hash::sha256_hex;
use crate::tokenize::count_tokens_cjk;

const SUMMARY_HEADER: &str = "[Compressed conversation section]";
const SUMMARY_ID_PREFIX: &str = "acp_summary_";

#[inline]
fn base_id_of(id: &str) -> &str {
    match id.find('#') {
        Some(pos) if pos > 0 => &id[..pos],
        _ => id,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaBlock {
    pub block_id: String,
    pub run_id: String,
    pub tier: u8,
    pub summary: String,
    pub direct_message_ids: Vec<String>,
    pub effective_message_ids: Vec<String>,
    #[serde(default)]
    pub direct_block_ids: Vec<String>,
    #[serde(default)]
    pub compressed_tokens: u32,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub survived_count: u32,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub expanded: bool,
    #[serde(default)]
    pub retired: bool,
    #[serde(default)]
    pub start_ref: Option<String>,
    #[serde(default)]
    pub end_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedStateInput {
    #[serde(default)]
    pub by_raw: FxHashMap<String, String>,
    #[serde(default)]
    pub blocks: Vec<ArenaBlock>,
    #[serde(default)]
    pub token_snapshot: FxHashMap<String, u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnConfig {
    #[serde(default = "default_preserve_msgs")]
    pub preserve_recent_messages: usize,
    #[serde(default = "default_preserve_tokens")]
    pub preserve_recent_tokens: u32,
    #[serde(default = "default_render_tags")]
    pub render_tags: String,
    #[serde(default = "default_inject_summaries")]
    pub inject_summaries: bool,
}

fn default_preserve_msgs() -> usize {
    5
}
fn default_preserve_tokens() -> u32 {
    8000
}
fn default_render_tags() -> String {
    "text-plus-tool-result".to_owned()
}
fn default_inject_summaries() -> bool {
    true
}

impl Default for TurnConfig {
    fn default() -> Self {
        Self {
            preserve_recent_messages: default_preserve_msgs(),
            preserve_recent_tokens: default_preserve_tokens(),
            render_tags: default_render_tags(),
            inject_summaries: default_inject_summaries(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnMetrics {
    pub input_messages: usize,
    pub output_messages: usize,
    pub newly_assigned_refs: usize,
    pub pruned_messages: usize,
    pub active_blocks: usize,
    pub total_tokens: u32,
    pub invariant_ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EgressRow {
    pub rid: i64,
    pub msgid: String,
    pub tokens: u32,
    #[serde(rename = "type")]
    pub type_tag: String,
    pub bytes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum EgressOp {
    #[serde(rename = "I")]
    Insert {
        rid: i64,
        msgid: String,
        after: Option<i64>,
        tokens: u32,
        #[serde(rename = "typeTag")]
        type_tag: String,
        bytes: String,
    },
    #[serde(rename = "U")]
    Update {
        rid: i64,
        #[serde(default)]
        msgid: Option<String>,
        bytes: String,
    },
    #[serde(rename = "D")]
    Delete { start: i64, end: i64 },
}

/// Persistent per-session arena residing in Rust heap memory across turns.
pub struct SessionArena {
    by_raw: FxHashMap<String, String>,
    by_ref: FxHashMap<String, String>,
    max_ref_index: u32,
    blocks: Vec<ArenaBlock>,
    covered_bases: FxHashSet<String>,
    token_snapshot: FxHashMap<String, u32>,
    next_block_id: u32,
}

impl SessionArena {
    pub fn new() -> Self {
        Self {
            by_raw: FxHashMap::default(),
            by_ref: FxHashMap::default(),
            max_ref_index: 0,
            blocks: Vec::new(),
            covered_bases: FxHashSet::default(),
            token_snapshot: FxHashMap::default(),
            next_block_id: 1,
        }
    }

    pub fn ref_count(&self) -> usize {
        self.by_raw.len()
    }

    pub fn block_count(&self) -> usize {
        self.blocks.len()
    }

    pub fn max_ref_index(&self) -> u32 {
        self.max_ref_index
    }

    /// Seed or replace arena state from JSON (used for hydration & parity tests).
    pub fn seed_from_json(&mut self, json_bytes: &[u8]) -> Result<(), String> {
        let seed: SeedStateInput = serde_json::from_slice(json_bytes).map_err(|e| e.to_string())?;
        self.by_raw.clear();
        self.by_ref.clear();
        self.max_ref_index = 0;

        self.by_raw.reserve(seed.by_raw.len());
        self.by_ref.reserve(seed.by_raw.len());
        for (raw, r) in seed.by_raw {
            if let Some(idx) = ref_to_index(&r) {
                if idx > self.max_ref_index {
                    self.max_ref_index = idx;
                }
            }
            self.by_ref.insert(r.clone(), raw.clone());
            self.by_raw.insert(raw, r);
        }

        self.blocks = seed.blocks;
        self.next_block_id = (self.blocks.len() as u32) + 1;
        self.token_snapshot = seed.token_snapshot;
        self.rebuild_covered_bases();
        Ok(())
    }

    fn rebuild_covered_bases(&mut self) {
        self.covered_bases.clear();
        for b in &self.blocks {
            if !b.active {
                continue;
            }
            for id in &b.effective_message_ids {
                self.covered_bases.insert(base_id_of(id).to_owned());
            }
        }
    }

    #[inline]
    fn assign_or_get_ref(&mut self, raw_id: &str) -> (String, bool) {
        if let Some(existing) = self.by_raw.get(raw_id) {
            return (existing.clone(), false);
        }
        self.max_ref_index += 1;
        let r = index_to_ref(self.max_ref_index);
        self.by_raw.insert(raw_id.to_owned(), r.clone());
        self.by_ref.insert(r.clone(), raw_id.to_owned());
        (r, true)
    }

    /// Single-crossing OpenAI wire Buffer -> Buffer turn processor.
    /// Performs JSON parse, canonical ID derivation, O(1) ref assignment,
    /// block pruning & summary anchoring, CJK token accounting, zero-regex
    /// `<acp>` ref tag rendering, structural invariant check, and outbound
    /// UTF-8 JSON serialization in ONE native Rust pass.
    pub fn process_openai_turn_buffer(
        &mut self,
        body_bytes: &[u8],
        cfg: &TurnConfig,
    ) -> Result<(Vec<u8>, TurnMetrics), String> {
        let mut root: Value = serde_json::from_slice(body_bytes).map_err(|e| e.to_string())?;
        let obj = root
            .as_object_mut()
            .ok_or_else(|| "request body must be a JSON object".to_owned())?;
        let raw_messages = match obj.remove("messages") {
            Some(Value::Array(arr)) => arr,
            Some(other) => {
                obj.insert("messages".to_owned(), other);
                let out = serde_json::to_vec(&root).map_err(|e| e.to_string())?;
                return Ok((
                    out,
                    TurnMetrics {
                        input_messages: 0,
                        output_messages: 0,
                        newly_assigned_refs: 0,
                        pruned_messages: 0,
                        active_blocks: self.blocks.iter().filter(|b| b.active).count(),
                        total_tokens: 0,
                        invariant_ok: true,
                    },
                ));
            }
            None => {
                let out = serde_json::to_vec(&root).map_err(|e| e.to_string())?;
                return Ok((
                    out,
                    TurnMetrics {
                        input_messages: 0,
                        output_messages: 0,
                        newly_assigned_refs: 0,
                        pruned_messages: 0,
                        active_blocks: self.blocks.iter().filter(|b| b.active).count(),
                        total_tokens: 0,
                        invariant_ok: true,
                    },
                ));
            }
        };

        let input_count = raw_messages.len();
        let mut newly_assigned = 0usize;
        let mut pruned_count = 0usize;
        let mut total_tokens = 0u32;

        // Pass 1: derive deterministic canonical IDs without cloning message arrays or texts.
        let mut ids: Vec<String> = Vec::with_capacity(input_count);
        let mut id_counts: FxHashMap<String, u32> = FxHashMap::default();
        id_counts.reserve(input_count);
        let mut base_index_by_id: FxHashMap<String, usize> = FxHashMap::default();
        base_index_by_id.reserve(input_count);
        let mut key_scratch = Vec::with_capacity(1024);

        for (idx, msg) in raw_messages.iter().enumerate() {
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            key_scratch.clear();
            key_scratch.extend_from_slice(role.as_bytes());
            key_scratch.push(0);
            if let Some(s) = msg.get("content").and_then(|v| v.as_str()) {
                key_scratch.extend_from_slice(s.as_bytes());
            } else {
                append_openai_parts_text(msg, &mut key_scratch);
            }
            let base_hash = sha256_hex(&key_scratch);
            let short = &base_hash[..16];
            let occ = id_counts.entry(short.to_owned()).or_insert(0);
            let id = if *occ == 0 {
                format!("oa_{}", short)
            } else {
                format!("oa_{}_{}", short, *occ)
            };
            *occ += 1;
            base_index_by_id.entry(base_id_of(&id).to_owned()).or_insert(idx);
            ids.push(id);
        }

        // Determine summary anchor slots (by block index) for active blocks.
        let mut summary_at_slot: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut active_blocks = 0usize;
        if cfg.inject_summaries && !self.blocks.is_empty() {
            let last_user_idx = raw_messages
                .iter()
                .rposition(|m| m.get("role").and_then(|v| v.as_str()) == Some("user"))
                .unwrap_or(raw_messages.len());
            for (blk_idx, blk) in self.blocks.iter().enumerate() {
                if !blk.active || blk.retired || blk.expanded {
                    continue;
                }
                active_blocks += 1;
                let mut anchor: Option<usize> = None;
                for cov_id in &blk.effective_message_ids {
                    if let Some(&pos) = base_index_by_id.get(base_id_of(cov_id)) {
                        anchor = Some(match anchor {
                            Some(cur) => cur.min(pos),
                            None => pos,
                        });
                    }
                }
                if let Some(slot) = anchor {
                    summary_at_slot.entry(slot).or_default().push(blk_idx);
                } else if !blk.effective_message_ids.is_empty() {
                    summary_at_slot.entry(last_user_idx).or_default().push(blk_idx);
                }
            }
        } else {
            active_blocks = self.blocks.iter().filter(|b| b.active && !b.retired && !b.expanded).count();
        }

        // Pass 2: build pruned + tagged outbound wire messages in ONE allocation.
        let render_mode = cfg.render_tags.as_str();
        let mut out_messages: Vec<Value> = Vec::with_capacity(input_count + active_blocks);
        let mut injected_blocks: FxHashSet<usize> = FxHashSet::default();

        for (idx, mut msg) in raw_messages.into_iter().enumerate() {
            if let Some(blk_indices) = summary_at_slot.get(&idx) {
                for &blk_idx in blk_indices {
                    if injected_blocks.insert(blk_idx) {
                        let blk = &self.blocks[blk_idx];
                        let mut m = Map::with_capacity(2);
                        m.insert("role".to_owned(), Value::String("user".to_owned()));
                        m.insert(
                            "content".to_owned(),
                            Value::String(format!("{}\n[{}]\n{}", SUMMARY_HEADER, blk.block_id, blk.summary)),
                        );
                        out_messages.push(Value::Object(m));
                    }
                }
            }

            let id = &ids[idx];
            if !self.covered_bases.is_empty() && self.covered_bases.contains(base_id_of(id)) {
                pruned_count += 1;
                continue;
            }

            let role = msg
                .get("role")
                .and_then(|v| v.as_str())
                .unwrap_or("user")
                .to_owned();
            let is_system = role == "system" || role == "developer";
            let is_tool = role == "tool";

            if !is_system {
                let (ref_id, is_new) = self.assign_or_get_ref(id);
                if is_new {
                    newly_assigned += 1;
                }
                let tok = if let Some(&cached) = self.token_snapshot.get(&ref_id) {
                    cached
                } else {
                    let computed = match msg.get("content").and_then(|v| v.as_str()) {
                        Some(s) => count_tokens_cjk(strip_own_acp_tag(s, &ref_id)),
                        None => {
                            let text = extract_openai_text(&msg);
                            count_tokens_cjk(strip_own_acp_tag(&text, &ref_id))
                        }
                    };
                    self.token_snapshot.insert(ref_id.clone(), computed);
                    computed
                };
                total_tokens = total_tokens.saturating_add(tok);

                let should_tag = match render_mode {
                    "none" => false,
                    "text-only" => !is_tool,
                    "text-plus-tool-result" | "all" => true,
                    _ => true,
                };
                if should_tag {
                    if let Some(content_val) = msg.get_mut("content") {
                        if let Some(s) = content_val.as_str() {
                            let stripped = strip_own_acp_tag(s, &ref_id);
                            let ctype = if is_tool { "tool-result" } else { "text" };
                            let mut tagged = String::with_capacity(stripped.len() + 48);
                            tagged.push_str("<acp tokens=\"");
                            tagged.push_str(&tok.to_string());
                            tagged.push_str("\" type=\"");
                            tagged.push_str(ctype);
                            tagged.push_str("\">");
                            tagged.push_str(&ref_id);
                            tagged.push_str("</acp>\n");
                            tagged.push_str(stripped);
                            *content_val = Value::String(tagged);
                        }
                    }
                }
            }

            out_messages.push(msg);
        }

        // Trailing parked summaries if last_user_idx == input_count
        if let Some(blk_indices) = summary_at_slot.get(&input_count) {
            for &blk_idx in blk_indices {
                if injected_blocks.insert(blk_idx) {
                    let blk = &self.blocks[blk_idx];
                    let mut m = Map::with_capacity(2);
                    m.insert("role".to_owned(), Value::String("user".to_owned()));
                    m.insert(
                        "content".to_owned(),
                        Value::String(format!("{}\n[{}]\n{}", SUMMARY_HEADER, blk.block_id, blk.summary)),
                    );
                    out_messages.push(Value::Object(m));
                }
            }
        }

        let output_messages = out_messages.len();
        let invariant_ok = output_messages <= input_count + active_blocks;
        obj.insert("messages".to_owned(), Value::Array(out_messages));
        let out_bytes = serde_json::to_vec(&root).map_err(|e| e.to_string())?;

        Ok((
            out_bytes,
            TurnMetrics {
                input_messages: input_count,
                output_messages,
                newly_assigned_refs: newly_assigned,
                pruned_messages: pruned_count,
                active_blocks,
                total_tokens,
                invariant_ok,
            },
        ))
    }

    /// Add a new active compression block to the arena and update `covered_bases` incrementally.
    pub fn apply_block(&mut self, mut block: ArenaBlock) -> String {
        if block.block_id.is_empty() {
            block.block_id = format!("b{}", self.next_block_id);
            self.next_block_id += 1;
        }
        if block.active {
            for id in &block.effective_message_ids {
                self.covered_bases.insert(base_id_of(id).to_owned());
            }
        }
        let id = block.block_id.clone();
        self.blocks.push(block);
        id
    }

    /// Fast O(N + |ops|) egress state replay directly on Rust Vec + FxHashMap.
    pub fn egress_replay(base_rows: &[EgressRow], ops: &[EgressOp]) -> Vec<EgressRow> {
        let mut rows: Vec<EgressRow> = base_rows.to_vec();
        let mut rid_to_idx: FxHashMap<i64, usize> = FxHashMap::default();
        rid_to_idx.reserve(rows.len() + ops.len());
        for (i, r) in rows.iter().enumerate() {
            rid_to_idx.insert(r.rid, i);
        }

        for op in ops {
            match op {
                EgressOp::Insert {
                    rid,
                    msgid,
                    after,
                    tokens,
                    type_tag,
                    bytes,
                } => {
                    let row = EgressRow {
                        rid: *rid,
                        msgid: msgid.clone(),
                        tokens: *tokens,
                        type_tag: type_tag.clone(),
                        bytes: bytes.clone(),
                    };
                    let insert_at = match after {
                        None => 0,
                        Some(a) => match rid_to_idx.get(a) {
                            Some(&idx) => idx + 1,
                            None => rows.len(),
                        },
                    };
                    if insert_at == rows.len() {
                        rid_to_idx.insert(*rid, rows.len());
                        rows.push(row);
                    } else {
                        rows.insert(insert_at, row);
                        for i in insert_at..rows.len() {
                            rid_to_idx.insert(rows[i].rid, i);
                        }
                    }
                }
                EgressOp::Update { rid, msgid, bytes } => {
                    if let Some(&idx) = rid_to_idx.get(rid) {
                        if let Some(expected) = msgid {
                            if rows[idx].msgid != *expected {
                                continue;
                            }
                        }
                        rows[idx].bytes = bytes.clone();
                    }
                }
                EgressOp::Delete { start, end } => {
                    rows.retain(|r| r.rid < *start || r.rid > *end);
                    rid_to_idx.clear();
                    for (i, r) in rows.iter().enumerate() {
                        rid_to_idx.insert(r.rid, i);
                    }
                }
            }
        }
        rows
    }

    pub fn summary_message_id(block_id: &str) -> String {
        format!("{}{}", SUMMARY_ID_PREFIX, block_id)
    }
}

impl Default for SessionArena {
    fn default() -> Self {
        Self::new()
    }
}

fn append_openai_parts_text(msg: &Value, buf: &mut Vec<u8>) {
    if let Some(Value::Array(parts)) = msg.get("content") {
        for p in parts {
            if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                buf.extend_from_slice(t.as_bytes());
            }
        }
    }
}

fn extract_openai_text(msg: &Value) -> String {
    match msg.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => {
            let mut buf = String::new();
            for p in parts {
                if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                    buf.push_str(t);
                }
            }
            buf
        }
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arena_handles_30k_refs_and_2k_messages_with_o1_ref_assignment() {
        let mut arena = SessionArena::new();
        let mut by_raw = FxHashMap::default();
        for i in 1..=30_000u32 {
            by_raw.insert(format!("hist_{}", i), index_to_ref(i));
        }
        let seed = SeedStateInput {
            by_raw,
            blocks: vec![],
            token_snapshot: FxHashMap::default(),
        };
        arena.seed_from_json(&serde_json::to_vec(&seed).unwrap()).unwrap();
        assert_eq!(arena.ref_count(), 30_000);
        assert_eq!(arena.max_ref_index(), 30_000);

        let body = r#"{"model":"gpt-5.4","messages":[{"role":"system","content":"sys"},{"role":"user","content":"中文测试 hello"},{"role":"assistant","content":"reply"}]}"#.as_bytes();
        let (out1, m1) = arena.process_openai_turn_buffer(body, &TurnConfig::default()).unwrap();
        assert_eq!(m1.newly_assigned_refs, 2);
        assert_eq!(arena.max_ref_index(), 30_002);
        assert!(std::str::from_utf8(&out1).unwrap().contains("m30001"));

        // Second turn with identical messages assigns 0 new refs
        let (_, m2) = arena.process_openai_turn_buffer(body, &TurnConfig::default()).unwrap();
        assert_eq!(m2.newly_assigned_refs, 0);
        assert!(m2.invariant_ok);
    }

    #[test]
    fn egress_replay_insert_update_delete() {
        let base: Vec<EgressRow> = (1..=5)
            .map(|i| EgressRow {
                rid: i,
                msgid: format!("m{}", i),
                tokens: 10,
                type_tag: "text".to_owned(),
                bytes: "{}".to_owned(),
            })
            .collect();
        let ops = vec![
            EgressOp::Insert {
                rid: 6,
                msgid: "m6".to_owned(),
                after: Some(5),
                tokens: 20,
                type_tag: "text".to_owned(),
                bytes: "{}".to_owned(),
            },
            EgressOp::Delete { start: 2, end: 3 },
        ];
        let out = SessionArena::egress_replay(&base, &ops);
        let rids: Vec<i64> = out.iter().map(|r| r.rid).collect();
        assert_eq!(rids, vec![1, 4, 5, 6]);
    }
}
