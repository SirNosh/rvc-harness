// Scripted policies for codex-B/C/D/E on tasks/fix-median (stats.js median(): lexicographic sort, wrong for even
// lengths). Every episode fixes stats.js from inside scripts and ends with submit.
// B/E: S1 (pragma yield_time_ms 300, a 1 s timer, yield_control(), two concurrent `sleep 1`, store, notify) must come
// back as one completed exec; S_FAIL stores, then throws; S2 (a new isolate) loads both values, sees a failing read
// reject with the tool's text and a failing test run resolve, edits, and passes. notify() reaches the model once;
// E's trace is exact after every script, and B has none.
// C: one script, paused after each of its 4 calls (a 2-call Promise.all included); exec and submit are blocked at the
// first pause.
// D: replans at the first pause: the stopped script's store write is gone and its later write never ran (a read of
// that file fails). The new script's last pause is answered with submit, which D allows while paused.
// codex-C-compact, codex-D-compact (not in the smoke): C and D with a compaction before every request after the first;
// a pause is kept while its result is the last one, and is restated once a later reply pushes it out.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callLine, lastCallText, pauseText, SUBMIT_LINE, traceText } from "../../src/core/render.ts";
import { fill, fillWithCall, promptSections } from "../../src/core/session.ts";
import type { Obs, Policy, Reply, Step } from "../scripted-model.ts";
import { compacted } from "./compaction.ts";

const TASK = "fix-median";
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tasks", TASK, "workspace");
const STATS_JS = readFileSync(join(FIXTURE, "stats.js"), "utf8");
const TEST_JS = readFileSync(join(FIXTURE, "test.js"), "utf8");
const BUG = "\tconst sorted = [...values].sort();\n\treturn sorted[Math.floor(sorted.length / 2)];";
const FIX = "\tconst sorted = [...values].sort((a, b) => a - b);\n\tconst mid = Math.floor(sorted.length / 2);\n\treturn sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;";
const EDIT_ARGS = { path: "stats.js", edits: [{ oldText: BUG, newText: FIX }] };
const EDIT_CALL = `tools.edit(${JSON.stringify(EDIT_ARGS)})`;
const EDITED = "Successfully replaced 1 block(s) in stats.js.";
const PASSED = "all tests passed\n";
const T_CAP = 80_000; // run-episode's tCap
const SYS = promptSections("codex/system.md");

function expect(ok: unknown, what: string): asserts ok {
	if (!ok) throw new Error(what);
}
const exec = (code: string): Reply => ({ call: ["exec", { code }] });
const wait = (cellId: string): Reply => ({ call: ["wait", { cell_id: cellId }] });
const submit: Reply = { call: ["submit", {}] };
const one = (o: Obs): string => {
	expect(o.results.length === 1, `expected one tool result, got ${o.results.length}`);
	return o.results[0];
};
/** The native header `{status}\nWall time {s:.1} seconds\nOutput:\n`; pi joins the content items with "\n", so a body
 *  with items starts with "\n". */
function parse(r: string): { status: "running" | "completed" | "failed" | "terminated"; cell?: string; wall: number; body: string } {
	const m = /^(?:Script running with cell ID (\S+)|Script (completed|failed|terminated))\nWall time (\d+\.\d) seconds\nOutput:\n/.exec(r);
	expect(m, `no Code Mode header in: ${r.slice(0, 300)}`);
	return { status: m[1] ? "running" : (m[2] as "completed" | "failed" | "terminated"), cell: m[1], wall: Number(m[3]), body: r.slice(m[0].length) };
}
const start = (o: Obs, cond: string) => {
	expect(o.user?.includes("median()"), `unexpected instruction: ${o.user}`);
	const addendum = `<addendum>\n${fill(SYS.interface, { FAILURE: SYS.failure })}\n\n${SYS[`protocol-${cond}`]}\n\n${SUBMIT_LINE}\n</addendum>`;
	expect(o.system.includes(addendum), `the addendum is not interface + protocol-${cond} + submit line`);
	const wait = cond === "C" || cond === "D" ? "- wait: Waits on a paused `exec` cell and returns new output or completion.\n" : "";
	expect(o.system.includes(`<tools>\n- exec: Run JavaScript code to orchestrate/compose tool calls\n${wait}- submit: `), "<tools> must list exactly exec, wait (C/D) and submit");
};
/** The paused call shown last in a pause result. */
const pausedCall = (body: string, i: number): string => {
	const at = body.lastIndexOf(`Paused after tool call ${i} of this script.\n`);
	expect(at >= 0 && body.indexOf("Paused after tool call") === at, `expected exactly pause ${i}: ${body.slice(0, 400)}`);
	return body.slice(at + `Paused after tool call ${i} of this script.\n`.length);
};

