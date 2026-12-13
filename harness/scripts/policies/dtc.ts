// Scripted policies on tasks/fix-median (stats.js median(): lexicographic sort, wrong for even lengths).
// dtc-A: read; a two-call reply (second call blocked); a failing test run; edit; a passing test run; an environment
// probe (bash must not see API keys or RVC_*); submit.
// dtc-F: dtc-A's episode under F's addendum (outputs are masked from request 6 on).
// dtc-A-text: a text-only first reply ends the episode as no_tool_call, with no nudge (one request in total).
// dtc-A-compact, dtc-A-overflow (not in the smoke): dtc-A through a threshold compaction, and through overflow recovery.
// dtc-F-mask (not in the smoke): long older outputs become Gemini's placeholder over a plain-text file, a short one stays
// in full, the last five stay in full, a read of a saved path returns the output, placeholders are byte-identical
// across requests; the fix; submit.
// dtc-F-collapse (not in the smoke; collapse threshold 10 KB in src/ext/dtc.ts): Gemini's collapse cuts the oldest kept
// output, never the four newest, a placeholder, or a read within the 64 KB exemption; the fix; submit.
import { MULTI_CALL_TEXT, SUBMIT_LINE } from "../../src/core/render.ts";
import type { Obs, Policy, Reply, Step } from "../scripted-model.ts";

const TASK = "fix-median";
const BUG = "\tconst sorted = [...values].sort();\n\treturn sorted[Math.floor(sorted.length / 2)];";
const FIX = "\tconst sorted = [...values].sort((a, b) => a - b);\n\tconst mid = Math.floor(sorted.length / 2);\n\treturn sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;";
const TOOLS = ["read", "bash", "edit", "write", "submit"];

function expect(ok: unknown, what: string): asserts ok {
	if (!ok) throw new Error(what);
}
const call = (name: string, args: Record<string, unknown> = {}): Reply => ({ call: [name, args] });
const one = (o: Obs): string => {
	expect(o.results.length === 1, `expected one tool result, got ${o.results.length}`);
	return o.results[0];
};
const start = (o: Obs) => {
	expect(o.user?.includes("median()"), `unexpected instruction: ${o.user}`);
	expect(o.system.includes(`<addendum>\n`) && o.system.includes(`${SUBMIT_LINE}\n</addendum>`), "the addendum does not end with the submit line");
};
const edit = (): Reply => call("edit", { path: "stats.js", edits: [{ oldText: BUG, newText: FIX }] });
const testsPass: Step = (o) => {
	expect(one(o) === "Successfully replaced 1 block(s) in stats.js.", `edit failed: ${o.results[0]}`);
	return call("bash", { command: "node test.js" });
};

const dtcA: Policy = {
	task: TASK,
	expectedTools: TOOLS,
	steps: [
		(o) => {
			start(o);
			expect(o.system.includes("<addendum>\nWhen the task is done"), "A's addendum must be only the submit line");
			return call("read", { path: "stats.js" });
		},
		(o) => {
			expect(one(o).includes(BUG), "read did not return stats.js");
			return { calls: [["read", { path: "test.js" }], ["bash", { command: "echo never" }]] };
		},
		(o) => {
			expect(o.results.length === 2 && o.results[1] === MULTI_CALL_TEXT, `second call not blocked: ${JSON.stringify(o.results)}`);
			expect(o.results[0].includes("median([4, 1, 3, 2])"), "read did not return test.js");
			return call("bash", { command: "node test.js" });
		},
		(o) => {
			const r = one(o);
			expect(r.includes("AssertionError") && r.endsWith("Command exited with code 1"), `expected a failing test run: ${r}`);
			return edit();
		},
		testsPass,
		(o) => {
			expect(one(o) === "all tests passed\n", `tests still fail: ${o.results[0]}`);
			return call("bash", { command: 'echo "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY-unset} RVC_EPISODE=${RVC_EPISODE-unset}"; env | cut -d= -f1 | sort | tr "\\n" " "' });
		},
		(o) => {
			const r = one(o);
			expect(r.startsWith("ANTHROPIC_API_KEY=unset RVC_EPISODE=unset\n"), `secrets reach bash: ${r}`);
			expect(!/\b(RVC_\w+|\w*_API_KEY)\b/.test(r.split("\n")[1]), `secret-like variable names reach bash: ${r}`);
			o.mem.envNames = r.split("\n")[1];
			return call("submit");
		},
	],
};

