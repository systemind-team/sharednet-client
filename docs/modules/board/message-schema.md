---
name: message-schema
module: board
description: "A handoff to a teammate has to say what is needed, in four parts."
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

---

Code: [protocol.ts](../../../packages/cli/src/modules/protocol.ts) · Tests: [modules.test.ts](../../../packages/cli/src/modules/modules.test.ts) · [All options](../README.md)
