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
}
