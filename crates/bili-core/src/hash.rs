use rayon::prelude::*;
use sha2::{Digest, Sha256};

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

#[inline]
pub fn bytes_to_hex(digest: &[u8; 32]) -> String {
    let mut out = vec![0u8; 64];
    for (i, &b) in digest.iter().enumerate() {
        out[i * 2] = HEX_LOWER[(b >> 4) as usize];
        out[i * 2 + 1] = HEX_LOWER[(b & 0x0F) as usize];
    }
    // SAFETY: HEX_LOWER contains strictly ASCII hex digits.
    unsafe { String::from_utf8_unchecked(out) }
}

pub fn sha256_raw(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    bytes_to_hex(&sha256_raw(bytes))
}

pub fn sha256_batch_hex(items: &[&[u8]]) -> Vec<String> {
    if items.len() < 16 {
        items.iter().map(|b| sha256_hex(b)).collect()
    } else {
        items.par_iter().map(|b| sha256_hex(b)).collect()
    }
}

/// Fast word-chunked longest common prefix byte length across two byte slices.
pub fn byte_lcp_len(a: &[u8], b: &[u8]) -> usize {
    let n = a.len().min(b.len());
    let mut i = 0usize;
    let chunks = n / 8;
    for _ in 0..chunks {
        let wa = u64::from_ne_bytes(a[i..i + 8].try_into().unwrap());
        let wb = u64::from_ne_bytes(b[i..i + 8].try_into().unwrap());
        if wa != wb {
            break;
        }
        i += 8;
    }
    while i < n && a[i] == b[i] {
        i += 1;
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_empty_and_hello() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn lcp_handles_exact_partial_and_empty() {
        assert_eq!(byte_lcp_len(b"", b"abc"), 0);
        assert_eq!(byte_lcp_len(b"abcdefgh1234", b"abcdefgh9999"), 8);
        assert_eq!(byte_lcp_len(b"0123456789abcdef_x", b"0123456789abcdef_y"), 17);
        assert_eq!(byte_lcp_len(b"same", b"same"), 4);
    }
}
