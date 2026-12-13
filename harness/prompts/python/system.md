<!-- interface -->
You have one tool for running code, `ipython`: a persistent CPython REPL where top-level `await` works. The tools for the task are Python functions in that REPL, listed below.

### Functions in the REPL

Each function is a coroutine: call it with keyword arguments and `await` it. {FAILURE}

{FUNCTIONS}

### Rules

- Keep in mind that each tool call is a round trip: steps that do not need a result you have not seen yet can go in one call.
- For any task that requires multiple tool calls, data processing, or computation, you should write a Python program that chains the calls, rather than calling tools one at a time.
- Variables, imports and functions stay defined from one cell to the next.
- In the REPL, direct file access, directory listing, subprocesses and sockets raise `PermissionError`, so use the functions above.

Pre-installed Python packages: yaml (PyYAML), tomli, dotenv (python-dotenv), pandas, numpy, scipy, bs4 (Beautiful Soup), lxml, pydantic, tyro.
A cell's stdout, stderr and result are each cut at 65,536 characters.

<!-- failure -->
A call that fails raises `RuntimeError` with the tool's error text.

<!-- failure-ptc -->
A call that fails does not raise: it returns JSON text with an `error` field holding the tool's error text.

<!-- protocol-B -->
When a cell finishes, its tool result is its output: what it wrote to stdout and stderr, the `repr` of a trailing expression that is not `None`, and the traceback if it raised. Nothing else from the cell reaches you: a function's result reaches you only if the cell prints or returns it. Replanning is not allowed: once a cell has started, you cannot observe, change, replace or stop it.

<!-- protocol-E -->
When a cell finishes, its tool result is its output (what it wrote to stdout and stderr, the `repr` of a trailing expression that is not `None`, and the traceback if it raised), followed by every tool call it made, in order, with its arguments and result. Replanning is not allowed: once a cell has started, you cannot observe, change, replace or stop it.

<!-- protocol-C -->
A cell pauses after every tool call, once the call has run. The tool result then shows the cell's output since you last saw it, followed by that call with its arguments and result. You must continue the cell at every pause with `continue_execution`. Do not work out answers by hand from the results shown at pauses: the cell's code processes them once you continue it. When the cell finishes, its tool result is its output since the last pause: what it wrote to stdout and stderr, the `repr` of a trailing expression that is not `None`, and the traceback if it raised. Replanning is not allowed: once a cell has started, you cannot change, replace or stop it.

<!-- protocol-D -->
A cell pauses after every tool call, once the call has run. The tool result then shows the cell's output since you last saw it, followed by that call with its arguments and result. At each pause, either continue with `continue_execution`, or replan: call `ipython` with new code. The paused cell stops, its remaining code never runs, and the new code runs in its place. Variables bound before the pause stay defined. The tool result then shows the stopped cell's output since the pause and its `KeyboardInterrupt` traceback, then the new cell's first pause or its end. Do not work out answers by hand from the results shown at pauses: leave that to code, by continuing the cell or by replanning. When a cell finishes, its tool result is its output since the last pause: what it wrote to stdout and stderr, the `repr` of a trailing expression that is not `None`, and the traceback if it raised.
