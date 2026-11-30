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
}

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
)();