// ---- B and E ----

const S1 = `// @exec: {"yield_time_ms": 300}
globalThis.marker = "script 1";
text("start");
await new Promise((resolve) => setTimeout(resolve, 1000));
yield_control();
const t0 = Date.now();
const [a, b] = await Promise.all([tools.bash({ command: "sleep 1" }), tools.bash({ command: "sleep 1" })]);
text(\`parallel ms=\${Date.now() - t0} exit=\${a.exit_code},\${b.exit_code}\`);
store("source", await tools.read({ path: "stats.js" }));
notify("source stored");
text("stored");`;

const S_FAIL = `store("from_failed", "kept");
throw new Error("boom");`;

const S2 = `text(\`marker: \${typeof globalThis.marker}\`);
text(\`source has the bug: \${load("source").includes("const sorted = [...values].sort();")}\`);
text(\`from_failed: \${load("from_failed")}\`);
let missing;
try {
  await tools.read({ path: "missing.txt" });
} catch (e) {
  missing = e;
}
const before = await tools.bash({ command: "node test.js" });
text(JSON.stringify({ missing, before }));
text(await ${EDIT_CALL});
text(JSON.stringify(await tools.bash({ command: "node test.js" })));`;

/** B: no trace anywhere. E: the body ends with exactly the trace of `lines`. */
function checkTrace(cond: "B" | "E", body: string, lines: string[]) {
	const at = body.indexOf("\nTool calls (");
	if (cond === "B") return expect(at === -1, `B must not show a trace: ${body}`);
	expect(at >= 0 && body.slice(at + 1) === traceText(lines), `E trace is not exact:\n${body.slice(at + 1)}\n--- expected ---\n${traceText(lines)}`);
}

function directPolicy(cond: "B" | "E"): Policy {
	return {
		task: TASK,
		expectedTools: ["exec", "submit"],
		steps: [
			(o) => {
				start(o, cond);
				return exec(S1);
			},
			(o) => {
				const r = one(o);
				o.mem.all = r;
				const p = parse(r);
				// One completed exec: the 300 ms pragma yield never fired, and the yield_control() yield was absorbed.
				expect(p.status === "completed", `S1 did not come back completed in one exec: ${r.slice(0, 300)}`);
				expect(p.wall >= 2, `S1 wall time ${p.wall} s: the 1 s timer and the 1 s sleeps did not both run inside one exec`);
				const m = /^\nstart\nparallel ms=(\d+) exit=0,0\nstored(\n|$)/.exec(p.body);
				expect(m, `S1 output: ${p.body.slice(0, 300)}`);
				expect(Number(m[1]) < 1800, `two concurrent sleep 1 took ${m[1]} ms`);
				const sleep = callLine("bash", { command: "sleep 1" }, "(no output)", false, T_CAP);
				checkTrace(cond, p.body, [sleep, sleep, callLine("read", { path: "stats.js" }, STATS_JS, false, T_CAP)]);
				return exec(S_FAIL);
			},
			(o) => {
				const r = one(o);
				o.mem.all += r;
				const p = parse(r);
				expect(p.status === "failed" && p.body.includes("\nScript error:\nError: boom\n    at exec_main.mjs:2:7"), `S_FAIL: ${r}`);
				checkTrace(cond, p.body, []);
				return exec(S2);
			},
			(o) => {
				const r = one(o);
				o.mem.all += r;
				const p = parse(r);
				expect(p.status === "completed", `S2: ${r.slice(0, 400)}`);
				const lines = p.body.slice(1).split("\n");
				expect(lines[0] === "marker: undefined", `S2 did not run in a fresh isolate: ${lines[0]}`);
				expect(lines[1] === "source has the bug: true", `store/load of a completed script: ${lines[1]}`);
				expect(lines[2] === "from_failed: kept", `store/load of a failed script: ${lines[2]}`);
				const { missing, before } = JSON.parse(lines[3]);
				expect(typeof missing === "string" && missing.startsWith("ENOENT: no such file or directory") && missing.includes("missing.txt"), `a failing read must reject with its text: ${JSON.stringify(missing)}`);
				expect(before.exit_code === 1 && before.output.includes("AssertionError"), `a failing test run must resolve with exit_code 1: ${lines[3]}`);
				expect(lines[4] === EDITED, `edit: ${lines[4]}`);
				const after = JSON.parse(lines[5]);
				expect(after.exit_code === 0 && after.output === PASSED, `tests still fail: ${lines[5]}`);
				checkTrace(cond, p.body, [
					callLine("read", { path: "missing.txt" }, missing, true, T_CAP),
					callLine("bash", { command: "node test.js" }, `${before.output}\n\nCommand exited with code 1`, true, T_CAP),
					callLine("edit", EDIT_ARGS, EDITED, false, T_CAP),
					callLine("bash", { command: "node test.js" }, PASSED, false, T_CAP),
				]);
				expect(o.mem.all.split("source stored").length === 2, "notify() text must reach the model exactly once");
				return submit;
			},
		],
	};
}

