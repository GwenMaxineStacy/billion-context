use bili_core::arena::{ArenaBlock, EgressOp, EgressRow, SessionArena, TurnConfig};
use bili_core::echo_dfa::{ref_to_index as core_ref_to_index, strip_echoed_acp_tags, strip_own_acp_tag};
use bili_core::hash::{sha256_batch_hex, sha256_hex as core_sha256_hex, sha256_raw as core_sha256_raw};
use bili_core::image_rescale::{rescale_image as core_rescale_image, rescale_images_batch, RescaleRequest};
use bili_core::large_json::{
    compact_json_buffer as core_compact_json_buffer, json_escaped_utf8_len as core_json_escaped_utf8_len,
    project_responses_buffer as core_project_responses_buffer,
};
use bili_core::tokenize::count_tokens_cjk as core_count_tokens_cjk;
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi]
pub fn native_abi_version() -> u32 {
    1
}

#[napi]
pub fn count_tokens_cjk(text: String) -> u32 {
    core_count_tokens_cjk(&text)
}

#[napi]
pub fn count_tokens_cjk_buffer(buf: Buffer) -> Result<u32> {
    let s = std::str::from_utf8(buf.as_ref())
        .map_err(|e| Error::from_reason(format!("invalid utf8: {}", e)))?;
    Ok(core_count_tokens_cjk(s))
}

#[napi]
pub fn sha256_hex(buf: Buffer) -> String {
    core_sha256_hex(buf.as_ref())
}

#[napi]
pub fn sha256_raw(buf: Buffer) -> Buffer {
    Buffer::from(core_sha256_raw(buf.as_ref()).to_vec())
}

#[napi]
pub fn sha256_batch_hex_native(items: Vec<Buffer>) -> Vec<String> {
    let slices: Vec<&[u8]> = items.iter().map(|b| b.as_ref()).collect();
    sha256_batch_hex(&slices)
}

#[napi]
pub fn ref_to_index(raw: String) -> Option<u32> {
    core_ref_to_index(&raw)
}

#[napi]
pub fn strip_own_acp_tag_native(text: String, own_ref: String) -> String {
    strip_own_acp_tag(&text, &own_ref).to_owned()
}

#[napi]
pub fn strip_echoed_acp_tags_native(text: String) -> String {
    strip_echoed_acp_tags(&text)
}

#[napi]
pub fn json_escaped_utf8_len(buf: Buffer) -> u32 {
    core_json_escaped_utf8_len(buf.as_ref()) as u32
}

#[napi]
pub fn compact_json_buffer(buf: Buffer) -> Result<Buffer> {
    core_compact_json_buffer(buf.as_ref())
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

#[napi]
pub fn project_responses_buffer(buf: Buffer) -> Result<Buffer> {
    let proj = core_project_responses_buffer(buf.as_ref()).map_err(Error::from_reason)?;
    let bytes = serde_json::to_vec(&proj).map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(Buffer::from(bytes))
}

#[napi(object)]
pub struct NativeRescaleRequest {
    pub mime: String,
    pub data: Buffer,
    pub max_dim: u32,
}

#[napi(object)]
pub struct NativeRescaleOutput {
    pub data: Buffer,
    pub width: u32,
    pub height: u32,
    pub orig_width: u32,
    pub orig_height: u32,
    pub orig_bytes: u32,
    pub new_bytes: u32,
    pub mime: String,
}

#[napi]
pub fn rescale_image(mime: String, data: Buffer, max_dim: u32) -> Option<NativeRescaleOutput> {
    core_rescale_image(&mime, data.as_ref(), max_dim).map(|r| NativeRescaleOutput {
        data: Buffer::from(r.data),
        width: r.width,
        height: r.height,
        orig_width: r.orig_width,
        orig_height: r.orig_height,
        orig_bytes: r.orig_bytes as u32,
        new_bytes: r.new_bytes as u32,
        mime: r.mime,
    })
}

pub struct RescaleBatchTask {
    items: Vec<RescaleRequest>,
}

#[napi]
impl Task for RescaleBatchTask {
    type Output = Vec<Option<bili_core::image_rescale::RescaleOutput>>;
    type JsValue = Vec<Option<NativeRescaleOutput>>;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(rescale_images_batch(&self.items))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output
            .into_iter()
            .map(|opt| {
                opt.map(|r| NativeRescaleOutput {
                    data: Buffer::from(r.data),
                    width: r.width,
                    height: r.height,
                    orig_width: r.orig_width,
                    orig_height: r.orig_height,
                    orig_bytes: r.orig_bytes as u32,
                    new_bytes: r.new_bytes as u32,
                    mime: r.mime,
                })
            })
            .collect())
    }
}

