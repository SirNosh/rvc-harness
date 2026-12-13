# Third-party sources

The harness builds on, ports from, or drives the following projects. Their licenses apply to the relevant parts of this repository.

| Project | Source | Pin | License | Used for |
|---|---|---|---|---|
| pi | `earendil-works/pi` | `b09d0d907fba537d313224935dfdb220e2750ca4` | MIT | Base agent loop, built-in tools, provider plumbing |
| OpenAI Codex | `openai/codex` | tag `rust-v0.173.0` (`fcff6f6317b59220fa4a928b10c8f75cc706960d`) | Apache-2.0 | Code Mode host, protocol, description and schema text |
| Unharnessed | `unharnessed` | `ea68b19f9e4187877a9ff776c0245e27231947ec` | MIT | Python code-mode runtime (`rlm.repl`) |
| SWE-agent | `SWE-agent/SWE-agent` | `3ea751c087f32b16e039a2233dd6eefecef325d5` | MIT | `last_n_observations` history processor used by F |
| Gemini CLI | `google-gemini/gemini-cli` | `47337ee168e88a99efc7a3f88fefcb539156d9e6` | Apache-2.0 | Tool-output masking, placeholder, preview, and collapse rules used by F |
| LOCA-bench | `hkust-nlp/LOCA-bench` | `8b6fac49d9edd92922593e703b74ea255357c3ec` | MIT | Benchmark tasks, mock MCP services, and grader |
| I-PTC / PTC-Bench | `cck0517/I-PTC` | `dd92d6e66a1af957e226dd33d4021e0853d82552` | Apache-2.0 | Benchmark tasks, simulated APIs, and verifiers |

## Notes

- The Codex code-mode host binary is not committed. The small source subset under `harness/vendor/codex/0.173.0/src/` is included for the text port and its golden checks.
- The pi packages and the Python kernel environment are not committed. `harness/scripts/setup.ts` builds the pinned pi commit and creates the kernel environment from the pinned Unharnessed runtime.
- The benchmark repositories are not committed. The adapters expect local clones at the pins above.
- The harness code itself does not declare a license in this repository.
