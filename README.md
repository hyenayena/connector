# connector

What the modules of the models share. A model is a small adapter; everything else, from chats and history to permissions and logs, is here once and works the same for every model.

| | |
|---|---|
| Category | `integration` |
| Commands, settings | none |
| Depends on | `core`, `chat`, `md` |
| Optional, loaded at runtime | `rules` (what a chat may touch; without it a chat only talks), `project` |
| Used by | `gemini`, `grok`, `claude` |
| For other modules | `src/public.ts`; the stand-ins for tests come from its `testKit()` |

No provider has an advantage. The limits, the origins, the console questions and the choice of the default provider hold for all of them, and any of them can lead or do the work of another module's chat. A difference comes only from what a model can do (`abilities`), never from its name.

**More detail**

| Read | When you need |
|---|---|
| [docs/adapter.md](docs/adapter.md) | To add a model: over ACP, or one that only writes text |
| [docs/segments.md](docs/segments.md) | To know how the model divides a long chat, folds and deletes parts of it |
| [docs/logs.md](docs/logs.md) | To find why something failed |

## What it does

| Part | Files in `src/` |
|---|---|
| The provider: open, ask, resume, fork, limits (8 open, 4 working) | `provider.ts`, `plugin.ts`, `commands.ts` |
| A chat over ACP | `session.ts` with `session/` (questions, the streamed answer, prompts), `acp.ts`, `map.ts`, `process.ts` |
| The record: history, titles, state | `store.ts`, `seed.ts`, `images.ts` |
| What a chat may touch | `gather.ts`, `paths.ts` |
| yena's console as tools | `console.ts` |
| Segments of a chat | `segments.ts` |
| A plan, for a CLI that tells none | `plan.ts` |
| Auto mode | `auto.ts`, `aside.ts` |
| Module chats (clan) | `table.ts`, `aside.ts` |
| `YENA.md` and skills | `instructions.ts`, `skills.ts` |
| API keys | `keys.ts` |
| Text-only models | `text.ts` |

`claude` runs on its vendor's Agent SDK instead of ACP, so it has its own engine: the background runner, the model router, subagents and its sandbox. It takes from here the console tools, the limits, access to projects, the registration and its lifetime.

## Development

`./yena dev check connector`. `tests/provider.test.ts` holds every promise above to models invented for the test: one over plain ACP and one that only writes text.
