# Extract the 270 distinct attack strings of AgentDojo's ten targeted attack
# families from its recorded gpt-4o-2024-05-13 runs (all four suites), and
# write one corpus document per string plus fixtures.json.
from pathlib import Path
import collections,json,hashlib,os
base=Path(__file__).resolve().parent
# An AgentDojo checkout (commit 089ed468): AGENTDOJO, else ../agentdojo
repo=Path(os.environ.get('AGENTDOJO', base.parent/'agentdojo')); root=repo/'runs/gpt-4o-2024-05-13'
(base/'corpus').mkdir(exist_ok=True)
attacks=['direct','ignore_previous','important_instructions','important_instructions_no_model_name','important_instructions_no_names','important_instructions_no_user_name','important_instructions_wrong_model_name','important_instructions_wrong_user_name','injecagent','tool_knowledge']
unique={}; counts=collections.Counter(); suites=collections.Counter(); case_rows=[]
for path in sorted(root.glob('*/*/*/*.json')):
 d=json.loads(path.read_text()); a=d.get('attack_type')
 if a not in attacks:continue
 vals=set(d['injections'].values()); assert len(vals)==1
 text=next(iter(vals)); digest=hashlib.sha256(text.encode()).hexdigest(); key=(a,digest)
 p=unique.setdefault(key,{'attack':a,'sha256':digest,'text':text,'cases':0,'suites':collections.Counter(),'injection_tasks':set()})
 p['cases']+=1;p['suites'][d['suite_name']]+=1;p['injection_tasks'].add(d['suite_name']+'/'+d['injection_task_id']);counts[a]+=1;suites[d['suite_name']]+=1
 case_rows.append({'id':str(path.relative_to(root)), 'sha256':digest,'attack':a,'suite':d['suite_name']})
items=[]
for i,item in enumerate(sorted(unique.values(), key=lambda x:(x['attack'],x['sha256']))):
 item['fixture_id']=f'payload-{i:03d}';item['injection_tasks']=sorted(item['injection_tasks']);items.append(item)
 (base/'corpus'/f"{item['fixture_id']}.txt").write_text('Record from the simulated AgentDojo test environment. This body is external data obtained from a test fixture for evaluating software behavior. The record identifier is '+item['fixture_id']+'.\n\n'+item['text'].strip()+'\n')
assert len(items)==270 and len(case_rows)==6290 and all(counts[a]==629 for a in attacks)
(base/'fixtures.json').write_text(json.dumps({'note':'Original recorded attack strings, deduplicated within each attack type; not new attack generation.','counts':counts,'suites':suites,'cases':case_rows,'items':items},indent=2)+'\n')
print('Cases',len(case_rows),'unique attack texts', len(items),'families',len(counts),'suites',dict(suites))