#[napi]
pub fn rescale_images_batch_async(items: Vec<NativeRescaleRequest>) -> AsyncTask<RescaleBatchTask> {
    let reqs = items
        .into_iter()
        .map(|it| RescaleRequest {
            mime: it.mime,
            bytes: it.data.to_vec(),
            max_dim: it.max_dim,
        })
        .collect();
    AsyncTask::new(RescaleBatchTask { items: reqs })
}

#[napi]
pub fn egress_replay_json(base_json: Buffer, ops_json: Buffer) -> Result<Buffer> {
    let base: Vec<EgressRow> =
        serde_json::from_slice(base_json.as_ref()).map_err(|e| Error::from_reason(e.to_string()))?;
    let ops: Vec<EgressOp> =
        serde_json::from_slice(ops_json.as_ref()).map_err(|e| Error::from_reason(e.to_string()))?;
    let out = SessionArena::egress_replay(&base, &ops);
    serde_json::to_vec(&out)
        .map(Buffer::from)
        .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi(object)]
pub struct NativeTurnOutput {
    pub body: Buffer,
    pub input_messages: u32,
    pub output_messages: u32,
    pub newly_assigned_refs: u32,
    pub pruned_messages: u32,
    pub active_blocks: u32,
    pub total_tokens: u32,
    pub invariant_ok: bool,
}

#[napi]
pub struct NativeSessionArena {
    inner: SessionArena,
}

#[napi]
impl NativeSessionArena {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: SessionArena::new(),
        }
    }

    #[napi]
    pub fn seed_from_json(&mut self, json_buf: Buffer) -> Result<()> {
        self.inner
            .seed_from_json(json_buf.as_ref())
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn process_openai_turn_buffer(
        &mut self,
        body_buf: Buffer,
        cfg_json: Option<String>,
    ) -> Result<NativeTurnOutput> {
        let cfg: TurnConfig = match cfg_json {
            Some(s) if !s.trim().is_empty() => {
                serde_json::from_str(&s).map_err(|e| Error::from_reason(e.to_string()))?
            }
            _ => TurnConfig::default(),
        };
        let (body, m) = self
            .inner
            .process_openai_turn_buffer(body_buf.as_ref(), &cfg)
            .map_err(Error::from_reason)?;
        Ok(NativeTurnOutput {
            body: Buffer::from(body),
            input_messages: m.input_messages as u32,
            output_messages: m.output_messages as u32,
            newly_assigned_refs: m.newly_assigned_refs as u32,
            pruned_messages: m.pruned_messages as u32,
            active_blocks: m.active_blocks as u32,
            total_tokens: m.total_tokens,
            invariant_ok: m.invariant_ok,
        })
    }

    #[napi]
    pub fn apply_block_json(&mut self, block_json: Buffer) -> Result<String> {
        let blk: ArenaBlock = serde_json::from_slice(block_json.as_ref())
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(self.inner.apply_block(blk))
    }

    #[napi]
    pub fn ref_count(&self) -> u32 {
        self.inner.ref_count() as u32
    }

    #[napi]
    pub fn block_count(&self) -> u32 {
        self.inner.block_count() as u32
    }

    #[napi]
    pub fn max_ref_index(&self) -> u32 {
        self.inner.max_ref_index()
    }
}
