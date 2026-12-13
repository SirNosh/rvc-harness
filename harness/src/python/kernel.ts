// Unharnessed's Python kernel under a TypeScript host. Spawns `python -m rlm.repl` from the unchanged
// unharnessed-runtime in harness/.kernel and speaks protocol v3. Keeps each cell's output the way the Rust host's
// kernel manager does (uh-core kernel/manager/{events,execution,requests}.rs at ea68b19):
// - stdout and stderr with the cell's id go to per-cell buffers, capped at 65,536 Unicode scalars each;
// - everything else goes to the background buffer, or is held for the next cell while the kernel is idle;
// - the trailing-expression repr is clipped at the same cap.
// One difference: take() drains the buffers, so a C/D pause can show the output since the previous observation.
// Notes: research_notes/harness/unharnessed_runtime.md §2 and §5.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { killTree } from "../core/session.ts";

const MAX_OUTPUT_CHARS = 65_536; // kernel/shared.rs DEFAULT_MAX_OUTPUT_CHARS
const MAX_BACKGROUND_OUTPUT_CHARS = 64 * 1024; // shared.rs
const READY_TIMEOUT_MS = 30_000; // manager/mod.rs
const SHUTDOWN_TIMEOUT_MS = 5_000; // shared.rs KERNEL_SHUTDOWN_TIMEOUT_MS
const PROTOCOL = 3; // kernel/protocol.rs
// The kernel's whole environment, taken from the host's: what Windows, CPython and the preinstalled packages need, and
// nothing of the harness's own (no API keys, RVC_* or PI_*). UNHARNESSED_KERNEL_OWNER_PID is added at spawn.
const KERNEL_ENV = ["SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION", "NUMBER_OF_PROCESSORS", "NO_COLOR"];

// The bootstrap cell. It runs as the first execute, so model cells start at <cell-2>. In order:
// 1. Unharnessed's header (kernel/bootstrap/runtime_code.rs RLM_BOOTSTRAP_HEADER_CODE).
// 2. In place of its `bash` and `mcp` bindings, one async function per pi tool that takes the tool's parameters as
//    keyword arguments and sends them as a `tool.call` host request, as Unharnessed's host-backed skills call the host.
// 3. The cell tag: each request carries `cell`, the cell whose task makes it (the context rlm itself uses to attribute a
//    task's output), so the host can refuse calls from the tasks of a finished cell. It is bound in place of the rlm
//    module the functions use, and returns rlm's coroutine without awaiting it, so the functions' source lines and the
//    frames of a traceback through them are unchanged.
// 4. The sandbox, an audit hook (PEP 578), installed last so the bootstrap's own imports are not checked. It allows
//    integer fds, and read-only opens and listings under the interpreter's prefixes (imports, linecache); it blocks
//    every other open and listing, subprocesses, signals, sockets, and the file-changing os and shutil calls.
//    The roots and path helpers are bound when it is installed. It is not an OS sandbox: see prompts/python/PROVENANCE.md.
const BOOTSTRAP_HEADER = `import asyncio
import os as _unharnessed_os

_unharnessed_os.environ["NO_COLOR"] = "1"

import rlm as _unharnessed_rlm_module`;

const BOOTSTRAP_TAIL = `from rlm.repl import _current_cell as _unharnessed_current_cell


class _UnharnessedCellTag:
    def __init__(self, rlm):
        self._rlm = rlm

    def host_request(self, request_type, payload):
        return self._rlm.host_request(request_type, {**payload, "cell": _unharnessed_current_cell.get()})


_unharnessed_rlm_module = _UnharnessedCellTag(_unharnessed_rlm_module)


def _unharnessed_sandbox():
    import sys
    from nt import _getfullpathname
    from os import O_APPEND, O_CREAT, O_RDWR, O_TRUNC, O_WRONLY, fsdecode, getcwd, sep

    roots = tuple({p.lower().rstrip(sep) + sep for p in (sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix)})
    write_flags = O_WRONLY | O_RDWR | O_APPEND | O_CREAT | O_TRUNC
    listings = {"os.listdir", "os.scandir"}
    blocked = {"subprocess.Popen", "os.system", "os.startfile", "os.kill", "os.remove", "os.rename", "os.mkdir", "os.rmdir", "os.symlink", "os.chmod", "os.truncate"}
    blocked_prefixes = ("socket.", "shutil.", "os.exec", "os.spawn", "_winapi.Create")

    def under_roots(path):
        if isinstance(path, int):
            return True
        try:
            full = _getfullpathname(getcwd() if path is None else fsdecode(path))
        except Exception:
            return False
        return (full.lower() + sep).startswith(roots)

    def hook(event, args):
        if event == "open":
            path, mode, flags = args
            if isinstance(path, int) or (not flags & write_flags and not set(mode or "") & set("wax+") and under_roots(path)):
                return
        elif event in listings:
            if under_roots(args[0]):
                return
        elif event not in blocked and not event.startswith(blocked_prefixes):
            return
        raise PermissionError(f"[sandbox] {event}: use read/bash/edit/write")

    sys.dont_write_bytecode = True
    sys.addaudithook(hook)


_unharnessed_sandbox()
del _unharnessed_sandbox`;

