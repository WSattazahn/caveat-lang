import {createInterface} from 'node:readline';
import {run} from './heat.mjs';
for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
  const events=JSON.parse(line).events.map(step=>step.event);
  console.log(JSON.stringify(run(events)));
}
