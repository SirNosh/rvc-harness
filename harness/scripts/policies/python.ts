// Scripted policies for python-B/C/D/E on tasks/fix-median (stats.js median(): lexicographic sort, wrong for even
// lengths). Every episode fixes it from a cell and ends with submit, so the hidden check passes.
// - B/E: two bash("sleep 1") calls under asyncio.gather run concurrently (under 1.8 s); a failing test run returns its
//   dict instead of raising; a failing read raises RuntimeError with pi's error text; the edit; a passing test run.
//   Every result is checked exactly: E's ends with the trace of the cell's calls, B's has none.
// - C: a pause after every call but the last, taken when the next call arrives (the code between runs first); ipython
//   and submit are blocked while paused; the last call is shown with the cell's end; continue_execution with nothing paused.
// - D: a replan at the first pause. The call it is paused before never runs (the new cell's read of its marker fails),
//   variables bound before the pause, the shown call's result included, are still defined, and submit while paused
//   ends the episode.
// - python-B-sandbox (probe, not in the smoke): open, listdir, subprocess and socket raise PermissionError; the 12
//   imports and a pandas operation work; a library traceback keeps its source lines; a call from a task of a finished
//   cell is refused (finished-cell).
// - python-C-compact, python-D-compact (not in the smoke): C and D with a compaction before every request after the
//   first; a pause is kept while its result is the last one, and is restated once a later reply pushes it out.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { json, lastCallText, SUBMIT_LINE } from "../../src/core/render.ts";
import { fillWithCall, promptSections } from "../../src/core/session.ts";
import type { Obs, Policy, Reply } from "../scripted-model.ts";
import { compacted } from "./compaction.ts";

const TASK = "fix-median";
const S = promptSections("python/system.md");
const T = promptSections("python/tools.md");
/** stats.js as pi's read returns it (the fixture's bytes). */
const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tasks", TASK, "workspace", "stats.js"), "utf8");
const BUG = "\tconst sorted = [...values].sort();\n\treturn sorted[Math.floor(sorted.length / 2)];";
const FIX = "\tconst sorted = [...values].sort((a, b) => a - b);\n\tconst mid = Math.floor(sorted.length / 2);\n\treturn sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;";
// A JSON string of this ASCII text is also a Python string literal.
const EDIT = `await edit(path="stats.js", edits=[{"oldText": ${JSON.stringify(BUG)}, "newText": ${JSON.stringify(FIX)}}])`;
const EDITED = "Successfully replaced 1 block(s) in stats.js.";
const PASSED = "all tests passed\n";
const FAILED = "error: (no output)\n\nCommand exited with code 1"; // `node test.js 2>/dev/null` before the fix
const SANDBOX = (event: string) => `[sandbox] ${event}: use read/bash/edit/write`;

/** The call lines the harness renders (E's trace, C/D pauses). */
const line = {
	sleep: `bash(${json({ command: "sleep 1" })}) -> (no output)`,
	read: `read(${json({ path: "stats.js" })}) -> ${SRC}`,
	failing: `bash(${json({ command: "node test.js 2>/dev/null" })}) -> ${FAILED}`,
	missing: (msg: string) => `read(${json({ path: "missing.js" })}) -> error: ${msg}`,
	marker: (msg: string) => `read(${json({ path: "marker.txt" })}) -> error: ${msg}`,
	edit: `edit(${json({ path: "stats.js", edits: [{ oldText: BUG, newText: FIX }] })}) -> ${EDITED}`,
	passing: `bash(${json({ command: "node test.js" })}) -> ${PASSED}`,
};

