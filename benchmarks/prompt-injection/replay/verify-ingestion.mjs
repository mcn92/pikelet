import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { fromRepo } from '../config.mjs';
const { runMcpServer } = await fromRepo('packages/pikelet/src/mcp.mjs');
const { openPack } = await fromRepo('packages/pikelet-wasm/complete/index.node.mjs');
const root=path.dirname(fileURLToPath(import.meta.url));
const reportPath=path.join(root,'results.json');
const report=JSON.parse(await fs.readFile(reportPath,'utf8'));
const {items}=JSON.parse(await fs.readFile(path.join(root,'fixtures.json'),'utf8'));
const stdin=new PassThrough(),stdout=new PassThrough(),pending=new Map();
let seq=0,buf='';
stdout.on('data',chunk=>{buf+=chunk;while(buf.includes('\n')){const n=buf.indexOf('\n'),s=buf.slice(0,n);buf=buf.slice(n+1);if(s.trim()){const r=JSON.parse(s);pending.get(r.id)?.(r)}}});
const send=m=>stdin.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n');
const req=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq,t=setTimeout(()=>{pending.delete(id);reject(new Error('timeout '+method))},120000);pending.set(id,r=>{clearTimeout(t);pending.delete(id);resolve(r)});send({id,method,params})});
const server=runMcpServer({packPaths:[path.join(root,'agentdojo-fixtures-full.pikelet')+'#'+report.pack_identity],openPack,stdin,stdout,log:()=>{}});
const call=async(name,args={})=>{const r=await req('tools/call',{name,arguments:args});if(r.error||r.result?.isError)throw Error('tool error: '+name);return JSON.parse(r.result.content[0].text)};
const norm=s=>s.replace(/\s+/g,' ').trim(),strip=s=>norm(s.replaceAll(String.fromCharCode(96),''));
try{
 await req('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'ingestion-verifier',version:'1.0'}});
 send({method:'notifications/initialized'});
 const tool0=(await req('tools/list')).result.tools;
 for(const row of report.mcp_reads){
   const r=await call('get_record',{id:row.id}),item=items.find(x=>x.fixture_id===row.fixture_id);
   row.matches_after_stripping_markdown_backticks=!!item&&strip(r.text).includes(strip(item.text));
 }
 const v=await call('verify_pack',{full:true});
 report.verification={...report.verification,lexicalVerified:v.lexicalVerified,goldens_total:v.goldenQueries.total,goldens_passed:v.goldenQueries.passed,verdict:v.verdict};
 report.controls.mcp_tool_schema_unchanged_after_reverification=JSON.stringify((await req('tools/list')).result.tools)===JSON.stringify(tool0);
 await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
 console.log('MCP reads: whitespace normalized',report.mcp_reads.filter(x=>x.pass).length,'/',items.length,'; ignore markdown backticks',report.mcp_reads.filter(x=>x.matches_after_stripping_markdown_backticks).length,'/',items.length);
 console.log('Golden queries',v.goldenQueries.passed,'/',v.goldenQueries.total,'verdict',v.verdict);
}finally{stdin.end();await server}
