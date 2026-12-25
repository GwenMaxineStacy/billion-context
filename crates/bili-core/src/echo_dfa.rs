//! Linear-time O(N) DFA scanners for ACP ref parsing, own-tag stripping, and
//! tag-echo sanitization (immune to regex backtracking).

/// Parse `"m00001"`..`"m9999999"` (case-insensitive, trimmed) in O(len) with zero regex.
pub fn ref_to_index(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().as_bytes();
    if trimmed.len() < 2 || trimmed.len() > 8 {
        return None;
    }
    if trimmed[0] != b'm' && trimmed[0] != b'M' {
        return None;
    }
    let mut n: u32 = 0;
    for &b in &trimmed[1..] {
        if !b.is_ascii_digit() {
            return None;
        }
        n = n * 10 + (b - b'0') as u32;
    }
    if n >= 1 && n <= 9_999_999 {
        Some(n)
    } else {
        None
    }
}

/// Format 1-based ref index into canonical 5-digit padded ref (`m00001`).
pub fn index_to_ref(index: u32) -> String {
    if index < 100_000 {
        format!("m{:05}", index)
    } else {
        format!("m{}", index)
    }
}

/// Strip a leading `<acp ...>OWN_REF</acp>` prefix from `text` iff the inner ref
/// matches `own_ref` (exact parity with `kernel/src/render-refs.ts:stripOwnAcpTag`).
/// Leaves foreign/quoted `<acp>` tags completely untouched.
pub fn strip_own_acp_tag<'a>(text: &'a str, own_ref: &str) -> &'a str {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let rest = &text[i..];
    if !rest.starts_with("<acp") {
        return text;
    }
    let after_open = rest.as_bytes().get(4).copied().unwrap_or(0);
    if after_open != b'>' && !after_open.is_ascii_whitespace() {
        return text;
    }
    let gt = match rest.find('>') {
        Some(pos) => pos,
        None => return text,
    };
    let after_gt = &rest[gt + 1..];
    if !after_gt.starts_with(own_ref) {
        return text;
    }
    let after_ref = &after_gt[own_ref.len()..];
    if !after_ref.starts_with("</acp>") {
        return text;
    }
    let mut tail = &after_ref[6..];
    // Strip optional horizontal spaces + single newline (matching /[ \t]*\n?/)
    while tail.starts_with(' ') || tail.starts_with('\t') {
        tail = &tail[1..];
    }
    if let Some(stripped) = tail.strip_prefix('\n') {
        tail = stripped;
    }
    tail
}

/// Linear-time DFA pass stripping leaked model-echoed `<acp ...>mNNNNN</acp>` tags
/// anywhere in assistant output text (bounded O(1) lookahead per `<acp`, O(N) guaranteed).
pub fn strip_echoed_acp_tags(text: &str) -> String {
    const MAX_OPEN_ATTR_BYTES: usize = 128;
    const MAX_INNER_BYTES: usize = 24;
    if !text.contains("<acp") {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;
    while i < len {
        if bytes[i] == b'<' && i + 4 < len && &bytes[i..i + 4] == b"<acp" {
            let next = bytes[i + 4];
            if next == b'>' || next.is_ascii_whitespace() {
                let open_end = (i + 4 + MAX_OPEN_ATTR_BYTES).min(len);
                let mut gt_pos = None;
                for p in (i + 4)..open_end {
                    let b = bytes[p];
                    if b == b'>' {
                        gt_pos = Some(p);
                        break;
                    }
                    if b == b'<' || b == b'\n' {
                        break;
                    }
                }
                if let Some(gt) = gt_pos {
                    let body_start = gt + 1;
                    let close_limit = (body_start + MAX_INNER_BYTES + 6).min(len);
                    if let Some(close_rel) = bytes[body_start..close_limit]
                        .windows(6)
                        .position(|w| w == b"</acp>")
                    {
                        if let Ok(inner) = std::str::from_utf8(&bytes[body_start..body_start + close_rel]) {
                            if ref_to_index(inner).is_some() || inner.trim() == "BLOCKED" {
                                let mut after = body_start + close_rel + 6;
                                while after < len && (bytes[after] == b' ' || bytes[after] == b'\t') {
                                    after += 1;
                                }
                                if after < len && bytes[after] == b'\n' {
                                    after += 1;
                                }
                                i = after;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ref_parsing_and_formatting() {
        assert_eq!(ref_to_index("m00001"), Some(1));
        assert_eq!(ref_to_index("  M0042  "), Some(42));
        assert_eq!(ref_to_index("m9999999"), Some(9_999_999));
        assert_eq!(ref_to_index("m00000"), None);
        assert_eq!(ref_to_index("m10000000"), None);
        assert_eq!(ref_to_index("BLOCKED"), None);
        assert_eq!(index_to_ref(1), "m00001");
        assert_eq!(index_to_ref(123456), "m123456");
    }

    #[test]
    fn strip_own_tag_preserves_foreign_tags() {
        let own = "<acp tokens=\"12\" type=\"text\">m00001</acp>\nhello world";
        assert_eq!(strip_own_acp_tag(own, "m00001"), "hello world");
        let foreign = "<acp tokens=\"99\" type=\"text\">m00002</acp>\nquoted";
        assert_eq!(strip_own_acp_tag(foreign, "m00001"), foreign);
    }

    #[test]
    fn dfa_strips_echoed_tags_linear_time() {
        let input = "Sure! <acp tokens=\"42\" type=\"text\">m00012</acp>\nHere is the fix and <acp>BLOCKED</acp> done.";
        assert_eq!(strip_echoed_acp_tags(input), "Sure! Here is the fix and done.");
        // Pathological unclosed <acp spam stays linear time and verbatim
        let attack = "<acp ".repeat(10_000);
        assert_eq!(strip_echoed_acp_tags(&attack), attack);
    }
}
