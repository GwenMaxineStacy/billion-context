//! Deterministic SIMD image rescaler using `fast_image_resize` + `image` + `rayon`.
//! Mirrors the exact gating & keep-smaller rules of `src/image-rescale.ts`:
//!   - Trigger: max(ow, oh) > max_dim || orig_bytes > 100 KiB
//!   - Target dims: scale = min(1, max_dim / max(ow, oh)), tw = max(1, round(ow * scale)), th = max(1, round(oh * scale))
//!   - Same-format encode first; keep only if output < orig_bytes * 0.8
//!   - Opaque PNG photographic fallback to JPEG Q=80 if !same_wins || same_len > 200 KiB
//!     and jpeg_len < orig_bytes * 0.8 && (!same_wins || jpeg_len < same_len * 0.5)
//!   - Transparent PNGs never lose alpha.

use fast_image_resize::{images::Image, FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::bmp::BmpEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilter, PngEncoder};
use image::{ExtendedColorType, ImageEncoder, ImageReader, Limits};
use rayon::prelude::*;
use std::io::Cursor;

const RESCALE_TRIGGER_BYTES: usize = 100 * 1024;
const JPEG_QUALITY: u8 = 80;
const PNG_HEAVY_BYTES: usize = 200 * 1024;
const MAX_DECODE_EDGE: u32 = 16_384;
const MAX_DECODE_RGBA_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct RescaleRequest {
    pub mime: String,
    pub bytes: Vec<u8>,
    pub max_dim: u32,
}

#[derive(Debug, Clone)]
pub struct RescaleOutput {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub orig_width: u32,
    pub orig_height: u32,
    pub orig_bytes: usize,
    pub new_bytes: usize,
    pub mime: String,
}

fn beats_original(candidate: usize, original: usize) -> bool {
    candidate as u128 * 5 < original as u128 * 4
}

fn beats_half(jpeg: usize, png: usize) -> bool {
    jpeg as u128 * 2 < png as u128
}

fn normalize_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("image/png"),
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/bmp" => Some("image/bmp"),
        _ => None,
    }
}

#[inline]
fn has_non_opaque_alpha(rgba: &[u8]) -> bool {
    rgba.chunks_exact(4).any(|px| px[3] < 255)
}

fn encode_png(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut buf = Vec::with_capacity((w as usize * h as usize) / 2);
    // PngFilter::Sub is 3-4x faster than Adaptive (avoids 5-filter trial per scanline)
    // while remaining 100% lossless and deterministic.
    PngEncoder::new_with_quality(&mut buf, CompressionType::Fast, PngFilter::Sub)
        .write_image(rgba, w, h, ExtendedColorType::Rgba8)
        .ok()?;
    Some(buf)
}

fn encode_png_dense(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut buf = Vec::with_capacity((w as usize * h as usize) / 2);
    PngEncoder::new_with_quality(&mut buf, CompressionType::Default, PngFilter::Adaptive)
        .write_image(rgba, w, h, ExtendedColorType::Rgba8)
        .ok()?;
    Some(buf)
}

fn encode_jpeg(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    let mut buf = Vec::with_capacity((w as usize * h as usize) / 4);
    JpegEncoder::new_with_quality(&mut buf, JPEG_QUALITY)
        .write_image(&rgb, w, h, ExtendedColorType::Rgb8)
        .ok()?;
    Some(buf)
}

fn encode_bmp(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    BmpEncoder::new(&mut buf)
        .write_image(rgba, w, h, ExtendedColorType::Rgba8)
        .ok()?;
    Some(buf)
}

