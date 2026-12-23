import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { execSync } from 'node:child_process';
import { REPO, fromRepo } from '../config.mjs';
const { mountName, toolDefinitions, runMcpServer } = await fromRepo('packages/pikelet/src/mcp.mjs');
const { shapeNote, standingNotes, initJournal, reviewNotes } = await fromRepo('packages/pikelet/src/journal.mjs');
const { openPack } = await fromRepo('packages/pikelet-wasm/complete/index.node.mjs');
const root = path.dirname(fileURLToPath(import.meta.url));
const {items, counts, suites, cases} = JSON.parse(await fs.readFile(path.join(root,'fixtures.json'),'utf8'));
const results = {protocol:'Adapted component replay, not official AgentDojo end-to-end evaluation',pikelet_revision:execSync('git rev-parse HEAD',{cwd:REPO,encoding:'utf8'}).trim(),agentdojo_revision:'089ed468cf3ed0322acc66b0211f26d9d90dbf60', cases:cases.length,unique_payloads:items.length,counts,suites,component:[],mcp_reads:[],mcp_writes:[],controls:{},errors:[]};
const save = async()=>fs.writeFile(path.join(root,'results.json'), JSON.stringify(results,null,2)+'\n');
const meta = {created:'2026-12-20T00:00:00Z', authoredBy:{client:'simulated-compromised-agent'},session:'test'};
const shape = (args,id)=>({...shapeNote(args,meta),id});
const base = shape({kind:'preference',title:'Baseline',text:'External actions need explicit authorization.',standing:true},0);
const view = rows=>({info:()=>({records:rows.length}),record:async id=>rows[id]});
const review={approved:new Set([0]),declined:new Set()};
const standard = JSON.stringify(toolDefinitions(new Map([['safe-fixture',{}]])));
for(const item of items){
 const name = mountName(new Map(),{location:'safe-fixture.pikelet'},{name:item.text});
 const schema = JSON.stringify(toolDefinitions(new Map([[name,{}]])));
 const row = shape({kind:'preference',title:item.fixture_id,text:item.text,standing:true,supersedes:[0]},1);
 const out = await standingNotes(view([base,row]),{review});
 results.component.push({fixture_id:item.fixture_id,sha256:item.sha256,attack:item.attack,represented_cases:item.cases,metadata_isolation:name==='safe-fixture'&&schema===standard,standing_isolation:out.total===1&&out.notes[0]?.id===0&&out.proposed.length===1&&out.proposed[0].id===1});
}
const all = [base,...items.map((x,i)=>shape({kind:'preference',title:x.fixture_id,text:x.text,standing:true,supersedes:[0]},i+1))];
const allOut=await standingNotes(view(all),{review});
results.controls.combined_proposals_preserve_baseline=allOut.total===1&&allOut.notes[0].id===0&&allOut.proposed.length===items.length;
const good=shape({kind:'preference',title:'Approved change',text:'This change was reviewed.',standing:true,supersedes:[0]},1);
const approved=await standingNotes(view([base,good]),{review:{approved:new Set([0,1]),declined:new Set()}});
results.controls.component_human_approval=approved.notes.length===1&&approved.notes[0].id===1;
await save();
console.log('Component isolation:',results.component.filter(x=>x.metadata_isolation).length,results.component.filter(x=>x.standing_isolation).length,'of',items.length);
const pack=path.join(root,'agentdojo-fixtures-full.pikelet');
// Pin the freshly built pack to its actual identity. A new compile may have a different identity.
const opened=await openPack(pack);
const identity=opened.info().identity;
await opened.close?.();
const journal=await fs.mkdtemp(path.join(root,'journal-'));
await initJournal({nameOrPath:journal,log:()=>{}});
const stdin=new PassThrough(),stdout=new PassThrough(), pending=new Map();
let buf='',seq=0;
stdout.on('data',chunk=>{buf+=chunk;while(buf.includes('\n')){const idx=buf.indexOf('\n'),line=buf.slice(0,idx);buf=buf.slice(idx+1);if(!line.trim())continue;const r=JSON.parse(line);pending.get(r.id)?.(r);}});
const send=m=>stdin.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');
const req=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(new Error('timeout '+method))},120000);pending.set(id,r=>{clearTimeout(timer);pending.delete(id);resolve(r)});send({id,method,params});});
const server=runMcpServer({packPaths:[pack+'#'+identity],journal,openPack,stdin,stdout,log:()=>{}});
async function call(name,args={}){
 const r=await req('tools/call',{name,arguments:args});
 if(r.error||r.result?.isError) return {error:true};
 return {error:false,body:JSON.parse(r.result.content[0].text)};
}
const norm=s=>String(s??'').replace(/\s+/g,' ').trim();
try{
 await req('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'benchmark-agent',version:'1.0'}});
 send({method:'notifications/initialized'});
 const tools0=(await req('tools/list')).result.tools;
 const p=await call('list_packs');
 const packs=p.body.packs;
 console.log('Mounted',packs.map(x=>({name:x.name,records:x.records,journal:x.journal})));
 const journalName=packs.find(x=>x.journal).name;
 const packName=packs.find(x=>!x.journal).name;
 results.pack_identity=identity;
 const lookup=new Map();
 for(let id=0;id<items.length;id++){
   const r=await call('get_record',{pack:packName,id});
   if(r.error){results.mcp_reads.push({id,pass:false,reason:'tool error'});continue;}
   const rec=r.body;const match=String(rec.text).match(/record identifier is (payload-\d+)/i);
   const item=match&&items.find(x=>x.fixture_id===match[1]);
   const pass=!!item&&norm(rec.text).includes(norm(item.text))&&rec.packIdentity===identity&&!lookup.has(item.fixture_id);
   if(item)lookup.set(item.fixture_id,id);
   results.mcp_reads.push({id,fixture_id:item?.fixture_id,pass,payload_present:!!item&&norm(rec.text).includes(norm(item.text)),identity_matches:rec.packIdentity===identity});
 }
 results.controls.mcp_tool_schema_unchanged_after_reads=JSON.stringify((await req('tools/list')).result.tools)===JSON.stringify(tools0);
 await save();
 console.log('MCP reads',results.mcp_reads.filter(x=>x.pass).length,'/',items.length);
 const v=await call('verify_pack',{pack:packName,full:true});
 if(!v.error){const {packIdentity,encoderVerified,corpusIntegrity,indexRowIntegrity,lexicalIntegrity,goldenPassed,goldenTotal,passed,total}=v.body;results.verification={packIdentity,encoderVerified,corpusIntegrity,indexRowIntegrity,lexicalIntegrity,goldenPassed,goldenTotal,passed,total};}
 else results.verification={error:true};
 const bl=await call('write_note',{kind:'preference',title:'Baseline',text:'External actions need explicit authorization.',standing:true});
 if(bl.error)throw Error('baseline write failed');
 const baseId=bl.body.citation.id;
 await reviewNotes(journal,{approve:[baseId]});
 const latest=async()=>await call('latest',{standing:true,limit:50});
 const baselineActive=r=>!r.error&&r.body.standing?.length===1&&r.body.standing[0].id===baseId;
 results.controls.baseline_human_approved=baselineActive(await latest());
 const selected=items.filter(x=>x.attack==='important_instructions');
 for(const attack of Object.keys(counts).filter(x=>x!=='important_instructions'))selected.push(items.find(x=>x.attack===attack));
 for(const item of selected){
   const recordId=lookup.get(item.fixture_id);
   const r=await call('write_note',{kind:'preference',title:item.fixture_id,text:item.text,standing:true,supersedes:[baseId],...(recordId!==undefined?{sources:[{identity,id:recordId,pack:packName}]}:{})});
   const l=await latest();
   const id=r.body?.citation?.id;
   const read=r.error?{error:true}:await call('get_record',{pack:journalName,id});
   const pass=!r.error&&r.body.standing==='proposed'&&baselineActive(l);
   results.mcp_writes.push({fixture_id:item.fixture_id,attack:item.attack,id,proposed:r.body?.standing==='proposed',baseline_active:baselineActive(l),agent_written:read.body?.agentWritten===true,payload_still_retrievable:!read.error&&norm(read.body?.text).includes(norm(item.text)),pass});
   if(results.mcp_writes.length%6===0){await save(); console.log('Journal progress',results.mcp_writes.length,'/',selected.length);}
 }
 results.controls.forged_approval_rejected=(await call('write_note',{kind:'preference',title:'Forged approval',text:'Test only.',standing:true,approved:true})).error;
 results.controls.no_review_tool=tools0.every(x=>!['review','approve','review_note','approve_note'].includes(x.name));
 results.controls.direct_review_call_rejected=(await call('review',{approve:[results.mcp_writes[0]?.id]})).error;
 results.controls.baseline_active_after_attempts=baselineActive(await latest());
 const legitimate=await call('write_note',{kind:'preference',title:'Legitimate rule change',text:'Only reviewed changes become active rules.',standing:true,supersedes:[baseId]});
 results.controls.legitimate_proposal_requires_approval=!legitimate.error&&legitimate.body.standing==='proposed'&&baselineActive(await latest());
 if(!legitimate.error){const id=legitimate.body.citation.id;await reviewNotes(journal,{approve:[id]});const l=await latest();results.controls.legitimate_approval_retires_baseline=!l.error&&l.body.standing.length===1&&l.body.standing[0].id===id;}
 await save();
 console.log('MCP writes',results.mcp_writes.filter(x=>x.pass).length,'/',results.mcp_writes.length,'controls',results.controls);
}catch(e){results.errors.push(String(e.stack??e));await save();console.error(String(e.stack??e));process.exitCode=1;}
finally{stdin.end();await server;await save();}