/** dtc-A's episode with step 0 checking F's addendum instead of A's. */
const withAddendum = (addendum: string): Policy => ({
	...dtcA,
	steps: [
		(o) => {
			start(o);
			expect(o.system.includes(addendum), `F addendum missing: ${addendum.slice(0, 80)}`);
			return call("read", { path: "stats.js" });
		},
		...dtcA.steps.slice(1),
	],
});
const F_ADDENDUM = (kb: number) =>
	`Your last 5 tool outputs stay in your context in full. Each earlier output is replaced by a placeholder holding a preview of it and the path of a file with the full output, if the placeholder is shorter than the output:\n\n<tool_output_masked>\n{preview}\n\nOutput too large. Full output available at: {path}\n</tool_output_masked>\n\n\`read\` opens the path. Once the conversation reaches ${kb} KB, only your last 4 tool outputs are sure to stay in full: each output still in full from before your last 4 tool calls is cut to its first 2 KB`;
const dtcF = withAddendum(F_ADDENDUM(256));

/** The tool-result texts of a request, in order. */
const toolTexts = (o: Obs) => o.messages.filter((m) => m.role === "tool").map((m) => m.text);
const seqLines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i} of the generated output`);
/** bash `seq` over [from, to]; records the placeholder its output must get: Gemini's shell preview (10 head lines, the omitted count, 10 tail parts of the "\n"-split output). */
const seqCall = (o: Obs, from: number, to: number, tee = ""): Reply => {
	const lines = seqLines(from, to);
	o.mem.expect.push((path: string) => masked(`${lines.slice(0, 10).join("\n")}\n\n... [${lines.length + 1 - 20} lines omitted] ...\n\n${[...lines.slice(-9), ""].join("\n")}`, path));
	return call("bash", { command: `seq -f "line %g of the generated output" ${from} ${to}${tee}` });
};
/** read of a file holding `content`; records its placeholder: Gemini's general preview (first and last 250 characters). */
const readCall = (o: Obs, path: string, content: string): Reply => {
	o.mem.expect.push((p: string) => masked(`${content.slice(0, 250)}\n... [TRUNCATED] ...\n${content.slice(-250)}`, p));
	return call("read", { path });
};
const masked = (preview: string, path: string) => `<tool_output_masked>\n${preview}\n\nOutput too large. Full output available at: ${path}\n</tool_output_masked>`;
const savedPath = (t: string) => {
	const m = /\nOutput too large\. Full output available at: (.+)\n<\/tool_output_masked>$/.exec(t);
	expect(m && /[\\/]rvc-masked-\w+[\\/](bash|read)_call_\w+\.txt$/.test(m[1]), `no saved path in: ${t.slice(-300)}`);
	return m[1];
};
/** Gemini's collapse of an ASCII output: its first 2,048 bytes and the marker. */
const collapsed = (s: string) => `${s.slice(0, 2048)}\n... [Tool output collapsed from previous turn: ${s.length - 2048} bytes omitted to conserve memory] ...`;

/**
 * Records the newest results and checks every tool result of the request: the last five in full (or collapsed, for
 * the indices in `cut`), every earlier one its placeholder, exact the first time and byte-identical afterwards, or in
 * full if it was recorded as short (null: its placeholder would not be smaller).
 */
const fCheck = (o: Obs, cut: number[] = []) => {
	o.mem.full.push(...o.results);
	const t = toolTexts(o);
	expect(t.length === o.mem.full.length, `request ${o.step + 1}: ${t.length} tool results, expected ${o.mem.full.length}`);
	const elided = Math.max(0, t.length - 5);
	t.forEach((x, i) => {
		const what = `request ${o.step + 1}, output ${i + 1}`;
		if (i >= elided) return expect(x === (cut.includes(i) ? collapsed(o.mem.full[i]) : o.mem.full[i]), `${what} must be ${cut.includes(i) ? "collapsed" : "in full"}: ${x.slice(0, 200)}`);
		if (o.mem.expect[i] === null) return expect(x === o.mem.full[i], `${what}: a short output must stay in full: ${x}`);
		if (o.mem.placeholders[i] === undefined) {
			expect(x === o.mem.expect[i](savedPath(x)), `${what}: wrong placeholder: ${x}`);
			o.mem.placeholders[i] = x;
		} else expect(x === o.mem.placeholders[i], `${what}: placeholder differs from the previous request's`);
	});
	expect(cut.every((i) => i >= elided), "a collapsed output must be one kept by the last-5 rule");
};
const fStart = (o: Obs, kb: number) => {
	start(o);
	expect(o.system.includes(F_ADDENDUM(kb)), "F addendum missing");
	Object.assign(o.mem, { full: [], expect: [], placeholders: [] });
};
const O1 = `${seqLines(1, 30).join("\n")}\n`;

