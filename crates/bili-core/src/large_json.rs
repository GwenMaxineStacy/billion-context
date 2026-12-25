//! Zero-V8-string-limit UTF-8 Buffer JSON structural scanner & serializer.
//! Uses zero-copy borrowed `serde::Deserialize` (`Cow<'a, str>`) so 80+ MiB
//! payloads project directly from the input slice without cloning string bodies.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::hash::sha256_hex;
use crate::tokenize::count_tokens_cjk;

/// Fast exact UTF-8 byte count of a string after JSON stringification (including quotes & escapes).
pub fn json_escaped_utf8_len(bytes: &[u8]) -> usize {
    let mut total = bytes.len() + 2;
    for &b in bytes {
        match b {
            b'"' | b'\\' | 0x08 | 0x0C | b'\n' | b'\r' | b'\t' => total += 1,
            0x00..=0x1F => total += 5,
            _ => {}
        }
    }
    total
}

/// Validate a UTF-8 JSON buffer of arbitrary size and compact it directly to a Vec<u8>
/// without creating any V8 string.
pub fn compact_json_buffer(buf: &[u8]) -> Result<Vec<u8>, String> {
    let val: Value = serde_json::from_slice(buf).map_err(|e| e.to_string())?;
    serde_json::to_vec(&val).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedWireMessage {
    pub id: String,
    pub role: String,
    pub content_type: String,
    pub text_bytes: usize,
    pub tokens: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsesWireProjection {
    pub model: Option<String>,
    pub total_items: usize,
    pub total_tokens: u32,
    pub messages: Vec<ProjectedWireMessage>,
}

#[derive(Deserialize)]
struct BorrowedContentPart<'a> {
    #[serde(borrow)]
    text: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BorrowedContent<'a> {
    #[serde(borrow)]
    Text(Cow<'a, str>),
    #[serde(borrow)]
    Parts(Vec<BorrowedContentPart<'a>>),
    Other(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
struct BorrowedResponsesItem<'a> {
    #[serde(rename = "type", borrow)]
    item_type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    role: Option<Cow<'a, str>>,
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    call_id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    content: Option<BorrowedContent<'a>>,
    #[serde(borrow)]
    output: Option<Cow<'a, str>>,
    #[serde(borrow)]
    arguments: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct BorrowedResponsesBody<'a> {
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
    #[serde(borrow)]
    input: Option<Vec<BorrowedResponsesItem<'a>>>,
}

/// Zero-copy borrowed Rust Responses API projection directly from a raw UTF-8 Buffer
/// (even >512 MiB): unescaped JSON strings borrow straight from `buf` with ZERO allocation!
pub fn project_responses_buffer(buf: &[u8]) -> Result<ResponsesWireProjection, String> {
    let root: BorrowedResponsesBody<'_> = serde_json::from_slice(buf).map_err(|e| e.to_string())?;
    let model = root.model.map(|c| c.into_owned());
    let input = match root.input {
        Some(arr) => arr,
        None => {
            return Ok(ResponsesWireProjection {
                model,
                total_items: 0,
                total_tokens: 0,
                messages: Vec::new(),
            });
        }
    };

    let mut messages = Vec::with_capacity(input.len());
    let mut total_tokens: u32 = 0;

    for (idx, item) in input.iter().enumerate() {
        let item_type = item.item_type.as_deref().unwrap_or("message");
        let role = item
            .role
            .as_deref()
            .unwrap_or(match item_type {
                "function_call" | "custom_tool_call" | "reasoning" => "assistant",
                "function_call_output" | "custom_tool_call_output" => "user",
                _ => "user",
            });

        let content_type = match item_type {
            "function_call" | "custom_tool_call" | "computer_call" => "tool-call",
            "function_call_output" | "custom_tool_call_output" | "computer_call_output" => "tool-result",
            "reasoning" => "thinking",
            _ => "text",
        };

        let mut text_bytes = 0usize;
        let mut tokens = 0u32;

        if let Some(ref c) = item.content {
            match c {
                BorrowedContent::Text(s) => {
                    text_bytes = s.len();
                    tokens = count_tokens_cjk(s);
                }
                BorrowedContent::Parts(parts) => {
                    for p in parts {
                        if let Some(ref t) = p.text {
                            text_bytes += t.len();
                            tokens = tokens.saturating_add(count_tokens_cjk(t));
                        }
                    }
                }
                BorrowedContent::Other(_) => {}
            }
        } else if let Some(ref out) = item.output {
            text_bytes = out.len();
            tokens = count_tokens_cjk(out);
        } else if let Some(ref args) = item.arguments {
            text_bytes = args.len();
            tokens = count_tokens_cjk(args);
        }

        let id = if let Some(ref cid) = item.call_id {
            format!("resp_{}_{}", content_type, cid)
        } else if let Some(ref iid) = item.id {
            iid.as_ref().to_owned()
        } else {
            let mut key = Vec::with_capacity(64);
            key.extend_from_slice(role.as_bytes());
            key.push(b':');
            key.extend_from_slice(content_type.as_bytes());
            key.push(b':');
            key.extend_from_slice(&idx.to_le_bytes());
            key.extend_from_slice(&text_bytes.to_le_bytes());
            let hex = sha256_hex(&key);
            format!("r_{}", &hex[..16])
        };

        total_tokens = total_tokens.saturating_add(tokens);
        messages.push(ProjectedWireMessage {
            id,
            role: role.to_owned(),
            content_type: content_type.to_owned(),
            text_bytes,
            tokens,
        });
    }

    Ok(ResponsesWireProjection {
        model,
        total_items: input.len(),
        total_tokens,
        messages,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_escaped_len_counts_escapes_and_control_chars() {
        assert_eq!(json_escaped_utf8_len(b"abc"), 5);
        assert_eq!(json_escaped_utf8_len(b"a\"b\\c\n"), 11); // 6 + 2 + 3 escapes
        assert_eq!(json_escaped_utf8_len(&[0x01]), 8); // 1 + 2 + 5 (\u0001)
    }

    #[test]
    fn project_responses_buffer_extracts_messages_and_tokens() {
        let payload = r#"{"model":"gpt-5.4","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"中文测试 hello"}]}]}"#.as_bytes();
        let proj = project_responses_buffer(payload).unwrap();
        assert_eq!(proj.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(proj.total_items, 1);
        assert_eq!(proj.total_tokens, 6); // 4 CJK + ceil(6/4)=2
    }
}
