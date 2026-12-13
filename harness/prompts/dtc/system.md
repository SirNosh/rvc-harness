<!-- masking -->
Your last {N} tool outputs stay in your context in full. Each earlier output is replaced by a placeholder holding a preview of it and the path of a file with the full output, if the placeholder is shorter than the output:

<tool_output_masked>
{preview}

Output too large. Full output available at: {path}
</tool_output_masked>

`read` opens the path. Once the conversation reaches {COLLAPSE_KB} KB, only your last 4 tool outputs are sure to stay in full: each output still in full from before your last 4 tool calls is cut to its first 2 KB, followed by `... [Tool output collapsed from previous turn: n bytes omitted to conserve memory] ...`. `read` outputs are exempt from this cut up to 64 KB in total.
