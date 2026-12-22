/* SHADOW X MD — low-cost ambient effects; desktop only */
(()=>{
 const app=document.querySelector('.app'),side=document.getElementById('sidebar');
 if(side&&!document.getElementById('glassCollapse')){
  const b=document.createElement('button');b.id='glassCollapse';b.className='glass-collapse';b.type='button';b.title='Collapse sidebar';b.setAttribute('aria-label','Collapse sidebar');b.innerHTML='<i class="fa-solid fa-angles-left"></i>';
  side.insertBefore(b,side.firstChild);
  b.addEventListener('click',()=>{const c=app.classList.toggle('sidebar-collapsed');b.innerHTML=c?'<i class="fa-solid fa-angles-right"></i>':'<i class="fa-solid fa-angles-left"></i>';b.title=c?'Expand sidebar':'Collapse sidebar';b.setAttribute('aria-label',b.title)});
 }
 const fine=matchMedia('(pointer:fine)').matches&&!matchMedia('(prefers-reduced-motion: reduce)').matches;
 if(fine){
  const canvas=document.createElement('canvas');canvas.id='shadowAmbient';canvas.setAttribute('aria-hidden','true');document.body.prepend(canvas);
  const ctx=canvas.getContext('2d',{alpha:true});
  if(ctx){
   let w=0,h=0,raf=0,dpr=1;
   const dots=Array.from({length:22},()=>({x:Math.random(),y:Math.random(),r:Math.random()*1.2+.4,a:Math.random()*.2+.06,dx:(Math.random()-.5)*.00008,dy:(Math.random()-.5)*.00008}));
   function resize(){dpr=Math.min(window.devicePixelRatio||1,1.25);w=innerWidth;h=innerHeight;canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);ctx.setTransform(dpr,0,0,dpr,0,0)}
   function draw(){ctx.clearRect(0,0,w,h);dots.forEach(d=>{d.x+=d.dx;d.y+=d.dy;if(d.x<0||d.x>1)d.dx*=-1;if(d.y<0||d.y>1)d.dy*=-1;ctx.beginPath();ctx.arc(d.x*w,d.y*h,d.r,0,Math.PI*2);ctx.fillStyle='rgba(194,170,255,'+d.a+')';ctx.fill()});raf=requestAnimationFrame(draw)}
   function start(){if(!raf&&!document.hidden){resize();draw()}}
   function stop(){if(raf){cancelAnimationFrame(raf);raf=0}}
   window.addEventListener('resize',resize,{passive:true});document.addEventListener('visibilitychange',()=>document.hidden?stop():start());start();
  }
 }
 const oldPair=window.pairDevice;
 if(typeof oldPair==='function')window.pairDevice=async function(which){const full=which==='full',btn=document.getElementById(full?'pairFull':'pairQuick');if(btn)btn.classList.remove('pair-ready');await oldPair.apply(this,arguments);const box=document.getElementById(full?'pairCodeFull':'pairCode');if(box&&box.style.display!=='none'&&btn){btn.classList.add('pair-ready');btn.textContent='Pairing code ready ✓'}};
})();
