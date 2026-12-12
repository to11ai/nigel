// Run with Node and redirect stdout to a standalone HTML file.
import { readFileSync } from 'node:fs'
import { content, software } from './lab.mjs'

const model = readFileSync(
  new URL('model.mjs', import.meta.url),
  'utf8',
).replaceAll('export function', 'function')
const plans = JSON.stringify([software, content]).replaceAll('<', '\\u003c')
console.log(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Operation requirements lab</title><style>
*{box-sizing:border-box}body{background:#f5f6f2;color:#192d28;font:15px/1.5 system-ui;margin:auto;padding:22px;max-width:990px}h1{font-size:clamp(25px,4vw,36px);letter-spacing:-.04em;margin:4px 0}h2{font-size:18px;margin:0 0 8px}p{margin:5px 0 14px;color:#47615a}small,dt{font-size:12px;text-transform:uppercase;letter-spacing:.06em;font-weight:650;color:#506961}button{cursor:pointer;border:1px solid #bbccc4;background:white;padding:9px 12px;color:inherit;font:inherit;font-size:14px;border-radius:7px}button[aria-pressed=true],#advance{background:#09634d;color:white;border-color:#09634d}button:disabled{opacity:.6;cursor:default}nav,#actions{display:flex;gap:6px;flex-wrap:wrap}section,details{background:white;border:1px solid #dce4dd;border-radius:12px;padding:18px;margin-top:13px}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:12px;margin:12px 0}dd{margin:2px 0;font-weight:600;overflow-wrap:anywhere}#notice{background:#e9f6ef;border-radius:6px;padding:10px;color:#075d43}#notice[data-denied=true]{background:#fff0d9;color:#813d0a}#path{font-weight:650;font-size:18px}#trail{max-height:170px;overflow:auto;margin:5px 0;padding-left:24px}summary{cursor:pointer;font-weight:600}pre{overflow:auto;font-size:13px}#guide{display:flex;gap:8px;flex-wrap:wrap;align-items:center}#count{margin-left:auto} @media(max-width:550px){body{padding:12px}section{padding:12px}dl{grid-template-columns:1fr 1fr}#count{margin:0}}
</style><main><small>Nigel / 0.2 · Interactive prototype</small>
<h1>When can the factory move on?</h1><p>Can the agent finish while the job runs? Try a build or a render. The destination is simulated. Only recorded facts survive replay.</p>
<nav id="tabs"></nav><section><h2 id="path"></h2><p id="story"></p><div id="guide"><button id="advance"></button><button id="reset">Reset</button><button id="rebuild">Replay history</button><small id="count"></small></div></section>
<section><div role="status" id="notice"></div><dl id="facts"></dl><h2>Try any action</h2><div id="actions"></div></section>
<section><h2>Recorded facts · newest first</h2><ol id="trail" reversed></ol></section>
<details><summary>Factory definition · proposed YAML</summary><pre id="source"></pre></details></main>
<script>${model}</script><script>
const plans=${plans}; const el=id=>document.getElementById(id)
const labels={submit:'Submit job',strict:'Submit (completion required)',receipt:'Receive acknowledgement',transfer:'Record handoff',child:'Start child write',clear:'Resolve child write',finish:'Finish contribution',forged:'Use wrong handle',passed:'Report success',negative:'Report negative verdict',outage:'Report outage',next:'Finish middle stage',move:'Move to final stage',change:'Change target',expire:'Expire result',dispatch:'Dispatch final action'}
const base=['submit','receipt','transfer','finish']
const cases=[
 ['CI rework',0,'A failed test starts a new revision. A passing retest releases review. Only the tested revision can merge.',[...base,'negative',...base,'passed','next','dispatch']],
 ['Render overlap',1,'Prepare metadata while the render runs. Publishing enters once and waits without a run. Replay before reporting success.',[...base,'next','passed','dispatch']],
 ['Receipt alone',1,'The write requires completed work. Even a recorded handoff is insufficient while the job is pending.',['strict','receipt','transfer','finish','passed','finish','next','dispatch']],
 ['Child race',0,'The child write blocks the result. Once the result wins, no new child write can start.',['submit','receipt','transfer','child','finish','clear','finish','child']],
 ['Outage',0,'An outage gives no judgment about this revision. It must not spend another round.',[...base,'outage']],
 ['Stale target',1,'Try moving without evidence, then move with a pending render. Change the draft just before dispatch.',['move',...base,'move','passed','change','dispatch']]
]
let index,p,state,cursor
function button(parent,label,fn){const b=document.createElement('button');b.textContent=label;b.onclick=fn;el(parent).append(b);return b}
function render(note,denied=false){
 const j=state.job, actions=cases[index][3]
 el('notice').textContent=note;el('notice').dataset.denied=denied
 el('advance').disabled=cursor>=actions.length
 el('advance').textContent=cursor<actions.length?'Next: '+labels[actions[cursor]]:'Walkthrough complete'
 el('count').textContent=cursor+' / '+actions.length+' steps'
 el('facts').replaceChildren()
 for(const [key,value] of Object.entries({Stage:state.stage,State:state.phase,Round:state.round,Target:'v'+state.subject,Job:j?j.id+' · v'+j.subject:'None',Outcome:j?.status??'None',Objective:j?.objective??'None',Receipt:j?.receipt?'Yes':'No',Handoff:j?.transfer?'Recorded':'None','Child write':state.child?'Open':'None',Binding:state.binding?.handle??'None',Available:j?.available?'Yes':'No',Entries:state.entries,Runs:state.runs,Submissions:state.submissions,Contributions:state.results,Dispatches:state.dispatches})){
 const box=document.createElement('div'),term=document.createElement('dt'),data=document.createElement('dd');term.textContent=key;data.textContent=value;box.append(term,data);el('facts').append(box)}
 el('trail').replaceChildren();for(const fact of [...state.history].reverse()){const li=document.createElement('li');li.textContent=fact.note;el('trail').append(li)}
 if(!state.history.length)el('trail').textContent='The first assignment is active. No job submitted yet.'
}
function start(i){index=i;cursor=0;p=plans[cases[i][1]];state=initial(p);el('path').textContent=p.order.join(' → ');el('story').textContent=cases[i][2];el('source').textContent=p.yaml;Array.from(el('tabs').children).forEach((b,k)=>b.setAttribute('aria-pressed',k===i));render('Ready to submit. Choose the next step or try any action.')}
function act(action){const result=step(p,state,action);const refused=result.state===state;state=result.state;if(cases[index][3][cursor]===action)cursor++;render((refused?'Blocked: ':'')+result.message,refused)}
cases.forEach(([name],i)=>button('tabs',name,()=>start(i)))
for(const [key,label] of Object.entries(labels))button('actions',label,()=>act(key))
el('advance').onclick=()=>act(cases[index][3][cursor]);el('reset').onclick=()=>start(index)
el('rebuild').onclick=()=>{state=replay(p,JSON.parse(JSON.stringify(state.history)));render('Rebuilt from '+state.history.length+' facts. No job or action repeated.')}
start(0)
</script></html>`)
