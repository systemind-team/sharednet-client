---
name: run
module: core
description: "What every run needs, whatever the team does: image, network, model API and record."
flags: "--image, --agent-user, --isolate, --web-search, --model-api, --name, --out"
default: "our image, the open network, OpenAI for Codex, runs/ for the record"
code: "packages/cli/src/goal-run.ts"
tests: "packages/cli/src/goal-run.test.ts"
---

# run

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --name parser-try-1 --out runs/parser-try-1 --isolate \
  --until 'check: python3 check.py' --until 'after: 1h'
```

| Flag | What it sets |
| --- | --- |
| `--name <name>` | the Room's name |
| `--out <folder>` | where the record goes |
| `--image <image>`, `--agent-user <user>` | your own image for the agents and the checks, and the user in it |
| `--isolate` | the agents reach only SharedNet and their model's API, and never see a key |
| `--web-search off` | the harnesses' own web search is off |
| `--model-api <url>` | another model API for the Codex agents, such as OpenRouter |

In depth: [end conditions and settings](../../goal-mode.md#end-conditions---until),
[the record](../../goal-mode.md#the-record-runsrom_).

---

Code: [goal-run.ts](../../../packages/cli/src/goal-run.ts) · Tests: [goal-run.test.ts](../../../packages/cli/src/goal-run.test.ts) · [All options](../README.md)
