"""What a message has to say: whoever says that something works also says how it was checked.

    sharednet goal run TASK.md --message-schema ./evidence.py ...
"""
import json, re, sys

asked = json.load(sys.stdin)
FORM = "Checked: <the command you ran> -> <what it printed>"

if "message" not in asked:
    print(json.dumps({"tell": f"When you say that something is done, fixed or passes, add a line on how you checked it: {FORM}. "
                              "`sharednet say` refuses the message without it. A bare DONE needs none."}))
else:
    text = asked["message"]["text"].strip()
    claims = re.search(r"\b(done|finished|fixed|passes|passing|works)\b", text, re.I) and text != "DONE"
    if claims and "checked:" not in text.lower():
        print(json.dumps({"refuse": f"You say that something is ready. Add how you checked it: {FORM}"}))
    else:
        print("{}")
