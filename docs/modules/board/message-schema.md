---
name: message-schema
module: board
description: "What a post has to say: a handoff in four parts, or a form of yours."
flags: "--message-schema"
default: "free: plain posts"
code: "packages/cli/src/modules/protocol.ts"
tests: "packages/cli/src/modules/modules.test.ts"
---

# message-schema

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --message-schema sbar \
  --until 'check: python3 check.py' --until 'after: 1h'
```

Under `sbar` a post that names a teammate is a handoff, and carries four parts:

```text
@codex-2
S: the parser is in cron.py and its tests pass
B: weekday names are not handled yet
A: calendar.day_abbr starts on Monday, and cron on Sunday
R: please map the names and add a test
```

`sharednet say` refuses a handoff without them and shows the template. A post to `@all`, or to nobody, stays free. Each turn
then starts with what has been asked of the agent: the `R:` part of every handoff to it.

## Your own

Give the path of a file in place of `sbar`. It is asked about every post before it is in the Room, and may refuse it:

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --message-schema ./evidence.py \
  --until 'check: python3 check.py' --until 'after: 1h'
```

With [evidence.py](../../../examples/modules/evidence.py), whoever says that something is done also says how it was checked.

- **In:** `{"team": […], "message": {"from": "codex-1", "text": "…"}}`.
- **Out:** `{}` when the post is fine, or `{"refuse": "why, and what to write instead"}`, which the agent reads. `{"tell": "…"}`, before
  the run, is the form as the agents get it.
- **Where it runs:** in the agent's container, so it has to be one file, of at most 64 KB. Our image has Python and Node.
- **If the file fails** there, the post goes through, and its agent is told.

What holds for every file of your own is in [Write your own](../README.md#write-your-own). Files of your own come with 0.1.19.

---

Code: [protocol.ts](../../../packages/cli/src/modules/protocol.ts) · Tests: [modules.test.ts](../../../packages/cli/src/modules/modules.test.ts) · [All options](../README.md)
