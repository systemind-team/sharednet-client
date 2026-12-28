"""Who hears whom, as a tree: the first agent leads, and each agent talks with its lead and with its own team below it.

    sharednet goal run TASK.md --topology ./tree.py ...      two below each agent
    sharednet goal run TASK.md --topology ./tree.py:3 ...    three
"""
import json, sys

names = [agent["name"] for agent in json.load(sys.stdin)["team"]]
below = int(sys.argv[1]) if len(sys.argv) > 1 else 2

reaches = {name: [] for name in names}
for i in range(1, len(names)):
    lead, agent = names[(i - 1) // below], names[i]
    reaches[lead].append(agent)
    reaches[agent].append(lead)

print(json.dumps({"reaches": reaches}))
