use bili_core::hash::{
    byte_lcp_len as core_byte_lcp_len, sha256_batch_hex, sha256_hex as core_sha256_hex,
    sha256_raw as core_sha256_raw,
};
use bili_core::image_rescale::{
    rescale_image as core_rescale_image, rescale_images_batch, RescaleRequest,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi]
pub fn native_abi_version() -> u32 {
    2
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
pub fn byte_lcp_len(a: Buffer, b: Buffer) -> u32 {
    core_byte_lcp_len(a.as_ref(), b.as_ref()) as u32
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