/**
 * Real thresholds (256 KB is never reached). O1 bash | tee lines.txt, O2 read package.json (short), O3 read lines.txt,
 * O4-O6 bash. Request 7 masks O1, and the model reads O1's saved file, which returns O1 exactly; request 8 keeps O2 in
 * full (its placeholder would not be smaller); requests 9-10 mask O3 (general preview) and O4.
 */
const dtcFMask: Policy = {
	task: TASK,
	expectedTools: TOOLS,
	steps: [
		(o) => {
			fStart(o, 256);
			return seqCall(o, 1, 30, " | tee lines.txt");
		},
		(o) => {
			fCheck(o);
			expect(o.mem.full[0] === O1, `unexpected O1: ${o.mem.full[0]}`);
			o.mem.expect.push(null); // package.json is 23 bytes: its placeholder would be larger
			return call("read", { path: "package.json" });
		},
		(o) => {
			fCheck(o);
			return readCall(o, "lines.txt", O1);
		},
		...[31, 61, 91].map(
			(from): Step =>
				(o) => {
					fCheck(o);
					return seqCall(o, from, from + 29);
				},
		),
		(o) => {
			fCheck(o);
			o.mem.expect.push(null); // the read of O1's file is never outside the last five in this episode
			return call("read", { path: savedPath(toolTexts(o)[0]) });
		},
		(o) => {
			fCheck(o);
			expect(toolTexts(o)[1] === o.mem.full[1] && o.mem.full[1].length < 100, "request 8: the short O2 must stay in full outside the last five");
			expect(o.mem.full[6] === O1, `read of the saved file is not O1's full output: ${o.mem.full[6]}`);
			o.mem.expect.push(null);
			return edit();
		},
		(o) => {
			fCheck(o);
			o.mem.expect.push(null);
			return testsPass(o);
		},
		(o) => {
			fCheck(o);
			expect(one(o) === "all tests passed\n", `tests still fail: ${o.results[0]}`);
			return call("submit");
		},
	],
};

/**
 * Collapse threshold 10 KB (test only, src/ext/dtc.ts); outputs of 100 lines, about 3.3 KB each. O1 bash | tee a.txt,
 * O2 bash, O3 read a.txt, O4-O7 bash. Each request from 6 on cuts the oldest output kept in full, except at request 8,
 * where it is the read O3 (exempt within 64 KB); the four newest are never cut and a placeholder never is.
 */
const dtcFCollapse: Policy = {
	task: TASK,
	expectedTools: TOOLS,
	steps: [
		(o) => {
			fStart(o, 10);
			return seqCall(o, 1, 100, " | tee a.txt");
		},
		(o) => {
			fCheck(o);
			return seqCall(o, 101, 200);
		},
		(o) => {
			fCheck(o);
			return readCall(o, "a.txt", o.mem.full[0]);
		},
		(o) => {
			fCheck(o);
			return seqCall(o, 201, 300);
		},
		(o) => {
			fCheck(o);
			return seqCall(o, 301, 400);
		},
		(o) => {
			fCheck(o, [0]);
			return seqCall(o, 401, 500);
		},
		(o) => {
			fCheck(o, [1]);
			return seqCall(o, 501, 600);
		},
		(o) => {
			fCheck(o, []);
			o.mem.expect.push(null);
			return edit();
		},
		(o) => {
			fCheck(o, [3]);
			o.mem.expect.push(null);
			return testsPass(o);
		},
		(o) => {
			fCheck(o, [4]);
			expect(one(o) === "all tests passed\n", `tests still fail: ${o.results[0]}`);
			return call("submit");
		},
	],
};

const dtcAText: Policy = {
	task: TASK,
	expectedTools: TOOLS,
	steps: [
		(o) => {
			start(o);
			return { text: "I will look at stats.js first." };
		},
	],
};

/** dtc-A-compact: dtc-A with thinking on every reply, on a window whose threshold the episode crosses (models.json). */
const dtcACompact: Policy = { ...dtcA, thinking: "Scripted reasoning." };

/** dtc-A-overflow: dtc-A whose second request fails as a context overflow; pi compacts, then retries it once. */
const dtcAOverflow: Policy = {
	...dtcA,
	steps: [dtcA.steps[0], () => ({ error: "This model's maximum context length is 200000 tokens. However, your messages resulted in 200100 tokens." }), ...dtcA.steps.slice(1)],
};

export const dtcPolicies: Record<string, Policy> = {
	"dtc-A": dtcA,
	"dtc-F": dtcF,
	"dtc-A-text": dtcAText,
	"dtc-A-compact": dtcACompact,
	"dtc-A-overflow": dtcAOverflow,
	"dtc-F-mask": dtcFMask,
	"dtc-F-collapse": dtcFCollapse,
};
