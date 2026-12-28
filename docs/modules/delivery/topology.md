---
name: topology
module: delivery
description: "Who hears whom: islands, or any graph that a file of yours draws."
flags: "--topology"
default: "all: everybody hears everybody"
code: "packages/cli/src/modules/topology.ts, packages/cli/src/modules/own.ts"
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

Give the path of a file in place of a name. It is asked once, with the team, and answers whom each agent's posts reach. This one
is a ring, where each agent talks to the next:

```python
import json, sys

names = [agent["name"] for agent in json.load(sys.stdin)["team"]]
print(json.dumps({"reaches": {name: [names[(i + 1) % len(names)]] for i, name in enumerate(names)}}))
```

Look at it first, which starts no agent, then use it:

```
sharednet goal topology ./ring.py --agents 4
sharednet goal run TASK.md --topology ./ring.py --agent codex --agent codex --agent claude-code ...
```

- **It answers for everybody.** An agent that reaches nobody has an empty list.
- **The rest stays as it is.** `@name` and `[share]` still reach anybody, and the runner's lines reach everyone.
- **The agents are told** whom they reach and whom they hear. In a team of up to 16, they also get the whole map.

[examples/modules/tree.py](../../../examples/modules/tree.py) is a tree with a lead. What holds for every file of your own is in
[Write your own](../README.md#write-your-own). Files of your own come with 0.1.19.

---

Code: [topology.ts](../../../packages/cli/src/modules/topology.ts), [own.ts](../../../packages/cli/src/modules/own.ts) · Tests: [modules.test.ts](../../../packages/cli/src/modules/modules.test.ts) · [All options](../README.md)
