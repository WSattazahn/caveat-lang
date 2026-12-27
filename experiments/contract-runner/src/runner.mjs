import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual as same} from 'node:util';
import {readFileSync} from 'node:fs';
import {loadContract,generate,replay,runtime,digest,wire} from './model.mjs';

export function invoke({command,args=[],cwd,env,timeout=90000},cases){
  if(!command)throw new Error('A local program is required after --');
  const input=cases.map(({events})=>JSON.stringify({events})).join('\n')+'\n';
  if(Buffer.byteLength(input)>64*1024*1024)throw new Error('Input exceeds 64 MiB. Reduce the budget.');
  const proc=spawnSync(command,args,{cwd,env,windowsHide:true,shell:false,input,encoding:'utf8',timeout,maxBuffer:128*1024*1024});
  // An empty stderr is not an explanation. Fall through to the exit status.
  if(proc.error||proc.status!==0)throw new Error('Adapter failed: '+(proc.error?.message||proc.stderr?.slice(-900)||
    (proc.signal?'signal '+proc.signal:'exit status '+proc.status)));
  const raw=proc.stdout.replace(/\r?\n$/,'');
  const lines=raw?raw.split(/\r?\n/):[];
  if(lines.length!==cases.length)throw new Error('Expected '+cases.length+' output lines, got '+lines.length);
  const replies=lines.map((line,i)=>{
    let trace;
    try {trace=JSON.parse(line);}catch{throw new Error('Invalid JSON at line '+(i+1));}
    if(!Array.isArray(trace)||trace.length!==cases[i].events.length+1)throw new Error('Wrong view count at line '+(i+1));
    for(const v of trace){
      if(!v||typeof v!=='object'||Array.isArray(v)||typeof v.result!=='string')throw new Error('Expected a view with a string result at line '+(i+1));
    }
    return wire(trace);
  });
  return {replies,stderr:proc.stderr.trim().slice(0,1100)};
}

function inspect(c,actual){
  const i=c.expected.findIndex((x,k)=>!same(x,actual[k]));
  const firstDiff=i<0?null:i;
  return {label:c.label??'Sample history',events:c.events,expected:c.expected,actual,firstDiff};
}
export function check(file,adapter,options={}){
  const model=loadContract(file,options);
  if(options.replayHash!==undefined&&options.replayHash!==model.modelHash)
    throw new Error('Replay model mismatch. Use a raw event array to test a different policy deliberately.');
  const suite=generate(model,options.events);
  const {cases}=suite;
  const {replies,stderr}=invoke(adapter,cases);
  let failed=0,first=null;
  const examples=[];
  const reasons=Object.create(null);
  for(const [i,c] of cases.entries()){
    const row=inspect(c,replies[i]);
    if(c.label)examples.push(row);
    if(row.firstDiff===null)continue;
    failed++;
    const j=row.firstDiff;
    const a=row.expected[j],b=row.actual[j];
    const fields=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>!same(a[k],b[k]));
    for(const k of fields)reasons[k]=(reasons[k]??0)+1;
    if(!first||j<first.firstDiff)first={...row,fields};
  }
  let witness=null;
  if(first){
    // Re-run the minimal distinguishing prefix in a fresh process. A state
    // leak across lines is an unstable comparison, not a certified example.
    const j=first.firstDiff;
    const events=first.events.slice(0,j);
    const expected=replay(model,events);
    const actual=invoke(adapter,[{events}]).replies[0];
    if(!same(expected,first.expected.slice(0,j+1))||!same(actual,first.actual.slice(0,j+1)))
      throw new Error('Fresh replay disagreed with batch. Check determinism and per-line reset.');
    witness={label:'First difference',events,expected,actual,fields:first.fields,firstDiff:j};
    const at=examples.findIndex(e=>same(e.events,events));
    if(at>=0)examples.splice(at,1);
    examples.unshift(witness);
  }
  if(!examples.length)examples.push(inspect(cases.at(-1),replies.at(-1)));
  const {cfg}=model;
  return {schema:'caveat-contract/0.1',id:options.id??'contract',
    title:cfg.title??'Contract check',summary:cfg.summary??'',scope:cfg.scope??'',source:cfg.source??'',
    domain:cfg.domain??'general',program:model.program,modelHash:model.modelHash,contractHash:model.specId,
    runtime:runtime.identity,mode:suite.scope,depth:options.events?.length??model.depth,follow:model.follow,
    status:suite.limited?'incomplete':failed?'different':'pass',reason:suite.reason??null,
    completedDepth:suite.completedDepth??null,alphabetSize:model.alphabet.length,
    tested:cases.length,failed,challengeCount:suite.generated,fields:reasons,examples,witness,
    inputHash:digest(JSON.stringify(cases.map(c=>c.events))),observationHash:digest(JSON.stringify(replies)),stderr};
}
export const exitCode=r=>({pass:0,different:1,incomplete:2})[r.status]??2;
export function human(r){
  const msg=[r.title+' / '+r.status.toUpperCase(),
    r.tested+' histories checked, '+r.failed+' with a difference.'];
  if(r.reason)msg.push(r.reason+'. The result is incomplete.');
  if(r.mode==='search')msg.push(r.alphabetSize+' choices, depth limit '+r.depth+', follow '+r.follow+', completed depth '+r.completedDepth+'.');
  else msg.push('Replay only.');
  if(r.witness){
    const {events,expected,actual,fields,firstDiff:i}=r.witness;
    msg.push('Verified prefix: '+JSON.stringify(events),'First difference at step '+i);
    for(const key of fields)msg.push(key+' expected '+(JSON.stringify(expected[i][key])??'<absent>')+' observed '+(JSON.stringify(actual[i][key])??'<absent>'));
  }
  return msg.join('\n');
}
export function html(runs) {
  const t=readFileSync(new URL('./report.html',import.meta.url),'utf8');
  const json=JSON.stringify(JSON.stringify(runs)).replaceAll('<','\\u003c').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
  if(t.split('<!--DATA-->').length!==2)throw new Error('Missing viewer template');
  return t.replace('<!--DATA-->',()=>'<script>window.runs=JSON.parse('+json+');</script>');
}
