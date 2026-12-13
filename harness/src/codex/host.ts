// gRPC-over-stdio client for Codex's prebuilt codex-code-mode-host (vendor/codex/0.173.0), following core's client
// lifecycle (research_notes/harness/codex_code_mode.md Q4): spawn with `--listen grpc+stdio://`, one HTTP/2 connection
// (h2c, prior knowledge) over the child's stdin/stdout, standard 5-byte gRPC framing, messages from the tag's proto.
// OpenSession{SERVER truncation, 4096 pending delegate calls, no heartbeats} and SubscribeToToolCalls stay open for
// the episode; Execute/Wait/Terminate/YieldObservation/CompleteToolCall/AcknowledgeNotification are issued per use.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream } from "node:fs";
import http2, { type ClientHttp2Session, type IncomingHttpHeaders } from "node:http2";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import { killTree } from "../core/session.ts";

const VENDOR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "vendor", "codex", "0.173.0");
const EXE = join(VENDOR, "codex-code-mode-host.exe");
const PROTO = join(VENDOR, "src", "codex-rs", "code-mode-protocol", "src", "grpc", "codex.code_mode.v1.proto");
const SERVICE = "codex.code_mode.v1.CodeModeHost";

const root = new protobuf.Root().loadSync(PROTO, { keepCase: true }).resolveAll();
const service = root.lookupService(SERVICE);

/** A decoded message: proto field names, uint64 as number, `oneofs: true` adds the set member's name (e.g. `outcome: "yielded"`). */
export type Msg = Record<string, any>;

export interface HostHandlers {
	toolCall(call: Msg): void;
	/** Every SessionEvent after `opened`: tool_call_cancelled, notification, notification_cancelled, cell_closed. */
	sessionEvent(event: Msg): void;
	exit(code: number | null): void;
}

export class Host {
	readonly pid: number;
	sessionId = "";
	opened: Msg = {};
	private readonly h2: ClientHttp2Session;

	private constructor(child: ChildProcessWithoutNullStreams, h2: ClientHttp2Session) {
		this.h2 = h2;
		this.pid = child.pid!;
	}

	static async start(stderrPath: string, handlers: HostHandlers): Promise<Host> {
		const child = spawn(EXE, ["--listen", "grpc+stdio://"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		child.stderr.pipe(createWriteStream(stderrPath));
		child.on("exit", (code) => handlers.exit(code));
		const duplex = new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				child.stdin.write(chunk, done);
			},
		});
		child.stdout.on("data", (d) => duplex.push(d));
		child.stdout.on("end", () => duplex.push(null));
		const h2 = http2.connect("http://code-mode-host", { createConnection: () => duplex as any });
		h2.on("error", () => {}); // surfaces through the failing RPCs
		const host = new Host(child, h2);
		host.opened = await new Promise<Msg>((resolve, reject) => {
			host.rpc("OpenSession", { output_truncation: 2, max_pending_delegate_calls: 4096, heartbeat_interval_s: 0 }, (ev) =>
				ev.event === "opened" ? resolve(ev.opened) : handlers.sessionEvent(ev),
			).catch(reject);
		});
		host.sessionId = host.opened.session_id;
		host.rpc("SubscribeToToolCalls", { session_id: host.sessionId, tool_names: [], heartbeat_interval_s: 0 }, (call) => {
			if (!call.heartbeat) handlers.toolCall(call);
		}).catch(() => {});
		return host;
	}

	/** A unary RPC on this session (`session_id` is added). */
	async call(method: string, fields: Msg): Promise<Msg> {
		return (await this.rpc(method, { session_id: this.sessionId, ...fields }))[0];
	}

	/** Execute: reports `started` as soon as it arrives and resolves with the ExecutionOutcome. */
	async execute(fields: Msg, onStarted: (started: Msg) => void): Promise<Msg> {
		let outcome: Msg | undefined;
		await this.rpc("Execute", { session_id: this.sessionId, ...fields }, (ev) => (ev.event === "started" ? onStarted(ev.started) : (outcome = ev.outcome)));
		if (!outcome) throw new Error("Execute stream ended without an outcome");
		return outcome;
	}

	/** Drops the connection (the host exits when it closes) and kills the process tree. */
	close(): void {
		this.h2.destroy();
		killTree(this.pid);
	}

	private rpc(method: string, request: Msg, onMessage?: (m: Msg) => void): Promise<Msg[]> {
		const m = service.methods[method];
		const reqType = m.resolvedRequestType!;
		const resType = m.resolvedResponseType!;
		const body = reqType.encode(reqType.fromObject(request)).finish();
		const frame = Buffer.alloc(5 + body.length);
		frame.writeUInt32BE(body.length, 1);
		frame.set(body, 5);
		return new Promise((resolve, reject) => {
			const stream = this.h2.request({ ":method": "POST", ":path": `/${SERVICE}/${method}`, "content-type": "application/grpc", te: "trailers" });
			const out: Msg[] = [];
			let buf = Buffer.alloc(0);
			let status: string | undefined;
			let message = "";
			const take = (headers: IncomingHttpHeaders) => {
				if (headers["grpc-status"] === undefined) return;
				status = String(headers["grpc-status"]);
				message = decodeURIComponent(String(headers["grpc-message"] ?? ""));
			};
			stream.on("response", take);
			stream.on("trailers", take);
			stream.on("data", (d: Buffer) => {
				buf = Buffer.concat([buf, d]);
				while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
					const len = buf.readUInt32BE(1);
					const msg = resType.toObject(resType.decode(buf.subarray(5, 5 + len)), { longs: Number, oneofs: true, arrays: true });
					buf = buf.subarray(5 + len);
					out.push(msg);
					onMessage?.(msg);
				}
			});
			stream.on("error", reject);
			stream.on("close", () => (status === "0" ? resolve(out) : reject(new Error(`${method}: grpc-status ${status ?? "none"} ${message}`.trim()))));
			stream.end(frame);
		});
	}
}
