"""PTC-Bench adapter for the RvC harness: one PTC-Bench task served as an MCP server over stdio.

Usage (inside WSL, through run_adapter.sh: ~/rvc/ptc-venv, cwd = the i-ptc repo):
  python ptc_server.py task  --task <split>/<task id>
  python ptc_server.py serve --task <split>/<task id> --episode <episodeId> --out <dir>
split is main, error_recovery or multi_turn (ptc_bench/data/<split>.jsonl).

task:  prints {"turns": [...]}, the user turns run_eval.py:342-347 sends (multi_turn tasks have two).
serve: builds the task's APIs as run_eval does for direct tool calls with every API exposed
       (_make_executor_and_tools(task, "tool_only", expose_all_apis=True), run_eval.py:72) and serves the
       benchmark-level tool set: the union over all tasks of what that exposes, in the OpenAI form agent.py sends
       (_tool_defs_to_openai, agent.py:94). Only SpotifyAPIAlt / YelpAPIAlt have the popularity-index methods; on a
       task without them, run_eval's dispatch returns its own "Unknown method" error dict. Calls go through
       run_eval._dispatch_api_call and come back as the text agent.py:476 gives the model; error-recovery faults
       come from the tasks' own Alt classes.
       rvc__grade {"answers": [...]} writes the trace that evaluate_traces reads to <out>/ptc_trace/<task id>.json
       and grades it with verify(), against data loaded the way ptc_bench/evaluate_traces.py loads it.
       Two verifiers are corrected first (ptc_fixes.py): grocery single_vs_split and venmo debt_settle.
"""
import mcp_stdio  # noqa: I001 - first, so that stdout carries MCP messages only

import argparse
import asyncio
import copy
import json
import sys
from pathlib import Path

sys.path.insert(0, ".")  # cwd = the i-ptc repo
from experiments import run_eval  # noqa: E402
from iptc.agent import _tool_defs_to_openai  # noqa: E402
from ptc_bench.constants.eval_config import POSSIBLE_ANSWER_PATH, PROMPT_PATH  # noqa: E402
from ptc_bench.eval_checker.verifiers import VerificationResult, verify  # noqa: E402
from ptc_bench.utils import load_file  # noqa: E402
import ptc_fixes  # noqa: E402,F401 - corrects two verifiers in memory (see its docstring; user decision 2026-12-10)

SPLITS = ("main", "error_recovery", "multi_turn")


def union_tools():
    """(MCP tools sorted by name, sanitized -> original names) over all tasks of all splits. A task's tools depend
    only on the Alt classes it declares (run_eval.py:89-99), so one task per distinct set of them is enough."""
    representatives = {}
    for split in SPLITS:
        for t in load_file(PROMPT_PATH / f"{split}.jsonl"):
            representatives.setdefault(tuple(c for c in t["involved_classes"] if c.endswith("Alt")), t)
    functions, name_map = {}, {}
    for t in representatives.values():
        _, defs, _, _ = run_eval._make_executor_and_tools(copy.deepcopy(t), "tool_only", expose_all_apis=True)
        openai_tools, names = _tool_defs_to_openai(defs)
        functions.update((o["function"]["name"], o["function"]) for o in openai_tools)
        name_map.update(names)
    tools = [{"name": n, "description": f["description"], "inputSchema": f["parameters"]}
             for n, f in sorted(functions.items())]
    return tools, name_map


def main():
    p = argparse.ArgumentParser()
    p.add_argument("cmd", choices=["task", "serve"])
    p.add_argument("--task", required=True)
    p.add_argument("--episode")
    p.add_argument("--out")
    args = p.parse_args()
    split, _, task_id = args.task.partition("/")
    tasks = {t["id"]: t for t in load_file(PROMPT_PATH / f"{split}.jsonl")} if split in SPLITS else {}
    if task_id not in tasks:
        sys.exit(f"unknown PTC task id: {args.task}")
    task = tasks[task_id]
    if args.cmd == "task":
        mcp_stdio.emit({"turns": [turn[0]["content"] for turn in task["question"]]})
        return

    tools, name_map = union_tools()
    executor, _, _, _ = run_eval._make_executor_and_tools(copy.deepcopy(task), "tool_only", expose_all_apis=True)
    trace_dir = Path(args.out) / "ptc_trace"
    trace_dir.mkdir(parents=True, exist_ok=True)

    def grade(answers):
        trace = {"task_id": task_id, "final_answer": answers[-1] if answers else None,
                 "final_state": run_eval._serialize_api_state(executor)}
        if answers[:-1]:
            trace["turn_answers"] = answers[:-1]  # intermediate answers only, omitted when empty (agent.py:67, 516)
        trace_file = trace_dir / f"{task_id}.json"
        with open(trace_file, "w", encoding="utf-8") as f:
            json.dump(trace, f, indent=2, ensure_ascii=False, default=str)  # as run_eval saves traces (:1085)
        trace = json.loads(trace_file.read_text(encoding="utf-8"))  # grade exactly what evaluate_traces reads
        # evaluate_traces is run with --queries-file <split>.jsonl and, for main / error_recovery, --gt-file
        # possible_answer/<split>.jsonl; multi_turn has none and its default (main's) holds no multi_turn id.
        initial_config = {t["id"]: t for t in load_file(PROMPT_PATH / f"{split}.jsonl")}[task_id]["initial_config"]
        gt_file = POSSIBLE_ANSWER_PATH / f"{split}.jsonl"
        gt_index = {e["id"]: e["ground_truth"] for e in load_file(gt_file)} if gt_file.exists() else {}
        ground_truth = gt_index.get(task_id)
        try:
            vr = verify(task_id=task_id, final_answer=trace.get("final_answer"), final_state=trace.get("final_state"),
                        initial_config=initial_config, ground_truth=ground_truth or {},
                        turn_answers=trace.get("turn_answers"))
        except Exception as exc:  # noqa: BLE001 - evaluate_traces fails the task when a verifier raises
            vr = VerificationResult(passed=False, score=0.0, checks={"verifier_error": False},
                                    errors=[f"verifier raised {type(exc).__name__}: {exc}"])
        return mcp_stdio.grade_result(vr.passed, vr.score, vr.to_dict())

    async def call(name, arguments):
        if name == mcp_stdio.GRADE_TOOL["name"]:
            return grade(arguments.get("answers") or [])
        result = run_eval._dispatch_api_call(executor, name_map[name], arguments)
        text = result if isinstance(result, str) else json.dumps(result, default=str)
        return {"content": [{"type": "text", "text": text}]}

    asyncio.run(mcp_stdio.serve("ptc", tools + [mcp_stdio.GRADE_TOOL], call))


if __name__ == "__main__":
    main()
