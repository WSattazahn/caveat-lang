import test,{afterEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadContract,generate,runtime,wire} from '../src/model.mjs';
import {check,html,invoke} from '../src/runner.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const folder=mkdtempSync(join(tmpdir(),'cav-contract-'));
const path=x=>join(folder,x);
const file=(n,v)=>{writeFileSync(path(n),v);return path(n)};
const cfg=(x={})=>file('spec.json',JSON.stringify({program:'counter.cav',depth:2,...x}));
const model=file('counter.cav','event add; event halt; state x = 0; on add set x = x + 1; on halt reject "hold"; bind view.count = x;');
const fake=file('test.mjs',`
import {readFileSync} from 'node:fs';
const mode=process.argv[2];
const lines=readFileSync(0,'utf8').trim().split(/\\r?\\n/);
for(const line of lines){
 const {events}=JSON.parse(line);
 let count=0;
 const start={result:'start',count:mode==='initial'?1:0};
 const views=events.map(({event})=>{
   if(event==='halt'){const v={result:'hold',count};if(mode==='leak')count++;return v;}
   count++;
   const v={result:'ok',count:mode==='wrong'||(mode==='batch'&&lines.length>1)?37:count};
   if(mode==='extra')v.detail=0;
   return v;
 });
 console.log(JSON.stringify([start,...views]));
}
`);
const app=(mode='same')=>({command:process.execPath,args:[fake,mode]});
const cli=(args,mode='same')=>spawnSync(process.execPath,['cli.mjs',...args,'--json','--',process.execPath,fake,mode],{cwd:root,encoding:'utf8'});
afterEach(()=>assert.equal(runtime.openSessions,0));
after(()=>rmSync(folder,{recursive:true,force:true}));

