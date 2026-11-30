/* SHADOW X MD — accessible 3D hero and subtle card parallax */
(()=>{const main=document.querySelector('.main'),top=document.querySelector('.topbar');if(!main||!top||document.getElementById('shadow3dScene'))return;
const scene=document.createElement('section');scene.className='shadow3d-scene';scene.id='shadow3dScene';scene.setAttribute('aria-label','Interactive SHADOW X MD system display');
scene.innerHTML='<div class="shadow3d-copy"><div class="shadow3d-kicker"><i></i> SHADOW SYSTEMS · ONLINE</div><h2 class="shadow3d-title">SHADOW <span>IN CONTROL.</span></h2><p class="shadow3d-desc">A darker, dimensional control space for your WhatsApp automation. Move around the scene or activate the core.</p><div class="shadow3d-actions"><button class="shadow3d-action" id="shadow3dPair" type="button">Open device pairing ↗</button><button class="shadow3d-action ghost" id="shadow3dWake" type="button" aria-pressed="false">Activate core</button></div></div><div class="shadow3d-stage" aria-hidden="true"><div class="shadow3d-orbit"></div><div class="shadow3d-orbit orbit2"></div><div class="shadow3d-orbit orbit3"></div><div class="shadow3d-core"><div class="shadow3d-cube"></div><div class="shadow3d-monogram">S/X</div></div></div>';
top.insertAdjacentElement('afterend',scene);
document.getElementById('shadow3dPair').addEventListener('click',()=>{const nav=document.querySelector('[data-page="pairing"]');if(nav)nav.click();else{const target=document.getElementById('page-pairing');if(target)target.scrollIntoView({behavior:'smooth'})}});
const wake=document.getElementById('shadow3dWake');wake.addEventListener('click',()=>{const on=scene.classList.toggle('is-awake');wake.textContent=on?'Core energized ✓':'Activate core';wake.setAttribute('aria-pressed',String(on))});
const fine=matchMedia('(pointer:fine)').matches&&!matchMedia('(prefers-reduced-motion:reduce)').matches;
if(fine){scene.addEventListener('pointermove',e=>{const r=scene.getBoundingClientRect(),x=(e.clientX-r.left)/r.width-.5,y=(e.clientY-r.top)/r.height-.5;scene.style.setProperty('--scene-x',x);scene.style.setProperty('--scene-y',y);const stage=scene.querySelector('.shadow3d-stage');stage.style.transform='rotateY('+(x*12)+'deg) rotateX('+(-y*10)+'deg)';stage.style.transition='transform .12s ease-out'});scene.addEventListener('pointerleave',()=>{const stage=scene.querySelector('.shadow3d-stage');stage.style.transform='';stage.style.transition='transform .5s ease'})}
if(fine){document.querySelectorAll('.card').forEach(card=>{card.addEventListener('pointermove',e=>{const r=card.getBoundingClientRect(),x=(e.clientX-r.left)/r.width-.5,y=(e.clientY-r.top)/r.height-.5;card.style.transform='perspective(900px) rotateX('+(-y*2.2)+'deg) rotateY('+(x*2.8)+'deg) translateY(-2px)'});card.addEventListener('pointerleave',()=>{card.style.transform=''})})}
})();

/* PHASE 2 — pairing progress and touch-friendly interactions */
(()=>{
 const pairing=document.getElementById('page-pairing');
 if(pairing&&!document.getElementById('shadowPairSteps')){
  const steps=document.createElement('div');steps.className='shadow-pair-steps';steps.id='shadowPairSteps';
  steps.setAttribute('aria-label','Device pairing steps');
  steps.innerHTML='<div class="shadow-pair-step active" data-step="1"><b>01</b><span>Enter number</span></div><div class="shadow-pair-step" data-step="2"><b>02</b><span>Generate code</span></div><div class="shadow-pair-step" data-step="3"><b>03</b><span>Link device</span></div>';
  pairing.insertBefore(steps,pairing.querySelector('.grid'));
  const marks=()=>steps.querySelectorAll('[data-step]').forEach((el,i)=>{const n=i+1;el.classList.toggle('active',n===window.shadowPairStage);el.classList.toggle('done',n<window.shadowPairStage)});
  window.shadowPairStage=1;marks();
  const fullBtn=document.getElementById('pairFull'),quickBtn=document.getElementById('pairQuick');
  [fullBtn,quickBtn].filter(Boolean).forEach(btn=>btn.addEventListener('click',()=>{window.shadowPairStage=2;marks()}));
  ['pairCodeFull','pairCode'].forEach(id=>{
   const box=document.getElementById(id);if(!box)return;
   new MutationObserver(()=>{if(box.style.display!=='none'&&box.style.display){window.shadowPairStage=3;marks()}else if(box.style.display==='none'){window.shadowPairStage=2;marks()}}).observe(box,{attributes:true,attributeFilter:['style']});
  });
  ['phoneFull','phoneQuick'].forEach(id=>{const input=document.getElementById(id);if(input)input.addEventListener('input',()=>{if(window.shadowPairStage===1)marks()})});
 }
 const coarse=matchMedia('(pointer:coarse)').matches;
 if(coarse){document.querySelectorAll('.card').forEach(card=>{card.addEventListener('touchstart',()=>card.classList.add('touch-active'),{passive:true});card.addEventListener('touchend',()=>card.classList.remove('touch-active'),{passive:true})})}
})();

