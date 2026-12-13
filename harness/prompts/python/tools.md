<!-- ipython -->
Run Python code in the persistent REPL.

<!-- continue_execution -->
Resume the paused cell until its next pause or its end.

<!-- paused-C -->
A cell is paused. Call `continue_execution` to resume it.

<!-- not-paused -->
No cell is paused.

<!-- finished-cell -->
Tool call not executed: the cell that made it has finished.

<!-- replan-stopped -->
The paused cell was stopped at its next tool call, which did not run. Its output since the pause:

<!-- replan-new -->
The new cell:

<!-- restate-C -->
The cell you last ran with `ipython` is paused after tool call {INDEX}:
{CALL}
Call `continue_execution` to resume it.

<!-- restate-D -->
The cell you last ran with `ipython` is paused after tool call {INDEX}:
{CALL}
Call `continue_execution` to resume it, or replan by calling `ipython` with new code.