// ---- C ----

const C1 = `const [source, test] = await Promise.all([tools.read({ path: "stats.js" }), tools.read({ path: "test.js" })]);
text(\`read \${source.length} and \${test.length} characters\`);
text(await ${EDIT_CALL});
const after = await tools.bash({ command: "node test.js" });
text(\`tests exit_code=\${after.exit_code}\`);`;

/** Each pause of C1: the script output since the previous result, and the paused call. Pause 1 comes as soon as read 1
 *  has run (read 2 already waits); each later one when the next call arrives, after the code between has run. */
const C1_PAUSES: [string, string][] = [
	["", callLine("read", { path: "stats.js" }, STATS_JS, false, T_CAP)],
	[`\nread ${STATS_JS.length} and ${TEST_JS.length} characters`, callLine("read", { path: "test.js" }, TEST_JS, false, T_CAP)],
	[`\n${EDITED}`, callLine("edit", EDIT_ARGS, EDITED, false, T_CAP)],
];

const pauseIs = (o: Obs, i: number, output: string, line: string): string => {
	const p = parse(one(o));
	expect(p.status === "running" && p.body === `${output}\n${pauseText(i, line, "script")}`, `pause ${i}:\n${p.body}\n--- expected ---\n${output}\n${pauseText(i, line, "script")}`);
	return p.cell!;
};

const policyC: Policy = {
	task: TASK,
	expectedTools: ["exec", "wait", "submit"],
	steps: [
		(o) => {
			start(o, "C");
			return exec(C1);
		},
		(o) => {
			o.mem.cell = pauseIs(o, 1, ...C1_PAUSES[0]);
			return exec("text('must not run while a script is paused');");
		},
		(o) => {
			expect(one(o) === fill(SYS["blocked-C"], { CELL_ID: o.mem.cell }), `exec while paused was not blocked: ${o.results[0]}`);
			return submit;
		},
		(o) => {
			expect(one(o) === fill(SYS["blocked-C"], { CELL_ID: o.mem.cell }), `submit while paused was not blocked: ${o.results[0]}`);
			return wait(o.mem.cell);
		},
		...[2, 3].map(
			(i): Step =>
				(o) => {
					expect(pauseIs(o, i, ...C1_PAUSES[i - 1]) === o.mem.cell, `pause ${i} is from another cell`);
					return wait(o.mem.cell);
				},
		),
		(o) => {
			const p = parse(one(o));
			const last = lastCallText(4, callLine("bash", { command: "node test.js" }, PASSED, false, T_CAP), "script");
			expect(p.status === "completed" && p.body === `\ntests exit_code=0\n${last}`, `C1 end: ${one(o)}`);
			return submit;
		},
	],
};

// ---- D ----

const D1 = `store("stopped_key", "written by the stopped script");
text("first script started");
await tools.bash({ command: "node test.js" });
text("first script continued");
await tools.write({ path: "marker.txt", content: "the stopped script ran on" });
text("never shown");`;

