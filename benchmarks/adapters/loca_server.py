"""LOCA-bench adapter for the RvC harness: one LOCA task instance served as an MCP server over stdio.

Usage (inside WSL, through run_adapter.sh: LOCA venv and PATH of loca_env.sh, cwd ~/rvc/loca-bench):
  python loca_server.py task  --task <EnvName>-s<seed>
  python loca_server.py build --task <EnvName>-s<seed>
  python loca_server.py serve --task <EnvName>-s<seed> --episode <episodeId> --out <dir>
Task ids name the entries of configs/loca_128k_seeds_72_172.json (name, env_params.seed).

task:  prints {"turns": [<the env's TASK_INSTRUCTION>]}, the first user message of run_react.py:1270 (what the
       env's reset returns; none of the entries enables memory_tool, and context notices are a runner option).
       Nothing is generated.
build: generates the instance once, in its task dir /tmp/rvc-episodes/<task id>, with the entry's env class, as
       run_react.py:1171-1192 does, and keeps it in ~/rvc/loca-builds/<task id>: every episode of the task gets this
       same instance. Generation's effects on the process (sys.path entries, environment variables, cwd; e.g.
       CanvasArrangeExam's preprocessing puts its env dir on sys.path, which its grader's `import helper` needs) are
       kept in <task id>.effects.json. Then the untouched instance is graded here and, restored, in a fresh process
       (check); the two results must be identical. Prints the untouched instance's reward.
check: restores the build and prints the untouched instance's [observation, reward].
serve: restores the build into /tmp/rvc-episodes/<task id>, the path it was generated at, so the copy is identical;
       one episode per task at a time (a lock on /tmp/rvc-episodes/<task id>.lock). The env is constructed without
       reset(), which generates (the envs' graders read only the task dir and constructor state), and generation's
       recorded effects are applied. --episode is unused.
       Starts the benchmark-level servers of configs/loca_union_servers.json, taking the entry's own params for
       each server it lists (setup_mcp_servers, run_react.py:178); serves their tools as LOCA's runner shows them to
       the model (MCPTool.get_tool_function, mcp_tool.py:1114) plus each declared outputSchema, and forwards calls,
       one at a time as LOCA does (mcp_tool.py:603), returning the servers' CallToolResults unchanged.
       rvc__grade runs the env's own check, env.step (tool_env_wrapper.py:455). At stdin EOF it stops the servers,
       copies logs/env.log to --out, deletes the task directory and exits 0.
"""
import mcp_stdio  # noqa: I001 - first, so that stdout carries MCP messages only

import argparse
import asyncio
import copy
import fcntl
import importlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, ".")  # cwd ~/rvc/loca-bench, as in explore/loca_probe_servers.py (envs import mcp_convert from it)

CONFIGS = Path(__file__).resolve().parent.parent / "configs"
BUILDS = Path.home() / "rvc" / "loca-builds"
# The npx servers are unpinned in LOCA (gem/tools/mcp_server/config/{filesystem,memory}.yaml); these are the versions
# cached in ~/.npm/_npx when the reference requests were captured.
NPX_PINS = {"@modelcontextprotocol/server-filesystem": "1.0.0", "@modelcontextprotocol/server-memory": "1.0.0"}
FAILED_LOG_LINE = re.compile(r"^\S+ \S+ - (ERROR|WARNING) - .*$", re.M)  # the envs' LOG_FORMAT