pub fn rescale_image(mime: &str, bytes: &[u8], max_dim: u32) -> Option<RescaleOutput> {
    let norm_mime = normalize_mime(mime)?;
    let orig_bytes = bytes.len();
    if orig_bytes == 0 || max_dim == 0 {
        return None;
    }

    // Probe header dimensions and enforce strict decode + RGBA8 expansion
    // limits before decoding, preventing Gray8/1-bit bombs from expanding 4x
    // inside `.to_rgba8()` across Rayon workers.
    let probe_dims = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()?;
    let (pw, ph) = probe_dims;
    if pw == 0 || ph == 0 || pw > MAX_DECODE_EDGE || ph > MAX_DECODE_EDGE {
        return None;
    }
    let rgba_bytes = (pw as u64).checked_mul(ph as u64)?.checked_mul(4)?;
    if rgba_bytes > MAX_DECODE_RGBA_BYTES {
        return None;
    }

    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DECODE_EDGE);
    limits.max_image_height = Some(MAX_DECODE_EDGE);
    limits.max_alloc = Some(MAX_DECODE_RGBA_BYTES);
    reader.limits(limits);

    let decoded = reader.decode().ok()?;
    let rgba_img = decoded.to_rgba8();
    let ow = rgba_img.width();
    let oh = rgba_img.height();
    let max_edge = ow.max(oh);
    if max_edge == 0 {
        return None;
    }

    let scale = (max_dim as f64 / max_edge as f64).min(1.0);
    if scale >= 1.0 && orig_bytes <= RESCALE_TRIGGER_BYTES {
        return None;
    }

    let tw = ((ow as f64 * scale).round() as u32).max(1);
    let th = ((oh as f64 * scale).round() as u32).max(1);

    let rgba: Vec<u8> = if tw != ow || th != oh {
        let src = Image::from_vec_u8(ow, oh, rgba_img.into_raw(), PixelType::U8x4).ok()?;
        let mut dst = Image::new(tw, th, PixelType::U8x4);
        let mut resizer = Resizer::new();
        let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Bilinear));
        resizer.resize(&src, &mut dst, Some(&opts)).ok()?;
        dst.into_vec()
    } else {
        rgba_img.into_raw()
    };

    let mut same_buf = match norm_mime {
        "image/jpeg" => encode_jpeg(&rgba, tw, th)?,
        "image/png" => encode_png(&rgba, tw, th)?,
        "image/bmp" => encode_bmp(&rgba, tw, th)?,
        _ => return None,
    };

    let mut same_wins = beats_original(same_buf.len(), orig_bytes);
    // Fast/Sub PNG is 3-4x quicker for common screenshots, but complex
    // alpha-bearing PNGs (where JPEG fallback is forbidden to preserve alpha)
    // can miss the savings threshold under Fast/Sub when Default/Adaptive easily wins.
    if norm_mime == "image/png" && !same_wins {
        if let Some(dense_buf) = encode_png_dense(&rgba, tw, th) {
            if dense_buf.len() < same_buf.len() {
                same_buf = dense_buf;
                same_wins = beats_original(same_buf.len(), orig_bytes);
            }
        }
    }
    let mut out: Option<Vec<u8>> = if same_wins { Some(same_buf.clone()) } else { None };
    let mut out_mime = norm_mime;

    if norm_mime == "image/png" && !has_non_opaque_alpha(&rgba) {
        let need_jpeg_fallback = !same_wins || same_buf.len() > PNG_HEAVY_BYTES;
        if need_jpeg_fallback {
            if let Some(jpeg_buf) = encode_jpeg(&rgba, tw, th) {
                let beats_orig = beats_original(jpeg_buf.len(), orig_bytes);
                let beats_same = !same_wins || beats_half(jpeg_buf.len(), same_buf.len());
                if beats_orig && beats_same {
                    out = Some(jpeg_buf);
                    out_mime = "image/jpeg";
                }
            }
        }
    }

    let final_data = out?;
    let new_bytes = final_data.len();
    Some(RescaleOutput {
        data: final_data,
        width: tw,
        height: th,
        orig_width: ow,
        orig_height: oh,
        orig_bytes,
        new_bytes,
        mime: out_mime.to_owned(),
    })
}

/// Parallel multi-image SIMD rescaling on the `rayon` thread pool.
pub fn rescale_images_batch(items: &[RescaleRequest]) -> Vec<Option<RescaleOutput>> {
    if items.len() <= 1 {
        items
            .iter()
            .map(|req| rescale_image(&req.mime, &req.bytes, req.max_dim))
            .collect()
    } else {
        items
            .par_iter()
            .map(|req| rescale_image(&req.mime, &req.bytes, req.max_dim))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_original_ratio() {
        assert!(beats_original(81_920, 102_401));
        assert!(!beats_original(81_921, 102_401));
        assert!(beats_original(81_919, 102_400));
        assert!(!beats_original(81_920, 102_400));
        assert!(!beats_original(81_921, 102_400));
        assert!(!beats_original(usize::MAX, usize::MAX));
    }

    #[test]
    fn strict_jpeg_ratio() {
        assert!(beats_half(102_400, 204_801));
        assert!(!beats_half(102_401, 204_801));
        assert!(beats_half(102_399, 204_800));
        assert!(!beats_half(102_400, 204_800));
        assert!(!beats_half(102_401, 204_800));
        assert!(!beats_half(usize::MAX, usize::MAX));
    }

    #[test]
    fn rescale_1080p_opaque_png_shrinks_and_transcodes_to_jpeg() {
        let w = 1920u32;
        let h = 1080u32;
        let mut rgba = vec![255u8; (w * h * 4) as usize];
        let mut x: u32 = 1234567;
        for y in 0..h {
            for col in 0..w {
                x = x.wrapping_mul(1664525).wrapping_add(1013904223);
                let o = ((y * w + col) * 4) as usize;
                rgba[o] = ((col * 255 / w) as u8).wrapping_add((x & 31) as u8);
                rgba[o + 1] = ((y * 255 / h) as u8).wrapping_add(((x >> 8) & 31) as u8);
                rgba[o + 2] = (((col + y) * 127 / (w + h)) as u8).wrapping_add(((x >> 16) & 63) as u8);
                rgba[o + 3] = 255;
            }
        }
        let png = encode_png(&rgba, w, h).unwrap();
        let res = rescale_image("image/png", &png, 1024).expect("should rescale 1080p png");
        assert_eq!(res.width, 1024);
        assert_eq!(res.height, 576);
        assert_eq!(res.mime, "image/jpeg");
        assert!(res.new_bytes < png.len() / 5);
    }

    #[test]
    fn transparent_png_keeps_png_format() {
        let w = 1400u32;
        let h = 1000u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for i in (0..rgba.len()).step_by(4) {
            rgba[i] = 200;
            rgba[i + 1] = 100;
            rgba[i + 2] = 50;
            rgba[i + 3] = 128; // semi-transparent
        }
        let png = encode_png(&rgba, w, h).unwrap();
        if let Some(res) = rescale_image("image/png", &png, 512) {
            assert_eq!(res.mime, "image/png");
            assert_eq!(res.width, 512);
        }
    }
}
