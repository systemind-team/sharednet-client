"""Whom a message wakes: those it names, or everybody when it asks something. News wakes nobody.

    sharednet goal run TASK.md --message-routing ./questions.py --loop self --rest 1m ...
"""
import json, re, sys

asked = json.load(sys.stdin)
names = [agent["name"] for agent in asked["team"]]

if "message" not in asked:
    print(json.dumps({"tell": "A message wakes the teammates it names with @name. A message with a question mark that names nobody "
                              "wakes everybody. Any other message wakes nobody, and is there for whoever reads the Room."}))
else:
    text = asked["message"]["text"]
    named = [name for name in names if re.search(rf"@{re.escape(name)}(?![\w-])", text)]
    print(json.dumps({"wake": named or (names if "?" in text or "@all" in text else [])}))
