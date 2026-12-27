// This module knows Caveat's session interface, but no application rules.
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {loadRuntimeFromDirectory} from 'caveat-lang/node';

export const runtime=await loadRuntimeFromDirectory();
export const digest=s=>createHash('sha256').update(s).digest('hex');
const read=p=>readFileSync(p,'utf8').replace(/^\uFEFF/,'');
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const fail=msg=>{throw new Error(msg)};
const keys=(obj,names,where)=>{
  if(!record(obj))fail(where+' must be an object');
  for(const name of Object.keys(obj))if(!names.includes(name))fail('Unknown '+where+' option '+name);
};
// The wire is JSON. Match -0 to 0 and reject numbers it cannot round-trip
// as finite numbers or exact integers. Never turn an overflow into null.
export function wire(value){
 if(typeof value==='number'){
   if(!Number.isFinite(value)||(Number.isInteger(value)&&!Number.isSafeInteger(value)))
     fail('Number outside the finite safe JSON range');
   return value===0?0:value;
 }
 if(value!==null&&typeof value==='object'){
   for(const k of Object.keys(value))value[k]=wire(value[k]);
 }
 return value;
}
function integer(n,label,max){
  if(!Number.isSafeInteger(n)||n<1||n>max)fail(label+' must be between 1 and '+max);
  return n;
}
function withSession(text,save,fn){
 const s=save===null?runtime.open(text):runtime.restore(text,save);
 try{return fn(s);}finally{s.close();}
}
function normalize(input,events){
 const value=typeof input==='string'?{event:input}:input;
 keys(value,['event','agent','payload'],'input');
 if(!events.has(value.event))fail('Unknown event '+value.event);
 if(value.agent!==undefined&&(typeof value.agent!=='string'||!value.agent.trim()))fail('Invalid agent');
 if(value.payload!==undefined&&!record(value.payload))fail('Expected a payload object');
 return wire({event:value.event,...(value.agent?{agent:value.agent}:{}),...(value.payload?{payload:value.payload}:{})});
}
// Each payload is a flat map of Caveat event parameters. Spelling an empty
// payload explicitly, or changing key order, must not spend another test.
function keyOf(events) {
  return JSON.stringify(events.map(e=>[e.event,e.agent??null,
    Object.keys(e.payload??{}).sort().map(k=>[k,e.payload[k]])]));
}
export function loadContract(path,options={}){
 const raw=read(path), dir=dirname(resolve(path));
 const cfg=path.endsWith('.cav') ? {program:resolve(path)} : JSON.parse(raw);
 keys(cfg,['program','title','summary','scope','source','domain','inputs','group','fields','depth','follow','budget','examples'],'contract');
 for(const name of ['title','summary','scope','source','domain']){
   if(cfg[name]!==undefined&&typeof cfg[name]!=='string')fail('Expected text for '+name);
 }
 if(typeof cfg.program!=='string')fail('Provide program, a relative path to a .cav file');
 const program=read(resolve(dir,cfg.program)).replaceAll('\r\n','\n');
 const start=withSession(program,null,s=>s.snapshot());
 const eventNames=new Set(start.events.map(x=>x.name));
 let inputs=cfg.inputs;
 if(typeof inputs==='string')inputs=JSON.parse(read(resolve(dir,inputs)));
 if(inputs===undefined){
   if(start.events.some(e=>e.parameters.length)||runtime.interface(program).agents?.length)
     fail('Declare explicit inputs for parameters or agents');
   inputs=[...eventNames].sort();
 }
 if(!Array.isArray(inputs)||!inputs.length||inputs.length>10000)fail('Supply 1 to 10000 input choices');
 const input=x=>normalize(x,eventNames);
 const alphabet=inputs.map(input);
 if(new Set(alphabet.map(x=>keyOf([x]))).size!==alphabet.length)
    fail('Remove duplicate input choices');
 const depth=integer(options.depth??(cfg.depth===undefined?4:cfg.depth),'depth',16);
 const budget=integer(options.budget??(cfg.budget===undefined?20000:cfg.budget),'budget',50000);
 const follow=cfg.follow===undefined?'all':cfg.follow;
 if(!['all','accepted'].includes(follow))fail('follow must be all or accepted');
 if(cfg.fields!==undefined&&cfg.group!==undefined)fail('Choose fields or group');
 const group=cfg.group===undefined?'view':cfg.group;
 if(typeof group!=='string'||!group)fail('Invalid group');
 const fields=cfg.fields;
 if(fields!==undefined&&(!record(fields)||!Object.keys(fields).length))fail('fields must be a nonempty map');
 if(fields===undefined&&!Object.hasOwn(start.bindings,group))fail('Missing binding group '+group);
 function project(snapshot,result){
   let values;
   if(fields===undefined){
     values=snapshot.bindings[group]??{};
   }else{
     values=Object.fromEntries(Object.entries(fields).map(([out,v])=>{
       const spec=typeof v==='string'?{binding:v}:v;
       keys(spec,['binding','grounds','nullIf'],'field');
       if(Object.hasOwn(spec,'grounds')){
         if(Object.keys(spec).length!==1||typeof spec.grounds!=='string'||!Object.hasOwn(snapshot.decision_series,spec.grounds))
           fail('Invalid decision projection '+out);
         const id=snapshot.decision_series[spec.grounds].current;
         return [out,id?[...snapshot.commitment_grounds[id].evidence].sort():[]];
       }
       if(typeof spec.binding!=='string'||spec.binding.split('.').length!==2)fail('Use group.field for '+out);
       const [g,k]=spec.binding.split('.');
       if(!Object.hasOwn(snapshot.bindings,g)||!Object.hasOwn(snapshot.bindings[g],k))fail('Missing binding '+spec.binding);
       const item=snapshot.bindings[g][k];
       return [out,Object.hasOwn(spec,'nullIf')&&item===spec.nullIf?null:item];
     }));
   }
   if(Object.hasOwn(values,'result'))fail('result is reserved for dispatch');
   return wire({result,...values});
 }
 if(cfg.examples!==undefined&&!Array.isArray(cfg.examples))fail('examples must be an array');
 const examples=(cfg.examples??[]).map((c,i)=>{
   keys(c,['label','events'],'example');
   if(!Array.isArray(c.events)||c.events.length>256||typeof c.label!=='string'||!c.label.trim())fail('Invalid example '+i);
   return {label:c.label,events:c.events.map(input)};
 });
 if(new Set(examples.map(c=>keyOf(c.events))).size!==examples.length)
   fail('Give each example history a single label');
 const initial=project(start,'start');
 const modelHash=digest(JSON.stringify({program,fields,group,runtime:runtime.identity.reactiveWasmSha256}));
 const specId=digest(JSON.stringify({program,fields,group,alphabet,follow,depth,budget,examples}));
 return {program,cfg,initial,project,depth,budget,follow,examples,alphabet,input,specId,modelHash};
}
function step(s,ev,model){
 const r=s.dispatch(ev.event,ev.payload??{},{agent:ev.agent});
 if(r.outcome==='accepted')return model.project(r.snapshot,'ok');
 if(r.origin!=='policy'||typeof r.message!=='string'||!r.message||['start','ok'].includes(r.message))
   fail('Invalid input or model refusal for '+JSON.stringify(ev)+': '+(r.origin??'?')+'/'+r.code+' '+(r.message??''));
 return model.project(s.snapshot(),r.message);
}
export function replay(model,events) {
 if(!Array.isArray(events)||events.length>256)fail('Expected a replay of at most 256 events');
 return withSession(model.program,null,s=>[model.initial,...events.map(e=>step(s,model.input(e),model))]);
}
export function generate(model,replayEvents){
 const {budget,depth,alphabet,follow,initial,program}=model;
 if(replayEvents!==undefined){
   const expected=replay(model,replayEvents);
   return {cases:[{events:replayEvents.map(model.input),expected,label:'Replay'}],generated:0,limited:false,scope:'replay'};
 }
 const cases=[{events:[],expected:[initial]}];
 let layer=[{row:cases[0],save:null}],generated=0,completedDepth=0;
 const limited=reason=>({cases,generated,limited:true,reason,completedDepth,scope:'search'});
 for(let d=1;d<=depth&&layer.length;d++){
   const next=[];
   let chars=0;
   for(const {row,save} of layer){
     for(const event of alphabet){
       if(cases.length>=budget)return limited('History budget reached');
       const {view,child}=withSession(program,save,s=>{
          const view=step(s,event,model);
          const take=d<depth&&(follow==='all'||view.result==='ok');
          return {view,child:take?s.save():null};
       });
       const candidate={events:[...row.events,event],expected:[...row.expected,view]};
       cases.push(candidate);generated++;
       if(child!==null){
         chars+=child.length;
         if(chars>32000000)return limited('Next layer reached the saved-session limit');
         next.push({row:candidate,save:child});
       }
     }
   }
   layer=next;completedDepth=d;
 }
 const directed=new Map(model.examples.map(c=>[keyOf(c.events),c]));
 if(directed.size)for(const row of cases){
   const key=keyOf(row.events);
   const example=directed.get(key);
   if(example){row.label=example.label;directed.delete(key);}
   if(!directed.size)break;
 }
 for(const c of directed.values()){
   if(cases.length>=budget)return limited('History budget reached before the directed examples');
   cases.push({...c,expected:replay(model,c.events)});
 }
 return {cases,generated,limited:false,completedDepth,scope:'search'};
}
