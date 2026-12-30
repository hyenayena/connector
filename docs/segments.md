# Segments of a chat

Back to the [README](../README.md). Code: `src/segments.ts`.

A long chat can be divided by topic. The model does it itself with the tool `segments`: it names the parts and puts away the ones it does not need.

| Action | What happens |
|---|---|
| `list` | The segments in order: message numbers, name, state, size. A segment without a name shows its messages |
| `split` | Starts a named segment at a message; it reaches to the next one |
| `fold` | The segment leaves the context; a line with its name and a summary stays. The user still sees all of it |
| `unfold` | Gives the text back at once (up to 60,000 characters), and with a later message the segment is in its place again |
| `delete` | Erases the segment for good, from the saved chat too. Its name has to be given, because numbers move after an erasure |

The segment the chat is in cannot be folded or deleted.

## When a change takes effect

Models cache a chat by its beginning, so taking something out makes everything after it be paid for anew. A change therefore waits and is taken over with a message when one of these is true:

- the cache has gone cold;
- at least half of the context leaves;
- the context is over 80% of its limit;
- the chat is forked.

Several changes made in one go cost as much as one.

## How it leaves the context

| Model | How |
|---|---|
| Over ACP (`gemini`, `grok`) | A new session that is told the conversation as text. The outputs of tools are not part of it |
| `claude` | Its transcript is linked past the segment, see [claude's docs](../../claude/docs/chat.md#segments) |

The state is a small file per chat. A chat that was never divided has none.
