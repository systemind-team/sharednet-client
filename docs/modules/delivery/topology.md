---
name: topology
module: delivery
description: "Who hears whom: islands, or any graph that a small program of yours draws."
flags: "--topology"
default: "all: everybody hears everybody"
code: "packages/cli/src/modules/topology.ts"
tests: "packages/cli/src/modules/modules.test.ts"
---

# topology

```sh
sharednet goal run TASK.md --agent codex --agent codex --agent claude-code \
  --topology islands:2 \
  --until 'check: python3 check.py' --until 'after: 1h'
```

**`islands:<K>`** deals the agents round-robin into K islands. A post reaches the sender's own island. It crosses to the
others only when it names someone there with `@name`, or starts with `[share]`. The runner's lines reach everyone, and
`sharednet read` still shows every post.

## Your own

A topology is a small program, in any language. It reads the team from standard input and prints
whom each agent's posts reach. This one is a ring, where each agent talks with the next:

```python
import json, sys

names = [agent["name"] for agent in json.load(sys.stdin)]
print(json.dumps({name: [names[(i + 1) % len(names)]] for i, name in enumerate(names)}))
```

Look at it first, which starts no agent, then use it:

```
sharednet goal topology ./ring.py --agents 4
sharednet goal run TASK.md --topology ./ring.py --agent codex --agent codex --agent claude-code ...
```

- **In:** `[{"name": "codex-1", "model": "gpt-6-luna"}, ...]`, in the order of `--agent`. What follows a colon, as in
  `./tree.py:3`, is the program's first argument.
- **Out:** `{"codex-1": ["codex-2"], ...}`, with every agent in it. An agent that reaches nobody has an empty list.
- **The rest stays as it is:** `@name` and `[share]` still reach anybody, the runner's lines reach everyone, and each
  agent is told in its first prompt whom it reaches and whom it hears. In a team of up to 16, it also gets the whole map.
- **When it runs:** once, on your machine, before the Room opens. A mistake in it stops the run there. It is given no keys, but it
  is a program: read one that you got from somebody else before you run it.
- **In the record:** `episode.json` has what it said, and the hash of the file.

[examples/topologies/tree.py](../../../examples/topologies/tree.py) is a tree with a lead. Programs of your own come with
0.1.19.

---

Code: [topology.ts](../../../packages/cli/src/modules/topology.ts) · Tests: [modules.test.ts](../../../packages/cli/src/modules/modules.test.ts) · [All options](../README.md)
