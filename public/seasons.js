// Fasl mavzulari: rang, bezak, matn va oylik musiqa (Toshkent vaqti bo'yicha)
(() => {
const S = {
 winter:{n:"Qish",i:"❄️",p:["❄","❅","•"],dir:1,g:"Qish oqshomida issiq sho'rva va ko'k choy",r:"28px 28px 6px 6px",
  c:{ink:"#0e2240",brand:"#1f5f99",b2:"#174a7a",bg:"#edf2f8",gold:"#a9d8ff"},h:"radial-gradient(circle at 85% 0,#3b6ea8,#0e2240 65%)"},
 spring:{n:"Bahor",i:"🌸",p:["🌸","✿","🌱"],dir:1,g:"Navro'z nafasi: ko'katli taomlar mavsumi",r:"60px 14px",
  c:{ink:"#24402b",brand:"#b8406e",b2:"#933056",bg:"#f4f8ee",gold:"#ffc2d6"},h:"linear-gradient(150deg,#24402b 35%,#4f7d46 70%,#a85678)"},
 summer:{n:"Yoz",i:"☀️",p:["●","✦","🍃"],dir:-1,g:"Jazirama kunda muzdek ichimlik va yangi salatlar",r:"14px",
  c:{ink:"#063f4a",brand:"#007f86",b2:"#00646a",bg:"#fff8e6",gold:"#ffd23f"},h:"radial-gradient(circle at 90% 10%,#f29f05,#00808a 38%,#063f4a 80%)"},
 autumn:{n:"Kuz",i:"🍂",p:["🍂","🍁"],dir:1,g:"Hosil fasli: qozon taomlari va anor",r:"6px 44px",
  c:{ink:"#3b1c12",brand:"#a4431c",b2:"#843414",bg:"#f7efe3",gold:"#f0a83a"},h:"linear-gradient(135deg,#3b1c12 30%,#7a2e16 68%,#b8671d)"}
};
const MONTHS = ["Yanvar","Fevral","Mart","Aprel","May","Iyun","Iyul","Avgust","Sentabr","Oktabr","Noyabr","Dekabr"];
const path = location.pathname, isAdmin = path.includes("admin");
let cfg = {enabled:true, mode:"auto", effects:true, music:true, greetings:{}, tracks:{}}, key = "", month = 1, fx, timer, ctx, audio, playing = false, btn, badge;

const monthNow = () => +new Intl.DateTimeFormat("en-US",{timeZone:"Asia/Tashkent",month:"numeric"}).format(new Date());
const seasonOf = m => m<3||m===12 ? "winter" : m<6 ? "spring" : m<9 ? "summer" : "autumn";
const rgb = h => [1,3,5].map(i=>parseInt(h.slice(i,i+2),16)).join(" ");

const css = document.head.appendChild(document.createElement("style"));
function paint(){
 if(!cfg.enabled){ css.textContent=""; delete document.documentElement.dataset.season; return; }
 const s=S[key], c=s.c;
 document.documentElement.dataset.season=key;
 css.textContent=`html[data-season]{--ink:${c.ink};--ink-rgb:${rgb(c.ink)};--brand:${c.brand};--brand-rgb:${rgb(c.brand)};--brand-2:${c.b2};--accent:${c.brand};--accent-rgb:${rgb(c.brand)};--accent-2:${c.b2};--price:${c.b2};--bg:${c.bg};--bg-rgb:${rgb(c.bg)};--gold:${c.gold}}
 html[data-season] .hero{background:${s.h};border-radius:${s.r}}
 ${path.includes("keshbek")?`html[data-season] body{background:${c.bg}}`:""}
 .season-fx{position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:50}
 .season-fx i{position:absolute;top:-30px;font-style:normal;color:${key==="winter"?"#7fb2e0":c.gold};animation:sfall linear infinite;opacity:${isAdmin?.35:.7}}
 @keyframes sfall{to{transform:translate(40px,110vh) rotate(300deg)}}
 .season-badge{margin:0 0 16px;color:#fff;font-weight:600}
 .season-btn{position:fixed;left:12px;bottom:calc(90px + env(safe-area-inset-bottom,0px));width:44px;height:44px;border-radius:50%;border:2px solid ${c.gold};background:${c.ink};color:#fff;z-index:60;cursor:pointer}
 @media(prefers-reduced-motion:reduce){.season-fx{display:none}}`;
}
function decorate(){
 fx?.remove(); badge?.remove();
 if(!cfg.enabled) return;
 const s=S[key];
 if(cfg.effects){
  fx=document.body.appendChild(document.createElement("div")); fx.className="season-fx"; fx.setAttribute("aria-hidden","true");
  for(let n=0;n<(isAdmin?8:18);n++){
   const e=fx.appendChild(document.createElement("i")); e.textContent=s.p[n%s.p.length];
   e.style.cssText=`left:${Math.random()*100}%;font-size:${10+Math.random()*12}px;animation-duration:${9+Math.random()*10}s;animation-delay:-${Math.random()*18}s;${s.dir<0?"animation-direction:reverse":""}`;
  }
 }
 const title=document.querySelector(".hero-title");
 if(title){ badge=document.createElement("p"); badge.className="season-badge"; badge.textContent=`${s.i} ${cfg.greetings[key]||s.g}`; title.after(badge); }
}

// Har oyga alohida kuy: [asosiy nota Hz, tovush qatori, temp ms, to'lqin turi]
const P=[0,2,4,7,9], Mi=[0,3,5,7,10], H=[0,1,4,5,7,8,11], D=[0,2,3,5,7,9,10];
const T=[[220,Mi,620,"sine"],[233,D,560,"sine"],[262,P,420,"triangle"],[294,P,380,"triangle"],[330,D,360,"sine"],[349,P,300,"triangle"],
 [392,H,320,"triangle"],[330,P,340,"sine"],[294,D,440,"triangle"],[262,Mi,500,"sine"],[220,H,560,"triangle"],[247,P,520,"sine"]];
function stop(){ clearInterval(timer); audio?.pause(); audio=null; }
function play(){
 stop(); const url=cfg.tracks[month];
 if(url){ audio=new Audio(url); audio.loop=true; audio.volume=.4; audio.play().catch(()=>{playing=false;ui();}); return; }
 ctx ||= new (window.AudioContext||window.webkitAudioContext)(); ctx.resume();
 const [f,sc,ms,w]=T[month-1]; let k=0;
 timer=setInterval(()=>{
  const d=(k*(month%3+2)+Math.floor(k/8)*month)%sc.length, o=ctx.createOscillator(), g=ctx.createGain(), t=ctx.currentTime;
  o.type=w; o.frequency.value=f*2**((sc[d]+(k%8>4?12:0))/12);
  g.gain.setValueAtTime(.07,t); g.gain.exponentialRampToValueAtTime(.001,t+ms/400);
  o.connect(g).connect(ctx.destination); o.start(t); o.stop(t+ms/400); k++;
 },ms);
}
function ui(){
 if(isAdmin) return;
 if(!cfg.music||!cfg.enabled){ btn?.remove(); btn=null; if(playing){playing=false;stop();} return; }
 if(!btn){ btn=document.body.appendChild(document.createElement("button")); btn.type="button"; btn.className="season-btn";
  btn.onclick=()=>{ playing=!playing; playing?play():stop(); ui(); }; }
 btn.textContent=playing?"⏸":"🎵"; btn.setAttribute("aria-label",playing?"Musiqani to'xtatish":"Musiqani yoqish");
}
let last="";
function apply(force){
 month=monthNow(); key=S[cfg.mode]?cfg.mode:seasonOf(month);
 const sig=JSON.stringify([cfg,key,month]); if(sig===last&&!force) return;
 last=sig; paint(); decorate(); ui(); if(playing) play();
}
async function load(){
 try{ const r=await fetch("/api/theme",{cache:"no-store"}); if(r.ok) cfg={...cfg,...await r.json()}; }catch{}
 apply();
}

function adminPanel(){
 const page=document.getElementById("settingsPage"); if(!page) return;
 const box=page.appendChild(document.createElement("div"));
 box.style.cssText="background:var(--card-bg,#fff);border:1px solid var(--border,#ddd);border-radius:12px;padding:20px;margin-top:20px;display:grid;gap:10px";
 const inp="width:100%;padding:8px;border:1px solid #ccc;border-radius:8px";
 const chk=(id,t)=>`<label><input type="checkbox" id="th_${id}" ${cfg[id]?"checked":""}> ${t}</label>`;
 box.innerHTML=`<h3>Fasl mavzulari va musiqa</h3>${chk("enabled","Fasl mavzusi yoqilgan")}${chk("effects","Qor, gul va barg effektlari")}${chk("music","Menyuda musiqa tugmasi")}
 <label>Qaysi fasl ko'rsatilsin<select id="th_mode" style="${inp}"><option value="auto">Avtomatik (sana bo'yicha)</option>${Object.entries(S).map(([k,s])=>`<option value="${k}">${s.n}</option>`).join("")}</select></label>
 ${Object.entries(S).map(([k,s])=>`<label>${s.i} ${s.n} matni<input id="th_g_${k}" maxlength="120" placeholder="${s.g}" style="${inp}"></label>`).join("")}
 <details><summary>Oylik musiqa (mp3 havolasi; bo'sh bo'lsa o'rnatilgan kuy chalinadi)</summary>${MONTHS.map((m,i)=>`<label>${m}<input id="th_t_${i+1}" placeholder="https://... yoki /music/${i+1}.mp3" style="${inp}"></label>`).join("")}</details>
 <button type="button" class="btn btn-primary" id="th_save">Saqlash</button><p id="th_msg" role="status"></p>`;
 const $=id=>box.querySelector("#th_"+id);
 $("mode").value=cfg.mode;
 Object.keys(S).forEach(k=>$("g_"+k).value=cfg.greetings[k]||"");
 MONTHS.forEach((_,i)=>$("t_"+(i+1)).value=cfg.tracks[i+1]||"");
 $("save").onclick=async()=>{
  const body={enabled:$("enabled").checked,effects:$("effects").checked,music:$("music").checked,mode:$("mode").value,
   greetings:Object.fromEntries(Object.keys(S).map(k=>[k,$("g_"+k).value])),tracks:Object.fromEntries(MONTHS.map((_,i)=>[i+1,$("t_"+(i+1)).value]))};
  try{
   const r=await fetch("/api/admin/theme",{method:"PUT",headers:{"Content-Type":"application/json",Authorization:"Bearer "+localStorage.getItem("adminSession")},body:JSON.stringify(body)});
   const d=await r.json(); if(!r.ok) throw new Error(d.error);
   cfg=d.theme; apply(true); $("msg").textContent="Saqlandi";
  }catch(e){ $("msg").textContent="Saqlanmadi: "+e.message; }
 };
}
document.addEventListener("visibilitychange",()=>{ if(document.hidden){ if(playing) stop(); } else { if(playing) play(); load(); } });
const start=async()=>{ apply(); await load(); if(isAdmin) adminPanel(); setInterval(load,60000); };
document.readyState==="loading"?document.addEventListener("DOMContentLoaded",start):start();
})();
