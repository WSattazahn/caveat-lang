#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {check,human,html,exitCode} from './src/runner.mjs';

const help=`caveat-contract CONTRACT.json|MODEL.cav [options] -- EXECUTABLE [ARG ...]
  --depth N           Maximum generated history length (1..16)
  --budget N          Maximum submitted histories, including empty (1..50000)
  --replay FILE       Replay one event array or a JSON report with a witness
  --json              Print the full result as JSON
  --out FILE          Create a JSON report (new file only)
  --html FILE         Create an offline replay (new file only)
  --help              Show usage
The adapter reads one {"events":[...]} request per line and returns one JSON
array containing the starting view and every resulting view per line.
Pass=0, difference=1, incomplete search or error=2. Counts are bounded.`;
const argv=process.argv.slice(2);
const i=argv.indexOf('--');
const opts=i<0?argv:argv.slice(0,i);
const flag={type:'boolean'},str={type:'string'};
try{
  const {values:v,positionals}=parseArgs({args:opts,allowPositionals:true,options:{
    help:flag,json:flag,depth:str,budget:str,replay:str,out:str,html:str}});
  if(v.help)console.log(help);
  else{
    if(positionals.length!==1||i<0||!argv[i+1])throw new Error(help);
    const settings={};
    for(const key of ['depth','budget'])if(v[key]!==undefined)settings[key]=Number(v[key]);
    if(v.replay!==undefined){
      if(v.depth!==undefined||v.budget!==undefined)throw new Error('Replay does not take search limits');
      const obj=JSON.parse(readFileSync(v.replay,'utf8').replace(/^\uFEFF/,''));
      if(!Array.isArray(obj)){
        if(typeof obj?.modelHash!=='string')throw new Error('Expected a report with modelHash or a raw event array');
        settings.replayHash=obj.modelHash;
      }
      settings.events=Array.isArray(obj)?obj:obj?.witness?.events;
      if(!Array.isArray(settings.events))throw new Error('Replay requires an event array or report with a witness');
    }
    const report=check(positionals[0],{command:argv[i+1],args:argv.slice(i+2)},settings);
    const data=JSON.stringify(report,null,2);
    if(v.out!==undefined)writeFileSync(v.out,data+'\n',{flag:'wx'});
    if(v.html!==undefined)writeFileSync(v.html,html([report]),{flag:'wx'});
    console.log(v.json?data:human(report));
    process.exitCode=exitCode(report);
  }
}catch(e){
  if(opts.includes('--json'))console.log(JSON.stringify({status:'incomplete',reason:e.message}));
  else console.error(e.message);
  process.exitCode=2;
}