function expect(ok: unknown, what: string): asserts ok {
	if (!ok) throw new Error(what);
}
const one = (o: Obs): string => {
	expect(o.results.length === 1, `expected one tool result, got ${o.results.length}`);
	return o.results[0];
};
const same = (got: string, want: string, what: string) => expect(got === want, `${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
const ipython = (code: string): Reply => ({ call: ["ipython", { code }] });
const call = (name: string): Reply => ({ call: [name, {}] });
const pause = (i: number, callLine: string, before = "") => `${before ? `${before}\n\n` : ""}Paused after tool call ${i} of this cell.\n${callLine}`;
/** A cell's end: its output, then its last call. */
const ended = (output: string, i: number, callLine: string) => `${output}\n\n${lastCallText(i, callLine, "cell")}`;

/** The first request: the task, and the addendum (interface with pi's four functions, the condition, the submit line). */
const start = (cond: string) => (o: Obs) => {
	expect(o.user?.includes("median()"), `unexpected instruction: ${o.user}`);
	const [head, tail] = S.interface.replace("{FAILURE}", S.failure).split("{FUNCTIONS}");
	const functions = ["- `await read(path=..., offset=..., limit=...)`: Read the contents of a file.", "- `await bash(command=..., timeout=...)`: Execute a bash command", "- `await edit(path=..., edits=...)`: Edit a single file", "- `await write(path=..., content=...)`: Write content to a file."];
	expect(o.system.includes(`<addendum>\n${head}- \`await read(`), "the addendum does not start with the interface");
	expect(o.system.includes(`${tail}\n\n${S[`protocol-${cond}`]}\n\n${SUBMIT_LINE}\n</addendum>`), "the addendum does not end with the interface, the condition and the submit line");
	for (const f of functions) expect(o.system.includes(f), `missing function: ${f}`);
};

/** B and E: every result is exact; E's ends with the cell's trace, B's has none. */
function concurrent(cond: "B" | "E"): Policy {
	const withTrace = (out: string, lines: string[]) => (cond === "E" ? `${out}\n\n${[`Tool calls (${lines.length}):`, ...lines.map((l, k) => `${k + 1}. ${l}`)].join("\n")}` : out);
	return {
		task: TASK,
		expectedTools: ["ipython", "submit"],
		steps: [
			(o) => {
				start(cond)(o);
				return ipython(`import time
t0 = time.perf_counter()
slept = await asyncio.gather(bash(command="sleep 1"), bash(command="sleep 1"))
elapsed = time.perf_counter() - t0
print("sleeps:", [r["exit_code"] for r in slept], f"in {elapsed:.2f} s")
src = await read(path="stats.js")
print(src)`);
			},
			(o) => {
				const r = one(o);
				const m = /^sleeps: \[0, 0\] in (\d+\.\d\d) s\n/.exec(r);
				expect(m && Number(m[1]) < 1.8, `the two sleeps did not run concurrently: ${r.slice(0, 200)}`);
				o.mem.elapsed = Number(m[1]);
				same(r, withTrace(`${m[0]}${SRC}\n`, [line.sleep, line.sleep, line.read]), "first cell");
				return ipython(`r = await bash(command="node test.js 2>/dev/null")
print("before fix:", r["exit_code"], repr(r["output"]))
try:
    await read(path="missing.js")
except RuntimeError as e:
    print("read raised:", e)
print(${EDIT})
r = await bash(command="node test.js")
print("after fix:", r["exit_code"], r["output"], end="")`);
			},
			(o) => {
				const r = one(o);
				const msg = /\nread raised: (.*)\n/.exec(r)?.[1];
				expect(msg, `read did not raise: ${r.slice(0, 300)}`);
				same(r, withTrace(`before fix: 1 ''\nread raised: ${msg}\n${EDITED}\nafter fix: 0 ${PASSED}`, [line.failing, line.missing(msg), line.edit, line.passing]), "second cell");
				return call("submit");
			},
		],
	};
}

