// Shared by the *-compact policies of python.ts and codex.ts. Their model ids have a window whose compaction threshold
// lies below the first request (models.json) and keepRecentTokens 1 (settings.json), so pi compacts before every request
// after the first and keeps only the last reply and its tool results.
import type { Obs, Step } from "../scripted-model.ts";

/** The start of pi's summary message, the first message of a compacted request (core/messages.ts COMPACTION_SUMMARY_PREFIX). */
const SUMMARY = "The conversation history before this point was compacted into the following summary:";

/**
 * Wraps a step: its request must be compacted, and must end with exactly the user message `restated(o)`, or with no user
 * message when `restated` is not given. A restated request must no longer hold any pause item.
 */
export function compacted(step: Step, restated?: (o: Obs) => string): Step {
	return (o) => {
		if (!o.messages[0]?.text.startsWith(SUMMARY)) throw new Error(`request ${o.step} is not compacted`);
		const want = restated?.(o) ?? null;
		if (o.user !== want) throw new Error(`request ${o.step} restatement: got ${JSON.stringify(o.user)}, expected ${JSON.stringify(want)}`);
		if (want && o.messages.some((m) => m.role === "tool" && m.text.includes("Paused after tool call"))) throw new Error(`request ${o.step} still holds the pause item`);
		return step(o);
	};
}
