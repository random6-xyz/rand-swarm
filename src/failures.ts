/**
 * Failure classification shared by the run notices and the model router.
 *
 * Authentication and quota problems look the same in a run's ending, but only one of them is
 * fixed by waiting, so the detail text decides. The router uses the same split to decide
 * whether a failed request should be retried on another provider.
 */
export type FailureKind = "authentication" | "usage" | "other";

export function classify(reason: string, detail: string | undefined): FailureKind {
	const text = `${reason} ${detail ?? ""}`.toLowerCase();
	if (/unauthor|authentic|invalid[_ ]?api[_ ]?key|401|403|no_model|model.{0,20}not.{0,20}(found|available)|permission/.test(text)) {
		return "authentication";
	}
	if (/quota|insufficient|rate.?limit|429|too many|balance|credit|payment|billing|capacity/.test(text)) return "usage";
	return "other";
}

/** What the router should do when one attempt fails before producing content. */
export type FailoverKind = "authentication" | "usage" | "transient" | "fatal" | "aborted";

/**
 * Decide whether a request failure is worth trying on another provider. Request-shape errors
 * (context length, bad parameters, validation) will fail identically everywhere, and an abort
 * is a human decision; everything else gets one attempt on the next candidate.
 */
export function failoverKind(detail: string | undefined, aborted: boolean): FailoverKind {
	if (aborted) return "aborted";
	const kind = classify("model_error", detail);
	if (kind === "authentication") return "authentication";
	if (kind === "usage") return "usage";
	const text = (detail ?? "").toLowerCase();
	if (
		/context.{0,40}(length|window|limit)|maximum context|too many tokens|invalid[_ ]?request|bad[_ ]?request|malformed|validation|max_tokens|\b400\b|\b422\b|unprocessable|unsupported/.test(
			text,
		)
	) {
		return "fatal";
	}
	return "transient";
}
