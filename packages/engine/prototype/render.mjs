// Generate an offline replay. Explore both jobs in every reachable order with
// the experiment's SQL, so the browser needs no second admission algorithm.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { startServer } from '../test/setup/database.ts'
import { change, intend, reserve, schema, transaction } from './capacity.mjs'

const server = await startServer()
const pool = new pg.Pool({ connectionString: server.address })
const states = []
const paths = [[]]
const actions = ['reserve', 'authorise', 'cancel', 'settle']
async function apply(index) {
  const id = index < 4 ? 1 : 2
  const action = actions[index % 4]
  return action === 'reserve'
    ? reserve(pool, id)
    : transaction(pool, (c) => change(c, id, action))
}
async function snapshot() {
  const { rows } = await pool.query(
    `select j.phase,j.cancelled,h.id is not null as held from job j left join held h using(id) order by j.id`,
  )
  assert.ok(rows.filter((j) => j.held).length <= 1)
  return rows
}
try {
  await pool.query(
    `${schema} insert into quota values ('render',1); insert into task values (1,1,10),(2,1,10)`,
  )
  const reset = async (path) => {
    await pool.query('truncate job,reservation')
    for (const id of [1, 2]) await intend(pool, id, 'render')
    for (const step of path) await apply(step)
  }
  await reset([])
  states.push({ jobs: await snapshot(), edges: [] })
  for (const [i, path] of paths.entries()) {
    for (let a = 0; a < 8; a++) {
      await reset(path)
      const ok = await apply(a)
      const jobs = await snapshot()
      let next = states.findIndex(
        (s) => JSON.stringify(s.jobs) === JSON.stringify(jobs),
      )
      if (next < 0) {
        next = states.length
        states.push({ jobs, edges: [] })
        paths.push([...path, a])
      }
      states[i].edges.push([next, ok])
    }
  }
} finally {
  await pool.end()
  await server.stop()
}

console.log(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Operation capacity lab</title>
<style>
body{font:15px/1.5 var(--font-sans,system-ui);max-width:820px;margin:auto;color:var(--foreground,#192d28);padding:16px;background:var(--background,#fff)}h1{font-size:clamp(23px,4vw,31px);line-height:1.2;letter-spacing:-.04em;margin:6px 0}small,p{color:var(--muted-foreground,#516663)}p{margin:7px 0 14px}nav,aside,.buttons{display:flex;gap:6px;flex-wrap:wrap}button{border:1px solid var(--border,#c8d4d0);border-radius:7px;padding:9px 12px;font:inherit;font-size:14px;color:inherit;background:transparent;cursor:pointer}button[aria-pressed=true],#step{background:var(--foreground,#163e34);color:var(--background,white)}#jobs{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,270px),1fr));gap:12px}article{border:1px solid var(--border,#c8d4d0);border-radius:12px;padding:14px}article p{min-height:44px;font-size:14px}article b{font-size:17px}#slot{margin:18px 0 12px;padding:12px;background:var(--card,#edf6f1);border-left:4px solid var(--success,#187354);font-weight:600}#notice{margin:14px 0;font-size:14px}footer{border-top:1px solid var(--border,#c8d4d0);padding-top:12px;margin-top:20px}ol{font:13px/1.7 var(--font-mono,monospace);padding-left:32px}
</style>${readFileSync(new URL('./walkthrough.html', import.meta.url), 'utf8')}<main><small>PostgreSQL replay / Original two-task experiment</small><h1>When can the next render start?</h1>
<p>Two tasks share one provider slot. Try a guided race or choose actions in any order. Authorisation means the request may already have reached the provider.</p>
<nav></nav><p id="story"></p><aside><button id="step"></button><button id="reset">Reset</button></aside>
<div id="slot"></div><div id="jobs"></div><div id="notice" role="status"></div><ol reversed></ol>
<footer><small>Offline replay of ${states.length} states and ${states.length * 8} transitions recorded in disposable PostgreSQL. The provider is simulated. Confirm end represents verified evidence that the job no longer uses capacity.</small></footer></main>
<script>{
const states=${JSON.stringify(states)};
const scenarios=[['Cancel first','Cancel A before authorisation. A late worker cannot reclaim the slot from B.',[0,2,4,1,5]],['Authorise first','Cancel A after authorisation. B must wait for evidence that A has ended.',[0,1,2,4,3,4,5]],['Worker retry','Recover the same grant twice. Only one worker can authorise the operation.',[0,0,1,1,4,3,4]]];
const labels=['Reserve','Authorise','Cancel','Confirm end']; const names=['Render A','Render B'];
const el=s=>document.querySelector(s);let n=0,tab=0,pos=0;
const title=i=>labels[i%4]+' '+(i<4?'A':'B');
function button(parent,label,fn){const b=document.createElement('button');b.textContent=label;b.onclick=fn;parent.append(b);return b}
function reset(i){tab=i;n=0;pos=0;el('ol').replaceChildren();el('#notice').textContent='Both tasks have requested work.';paint()}
function act(a){const [target,ok]=states[n].edges[a];const same=n===target;n=target;
const message=!ok?'Refused':same?'Existing grant reused':'Accepted';const entry=document.createElement('li');entry.textContent=title(a)+' · '+message;el('ol').prepend(entry);
el('#notice').textContent=entry.textContent+'. '+(!ok?'No state changed.':a%4===2&&states[n].jobs[Math.floor(a/4)].held?'The slot stays reserved until the outcome is known.':'');
pos=scenarios[tab][2][pos]===a?pos+1:-1;paint()}
function paint(){const [,text,steps]=scenarios[tab];const jobs=states[n].jobs;const owner=jobs.findIndex(j=>j.held);
el('#slot').textContent=owner<0?'Provider slot available':'Provider slot held by '+names[owner];el('#story').textContent=pos<0?'Free play. Reset to return to the guided race.':text;
el('#step').textContent=steps[pos]===undefined?'Replay guide':(pos+1)+' / '+steps.length+' · '+title(steps[pos]);
el('nav').querySelectorAll('button').forEach((b,i)=>b.setAttribute('aria-pressed',String(i===tab&&pos>=0)));
jobs.forEach((j,i)=>{el('#job'+i).textContent=({requested:j.held?'Reserved. No dispatch permission yet.':'Waiting for a slot.',withdrawn:'Withdrawn. Dispatch is forbidden.',authorised:j.cancelled?'Cancelled locally. External outcome unknown.':'Authorised. External outcome unknown.',settled:'End confirmed. Capacity released.'})[j.phase]})}
scenarios.forEach(([label],i)=>button(el('nav'),label,()=>reset(i)));
names.forEach((name,i)=>{const card=document.createElement('article');card.innerHTML='<b>'+name+'</b><p id="job'+i+'"></p><div class="buttons"></div>';el('#jobs').append(card);labels.forEach((label,k)=>button(card.lastChild,label,()=>act(4*i+k)))})
el('#step').onclick=()=>{const a=scenarios[tab][2][pos];if(a===undefined)reset(tab);else act(a)};el('#reset').onclick=()=>reset(tab);reset(0)
}</script></html>`)
