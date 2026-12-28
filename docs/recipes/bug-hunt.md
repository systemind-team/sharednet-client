---
name: bug-hunt
description: "Many agents search a repository for bugs, each in its own loop, until all of them say they are done."
flags: "--loop, --rest, --message-routing, --mention-gate, --said-by, --claims"
good_for: "a search where there is always more to find"
tried: "SWE-sweep, five repositories; 1 to 128 GPT-5.6 Luna; one run per repository, two hours"
by: "systemind-team"
---

# A bug hunt

There is no list of bugs to divide. So every agent keeps looking on its own, tells the others what it found, and the run ends
when nobody has anything left.

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent codex --agent codex \
  --loop self --rest 2m \
  --message-routing mentions-only --mention-gate \
  --said-by all --until 'said: DONE' --until 'after: 2h'
```

| Module | Flag | Why |
| --- | --- | --- |
| [Activation](../modules/activation/loop.md) | `--loop self --rest 2m` | nobody waits for a post to go on |
| [Activation](../modules/activation/message-routing.md) | `--message-routing mentions-only` | a finding does not wake a hundred others |
| [Delivery](../modules/delivery/mention-gate.md) | `--mention-gate` | what is addressed to an agent is read before it posts |
| [Stop](../modules/stop/said-by.md) | `--said-by all` | one agent that has run out of ideas does not end it for all |

**What we saw.** One GPT-5.6 Luna fixed 7 bugs in two hours, 16 fixed 16.5 and 128 fixed 22. Our runs had `--claims literal`, the
older rule for when a claim stands. [All numbers and costs](../scaling.md#swe-sweep-find-and-fix-the-bugs-of-a-repository)

**What did not help.** Adding weaker agents to a strong team: four GPT-6 Astra fixed 42 bugs, and 22 with twelve Luna added.