/** The bootstrap cell for pi tools named `tools`. */
function bootstrap(tools: readonly string[]): string {
	const functions = tools.map((name) => `async def ${name}(**kwargs):\n    return await _unharnessed_rlm_module.host_request("tool.call", {"tool": ${JSON.stringify(name)}, "args": kwargs})`);
	return [BOOTSTRAP_HEADER, ...functions, BOOTSTRAP_TAIL].join("\n\n\n");
}

export interface KernelError {
	ename: string;
	evalue: string;
	traceback: string[];
}

export interface CellEnd {
	status: "ok" | "error";
	result?: string;
	error?: KernelError;
}

/** A cell's output since the previous take(), with the host's truncation markers. */
export interface CellOutput {
	stdout: string;
	stderr: string;
	background?: string;
}

export type HostReply = { status: "ok"; result: unknown } | { status: "error"; error: string };

export interface KernelHooks {
	/** A `host_request` event; `cell` is the cell running when it arrived (the Rust host tags requests the same way). */
	hostRequest(rid: string, data: Record<string, unknown>, cell: Cell | undefined): void;
	diagnostic(text: string): void;
	/** The kernel exited without being shut down. */
	exited(code: number | null): void;
}

/** A buffer capped in Unicode scalars: requests.rs append_truncated. */
class Capped {
	private text = "";
	private chars = 0;
	private truncated = false;
	private readonly max: number;
	private readonly marker: string;

	constructor(max: number, marker: string) {
		this.max = max;
		this.marker = marker;
	}

	append(text: string): void {
		if (!text) return;
		if (this.chars >= this.max) {
			this.truncated = true; // filled on an earlier frame: the dropped remainder still counts
			return;
		}
		const scalars = Array.from(text);
		const room = this.max - this.chars;
		if (scalars.length <= room) {
			this.text += text;
			this.chars += scalars.length;
		} else {
			this.text += scalars.slice(0, room).join("");
			this.chars = this.max;
			this.truncated = true;
		}
	}

	/** The text plus the marker if anything was dropped; empties the buffer. */
	take(): string {
		const out = this.truncated ? this.text + this.marker : this.text;
		this.text = "";
		this.chars = 0;
		this.truncated = false;
		return out;
	}
}

const streamBuffer = () => new Capped(MAX_OUTPUT_CHARS, `\n[... output truncated at ${MAX_OUTPUT_CHARS} chars ...]`);
const backgroundBuffer = () => new Capped(MAX_BACKGROUND_OUTPUT_CHARS, `\n[... background output truncated at ${MAX_BACKGROUND_OUTPUT_CHARS} chars ...]`);

export class Cell {
	/** The execute request id; the runtime tags the cell's stream events with it. */
	readonly id = randomUUID();
	readonly stdout = streamBuffer();
	readonly stderr = streamBuffer();
	background = backgroundBuffer();
	result?: string;
	error?: KernelError;
	finished = false;
	readonly done: Promise<CellEnd>;
	resolve!: (end: CellEnd) => void;
	/** The runtime's cell counter: tracebacks name this cell `<cell-n>`. */
	readonly n: number;

	constructor(n: number) {
		this.n = n;
		this.done = new Promise((ok) => (this.resolve = ok));
	}

	take(): CellOutput {
		const background = this.background.take();
		return { stdout: this.stdout.take(), stderr: this.stderr.take(), ...(background ? { background } : {}) };
	}
}

export class Kernel {
	private active: Cell | undefined;
	private pending = backgroundBuffer(); // unattributed output while idle, attached to the next cell
	private cells = 0;
	private closing = false;
	private ready?: (ev: { protocol: number; python: string }) => void;
	python = "";
	private readonly proc: ChildProcessWithoutNullStreams;
	private readonly hooks: KernelHooks;
	/** The kernel's working directory: fresh and empty at start, removed at shutdown. */
	readonly cwd: string;

	private constructor(proc: ChildProcessWithoutNullStreams, hooks: KernelHooks, cwd: string) {
		this.proc = proc;
		this.hooks = hooks;
		this.cwd = cwd;
	}

	get pid(): number {
		return this.proc.pid!;
	}