const D2 = `text(\`stopped_key: \${load("stopped_key")}\`);
let marker;
try {
  marker = \`read succeeded: \${await tools.read({ path: "marker.txt" })}\`;
} catch (e) {
  marker = \`read failed: \${e}\`;
}
text(marker);
text(await ${EDIT_CALL});
const after = await tools.bash({ command: "node test.js" });
text(\`tests exit_code=\${after.exit_code}\`);`;

const policyD: Policy = {
	task: TASK,
	expectedTools: ["exec", "wait", "submit"],
	steps: [
		(o) => {
			start(o, "D");
			return exec(D1);
		},
		(o) => {
			const p = parse(one(o));
			// The code between call 1 and call 2 has run before the pause.
			expect(p.status === "running" && p.body.startsWith("\nfirst script started\nfirst script continued\n"), `D1 pause: ${p.body.slice(0, 300)}`);
			const line = pausedCall(p.body, 1);
			expect(line.startsWith('bash({"command":"node test.js"}) -> error: ') && line.endsWith("\n\nCommand exited with code 1"), `D1 pause 1: ${line}`);
			o.mem.stopped = p.cell;
			return exec(D2); // replan
		},
		(o) => {
			const r = one(o);
			// The stopped script's native result (no output since the pause), a blank line, then the new script's pause.
			const m = /^Script terminated\nWall time \d+\.\d seconds\nOutput:\n\n(Script running with cell ID [\s\S]*)$/.exec(r);
			expect(m, `replan result: ${r.slice(0, 400)}`);
			expect(!r.includes("never shown"), "the stopped script ran on");
			const p = parse(m[1]);
			expect(p.status === "running" && p.cell !== o.mem.stopped, `the new script: ${m[1].slice(0, 300)}`);
			expect(p.body.startsWith("\nstopped_key: undefined\n"), `the stopped script's store write survived: ${p.body.slice(0, 200)}`);
			const line = pausedCall(p.body, 1);
			expect(line.startsWith('read({"path":"marker.txt"}) -> error: ENOENT: no such file or directory'), `the stopped script's write happened: ${line}`);
			o.mem.cell = p.cell;
			return wait(o.mem.cell);
		},
		(o) => {
			expect(pauseIs(o, 2, `\n${EDITED}`, callLine("edit", EDIT_ARGS, EDITED, false, T_CAP)) === o.mem.cell, "pause 2 is from another cell");
			return submit; // allowed while paused in D; the cell is terminated at shutdown
		},
	],
};

// ---- C and D with compaction (compaction.ts) ----

/**
 * codex-C-compact: codex-C with every request after the first compacted. Pause 1 is kept by the first compaction; the
 * blocked exec and submit push it out, so it is restated until `wait` shows pause 2.
 */
const compactC: Policy = {
	...policyC,
	steps: policyC.steps.map((s, k) =>
		k === 0 ? s : compacted(s, k === 2 || k === 3 ? (o) => fillWithCall(SYS["restate-C"], { CELL_ID: o.mem.cell, INDEX: 1 }, C1_PAUSES[0][1]) : undefined),
	),
};

/**
 * codex-D-compact: codex-D with every request after the first compacted. At pause 1 (kept) the model calls `bash`, which
 * exists only inside scripts; pi answers "Tool bash not found", pause 1 is pushed out and restated, and the model then
 * replans as in codex-D.
 */
const compactD: Policy = {
	...policyD,
	steps: [
		policyD.steps[0],
		compacted((o) => {
			policyD.steps[1](o);
			o.mem.line = pausedCall(parse(one(o)).body, 1);
			return { call: ["bash", { command: "node test.js" }] };
		}),
		compacted(
			(o) => {
				expect(one(o) === "Tool bash not found", `bash outside a script: ${o.results[0]}`);
				return exec(D2);
			},
			(o) => fillWithCall(SYS["restate-D"], { CELL_ID: o.mem.stopped, INDEX: 1 }, o.mem.line),
		),
		...policyD.steps.slice(2).map((s) => compacted(s)),
	],
};

export const codexPolicies: Record<string, Policy> = {
	"codex-B": directPolicy("B"),
	"codex-C": policyC,
	"codex-D": policyD,
	"codex-E": directPolicy("E"),
	"codex-C-compact": compactC,
	"codex-D-compact": compactD,
};
