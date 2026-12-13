"""Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0) shared by the RvC benchmark adapters.

Import it before anything else. It makes the real stdin/stdout private to MCP: fd 0 reads /dev/null and fd 1 writes
to stderr, so neither benchmark code nor its child processes can take input or print into the stream; only `emit`
writes to the harness. SIGHUP is ignored: when pi-mcp closes a server on Windows it ends stdin and force-kills
wsl.exe 500 ms later (pi-mcp dist/transports/stdio.js, close), which hangs up the WSL session, and the adapter still
has to clean up after EOF.

`serve` answers initialize (the client's protocol version if pi-mcp supports it, dist/protocol/types.js), ping,
tools/list (one page) and tools/call. Each request runs as its own task, so calls can be in flight concurrently;
responses carry the request id. It returns at stdin EOF, cancelling requests still running, and from then on fds 1
and 2 point at /dev/null, since the harness side of the pipes may already be gone.
"""
import asyncio
import json
import os
import signal
import sys
import threading
import traceback

_in = os.fdopen(os.dup(0), "rb")
_out = os.fdopen(os.dup(1), "wb")
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
os.dup2(2, 1)
sys.stdout = sys.stderr
signal.signal(signal.SIGHUP, signal.SIG_IGN)

PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]  # pi-mcp SUPPORTED_PROTOCOL_VERSIONS
GRADE_TOOL = {
    "name": "rvc__grade",
    "description": "Harness control tool (hidden from the model): grade the episode with the benchmark's own grader.",
    "inputSchema": {"type": "object", "properties": {"answers": {"type": "array", "items": {"type": "string"}}}},
}


def emit(obj):
    """Write one JSON message line to the real stdout."""
    _out.write(json.dumps(obj).encode() + b"\n")
    _out.flush()


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def grade_result(passed, reward, detail):
    """The rvc__grade result: {pass, reward, detail} as JSON text content and as structuredContent."""
    verdict = json.loads(json.dumps({"pass": passed, "reward": reward, "detail": detail}, default=str))
    return {"content": [{"type": "text", "text": json.dumps(verdict)}], "structuredContent": verdict}


async def serve(name, tools, call):
    """Serve `tools` until stdin EOF; `await call(tool_name, arguments)` returns a CallToolResult dict."""
    loop = asyncio.get_running_loop()
    lines = asyncio.Queue()

    def read():
        for line in _in:
            loop.call_soon_threadsafe(lines.put_nowait, line)
        loop.call_soon_threadsafe(lines.put_nowait, None)

    threading.Thread(target=read, daemon=True).start()
    names = {t["name"] for t in tools}
    running = set()

    async def handle(msg):
        method, params = msg["method"], msg.get("params") or {}
        error = None
        try:
            if method == "initialize":
                version = params.get("protocolVersion")
                result = {"protocolVersion": version if version in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                          "capabilities": {"tools": {}}, "serverInfo": {"name": name, "version": "1.0.0"}}
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {"tools": tools}
            elif method == "tools/call" and params.get("name") in names:
                result = await call(params["name"], params.get("arguments") or {})
            elif method == "tools/call":
                error = {"code": -32602, "message": f"Unknown tool: {params.get('name')}"}
            else:
                error = {"code": -32601, "message": f"Method not found: {method}"}
        except Exception as e:  # noqa: BLE001 - an adapter failure answers this request, the server keeps serving
            log(traceback.format_exc())
            error = {"code": -32603, "message": f"{type(e).__name__}: {e}"}
        emit({"jsonrpc": "2.0", "id": msg["id"], **({"error": error} if error else {"result": result})})

    while (line := await lines.get()) is not None:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            emit({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
            continue
        if isinstance(msg, dict) and "method" in msg and "id" in msg:  # notifications and responses need no answer
            task = asyncio.create_task(handle(msg))
            running.add(task)
            task.add_done_callback(running.discard)
    for task in running:
        task.cancel()
    await asyncio.gather(*running, return_exceptions=True)
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
