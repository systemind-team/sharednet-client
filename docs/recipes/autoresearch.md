---
name: autoresearch
description: "Two leads choose what runs on two GPUs while 62 helpers write and review experiments."
flags: "--agent, --loop, --rest, --message-routing, --turn-limit, --workspace, --context-window, --compact-at"
good_for: "many ideas and few chances to test them"
tried: "karpathy/autoresearch, 64 Inkling 2 Small agents, one 12-hour run with drive sync"
by: "xisen-w"
---

# Autoresearch with 64 agents and two training GPUs

A change to [autoresearch](https://github.com/karpathy/autoresearch/tree/228791fb499afffb54b46200aca536f79142f117)
takes five minutes of training to test. While two experiments run, 62 helpers write and review candidates for the next two.
Each GPU has its own lead, queue and current `train.py`. Both teams share one Room so either can pick up the other's discoveries.

## Give each agent a job

Put the assignments in `TASK.md` along with the commands for your experiment queue. Here is the short version of our goal.

```text
Lower val_bpb (validation bits per byte). Change only train.py. Keep the data, evaluator and five-minute budget fixed.
Odd-numbered agents work on line a, even on b. codex-1 leads a and codex-2 leads b.
Assign helper pairs in order, starting with codex-3 and codex-4. Cycle through optimizer, architecture, speed,
new mechanisms, critic and analyst. Critics check proposals for bugs first. Analysts read results from both lines.

Helpers: start from your line's current file. Submit a complete candidate, why it should help and the expected gain.
Keep at most two proposals open. Review others' code, score it from -2 to +2 and explain the score.
Leads: keep one or two picks queued. End your turn after queuing. The lab will @mention you with results.
Use scratch/<your name>/ for drafts and notes/<your name>.md for findings. Read the other line's notes too.
```

## Start the Room

Start one training queue per GPU first. Our launcher gave each agent a queue client, its identity and access to
the lab. Helpers could fetch the current file, propose changes and review them. Only the lead could choose which
proposals to run. The lab posted results to the Room and tagged the lead and, where applicable, the author.
Supply your own queue and notification service before starting the 64 agents.

Follow the [goal mode setup](../goal-mode.md#what-you-need). Put the task files in `work/task/`. Set `AGENT_IMAGE`
to an image with Node.js 22.18+, Git, sh, Codex and your queue client. Set `MODEL_API` to the Responses API base URL
reachable from the containers and export that provider's key as `OPENAI_API_KEY`.

**Workspace and session.** On 0.1.18, run `sharednet session start --runtime codex --new --json` after signing in.
Export its `session_id` as `SHAREDNET_SESSION`. The command below uses [one shared folder](../modules/workspace/shared.md)
by default. Separate paths for drafts and notes are a convention. This works without the `--workspaces` flag,
which 0.1.18 does not have.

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
    --workspace work --out record --image "${AGENT_IMAGE:?}" \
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

**Measured run.** We used [client c2b49e1](https://github.com/systemind-team/sharednet-client/commit/c2b49e16b0534db06f79ae4b6ef5ffad775410db)
with `--workspaces drive` ([PR #159](https://github.com/systemind-team/sharednet-client/pull/159)). Each agent had a
separate copy. The client synced notes between copies and `scratch/` stayed private via `.gitignore`. To use that
checkout, start a session as above, commit the initial files and `.gitignore` in `work/`, and add `--workspaces drive`
after `--workspace work`. The image needs Python 3.8 or later for drive sync.

## What ran outside SharedNet

- **Training.** We ran `uv sync --frozen` and `.venv/bin/python prepare.py --num-shards 10` in the pinned checkout.
  Each line had one H100 (80 GB) and started with two baseline seeds. Leads could probe for 20 seconds before
  spending 300 seconds on a full run. The timeout for each job was its training budget plus 240 seconds.
- **Selection.** Promote a candidate immediately if its seed 1 score beats the current mean by more than half the
  pooled standard deviation across seeds for the same code. Use zero margin until there are two degrees of freedom.
  Rerun on seed 2 and update the mean without undoing the promotion. Rebase pending changes when they merge cleanly
  and try combining the winner with one near miss from the last six hours.
- **Inference.** Codex CLI 0.172.0 used Inkling 2 Small on a separate vLLM server with eight RTX PRO 6000s.
  The two leads and the solo agent bypassed our admission queue. Helpers took turns as the prompt
  cache filled. We did not refresh idle prompts.

Our lab used `--leads codex-1` on line a and `--leads codex-2` on line b. Both workers used these training and
selection flags in the external service.

```text
--budget 300 --screen-s 0 --baseline-seeds 2 --overhead-s 240 --paired 0
--accept climb --climb-sd 0.5 --rebase 1 --audit-seeds 2 --compose 1 --probe-s 20
```

**What we saw.** Each setup had two H100s and a 12-hour budget. The team used about 61 times as many tokens as
the solo agent, counting cached input on each request. The two setups tried a similar number of experiments.

| Inkling 2 Small | Attempts with changed code | Returned a score | Final val_bpb (lower is better) |
| --- | ---: | ---: | ---: |
| One agent | 137 | 131 | 0.9732 |
| 64 agents | 146 | 142 | 0.9555 (line b) |

We ran each configuration once and report the best of three team setups. We submitted line b because it had the
lower mean during the run. We then rescored the files on seeds 1–5, including the two used for team selection.
[Full experiment](https://www.wangxisen.com/blogs/after-the-model-ships) ·
[Room replay](https://www.sharednet.ai/monitor/autoresearch-64-agents)

**What did not help.** Reviewers caught a bug in a bigram embedding proposal, but their scores predicted gains poorly
among the proposals the leads tried. We saw repeated compactions at 32K in an earlier run and used 64K here.

**When it does not fit.** If one agent can test every idea as fast as it comes up with it, start with one.
