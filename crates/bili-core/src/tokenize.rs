//! Exact-parity CJK-aware token estimator matching `kernel/src/tokenize.ts:defaultCountTokens`.
//!
//! Contract (100% parity with `kernel/src/tokenize.ts:defaultCountTokens`):
//! - Every BMP codepoint in the 3 CJK/Kana/Hangul ranges counts as 1 token:
//!   * U+4E00..=U+9FFF (CJK Unified Ideographs)
//!   * U+3040..=U+30FF (Hiragana + Katakana)
//!   * U+AC00..=U+D7AF (Hangul Syllables)
//! - All remaining UTF-16 code units count as `ceil(other_utf16_units / 4)`.

#[inline(always)]
fn is_cjk_bmp(cp: u32) -> bool {
    (0x4E00..=0x9FFF).contains(&cp)
        || (0x3040..=0x30FF).contains(&cp)
        || (0xAC00..=0xD7AF).contains(&cp)
}

/// Fast UTF-8 byte-slice token counter with exact parity against JS UTF-16 `defaultCountTokens`.
pub fn count_tokens_cjk(text: &str) -> u32 {
    let bytes = text.as_bytes();
    let len = bytes.len();
    if len == 0 {
        return 0;
    }

    let mut cjk: usize = 0;
    let mut other_utf16: usize = 0;
    let mut i: usize = 0;

    while i < len {
        let b0 = bytes[i];
        if b0 < 0x80 {
            // Only enter 8-byte SWAR ASCII stride once we actually hit ASCII
            while i + 8 <= len {
                let chunk = u64::from_ne_bytes([
                    bytes[i],
                    bytes[i + 1],
                    bytes[i + 2],
                    bytes[i + 3],
                    bytes[i + 4],
                    bytes[i + 5],
                    bytes[i + 6],
                    bytes[i + 7],
                ]);
                if (chunk & 0x8080_8080_8080_8080) == 0 {
                    other_utf16 += 8;
                    i += 8;
                } else {
                    break;
                }
            }
            while i < len && bytes[i] < 0x80 {
                other_utf16 += 1;
                i += 1;
            }
        } else if b0 < 0xE0 {
            other_utf16 += 1;
            i += 2;
        } else if b0 < 0xF0 {
            // Fast 3-byte UTF-8 CJK/Kana/Hangul range check:
            // U+3040..=U+30FF -> b0 == 0xE3 && (b1 == 0x81 || b1 == 0x82 || b1 == 0x83)
            // U+4E00..=U+9FFF -> b0 in 0xE4..=0xE9 (plus b0==0xE4 && b1>=0xB8)
            // U+AC00..=U+D7AF -> b0 in 0xEA..=0xED
            let cp = (((b0 & 0x0F) as u32) << 12)
                | (((bytes[i + 1] & 0x3F) as u32) << 6)
                | ((bytes[i + 2] & 0x3F) as u32);
            if is_cjk_bmp(cp) {
                cjk += 1;
            } else {
                other_utf16 += 1;
            }
            i += 3;
        } else {
            other_utf16 += 2;
            i += 4;
        }
    }

    (cjk + ((other_utf16 + 3) >> 2)) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_parity_with_kernel_default_count_tokens() {
        assert_eq!(count_tokens_cjk(""), 0);
        assert_eq!(count_tokens_cjk("abcdefgh"), 2);
        assert_eq!(count_tokens_cjk("abcde"), 2);
        assert_eq!(count_tokens_cjk("中文测试"), 4);
        assert_eq!(count_tokens_cjk("中文hello"), 4); // 2 CJK + ceil(5/4)=2
        assert_eq!(count_tokens_cjk("😀😀"), 1); // 4 UTF-16 code units -> ceil(4/4)=1
        // 8 in-range chars (日,本,語,テ,ス,ト,한,글) + 2 punctuation (、,！ -> ceil(2/4)=1) = 9
        assert_eq!(count_tokens_cjk("日本語、テスト！한글"), 9);
    }
}