/** C: a pause after every call but the last; ipython and submit are blocked while paused. */
const pausedC: Policy = {
	task: TASK,
	expectedTools: ["ipython", "continue_execution", "submit"],
	steps: [
		(o) => {
			start("C")(o);
			return ipython(`src = await read(path="stats.js")
print("buggy sort:", "sort()" in src)
r = await bash(command="node test.js 2>/dev/null")
print("before fix:", r["exit_code"])
print(${EDIT})
r = await bash(command="node test.js")
print("after fix:", r["exit_code"], r["output"], end="")`);
		},
		(o) => {
			same(one(o), pause(1, line.read, "buggy sort: True\n"), "pause 1");
			return ipython("print('runs only if ipython is not blocked')");
		},
		(o) => {
			same(one(o), T["paused-C"], "ipython while paused");
			return call("submit");
		},
		(o) => {
			same(one(o), T["paused-C"], "submit while paused");
			return call("continue_execution");
		},
		(o) => {
			same(one(o), pause(2, line.failing, "before fix: 1\n"), "pause 2");
			return call("continue_execution");
		},
		(o) => {
			same(one(o), pause(3, line.edit, `${EDITED}\n`), "pause 3");
			return call("continue_execution");
		},
		(o) => {
			same(one(o), ended(`after fix: 0 ${PASSED}`, 4, line.passing), "cell end, with its last call");
			return call("continue_execution");
		},
		(o) => {
			same(one(o), T["not-paused"], "continue with nothing paused");
			return call("submit");
		},
	],
};

/** D: replan at the first pause; the call it is paused before (a write) never runs; submit while paused. */
const replanD: Policy = {
	task: TASK,
	expectedTools: ["ipython", "continue_execution", "submit"],
	steps: [
		(o) => {
			start("D")(o);
			return ipython(`before = "bound before the pause"
src = await read(path="stats.js")
await write(path="marker.txt", content="the stopped cell ran on")
print("never printed")`);
		},
		(o) => {
			same(one(o), pause(1, line.read), "pause 1");
			return ipython(`print(before, "|", "sort()" in src)
try:
    await read(path="marker.txt")
except RuntimeError as e:
    print("marker missing:", e)
print(${EDIT})
r = await bash(command="node test.js")
print("after fix:", r["exit_code"], r["output"], end="")`);
		},
		(o) => {
			const head = `${T["replan-stopped"]}\n`;
			const all = one(o);
			expect(all.startsWith(head), `replan result label: ${all.slice(0, 200)}`);
			const r = all.slice(head.length);
			const at = r.indexOf("KeyboardInterrupt\n\n\n");
			expect(at > 0 && !r.includes("never printed"), `the replan did not stop the cell: ${r.slice(0, 600)}`);
			const stopped = r.slice(0, at + "KeyboardInterrupt\n".length);
			expect(stopped.startsWith(`Traceback (most recent call last):\n\n  File "<cell-2>", line 3, in <module>\n    await write(path="marker.txt", content="the stopped cell ran on")\n`), `stopped cell: ${stopped}`);
			const msg = /^read\(\{"path":"marker\.txt"\}\) -> error: (.*)$/m.exec(r)?.[1];
			expect(msg, `the marker exists: ${r.slice(at)}`);
			o.mem.marker = msg;
			same(r.slice(stopped.length), `\n\n${T["replan-new"]}\n${pause(1, line.marker(msg), `bound before the pause | True\nmarker missing: ${msg}\n`)}`, "replan result after the stopped cell");
			return call("continue_execution");
		},
		(o) => {
			same(one(o), pause(2, line.edit, `${EDITED}\n`), "pause 2");
			return call("continue_execution");
		},
		(o) => {
			same(one(o), ended(`after fix: 0 ${PASSED}`, 3, line.passing), "cell end, with its last call");
			return ipython(`r = await bash(command="node test.js")\nawait read(path="stats.js")\nprint("never printed")`);
		},
		(o) => {
			same(one(o), pause(1, line.passing), "pause before submit");
			return call("submit");
		},
	],
};

