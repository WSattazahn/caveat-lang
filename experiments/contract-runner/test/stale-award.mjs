// Detection control. Change one field in an otherwise correct reply.
import {createInterface} from 'node:readline';
import {run} from '../examples/photo/heat.mjs';

for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  const events = JSON.parse(line).events.map(step => step.event);
  const views = run(events);
  for (const view of views) {
    if (view.status === 'review') view.points = 10;
  }
  console.log(JSON.stringify(views));
}