test('bare Caveat file includes empty state, repetitions and post-refusal words',()=>{
 const r=check(model,app(),{depth:3});
 assert.deepEqual([r.status,r.tested,r.challengeCount],['pass',15,14]);
});
test('default search detects a hidden mutation on a rejected event',()=>{
 const r=check(cfg(),app('leak'));
 assert.deepEqual(r.witness.events.map(e=>e.event),['halt','add']);
 assert.equal(check(cfg({follow:'accepted'}),app('leak')).tested,5);
 assert.equal(check(cfg({follow:'accepted'}),app('leak')).status,'pass');
});
test('extra field and wrong values count, key order does not',()=>{
 assert.equal(check(cfg(),app('wrong')).failed,4);
 assert.deepEqual(check(cfg(),app('extra')).witness.fields,['detail']);
});
test('initial divergence has an empty verified prefix',()=>{
 const r=check(cfg(),app('initial'));
 assert.deepEqual(r.witness.events,[]);
 assert.equal(r.failed,7);
});
test('budget truncation is incomplete even if a witness exists',()=>{
 for(const mode of ['same','wrong'])assert.equal(check(cfg({budget:3}),app(mode)).status,'incomplete');
 assert.equal(check(cfg({budget:7}),app()).status,'pass');
});
test('named examples use fresh sessions, including longer and duplicate paths',()=>{
 const r=check(cfg({examples:[{label:'long',events:['add','add','add']},{label:'base',events:['add']}]}),app());
 assert.equal(r.tested,8);assert.equal(r.examples.length,2);assert.equal(r.examples[1].actual.at(-1).count,3);
});
test('unreproducible batch-only failures are errors',()=>assert.throws(()=>check(cfg(),app('batch')),/Fresh replay/));
test('unknown keys, wrong event names and duplicate choices fail',()=>{
 for(const c of [{depht:2},{follow:'few'},{inputs:[]},{inputs:['bad']},{inputs:['add','add']},{depth:0},{fields:{x:'v.bad'}}])
   assert.throws(()=>loadContract(cfg(c)));
});
test('parameters require explicit payloads and invalid inputs fail closed',()=>{
 file('amount.cav','event set_x n min 1 max 2; state x = 0; on set_x set x = n; bind view.count = x;');
 assert.throws(()=>loadContract(path('amount.cav')),/explicit/);
 const query=n=>generate(loadContract(cfg({program:'amount.cav',inputs:[{event:'set_x',payload:{n}}]})));
 assert.equal(query(2).cases[1].expected[1].count,2);
 assert.throws(()=>query(3),/Invalid input/);
});
test('signed zero agrees on the wire and overflow cannot become null',()=>{
 const p=file('zero.cav','event add; bind view.count = -1 * 0;');
 assert.equal(check(p,app(),{events:[]}).status,'pass');
 assert.deepEqual(wire({foo:[-0]}),{foo:[0]});
 assert.throws(()=>wire({a:1e400}),/safe/);
 assert.throws(()=>wire({x:9007199254740992}),/safe/);
});
test('catches invalid adapters and nonzero exits',()=>{
 for(const code of ['process.exit(1)','console.log("bad")','console.log("[]")','console.log("[{}]")','console.log("[]\\n[]")'])
   assert.throws(()=>invoke({command:process.execPath,args:['-e',code]},[{events:[]}]));
});
test('a nonzero exit with no stderr still names its exit status',()=>{
 assert.throws(()=>invoke({command:process.execPath,args:['-e','process.exit(3)']},[{events:[]}]),/Adapter failed: exit status 3$/);
});
test('CLI emits 0, 1, 2 and accepts saved replays on the same model',()=>{
 const p=cfg();const out=path('delta.json');
 assert.equal(cli([p]).status,0);
 assert.equal(cli([p,'--budget','1']).status,2);
 assert.equal(cli([p,'--out',out],'leak').status,1);
 const replay=cli([p,'--replay',out]);
 assert.equal(replay.status,0);
 assert.equal(JSON.parse(replay.stdout).tested,1);
 assert.equal(cli([p,'--out',out]).status,2);
 const other=file('other.cav',readFileSync(model,'utf8').replace('+ 1','+ 2'));
 assert.equal(cli([other,'--replay',out]).status,2);
});
test('reports escape embedded markup',()=>{
 const r=check(cfg({title:'</script><script>oops</script>'}),app());
 const page=html([r]);
 assert.equal(page.includes('<script>oops'),false);
 assert.ok(page.includes('window.runs='));
});
test('original JS and Python adapters agree on public fields and grounds',()=>{
 const path=join(root,'examples/photo/contract.json');
 for(const adapter of [{command:process.execPath,args:['examples/photo/adapter.mjs']},{command:process.env.PYTHON??'python',args:['-B','examples/photo/adapter.py']}]){
  const r=check(path,{...adapter,cwd:root},{depth:2});
  assert.equal(r.status,'pass');
  assert.deepEqual(r.examples.at(-1).actual.at(-1).grounds,['audit','photo@2']);
 }
});
test('heat.py also works on its own as an adapter',()=>{
 const adapter={command:process.env.PYTHON??'python',args:['-B','examples/photo/heat.py'],cwd:root};
 assert.equal(check(join(root,'examples/photo/contract.json'),adapter,{depth:2}).status,'pass');
});
test('strict check accepts the Photo Finish program',()=>{
 const r=spawnSync(process.execPath,['node_modules/caveat-lang/bin/caveat.mjs','check','--strict','examples/photo/steward.cav'],{cwd:root,encoding:'utf8'});
 assert.equal(r.status,0,r.stderr);
});
test('a directed example with reordered payload keys needs no second budget slot',()=>{
 file('two.cav','event add a min 1 max 2, b min 1 max 2; bind view.n = 0;');
 const suite=generate(loadContract(cfg({program:'two.cav',depth:1,budget:2,
   inputs:[{event:'add',payload:{a:1,b:2}}],
   examples:[{label:'pair',events:[{event:'add',payload:{b:2,a:1}}]}]})));
 assert.equal(suite.limited,false);
 assert.equal(suite.cases[1].label,'pair');
});
test('null options, ambiguous labels and blank labels fail',()=>{
 for(const key of ['depth','budget','group','follow','title','scope']){
   assert.throws(()=>loadContract(cfg({[key]:null})));
 }
 const c={label:'one',events:['add']};
 assert.throws(()=>loadContract(cfg({examples:[c,{label:'two',events:[{event:'add',payload:{}}]}]})));
 assert.throws(()=>loadContract(cfg({examples:[{...c,label:' '}]})));
});
test('exported HTML preserves every JSON key, including __proto__',()=>{
 const result=check(cfg({fields:{['__proto__']:'view.count'}}),app());
 const body=html([result]).split('<script>window.runs=JSON.parse(')[1].split(');</script>')[0];
 const [saved]=JSON.parse(JSON.parse(body));
 assert.equal(Object.hasOwn(saved.witness.expected[0],'__proto__'),true);
 assert.equal(saved.witness.expected[0].__proto__,0);
});
test('each allowed sender is its own choice',()=>{
 file('sender.cav','agent a sends add; agent b sends add; event add; bind view.n = 0;');
 const inputs=['a','b'].map(agent=>({event:'add',agent}));
 const suite=generate(loadContract(cfg({program:'sender.cav',depth:1,inputs})));
 assert.deepEqual(suite.cases.slice(1).map(c=>c.events[0].agent),['a','b']);
});