	/** Spawns the kernel in a new empty directory under the OS temp dir, waits for `ready` with protocol 3, and runs the bootstrap cell with a function per tool in `tools`. */
	static async start(python: string, tools: readonly string[], hooks: KernelHooks): Promise<Kernel> {
		const cwd = mkdtempSync(join(tmpdir(), "rvc-kernel-"));
		const env: Record<string, string> = {};
		for (const name of KERNEL_ENV) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
		const proc = spawn(python, ["-m", "rlm.repl"], {
			cwd,
			env: { ...env, UNHARNESSED_KERNEL_OWNER_PID: String(process.pid) },
			stdio: "pipe",
			windowsHide: true,
		});
		const k = new Kernel(proc, hooks, cwd);
		proc.stdin.on("error", (err) => hooks.diagnostic(`stdin: ${err.message}`));
		createInterface({ input: proc.stderr, crlfDelay: Infinity }).on("line", (l) => hooks.diagnostic(`stderr: ${l}`));
		createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (l) => k.onLine(l));
		const exited = new Promise<never>((_, fail) =>
			proc.once("exit", (code) => {
				k.onExit(code);
				fail(new Error(`kernel exited with code ${code} during startup`));
			}),
		);
		exited.catch(() => {});
		let timer: NodeJS.Timeout | undefined;
		const ready = await Promise.race([
			new Promise<{ protocol: number; python: string }>((ok) => (k.ready = ok)),
			exited,
			new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error("kernel sent no ready event within 30 s")), READY_TIMEOUT_MS))),
		]).finally(() => clearTimeout(timer));
		if (ready.protocol !== PROTOCOL) throw new Error(`kernel protocol ${ready.protocol}, expected ${PROTOCOL}`);
		k.python = ready.python;
		const boot = k.execute(bootstrap(tools));
		const end = await Promise.race([boot.done, exited]);
		const out = boot.take();
		if (end.status !== "ok") throw new Error(`kernel bootstrap failed: ${end.error?.traceback.join("") ?? out.stderr}`);
		return k;
	}

	/** Starts a cell. One cell runs at a time, as in the Rust host. */
	execute(code: string): Cell {
		if (this.active) throw new Error("Kernel already has an active execution");
		const cell = new Cell(++this.cells);
		cell.background = this.pending;
		this.pending = backgroundBuffer();
		this.active = cell;
		this.send({ type: "execute", id: cell.id, code });
		return cell;
	}

	reply(rid: string, data: HostReply): void {
		this.send({ type: "host_reply", id: rid, data });
	}

	interrupt(cellId: string): void {
		this.send({ type: "interrupt", id: cellId });
	}

	/** `shutdown` request, up to 5 s for the exit, then the process tree is killed (the venv python is a launcher) and the working directory removed. */
	async shutdown(): Promise<void> {
		this.closing = true;
		if (this.proc.exitCode === null && this.proc.signalCode === null) {
			const exited = new Promise<void>((ok) => this.proc.once("exit", () => ok()));
			this.send({ type: "shutdown", id: randomUUID() });
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([exited, new Promise<void>((ok) => (timer = setTimeout(ok, SHUTDOWN_TIMEOUT_MS)))]);
			clearTimeout(timer);
		}
		killTree(this.proc.pid!);
		// Windows may hold the directory briefly after the kill; a failure is reported, not thrown, so the checker still runs.
		try {
			rmSync(this.cwd, { recursive: true, force: true, maxRetries: 5 });
		} catch (err) {
			this.hooks.diagnostic(`working directory not removed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private send(frame: Record<string, unknown>): void {
		this.proc.stdin.write(`${JSON.stringify(frame)}\n`); // one write per frame, so frames never interleave
	}

	private onLine(line: string): void {
		const ev = JSON.parse(line);
		const cell = this.active !== undefined && ev.id === this.active.id ? this.active : undefined;
		switch (ev.event) {
			case "ready":
				this.ready?.(ev);
				return;
			case "stdout":
			case "stderr":
				if (cell) cell[ev.event as "stdout" | "stderr"].append(ev.text);
				else (this.active?.background ?? this.pending).append(ev.text); // null id or another cell's id
				return;
			case "result":
				if (cell) cell.result = ev.text;
				return;
			case "error":
				if (cell) cell.error = { ename: ev.ename, evalue: ev.evalue, traceback: ev.traceback };
				else if (ev.id === null) this.hooks.diagnostic(`protocol error: ${ev.evalue}`);
				return;
			case "host_request":
				this.hooks.hostRequest(ev.id, ev.data, this.active);
				return;
			case "done":
				if (cell) this.finish(cell, ev);
				return;
			// "display" carries images and diffs from Unharnessed's skills, which this replica does not install.
		}
	}

	/** events.rs Done and execution.rs finalize: status, a KernelError from a bare failure reason, the result clip. */
	private finish(cell: Cell, done: { status: string; reason?: string }): void {
		const status = cell.error || done.status !== "ok" ? "error" : "ok";
		if (status === "error" && !cell.error && done.reason) cell.error = { ename: "KernelError", evalue: done.reason, traceback: [] };
		let result = cell.result;
		if (result !== undefined) {
			const scalars = Array.from(result);
			if (scalars.length > MAX_OUTPUT_CHARS) result = `${scalars.slice(0, MAX_OUTPUT_CHARS).join("")}\n[... output truncated at ${MAX_OUTPUT_CHARS} chars ...]`;
		}
		this.active = undefined;
		cell.finished = true;
		cell.resolve({ status, ...(result !== undefined ? { result } : {}), ...(cell.error ? { error: cell.error } : {}) });
	}

	private onExit(code: number | null): void {
		const cell = this.active;
		if (cell) this.finish(cell, { status: "error", reason: `kernel exited with code ${code}` });
		if (!this.closing) this.hooks.exited(code);
	}
}