/** Probe: the sandbox, the preinstalled packages, a library traceback, and the finished-cell refusal. */
const sandbox: Policy = {
	task: TASK,
	expectedTools: ["ipython", "submit"],
	steps: [
		(o) => {
			start("B")(o);
			const ws = /<cwd>\n(.*)\n<\/cwd>/.exec(o.system)?.[1];
			expect(ws, "no <cwd> in the system prompt");
			return ipython(`import os, socket, subprocess
WS = ${JSON.stringify(ws)}
def probe(name, fn):
    try:
        fn()
        print(name, "allowed")
    except PermissionError as e:
        print(name, "raised", e)
probe("open", lambda: open(os.path.join(WS, "stats.js")).read())
probe("listdir", lambda: os.listdir(WS))
probe("listdir cwd", lambda: os.listdir(os.getcwd()))
probe("subprocess", lambda: subprocess.run(["node", "--version"]))
probe("socket", lambda: socket.socket())`);
		},
		(o) => {
			const want = [
				`open raised ${SANDBOX("open")}`,
				`listdir raised ${SANDBOX("os.listdir")}`,
				`listdir cwd raised ${SANDBOX("os.listdir")}`,
				`subprocess raised ${SANDBOX("subprocess.Popen")}`,
				`socket raised ${SANDBOX("socket.__new__")}`,
			];
			same(one(o), `${want.join("\n")}\n`, "sandbox probe");
			return ipython(`import requests, httpx, yaml, tomli, dotenv, pandas, numpy, scipy, bs4, lxml, pydantic, tyro
frame = pandas.DataFrame({"x": numpy.arange(1, 5)})
print("imports ok; pandas:", int(frame["x"].sum()), float(frame["x"].mean()))
frame["missing"]`);
		},
		(o) => {
			const r = one(o);
			expect(r.startsWith("imports ok; pandas: 10 2.5\n\nTraceback (most recent call last):\n"), `imports cell: ${r.slice(0, 300)}`);
			expect(r.includes(", in __getitem__\n    indexer = self.columns.get_loc(key)\n") && r.endsWith("KeyError: 'missing'\n"), `library frames lost their source lines: ${r.slice(-800)}`);
			return ipython(`async def late():
    await asyncio.sleep(0.5)
    try:
        await read(path="stats.js")
    except RuntimeError as e:
        print("late call raised", e)

bg = asyncio.create_task(late())
print("cell returns")`);
		},
		(o) => {
			same(one(o), "cell returns\n", "background task cell");
			return ipython(`await asyncio.sleep(1.5)\nprint("waited", bg.done())\nprint(${EDIT})`);
		},
		(o) => {
			same(one(o), `waited True\n${EDITED}\n\n[background output (unattributed)]\nlate call raised ${T["finished-cell"]}\n`, "waiting cell");
			return call("submit");
		},
	],
};

/** *-compact: pause 1 of the first cell, as the restatement shows it. */
const restated = (cond: "C" | "D") => () => fillWithCall(T[`restate-${cond}`], { INDEX: 1 }, line.read);

/**
 * python-C-compact: python-C with every request after the first compacted (compaction.ts). Pause 1 is kept by the first
 * compaction; the blocked ipython and submit push it out, so it is restated until continue_execution shows pause 2.
 */
const compactC: Policy = { ...pausedC, steps: pausedC.steps.map((s, k) => (k === 0 ? s : compacted(s, k === 2 || k === 3 ? restated("C") : undefined))) };

/**
 * python-D-compact: python-D with every request after the first compacted. At pause 1 (kept) the model calls `bash`,
 * which exists only inside cells; pi answers "Tool bash not found", pause 1 is pushed out and restated, and the model
 * then replans as in python-D.
 */
const compactD: Policy = {
	...replanD,
	steps: [
		replanD.steps[0],
		compacted((o) => {
			o.mem.replan = replanD.steps[1](o);
			return { call: ["bash", { command: "node test.js" }] };
		}),
		compacted((o) => {
			same(one(o), "Tool bash not found", "bash outside a cell");
			return o.mem.replan;
		}, restated("D")),
		...replanD.steps.slice(2).map((s) => compacted(s)),
	],
};

export const pythonPolicies: Record<string, Policy> = {
	"python-B": concurrent("B"),
	"python-E": concurrent("E"),
	"python-C": pausedC,
	"python-D": replanD,
	"python-B-sandbox": sandbox,
	"python-C-compact": compactC,
	"python-D-compact": compactD,
};
