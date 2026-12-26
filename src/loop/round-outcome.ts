// Some compatible providers omit a reason on otherwise complete messages.
export function unsuccessfulFinish(reason: unknown): boolean {
    return reason === "failed" || reason === "incomplete" || reason === "error" ||
        reason === "cancelled" || reason === "canceled" || reason === "length" ||
        reason === "max_tokens" || reason === "MAX_TOKENS" || reason === "model_context_window_exceeded" ||
        reason === "refusal" || reason === "content_filter" || reason === "content-filter";
}

export function unsuccessfulJson(response: Record<string, unknown>): boolean {
    return response.error != null || response.type === "error" ||
        unsuccessfulFinish(response.status) || unsuccessfulFinish(response.stop_reason);
}
