"""JSON Lines adapter. The port itself has no Caveat dependency."""
import json
import sys
from heat import run

for line in sys.stdin:
    events = [step['event'] for step in json.loads(line)['events']]
    print(json.dumps(run(events), separators=(',', ':')))
