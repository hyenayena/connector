# Finding why something failed

Back to the [README](../README.md). The records go to yena's log; `npm run logs` in the host shows the last ones, and the `log` command searches them.

- **One turn, one trace:** every record of a turn, from the message to the tools and the answer, carries the same trace id. Find the failed record, then read all records with its trace.
- **Masked:** keys and tokens are replaced before a record is written. A record holds sizes, names and outcomes, never the text of a message, a tool's arguments or its result.
- **No silent errors:** an error that is dropped on purpose has a `quiet: <reason>` comment beside it; a test of the host checks it.

| You see | Look for | What it tells |
|---|---|---|
| The chat does not open | `chat not opened`, `model did not start` | `err`; `rules module missing: tools off` when the chat only talks |
| The model stopped | `model process exited` | `code`, `signal`, and `stderr` after a crash |
| A turn failed or hangs | `turn started`, `turn ended`, `turn failed`, `turn timed out`, `cancel not answered, stopping the model` | `outcome`, `err`, how long it took |
| A command did not run | `console tool failed`, `user asked`, `user answered` | `err`, the answer |
| Auto mode asks too much | `auto mode`, `auto mode check failed`, `second model gave no answer` | the verdict, `err` |
| A character is silent | `agent ended`, `agent did not answer` | `agent`, `err` |
| A single question failed | `ask failed` | `err` |
| History has gaps | `record of a chat has lines that cannot be read` | how many lines |
| A picture is missing | `made image refused`, `made image not kept` | `err` |
| A text-only model failed | `text model failed` | `err` |