/* PHASE 3 — monitor telemetry and activity presentation (read-only UI layer) */
(()=> {
 const $id=id=>document.getElementById(id);
 const monitor=$id('page-monitor');
 if(monitor&&!$id('shadowMonitorOverview')){
  const overview=document.createElement('div');
  overview.className='monitor-overview';overview.id='shadowMonitorOverview';
  overview.innerHTML=[
   ['SERVICE UPTIME','monitorUptime','Waiting for health check',''],
   ['HEAP UTILIZATION','monitorHeap','Waiting for memory data','meter'],
   ['ACTIVE SESSIONS','monitorSessions','Live connected devices',''],
   ['PENDING PAIRINGS','monitorPairings','Requests in progress','']
  ].map(([label,id,foot,kind])=>'<article class="monitor-tile"><span class="monitor-tile-label">'+label+'</span><strong class="monitor-tile-value" id="'+id+'">—</strong><div class="monitor-tile-foot"><i class="monitor-live-dot"></i><span>'+foot+'</span></div>'+(kind?'<div class="monitor-meter"><i id="monitorHeapMeter"></i></div>':'')+'</article>').join('');
  monitor.insertBefore(overview,monitor.querySelector('.grid'));
  const note=document.createElement('div');note.className='monitor-panel-note';
  note.innerHTML='<span>PROCESS TELEMETRY</span><b id="monitorUpdated">Waiting for first reading</b>';
  overview.insertAdjacentElement('afterend',note);
  const parseMb=id=>{const el=$id(id);if(!el)return NaN;const m=el.textContent.match(/[\d.]+/);return m?Number(m[0]):NaN};
  const parseCount=id=>{const el=$id(id);if(!el)return '—';return el.textContent.trim()||'—'};
  const update=()=>{
   const uptime=parseCount('healthUptime');$id('monitorUptime').textContent=uptime==='—'?'—':uptime;
   const used=parseMb('heapText'),total=parseMb('heapTotal');
   if(Number.isFinite(used))$id('monitorHeap').textContent=Number.isFinite(total)&&total>0?Math.round(used/total*100)+'%':used+' MB';
   if(Number.isFinite(used)&&Number.isFinite(total)&&total>0)$id('monitorHeapMeter').style.width=Math.min(100,used/total*100)+'%';
   const sessions=parseCount('healthSessions');$id('monitorSessions').textContent=sessions;
   $id('monitorPairings').textContent=parseCount('healthPairings');
   $id('monitorUpdated').textContent='Updated '+new Date().toLocaleTimeString();
  };
  ['healthUptime','heapText','heapTotal','healthSessions','healthPairings'].forEach(id=>{
   const el=$id(id);if(el)new MutationObserver(update).observe(el,{childList:true,characterData:true,subtree:true});
  });
  update();
 }
 const activity=$id('page-activity'),list=$id('activityList');
 if(activity&&list&&!$id('shadowActivityToolbar')){
  const toolbar=document.createElement('div');toolbar.className='activity-toolbar';toolbar.id='shadowActivityToolbar';
  toolbar.innerHTML='<input class="activity-search" id="shadowActivitySearch" type="search" placeholder="Search activity…" aria-label="Search activity history"><span class="activity-count" id="shadowActivityCount">0 events</span>';
  list.parentNode.insertBefore(toolbar,list);
  const search=$id('shadowActivitySearch'),count=$id('shadowActivityCount');
  const apply=()=>{
   const q=search.value.trim().toLowerCase();let visible=0,total=0;
   list.querySelectorAll('.activity-item').forEach(item=>{total++;const show=!q||item.textContent.toLowerCase().includes(q);item.hidden=!show;if(show)visible++});
   count.textContent=q?visible+' / '+total+' events':total+' events';
   const empty=list.querySelector('.activity-empty');
   if(!total){if(!empty){const p=document.createElement('div');p.className='activity-empty';p.textContent='No activity recorded in this browser yet.';list.appendChild(p)}}
   else if(empty)empty.remove();
  };
  search.addEventListener('input',apply);
  new MutationObserver(apply).observe(list,{childList:true,subtree:true,characterData:true});
  apply();
 }
})();


/* PHASE 4 — client-side notification search and count; existing localStorage remains authoritative */
(()=> {
 const page=document.getElementById('page-notifications'),list=document.getElementById('notificationList');
 if(!page||!list||document.getElementById('shadowNotificationToolbar'))return;
 const toolbar=document.createElement('div');toolbar.className='notification-toolbar';toolbar.id='shadowNotificationToolbar';
 toolbar.innerHTML='<input class="notification-search" id="shadowNotificationSearch" type="search" placeholder="Search notifications…" aria-label="Search notifications"><span class="notification-total" id="shadowNotificationTotal">0 alerts</span>';
 const card=list.closest('.card');card.insertBefore(toolbar,list);
 const search=document.getElementById('shadowNotificationSearch'),total=document.getElementById('shadowNotificationTotal');
 const apply=()=>{
  const q=search.value.trim().toLowerCase();let shown=0,all=0;
  list.querySelectorAll('.notification').forEach(item=>{all++;const match=!q||item.textContent.toLowerCase().includes(q);item.hidden=!match;if(match)shown++});
  total.textContent=q?shown+' / '+all+' alerts':all+' alerts';
  const empty=list.querySelector('.notification-empty');
  if(all===0){if(!empty){const p=document.createElement('div');p.className='notification-empty';p.textContent='No notifications yet. System updates will appear here.';list.appendChild(p)}}
  else if(empty)empty.remove();
  if(q&&shown===0&&!list.querySelector('.notification-empty')){const p=document.createElement('div');p.className='notification-empty';p.textContent='No alerts match your search.';list.appendChild(p)}
  if((!q||shown>0)){const p=list.querySelector('.notification-empty');if(p)p.remove()}
 };
 search.addEventListener('input',apply);
 new MutationObserver(apply).observe(list,{childList:true,subtree:true,characterData:true});
 apply();
})();
