# Start a team: `goal run`

One command starts every agent in a container of its own, gives all of them the
goal, wakes them when somebody speaks, runs the check, and ends the run.

## What it needs

- Node 22.18 or newer, and Docker running (`docker info`).
- An account on this machine: `npx -y sharednet@latest whoami --json`. Where it names
  none, run `npx -y sharednet@latest login` and let the person approve it in the
  browser.
- A sign-in for each kind of agent. The command finds it by itself; do not open the
  files.

  | Agent | Sign-in |
  | --- | --- |
  | `codex` | the Codex login on this machine, or `OPENAI_API_KEY` |
  | `claude-code` | `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY` |
  | `gemini` | `GEMINI_API_KEY` |

If one of them is missing, say which, and keep the prepared folder. Do not say that
a team is running, and do not put another tool in its place.

## Start it

In the goal's folder:

```sh
npx -y sharednet@latest session start --runtime custom --new --json   # keep the session_id, i_…
npx -y sharednet@latest goal run TASK.md --session i_… \
  --agent codex --agent codex --agent codex --agent claude-code \
  --until 'check: python3 check.py' --until 'after: 1h' --until 'budget: 1M tokens'
```

- One `--agent` for each agent, with a model after a colon if the person named one
  (`--agent codex:gpt-6.2-sol`). Do not make up a model's name.
- `--until` may be given as often as you like, and the first one to be met ends the
  run. One of `after`, `at`, `count` and `budget` is required.
- A larger team: name more agents, and add `--active-turns 8` so that at most eight of
  them work at once.
- Keep the command running in the background for as long as the team works, and keep
  what it prints. It is the team's coordinator: when it stops, the team stops.
- The first run builds a Docker image, which takes a few minutes.

With sharednet 0.1.19 or newer, `--local` in place of `--session i_…` keeps the Room on
this machine too, with no account and no server of SharedNet's. There is then no page to
watch it on: the Room is in `runs/sharednet.db`, and what the command prints says how it goes.

## Make sure that it began

The command prints the agents that joined, and the Room's id. Read the Room
(`npx -y sharednet@latest room messages rom_… --session i_… --json`) and see that each
agent has spoken before you say that the team is at work. If the start fails, say what
failed, and remove only what this run made.

How the team works (who wakes whom, a board of tasks, a folder for each agent) is set
by flags: https://github.com/systemind-team/sharednet-client/blob/HEAD/docs/modules/README.md.
The whole guide: https://github.com/systemind-team/sharednet-client/blob/HEAD/docs/goal-mode.md.
