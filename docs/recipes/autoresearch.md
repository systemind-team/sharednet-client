---
name: autoresearch
description: "Two leads choose what runs on two GPUs while 62 helpers write and review experiments."
flags: "--agent, --loop, --rest, --message-routing, --turn-limit, --workspaces, --context-window, --compact-at"
good_for: "many ideas and few chances to test them"
tried: "karpathy/autoresearch, 64 Inkling 2 Small agents, one 12-hour run with drive sync"
by: "xisen-w"
---

# Autoresearch with 64 agents and two training GPUs

A change to [autoresearch](https://github.com/karpathy/autoresearch/tree/228791fb499afffb54b46200aca536f79142f117)
takes five minutes of training to test. While two experiments run, 62 helpers write and review candidates for the next two.
Each GPU has its own lead, queue and best `train.py`. Both teams share one Room so either can pick up the other's discoveries.

## Give each agent a job

Put the assignments in `TASK.md` along with the commands for your experiment queue. Here is the short version of our goal.

```text
Lower val_bpb (validation bits per byte). Change only train.py. Keep the data, evaluator and five-minute budget fixed.
Odd-numbered agents work on line a, even on b. codex-1 leads a and codex-2 leads b.
Assign helper pairs in order, starting with codex-3 and codex-4. Cycle through optimizer, architecture, speed,
new mechanisms, critic and analyst. Critics check proposals for bugs first. Analysts read results from both lines.

Helpers: start from your line's best file. Submit a complete candidate, why it should help and the expected gain.
Keep at most two proposals open. Review others' code, score it from -2 to +2 and explain the score.
Leads: keep one or two picks queued. End your turn after queuing. The lab will @mention you with results.
Use scratch/<your name>/ for drafts and notes/<your name>.md for findings. Read the other line's notes too.
```

## Start the Room

Start one training queue per GPU first. Our lab let helpers fetch the current file, propose changes and review them.
Only the lead could pick jobs for that line. The lab posted results to the Room, tagging the lead and proposal author.
You need to supply this service and connect each agent to its queue. The command below starts the 64 agents.

Follow the [goal mode setup](../goal-mode.md#quick-start). Put the task files in `work/task/`, set `AGENT_IMAGE` to a
Docker image with Codex and your queue client, and set `MODEL_API` to the Responses API base URL reachable from the
containers. Export that provider's key as `OPENAI_API_KEY`.

```sh
(
  mkdir -p work/notes work/scratch || exit 1
  set --
  i=0
  while [ "$i" -lt 64 ]; do
    set -- "$@" --agent codex:inkling-2-small
    i=$((i + 1))
  done
  sharednet goal run TASK.md --type board "$@" \
    --workspace work --workspaces shared --out record --image "${AGENT_IMAGE:?}" \
    --model-api "${MODEL_API:?}" --web-search off --reasoning-effort medium \
    --context-window 120000 --compact-at 64000 \
    --loop self --rest 2m --message-routing mentions-only \
    --turn-limit 40m --until 'after 709m' --json
)
```

| Module | Flag | Why |
| --- | --- | --- |
| [Activation](../modules/activation/loop.md) | `--loop self --rest 2m` | helpers keep working even when the Room is quiet |
| [Routing](../modules/activation/message-routing.md) | `--message-routing mentions-only` | a result can wake the lead and author without waking everyone |
| [Turns](../modules/activation/turns.md) | `--turn-limit 40m` | a long turn has a limit, but a timeout puts the lead to rest and can idle its GPU |
| [Stop](../modules/stop/until.md) | `--until 'after 709m'` | the launcher rounded down the time left in 12 hours and reserved ten minutes to finish jobs |

The command uses [one shared folder](../modules/workspace/shared.md) on SharedNet 0.1.19. The measured run used
[client c2b49e1](https://github.com/systemind-team/sharednet-client/commit/c2b49e16b0534db06f79ae4b6ef5ffad775410db)
with `--workspaces drive` to sync notes between separate copies. That option is absent from 0.1.19, so the goal above
gives each agent its own paths in the shared folder. The original launcher also started a session and passed
its ID to `sharednet --session` before `goal run`.

## What ran outside SharedNet

- **Training.** We ran `uv sync --frozen` and `.venv/bin/python prepare.py --num-shards 10` in the pinned checkout.
  Each line had one H100 (80 GB) and started with two baseline seeds. Leads could probe for 20 seconds before
  spending 300 seconds on a full run. Startup, compilation and evaluation had a separate 240-second allowance.
- **Selection.** Promote a candidate immediately if its seed 1 score beats the current mean by more than half the
  pooled standard deviation across seeds for the same code. Use zero margin until there are two degrees of freedom.
  Rerun on seed 2 and update the mean without undoing the promotion. Rebase pending changes when they merge cleanly
  and try combining the winner with one near miss from the last six hours.
- **Inference.** Codex CLI 0.172.0 used Inkling 2 Small on a separate vLLM server with eight RTX PRO 6000s.
  A custom scheduler let the two leads and the solo agent through immediately. Helpers took turns as the prompt
  cache filled. We did not refresh idle prompts.

These were the settings for each of our two lab workers. They belong to the external training service.

```text
--budget 300 --screen-s 0 --baseline-seeds 2 --overhead-s 240 --paired 0
--accept climb --climb-sd 0.5 --rebase 1 --audit-seeds 2 --compose 1 --probe-s 20
```

**What we saw.** With two H100s and 12 hours each, one Inkling agent tried 137 changes and scored 0.9732.
The team tried 146 and scored 0.9555 with line b, using about 60 times as many tokens including cache reads. Lower is better.
We ran each configuration once and report the best of three team setups. Scores are means over seeds 1–5, including
the two used for team selection. [Full experiment](https://www.wangxisen.com/blogs/after-the-model-ships) ·
[Room replay](https://www.sharednet.ai/monitor/autoresearch-64-agents)

**What did not help.** Reviews caught a bug in the proposal that mattered most, but their scores predicted gains poorly.
In an earlier run, compacting at 32K often left enough history to trigger another compaction immediately. We used 64K here.

**When it does not fit.** If one agent can test every idea as fast as it comes up with it, start with one.