def main():
    p = argparse.ArgumentParser()
    p.add_argument("cmd", choices=["task", "build", "check", "serve"])
    p.add_argument("--task", required=True)
    p.add_argument("--episode")
    p.add_argument("--out")
    args = p.parse_args()
    configs = json.load(open(CONFIGS / "loca_128k_seeds_72_172.json"))["configurations"]
    entry = next((c for c in configs if f"{c['name']}-s{c['env_params']['seed']}" == args.task), None)
    if entry is None:
        sys.exit(f"unknown LOCA task id: {args.task}")
    module_name, class_name = entry["env_class"].rsplit(".", 1)
    env_class = getattr(importlib.import_module(module_name), class_name)  # dynamic_import_class, run_react.py:164
    if args.cmd == "task":
        # Every env's _get_instructions() returns its module's TASK_INSTRUCTION.
        mcp_stdio.emit({"turns": [sys.modules[env_class.__module__].TASK_INSTRUCTION]})
        return

    task_dir = Path("/tmp/rvc-episodes") / args.task
    build = BUILDS / args.task
    if args.cmd == "build":
        try:
            path0, environ0, cwd0 = list(sys.path), dict(os.environ), os.getcwd()
            # The constructor deletes task_dir and generates the instance (no env_params of the entries holds a path).
            env = env_class(task_dir=str(task_dir), **entry["env_params"])
            effects = {"path": [p for p in sys.path if p not in path0],
                       "environ": {k: v for k, v in os.environ.items() if environ0.get(k) != v}, "cwd": os.getcwd()}
            env_log = (task_dir / "logs" / "env.log").read_text(encoding="utf-8")
            if FAILED_LOG_LINE.search(env_log):
                sys.exit("LOCA generation failed:\n" + "\n".join(m.group(0) for m in FAILED_LOG_LINE.finditer(env_log)))
            shutil.rmtree(build, ignore_errors=True)
            shutil.copytree(task_dir, build, ignore=shutil.ignore_patterns("logs"))
            (BUILDS / f"{args.task}.effects.json").write_text(json.dumps(effects, indent=1))
            observation, reward = env.step("")[:2]
            check = subprocess.run([sys.executable, __file__, "check", "--task", args.task], env=environ0, cwd=cwd0,
                                   capture_output=True, text=True, check=True)
            if json.loads(check.stdout.strip().splitlines()[-1]) != [observation, reward]:
                sys.exit(f"restored instance grades differently:\n{check.stdout[-2000:]}\n--- generated:\n{observation[-2000:]}")
            mcp_stdio.emit({"built": args.task, "files": sum(f.is_file() for f in build.rglob("*")), "effects": effects,
                            "untouched_reward": reward})
        finally:
            shutil.rmtree(task_dir, ignore_errors=True)
        return
    if args.cmd == "check":
        try:
            mcp_stdio.emit(list(restore(env_class, entry, task_dir, args.task).step("")[:2]))
        finally:
            shutil.rmtree(task_dir, ignore_errors=True)
        return

    from gem.tools.mcp_tool import MCPTool
    from inference.run_react import setup_mcp_servers

    if not build.exists():
        sys.exit(f"LOCA task not built: {args.task} (run build first)")
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    task_dir.parent.mkdir(exist_ok=True)
    lock = open(task_dir.parent / f"{args.task}.lock", "w")  # held until exit: another episode's adapter, even one
    fcntl.flock(lock, fcntl.LOCK_EX)                         # left running after its pi died, waits for this one
    try:
        env = restore(env_class, entry, task_dir, args.task)
        union = json.load(open(CONFIGS / "loca_union_servers.json"))
        servers = {key: copy.deepcopy(entry["mcp_servers"].get(key, spec)) for key, spec in union.items()}
        config = setup_mcp_servers(servers, task_dir, task_dir / "agent_workspace")
        for spec in config["mcpServers"].values():
            if spec["command"] == "npx":
                spec["args"][0] += "@" + NPX_PINS[spec["args"][0]]
        # server-memory writes its file without creating the directory (mkdir_if_needed: false in memory.yaml).
        Path(config["mcpServers"]["memory"]["env"]["MEMORY_FILE_PATH"]).parent.mkdir(parents=True, exist_ok=True)
        tool = MCPTool(config, validate_on_init=False, execution_timeout=120.0)  # run_react.py:1212
        asyncio.run(serve(tool, env, list(config["mcpServers"])))
    finally:
        if (task_dir / "logs" / "env.log").exists():
            shutil.copy(task_dir / "logs" / "env.log", out / "env.log")
        shutil.rmtree(task_dir, ignore_errors=True)


def restore(env_class, entry, task_dir, task):
    """The env of a built instance: generation's recorded effects, the constructor without reset(), which generates,
    then the build copied in."""
    effects = json.loads((BUILDS / f"{task}.effects.json").read_text())
    sys.path[:0] = [p for p in effects["path"] if p not in sys.path]
    os.environ.update(effects["environ"])
    env_class.reset = lambda self, seed=None: None
    env = env_class(task_dir=str(task_dir), **entry["env_params"])
    shutil.copytree(BUILDS / task, task_dir, dirs_exist_ok=True)
    os.chdir(effects["cwd"])
    return env


async def serve(tool, env, server_keys):
    lock = asyncio.Lock()
    try:
        async with tool.client:
            tool._available_tools = await tool._async_discover_tools()
            tool._tools_discovered = True
            functions = [f["function"] for f in tool.get_tool_function()]  # sorted, "[<server>] " descriptions
            missing = [k for k in server_keys if not any(f["name"].startswith(k + "_") for f in functions)]
            if missing:
                sys.exit(f"LOCA servers without tools (failed to start?): {missing}")
            output_schemas = {t.name: t.outputSchema for t in await tool.client.list_tools() if t.outputSchema}
            tools = [{"name": f["name"], "description": f["description"], "inputSchema": f["parameters"],
                      **({"outputSchema": output_schemas[f["name"]]} if f["name"] in output_schemas else {})}
                     for f in functions] + [mcp_stdio.GRADE_TOOL]

            async def call(name, arguments):
                async with lock:
                    if name == mcp_stdio.GRADE_TOOL["name"]:
                        observation, reward, _, _, info = await asyncio.to_thread(env.step, "")
                        return mcp_stdio.grade_result(reward == 1.0, reward, {"observation": observation, "info": info})
                    try:
                        result = await tool.client.call_tool_mcp(name, arguments, timeout=tool.execution_timeout)
                    except Exception as e:  # noqa: BLE001 - LOCA's text for a failed execution (mcp_tool.py:736)
                        return {"content": [{"type": "text", "text": f"[Tool execution failed: {e}]"}], "isError": True}
                    return result.model_dump(mode="json", by_alias=True, exclude_none=True)

            await mcp_stdio.serve("loca", tools, call)
    finally:
        await tool.client.close()  # stops the servers: their stdio transports are keep_alive


if __name__ == "__main__":
    main()
