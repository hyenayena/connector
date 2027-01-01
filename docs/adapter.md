# Adding a model

Back to the [README](../README.md). The contract is `src/adapter.ts`.

A model's module has `src/deps/connector.ts` (what it takes from `connector/src/public.ts`), `yena.json` with `connector` and `chat` in `dependencies`, and one of the two adapters below. A model with a stored key also needs its kind of account in `account/src/kinds.ts`. No other module names a model.

## A model that only writes text

An HTTP API or a local server. Write one function that turns messages into text:

```ts
export default modelPlugin(moduleDir, ({paths, store, log, env, credentials}) => ({
	adapter: textModel({
		id: 'mymodel',
		name: 'My model',
		paths,
		model: 'my-model-1',
		keys: createKeys({id: 'mymodel', kind: 'mymodel-key', variable: 'MYMODEL_API_KEY', env, log, ...(credentials && {credentials})}),
		history: id => store.history(id),
		log,
		async *complete({messages, system, model, key, signal, used}) {
			// call the API, yield each piece of text; throw when it fails
			// used({input, output}): the tokens, when the API tells them; else they are reckoned from the length
		},
	}),
	command,
}));
```

`command` is the module's own console command, as in `gemini/src/commands.ts`. Leave out `keys` for a model without a key. Such a model has `abilities.tools: false`: it has no files, commands or console, and it cannot lead a module chat.

## A model with a CLI that speaks ACP

Implement `ModelAdapter`:

| Member | What it says |
|---|---|
| `id`, `name`, `label`, `alias` | Its names, and the name it knows `YENA.md` by |
| `abilities` | `tools`, `images` |
| `tiers` | Its model for each strength (light, standard, strong, max) |
| `ChatPolicy.without` (given to `prepare`) | Kinds of tools the chat was not given. The connector refuses their requests; close them in the CLI's own settings too, so that the model does not see them |
| `ChatPolicy.given` (given to `prepare`) | The only projects and knowledge the chat was given; the rest is in `deny` already. A CLI that reads only its workspace needs them added to it |
| `planTool` | Its CLI tells no plan over ACP: its chats get yena's tool `update_plan` (`src/plan.ts`). Turn off the CLI's own tool for a plan, which nobody would see |
| `admit`, `signIn` | Whether and how a run signs in. A subscription must refuse unattended runs |
| `prepare` | How the CLI starts under a `ChatPolicy`: turn the policy into the CLI's own config and sandbox |
| `redact` | Hides its keys in a text |
| `own` | Its own files that its chats may not read or change |
| `describe` | Rows for `<id> status` |
| `dialect` | Only where the CLI differs from plain ACP |

`dialect` is optional, and so is each part of it: the check of the greeting, how a tool call of yena's server is named, a mode told in text, copying a chat, rewinding files, pictures, the texts of stop reasons.

> **Keys:** put a key into `signIn().auth`, never into the environment. The commands a model runs inherit the environment.

> **Tokens:** a CLI that tells what a turn took (`token_usage`, `usage_update`, or `usage` of the answer) is counted by itself. For one that tells nothing the growth of its context is taken and marked as "about" (`src/usage.ts`).

## Testing it

`testKit()` gives a fake CLI, a console and MCP requests. Test the adapter and the policy; the behaviour of chats is tested here. The rules module's conformance kit checks the policy (`gemini/tests/conformance.test.ts`).
