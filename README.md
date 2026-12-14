# Token Debt

**How hard will it be to change this code?** Ask a coding agent to implement a feature you might need later. Count the tokens. Throw the change away.

Token Debt runs Codex on a disposable copy of a Git commit. Each request starts with the same files in a fresh conversation. Your working tree stays where you left it.

## Try it

Use Node.js 22+ and Git. From inside a project, preview a request for free.

```sh
npx --yes github:chug2k/token-debt#v0.1.0 run validation --dry-run
```

For a live measurement, install and sign in to the [Codex CLI](https://developers.openai.com/codex/cli/). Use a trusted project whose code you can share with your model provider. **Live runs consume your Codex quota or credits.**

```sh
npm install -g github:chug2k/token-debt#v0.1.0
token-debt run validation
```

Or ask a question specific to your product.

```sh
token-debt run --task "Add a timeout and one retry to every call to the payments provider."
```

A small test project produced this reading when we asked Codex to handle item quantities in a price calculation.

```text
Request          Outcome             Tokens    Opening       Rest   Turns   Files
custom           measured             5,273      2,112      3,161       1       1
```

The session used 4,904 uncached input tokens, zero cache writes and 369 output tokens. The first input alone accounted for 2,112 of those tokens. That matters when comparing runs with different starting conditions.

## Did a refactor help?

Choose changes that exercise the design. For instance, after centralizing date formatting, try adding time zones and a CSV export. Include a request you did not design the refactor around.

```sh
# If HEAD is the refactor and its parent is the baseline
token-debt run time-zone csv-export --ref HEAD~1 --out before.json
token-debt run time-zone csv-export --ref HEAD   --out after.json
token-debt compare before.json after.json
```

Compare shows the difference per request and totals only the requests measured on both revisions. It also recalculates the difference without the first input. If the direction flips, check the environment before crediting the design. Small gaps can be noise. Repeat the runs with fresh filenames and look for changes that hold up across requests.

## Pick a probe

A probe is a specific change you ask the agent to make. Choose one that gives the design a chance to help.

| If you want to test… | Try |
| --- | --- |
| Whether screens share date formatting | `token-debt run time-zone` |
| Whether the backend enforces common rules | `token-debt run validation audit-log` |
| Whether all model calls share one client | `token-debt run llm-retry` |
| What depends on the database or host | `token-debt run data-store cloud-move` |

`token-debt list` shows the 25 built-in requests. Use `--dry-run` to see exactly what Codex would receive. `--web` runs all 24 web probes **sequentially** and can be expensive. Start with one. [Read the requests](probes.json).

## How it works

1. Resolve `--ref` (default `HEAD`) in `--repo` (default current project). Export regular committed files into a private temporary directory. Uncommitted work, history, hooks, symlinks, submodule contents, local agent configuration and common credential files are omitted. Tests remain available for context.
2. Start an ephemeral [Codex app-server](https://developers.openai.com/codex/app-server/) thread. Ask for the implementation in files, with no deployment, dependency installation, app execution or test edits. The editor uses workspace-write with shell network access off. The tool disables configured MCP servers, web search, apps, plugins, hooks and delegation for the session. It does not change your saved settings.
3. Check for `DONE` and a nonempty change to implementation files. A plan, empty edit, test-only edit or documentation alone cannot earn a score. If unfinished, continue in the same conversation with the edits intact. Stop at the turn limit or a repeated rejected change.
4. Count **uncached input + cache writes + output** across the entire conversation, including retries. Codex reports cumulative usage. We subtract cached reads once and use the latest counters. Reasoning tokens are already included in output. Delete the disposable copy on normal exit, failure or a handled interrupt.

This measures a proposed implementation. A small edit can miss a requirement. There is no second model reviewing the patch and no claim about production readiness. Even a good reading depends on the agent, the request and the stopping rule. Use the same setup across revisions.

### What the report means

| Outcome | Interpretation |
| --- | --- |
| `measured` | Codex reported completion and the file check passed. |
| `not_applicable` | Codex explicitly reported no applicable work and left the files unchanged. This is self-reported. |
| `stalled` or `unfinished` | A rejected change repeated or the turn budget ran out. |
| `error` or `pending` | A run failed or has yet to start. A provider error stops the queue. |

Only `measured` rows contribute to the score. Every reported token still counts toward known spending. Missing usage stays unknown. **Opening** is the charged input on the first model call. **Rest** includes all output, even the first response, and all later charged input. An unavailable opening is shown as a dash.

### Options

```sh
token-debt run validation --repo ../app --ref main --effort medium --turns 3
token-debt run --web --dry-run
token-debt compare before.json after.json --json
token-debt --help
```

- `--model ID` pins the model. Otherwise the report records the model selected by Codex. `--effort` accepts low, medium or high. Comparisons require the same requests, versions, provider, model, effort and limits.
- `--turns` defaults to 3 editor turns per request. One turn can use many model calls. `--idle-seconds` defaults to 300 without a Codex event. Neither is a token budget.
- `--out FILE` saves a new JSON report and checkpoints it during the run. Existing reports are protected. Interrupted sessions are not resumed automatically. Use a fresh filename to repeat a probe.
- `--json` writes machine-readable results to stdout. Progress goes to stderr. Exit codes are 0 for a finished run or usable comparison, 1 for unresolved work or no comparable rows, 2 for a usage or setup error and 130 for a handled interrupt.

### Privacy and requirements

The temporary directory protects your checkout. **Use trusted code only.** Codex can read files outside the directory according to its local policy. The agent can send source and tool output to the configured provider. Check committed files for secrets first. The [omission rules](lib/snapshot.mjs) cover a few common filenames and cannot detect embedded secrets. Avoid running on repositories that rely on omitted files. Git LFS pointers are exported as stored.

Reports contain commit and prompt hashes, settings, counts and statuses. They omit source, patches, session IDs and prompt text. The preview does show prompt text. Review reports before sharing them. If the OS kills the process abruptly, a temporary directory may remain.

Tested with Node.js 24, Git and Codex CLI 0.177.4 on macOS. Requires the app-server protocol with ephemeral threads and token usage notifications. The tool stops if Codex cannot confirm the requested sandbox or usage. Use `npm test` in this repository to run the offline tests with a simulated agent.

[MIT license](LICENSE)
