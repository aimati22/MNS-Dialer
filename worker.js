import { platform } from "./platform.js";
const CONFIG = {
  CALLER_ID: "+19102390714",
  LOW_BALANCE_WARN: 15,
  ADMIN_USER: "admin",
  SESSION_HOURS: 12,
  AGENTS: {
    "john": { id: "1", name: "John Martin", num: "+19102390714", active: true },
    "alex": { id: "2", name: "Alex Smith", num: "+19102390714", active: true },
    "sara": { id: "3", name: "Sara Jones", num: "+19102390714", active: true }
  }
};

const DIALER_FIX = String.raw`
var cur=null,wrap=null,started=false,nextTimer=null,ringTimer=null;
function beep(freqs,start,len){var o,gn=audioCtx.createGain(),t=audioCtx.currentTime+start;gn.connect(audioCtx.destination);gn.gain.setValueAtTime(0.12,t);gn.gain.setValueAtTime(0.12,t+len-0.03);gn.gain.linearRampToValueAtTime(0,t+len);freqs.forEach(function(f){o=audioCtx.createOscillator();o.frequency.value=f;o.connect(gn);o.start(t);o.stop(t+len)})}
function playTone(type,key){
  try{
    if(!audioCtx)audioCtx=new(window.AudioContext||window.webkitAudioContext)();
    if(audioCtx.state==="suspended")audioCtx.resume();
    if(type==="calling"){beep([600],0,0.09);beep([800],0.12,0.09)}
    else if(type==="ring")beep([440,480],0,1.2);
    else if(type==="receive"){beep([523],0,0.12);beep([659],0.12,0.12);beep([784],0.24,0.18)}
    else if(type==="hangup"){beep([480],0,0.15);beep([360],0.17,0.25)}
    else if(type==="mute"){if(isMuted){beep([500],0,0.08);beep([300],0.1,0.12)}else{beep([300],0,0.08);beep([500],0.1,0.12)}}
    else if(type==="key"){var i="123456789*0#".indexOf(key);if(i>=0)beep([[697,770,852,941][Math.floor(i/3)],[1209,1336,1477][i%3]],0,0.16)}
  }catch(e){}
}
function ringOn(){if(ringTimer)return;playTone("ring");ringTimer=setInterval(function(){playTone("ring")},4000)}
function ringOff(){clearInterval(ringTimer);ringTimer=null}
function add(x){
  if(cur){if(cur.answered||cur.rang){cur.call.dtmf(x);playTone("key",x);say("Sent key: "+x,"#4ade80")}return}
  g("num").value+=x;playTone("key",x);
}
document.addEventListener("keydown",function(e){var t=e.target.tagName;if(cur&&!e.repeat&&t!=="INPUT"&&t!=="TEXTAREA"&&/^[0-9*#]$/.test(e.key))add(e.key)});
function say(t,c){var s=g("st");s.innerText=t;s.style.color=c||"#38bdf8"}
function e164(v){v=String(v||"").trim();var d=v.replace(/\D/g,"");if(!d)return "";if(v.charAt(0)==="+")return "+"+d;if(d.length===10)return "+1"+d;if(d.length===11&&d.charAt(0)==="0")return "+88"+d;return "+"+d}
function clock(n){return String(Math.floor(n/60)).padStart(2,"0")+":"+String(n%60).padStart(2,"0")}
function startTimer(){stopTimer();callSecs=0;g("timer").style.display="block";g("timer").innerText="00:00";timerInt=setInterval(function(){callSecs++;lastCallSecs=callSecs;g("timer").innerText=clock(callSecs)},1000)}
function stopTimer(){if(timerInt)clearInterval(timerInt);timerInt=null}
async function startVoice(user){
  say("Connecting...");g("cbtn").disabled=true;
  try{var m=await navigator.mediaDevices.getUserMedia({audio:true});m.getTracks().forEach(function(t){t.stop()})}catch(e){say("Microphone blocked. Allow it in the browser, then reload.","#f87171");return}
  for(var i=0;i<100&&!window.TelnyxWebRTC;i++)await new Promise(function(r){setTimeout(r,100)});
  if(!window.TelnyxWebRTC){say("Calling library did not load. Reload the page.","#f87171");return}
  var d=await(await fetch("/api/token",{method:"POST",headers:authHeaders(),body:"{}"})).json();
  if(d.error){say(d.error,"#f87171");return}
  cid=d.callerId;rtc=new TelnyxWebRTC.TelnyxRTC({login_token:d.token});rtc.remoteElement="aud";
  rtc.on("telnyx.ready",function(){g("cbtn").disabled=false;if(!cur&&!wrap)say("● Ready to Call","#4ade80")});
  rtc.on("telnyx.error",function(e){say("Line error: "+((e&&e.error&&e.error.message)||(e&&e.message)||"connection failed"),"#f87171")});
  rtc.on("telnyx.socket.close",function(){g("cbtn").disabled=true;say("Disconnected. Reload the page.","#f87171")});
  rtc.on("telnyx.notification",onCall);
  rtc.connect();
}
function onCall(n){
  if(n.type==="userMediaError"){say("Microphone error","#f87171");return}
  if(n.type!=="callUpdate"||!cur||!cur.call||n.call.id!==cur.call.id)return;
  var s=n.call.state;cur.call=n.call;callObj=n.call;
  if(s==="ringing")ringOn();else if(s==="early"||s==="active")ringOff();
  if(s==="ringing"||s==="early"){cur.rang=true;if(!cur.answered)say("📳 Ringing...","#facc15")}
  else if(s==="active"){if(!cur.answered){cur.answered=true;say("✅ Connected","#4ade80");playTone("receive");startTimer()}}
  else if(s==="hangup"||s==="destroy")finish(false,n.call.cause||n.call.sipReason||"");
  else if(!cur.answered&&!cur.rang)say("📞 Calling...");
}
function callNow(){
  if(cur||savingDisp||!rtc||g("cbtn").disabled)return;
  if(wrap&&!leads.some(function(x){return x.id===wrap.lead}))wrap=null;
  if(wrap&&!wrap.failed){say("Choose a result for this lead first","#f87171");return}
  clearTimeout(nextTimer);wrap=null;
  var lead=leads[activeIdx];
  if(!g("num").value.trim()&&lead)g("num").value=lead.phone;
  var dest=e164(g("num").value);
  if(!dest){say("No number to call","#f87171");return}
  started=true;callSecs=0;lastCallSecs=0;isDialing=true;g("timer").style.display="block";g("timer").innerText="00:00";
  cur={lead:lead&&e164(lead.phone)===dest?lead.id:null,answered:false,rang:false};
  say("📞 Calling "+dest);playTone("calling");
  try{cur.call=rtc.newCall({destinationNumber:dest,callerNumber:cid,audio:true,video:false});callObj=cur.call}catch(e){cur=null;isDialing=false;say("Call failed: "+e.message,"#f87171")}
  syncDispButtons();
}
function endNow(){
  if(!cur)return;
  var c=cur.call;
  var stop=function(){try{var p=c.hangup();if(p&&p.catch)p.catch(function(){})}catch(e){}};
  stop();setTimeout(function(){if(c.state!=="hangup"&&c.state!=="destroy")stop()},1500);
  finish(true,"");
}
function finish(byAgent,cause){
  var c=cur;if(!c)return;ringOff();cur=null;callObj=null;isDialing=false;stopTimer();hangupAt=0;lastCallSecs=c.answered?callSecs:0;callSecs=0;
  isMuted=false;var mb=g("mbtn");if(mb){mb.innerText="Mute";mb.classList.remove("active")}
  g("num").value="";playTone("hangup");syncDispButtons();
  var failed=!c.answered&&!c.rang&&!byAgent;
  if(c.lead)wrap={lead:c.lead,failed:failed};
  if(failed)say("Call did not connect"+(cause?": "+cause:"")+". Press Call to retry or choose a result.","#f87171");
  else say("Call ended · "+clock(lastCallSecs)+(c.lead?" · Choose a result":""),"#facc15");
}
function autoOn(){return started&&!isPaused&&g("autoDialChk").checked}
function dialNext(){
  clearTimeout(nextTimer);
  if(cur||wrap||!autoOn())return;
  if(!leads[activeIdx]){say("Queue finished","#4ade80");return}
  say("Next call...");
  nextTimer=setTimeout(function(){if(cur||wrap||!autoOn()||savingDisp||!leads[activeIdx])return;g("num").value=leads[activeIdx].phone;callNow()},1000);
}
var baseSave=saveDisposition;
saveDisposition=async function(status){
  if(cur){say("Hang up first","#f87171");return}
  clearTimeout(nextTimer);
  var id=activeLeadId;
  await baseSave(status);
  if(id===null||activeLeadId===id){say("Could not save. Try again.","#f87171");return}
  wrap=null;g("num").value="";say("● Saved: "+status,"#4ade80");
  dialNext();
};
function togglePause(){
  isPaused=!isPaused;var b=g("pauseBtn");b.innerText=isPaused?"Resume Auto-Dial":"Pause Auto-Dial";b.className=isPaused?"pause-btn paused":"pause-btn";
  clearTimeout(nextTimer);
  if(cur)return;
  if(wrap&&!wrap.failed){say((isPaused?"⏸ Paused · ":"")+"Choose a result","#facc15");return}
  say(isPaused?"⏸ Paused":"● Ready to Call",isPaused?"#facc15":"#4ade80");
  if(!isPaused&&!wrap)dialNext();
}
`;

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json;charset=UTF-8", "Cache-Control": "no-store" }
  });
}

async function sign(text, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function makeToken(user, env) {
  const exp = Date.now() + CONFIG.SESSION_HOURS * 3600000;
  return exp + "." + await sign(user + "." + exp, env.SESSION_SECRET);
}

async function checkToken(user, token, env) {
  const [exp, sig] = String(token || "").split(".");
  if (!user || !sig || !(Number(exp) > Date.now())) return { ok: false };
  if (!safeEqual(sig, await sign(user + "." + exp, env.SESSION_SECRET))) return { ok: false };
  if (user === CONFIG.ADMIN_USER) return { ok: true, role: "admin", user };
  const ag = Object.hasOwn(CONFIG.AGENTS, user) && CONFIG.AGENTS[user];
  return ag && ag.active ? { ok: true, role: "agent", user } : { ok: false };
}

function getAuthRole(request, env) {
  const u = (request.headers.get("x-user") || "").trim().toLowerCase();
  return checkToken(u, (request.headers.get("x-pass") || "").trim(), env);
}

async function getAuthFromQueryOrHeader(request, url, env) {
  const hdr = await getAuthRole(request, env);
  if (hdr.ok) return hdr;
  return checkToken((url.searchParams.get("u") || "").trim().toLowerCase(), url.searchParams.get("p"), env);
}

async function ensureSchema(db) {
  if (!db) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_label TEXT, name TEXT, company TEXT, phone TEXT NOT NULL, email TEXT, address TEXT, status TEXT DEFAULT 'New', callback_at TEXT, notes TEXT, owner TEXT, duration INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)"
  ).run();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/app" || url.pathname.startsWith("/app/")) return platform(request, env, url);
    const GATEWAY = ["https://", "api.telnyx", ".com/v2"].join("");
    const apiKey = env.VOICE_API_KEY;
    const db = env && env.DB ? env.DB : null;

    const missing = ["VOICE_API_KEY", "SUPER_ADMIN_PASS", "AGENT_PASS", "SESSION_SECRET"].filter(k => !env[k]);
    if (missing.length) return jsonRes({ success: false, error: "Server setup missing: " + missing.join(", ") }, 500);

    if (url.pathname === "/api/login" && request.method === "POST") {
      const { username, password } = await request.json();
      const u = String(username || "").trim().toLowerCase();
      const isAdmin = u === CONFIG.ADMIN_USER;
      const ag = !isAdmin && Object.hasOwn(CONFIG.AGENTS, u) ? CONFIG.AGENTS[u] : null;
      let token = null;
      if ((await checkToken(u, password, env)).ok) token = password;
      else if ((isAdmin && safeEqual(password, env.SUPER_ADMIN_PASS)) || (ag && ag.active && safeEqual(password, env.AGENT_PASS))) token = await makeToken(u, env);
      if (!token) return jsonRes({ success: false, error: "Invalid username or password!" }, 401);
      if (isAdmin) return jsonRes({ success: true, role: "admin", token, agents: CONFIG.AGENTS });
      return jsonRes({ success: true, role: "agent", token, user: u, agentId: ag.id, fullName: ag.name, callerNum: ag.num });
    }

    if (url.pathname === "/api/token" && request.method === "POST") {
      const auth = await getAuthRole(request, env);
      if (!auth.ok || auth.role !== "agent") return jsonRes({ error: "Unauthorized" }, 401);
      const ag = CONFIG.AGENTS[auth.user];
      if (!ag || !ag.active) return jsonRes({ error: "Your dialing is paused. Contact the admin." }, 403);
      try {
        const c1 = await (await fetch(GATEWAY + "/credential_connections", { headers: { "Authorization": "Bearer " + apiKey } })).json();
        if (!c1.data || !c1.data[0]) return jsonRes({ error: "Voice line is not set up (check the API key and SIP connection)" }, 500);
        const c2 = await (await fetch(GATEWAY + "/telephony_credentials", {
          method: "POST",
          headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ connection_id: c1.data[0].id })
        })).json();
        const tok = await (await fetch(GATEWAY + "/telephony_credentials/" + c2.data.id + "/token", {
          method: "POST",
          headers: { "Authorization": "Bearer " + apiKey }
        })).text();
        if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(tok.trim())) return jsonRes({ error: "Voice line rejected the login" }, 500);
        return jsonRes({ token: tok.trim(), callerId: ag.num || CONFIG.CALLER_ID });
      } catch (e) {
        return jsonRes({ error: "Voice gateway unavailable" }, 500);
      }
    }

    if (url.pathname === "/api/balance" && request.method === "GET") {
      const auth = await getAuthRole(request, env);
      if (!auth.ok || auth.role !== "admin") return jsonRes({ error: "Forbidden" }, 403);
      try {
        const r = await fetch(GATEWAY + "/balance", { headers: { "Authorization": "Bearer " + apiKey } });
        const d = await r.json();
        const bal = d && d.data ? Number(d.data.balance || 0) : null;
        const currency = (d && d.data && d.data.currency) || "USD";
        return jsonRes({ balance: bal, currency, lowThreshold: CONFIG.LOW_BALANCE_WARN });
      } catch (e) {
        return jsonRes({ balance: null, currency: "USD", lowThreshold: CONFIG.LOW_BALANCE_WARN });
      }
    }

    if (url.pathname === "/api/recordings" && request.method === "GET") {
      const auth = await getAuthRole(request, env);
      if (!auth.ok || auth.role !== "admin") return jsonRes({ error: "Forbidden: Admin only" }, 403);
      try {
        const res = await fetch(GATEWAY + "/recordings?page[size]=200", {
          headers: { "Authorization": "Bearer " + apiKey }
        });
        const data = await res.json();
        const items = (data.data || []).map(r => ({
          id: r.id,
          to: r.to,
          duration_sec: Math.round((r.duration_millis || 0) / 1000),
          created_at: r.created_at,
          ready: Boolean(r.download_urls && (r.download_urls.mp3 || r.download_urls.wav))
        }));
        return jsonRes({ recordings: items });
      } catch (e) {
        return jsonRes({ error: "Could not load recordings", recordings: [] }, 500);
      }
    }

    if (url.pathname === "/api/recordings/stream" && request.method === "GET") {
      const auth = await getAuthFromQueryOrHeader(request, url, env);
      if (!auth.ok || auth.role !== "admin") return new Response("Forbidden", { status: 403 });
      const recId = (url.searchParams.get("id") || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!recId) return new Response("Invalid id", { status: 400 });
      try {
        const metaRes = await fetch(GATEWAY + "/recordings/" + recId, {
          headers: { "Authorization": "Bearer " + apiKey }
        });
        const meta = await metaRes.json();
        const mediaUrl = meta && meta.data && meta.data.download_urls && (meta.data.download_urls.mp3 || meta.data.download_urls.wav);
        if (!mediaUrl) return new Response("Recording not ready", { status: 404 });
        const audioRes = await fetch(mediaUrl);
        if (!audioRes.ok || !audioRes.body) return new Response("Stream error", { status: 502 });
        const ct = audioRes.headers.get("content-type") || "audio/mpeg";
        const headers = new Headers({
          "Content-Type": ct,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff"
        });
        if (url.searchParams.get("dl") === "1") {
          headers.set("Content-Disposition", `attachment; filename="call_${recId}.mp3"`);
        }
        return new Response(audioRes.body, { status: 200, headers });
      } catch (e) {
        return new Response("Playback failed", { status: 500 });
      }
    }

    if (url.pathname === "/api/leads") {
      if (!db) return jsonRes({ error: "Database binding missing" }, 500);
      const auth = await getAuthRole(request, env);
      if (!auth.ok) return jsonRes({ error: "Unauthorized" }, 401);
      await ensureSchema(db);

      if (request.method === "GET") {
        const rows = auth.role === "admin"
          ? await db.prepare("SELECT * FROM leads ORDER BY id DESC LIMIT 5000").all()
          : await db.prepare("SELECT id, batch_label, name, company, phone, email, address, status, callback_at, notes, owner, duration, created_at, updated_at FROM leads WHERE (owner = ? OR owner IS NULL OR owner = '') AND status = 'New' ORDER BY id ASC LIMIT 200").bind(auth.user).all();
        return jsonRes({ role: auth.role, agents: auth.role === "admin" ? CONFIG.AGENTS : undefined, leads: rows.results || [] });
      }

      if (request.method === "POST") {
        if (auth.role !== "admin") return jsonRes({ error: "Forbidden: Admin only" }, 403);
        const body = await request.json();
        const list = Array.isArray(body.leads) ? body.leads : [];
        const batchLabel = String(body.batchLabel || "").trim() || ("Batch-" + new Date().toISOString().slice(0, 16).replace("T", " "));
        const allowDup = Boolean(body.allowDup);
        let inserted = 0, skipped = 0;
        for (const item of list) {
          const phone = String(item.phone || "").replace(/[^+0-9]/g, "");
          if (!phone) continue;
          const dnc = await db.prepare("SELECT id FROM leads WHERE phone = ? AND status = 'Do Not Call' LIMIT 1").bind(phone).first();
          if (dnc) { skipped++; continue; }
          if (!allowDup) {
            const existing = await db.prepare("SELECT id FROM leads WHERE phone = ? AND status = 'New' LIMIT 1").bind(phone).first();
            if (existing) { skipped++; continue; }
          }
          await db.prepare(
            "INSERT INTO leads (batch_label, name, company, phone, email, address, status, owner) VALUES (?, ?, ?, ?, ?, ?, 'New', ?)"
          ).bind(batchLabel, item.name || "Unknown", item.company || "", phone, item.email || "", item.address || "", item.owner || "").run();
          inserted++;
        }
        return jsonRes({ success: true, inserted, skipped, batchLabel });
      }
    }
        if (url.pathname === "/api/leads/archive-new" && request.method === "POST") {
      if (!db) return jsonRes({ error: "Database binding missing" }, 500);
      const auth = await getAuthRole(request, env);
      if (!auth.ok || auth.role !== "admin") return jsonRes({ error: "Forbidden: Admin only" }, 403);
      await ensureSchema(db);
      const body = await request.json().catch(() => ({}));
      const keepBatch = String(body.keepBatch || "").trim();
      const res = keepBatch
        ? await db.prepare("UPDATE leads SET status = 'Archived', updated_at = CURRENT_TIMESTAMP WHERE status = 'New' AND COALESCE(batch_label, '') != ?").bind(keepBatch).run()
        : await db.prepare("UPDATE leads SET status = 'Archived', updated_at = CURRENT_TIMESTAMP WHERE status = 'New'").run();
      return jsonRes({ success: true, archived: Number((res && res.meta && res.meta.changes) || 0) });
    }

    if (url.pathname.startsWith("/api/leads/") && request.method === "PATCH") {
      if (!db) return jsonRes({ error: "Database binding missing" }, 500);
      const auth = await getAuthRole(request, env);
      if (!auth.ok) return jsonRes({ error: "Unauthorized" }, 401);
      await ensureSchema(db);
      const id = Number(url.pathname.split("/").pop());
      if (!id) return jsonRes({ error: "Invalid lead id" }, 400);
      const body = await request.json();
      if (auth.role === "admin") {
        await db.prepare(
          "UPDATE leads SET status = COALESCE(?, status), callback_at = COALESCE(?, callback_at), notes = COALESCE(?, notes), owner = COALESCE(?, owner), updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        ).bind(body.status ?? null, body.callback_at ?? null, body.notes ?? null, body.owner !== undefined ? body.owner : null, id).run();
      } else {
        await db.prepare(
          "UPDATE leads SET status = COALESCE(?, status), callback_at = COALESCE(?, callback_at), notes = COALESCE(?, notes), owner = ?, duration = MAX(duration, COALESCE(?, 0)), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND (owner = ? OR owner IS NULL OR owner = '')"
        ).bind(body.status ?? null, body.callback_at ?? null, body.notes ?? null, auth.user, Number(body.duration || 0), id, auth.user).run();
      }
      return jsonRes({ success: true });
    }

    const O = String.fromCharCode(60), C = String.fromCharCode(62);
    const t = (n, a = "") => O + n + (a ? " " + a : "") + C, e = (n) => O + "/" + n + C;
    const css = `
      body{background:#0b1220;color:#f8fafc;font-family:Inter,system-ui,sans-serif;margin:0;padding:12px 16px;display:flex;justify-content:center;align-items:flex-start;min-height:100vh;box-sizing:border-box}
      body.login-mode{align-items:center}
      .wrap{display:flex;gap:12px;flex-wrap:wrap;justify-content:center;align-items:flex-start;width:100%;max-width:98vw;margin:0 auto}
      .box{background:#111c33;padding:13px;border-radius:12px;width:265px;text-align:center;border:1px solid #243554;box-shadow:0 10px 24px rgba(0,0,0,.4);box-sizing:border-box}
      .login-card{width:min(360px,92vw);padding:30px 24px;border-radius:20px;margin:auto;position:relative;overflow:hidden;background:linear-gradient(155deg,rgba(255,255,255,.12),rgba(15,23,42,.58));backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border:1.5px solid rgba(125,211,252,.82);box-shadow:inset 0 -4px 16px rgba(56,189,248,.42),0 14px 36px rgba(14,165,233,.28),0 22px 48px rgba(2,6,23,.55);transition:.25s ease}
       body.login-mode{min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 18% 20%,rgba(56,189,248,.25),transparent 42%),radial-gradient(circle at 82% 78%,rgba(244,63,94,.22),transparent 45%),#0b1220}
      .box.login-card:hover{border-color:#fda4af;background:linear-gradient(155deg,rgba(244,63,94,.18),rgba(15,23,42,.65));box-shadow:inset 0 -4px 18px rgba(244,63,94,.68),0 14px 38px rgba(225,29,72,.36)}
      .box.login-card input{background:linear-gradient(155deg,rgba(255,255,255,.08),rgba(15,23,42,.62));border:1.5px solid rgba(125,211,252,.55);border-radius:12px;box-shadow:inset 0 -2px 8px rgba(56,189,248,.22);transition:.2s ease} .box.login-card input:focus{outline:none;border-color:#fda4af;box-shadow:inset 0 -3px 12px rgba(244,63,94,.42),0 0 0 2px rgba(244,63,94,.18)} .box.login-card button{border:1.5px solid rgba(125,211,252,.85);background:linear-gradient(155deg,rgba(255,255,255,.12),rgba(15,23,42,.58));border-radius:12px;box-shadow:inset 0 -3px 12px rgba(56,189,248,.45),0 8px 22px rgba(14,165,233,.28);transition:.2s ease} .box.login-card button:hover{border-color:#fda4af;background:linear-gradient(155deg,rgba(244,63,94,.28),rgba(15,23,42,.66));box-shadow:inset 0 -4px 16px rgba(244,63,94,.72),0 10px 26px rgba(225,29,72,.4);transform:translateY(-1px)}
      .crm{background:#111c33;padding:14px 16px;border-radius:12px;flex:1;min-width:320px;max-width:560px;border:1px solid #243554;box-shadow:0 10px 24px rgba(0,0,0,.4);box-sizing:border-box;text-align:left}
      .admin-card{max-width:98vw;width:100%;padding:24px 26px}
      input,textarea,select{width:100%;padding:7px 8px;margin:4px 0;border-radius:7px;border:1px solid #2f456e;background:#0b1220;color:#f8fafc;font-size:12px;box-sizing:border-box;color-scheme:dark}
      .cal-wrap{display:flex;gap:6px;align-items:center;margin:4px 0}
      .cal-btn{background:#1e2f4d;color:#e2e8f0;font-weight:600;padding:7px 10px;border-radius:7px;white-space:nowrap;border:1px solid #334b75;font-size:11.5px}
      #num{font-size:15px;text-align:center;padding:7px}
      .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:5px;margin:6px 0}
      button{padding:6px 8px;border:1px solid #334b75;border-radius:7px;background:#1a2742;color:#e2e8f0;font-size:11.5px;cursor:pointer;transition:.15s;line-height:1.25}
      button:hover{background:#26395e;border-color:#4b689c}
      button:disabled{opacity:.45;cursor:not-allowed}
      .admin-card .nav{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:9px;background:rgba(15,23,42,.52);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border:1px solid rgba(56,189,248,.28);border-radius:16px;padding:8px;margin-bottom:18px;box-shadow:0 10px 28px rgba(2,6,23,.42),inset 0 1px 0 rgba(255,255,255,.12)}
      @media(max-width:960px){.admin-card .nav{grid-template-columns:repeat(3,minmax(0,1fr))}}
      @media(max-width:560px){.admin-card .nav{grid-template-columns:repeat(2,minmax(0,1fr))}}
      .admin-card .nav button{width:100%;padding:12px 14px;font-size:13.5px;font-weight:600;border-radius:12px;border:1.5px solid rgba(125,211,252,.78);background:linear-gradient(155deg,rgba(255,255,255,.11),rgba(15,23,42,.58));color:#f1f5f9;text-align:center;white-space:nowrap;box-shadow:inset 0 -3px 10px rgba(56,189,248,.38),0 6px 18px rgba(14,165,233,.26);transition:.2s ease}
      .admin-card .nav button:hover{border-color:#fda4af;background:linear-gradient(155deg,rgba(244,63,94,.22),rgba(15,23,42,.65));color:#fff;box-shadow:inset 0 -4px 14px rgba(244,63,94,.65),0 8px 22px rgba(225,29,72,.38);transform:translateY(-1px)}
      .admin-card .nav button.active-tab{border:1.5px solid #bae6fd;background:linear-gradient(145deg,rgba(56,189,248,.34),rgba(37,99,235,.58));color:#fff;font-weight:700;box-shadow:inset 0 -4px 14px rgba(125,211,252,.72),0 8px 24px rgba(56,189,248,.42)}
      .admin-card .nav button.active-tab:hover{border-color:#fda4af;background:linear-gradient(145deg,rgba(244,63,94,.34),rgba(159,18,57,.58));box-shadow:inset 0 -4px 16px rgba(251,113,133,.82),0 8px 24px rgba(225,29,72,.46)}
      .kpis{display:grid;grid-template-columns:repeat(4,minmax(220px,1fr));gap:14px;margin-bottom:16px}
      @media(max-width:900px){.kpis{grid-template-columns:repeat(2,1fr)}}
      .admin-card .kpi{background:linear-gradient(155deg,rgba(255,255,255,.1),rgba(15,23,42,.52));backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);padding:16px 18px;border:1.5px solid rgba(125,211,252,.72);border-radius:15px;box-shadow:inset 0 -3px 12px rgba(56,189,248,.34),0 10px 24px rgba(2,6,23,.32);transition:.2s ease}
      .admin-card .kpi:hover{transform:translateY(-2px);border-color:#fda4af;background:linear-gradient(155deg,rgba(244,63,94,.18),rgba(15,23,42,.62));box-shadow:inset 0 -4px 16px rgba(244,63,94,.62),0 12px 26px rgba(225,29,72,.35)}
      .admin-card .kpi b{font-size:22px;display:block;color:#e0f2fe;margin-top:6px;text-shadow:0 2px 12px rgba(56,189,248,.22)}
      .admin-card .kpi b{font-size:22px;display:block;color:#e0f2fe;margin-top:6px;text-shadow:0 2px 12px rgba(56,189,248,.22)}
      .dash-grid{display:grid;grid-template-columns:1.6fr 1fr;gap:16px;margin-bottom:10px}
      @media(max-width:900px){.dash-grid{grid-template-columns:1fr}}
      .panel-box{background:#0b1220;padding:16px;border-radius:9px;border:1px solid #243554}
      .filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:7px;background:#0b1220;padding:9px;border-radius:9px;border:1px solid #243554;margin-bottom:9px}
      .range-bar{display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin-bottom:9px}
      .pager{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;font-size:11.5px;color:#94a3b8}
      .green{background:#14532d;border-color:#22c55e;color:#dcfce7;width:32%;font-weight:600;padding:7px 4px;font-size:11.5px}
      .green:hover{background:#166534}
      .red{background:#450a0a;border-color:#ef4444;color:#fee2e2;width:32%;font-weight:600;padding:7px 4px;font-size:11.5px}
      .red:hover{background:#7f1d1d}
      .mute{background:#1e293b;border-color:#475569;color:#e2e8f0;width:32%;font-weight:600;padding:7px 4px;font-size:11.5px}
      .mute.active{background:#854d0e;border-color:#facc15;color:#fef9c3}
      .pause-btn{background:#1e293b;border-color:#64748b;color:#f8fafc;font-weight:600;width:100%;margin-top:5px;padding:7px;font-size:11.5px}
      .pause-btn.paused{background:#14532d;border-color:#4ade80;color:#dcfce7}
      .row{display:flex;justify-content:space-between;align-items:center;gap:8px;background:#0b1220;padding:12px 14px;border-radius:7px;margin:5px 0;font-size:13.5px;border:1px solid #1e2f4d}
      .kv{display:grid;grid-template-columns:85px 1fr;gap:4px 8px;background:#0b1220;padding:9px 10px;border-radius:8px;margin:8px 0;font-size:12px;border:1px solid #243554}
      .lbl{color:#94a3b8}
      .actions{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:8px}
      .actions button{padding:6px 6px;font-size:11px;border-radius:6px}
      @media(max-width:520px){.actions{grid-template-columns:repeat(2,1fr)}}
      .admin-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
      .btn-int{background:#132a22;border-color:#22c55e;color:#bbf7d0;font-weight:600}
      .btn-int:hover{background:#16382c}
      .btn-not{background:#241922;border-color:#64748b;color:#e2e8f0;font-weight:500}
      .btn-na{background:#182235;border-color:#475569;color:#cbd5e1;font-weight:500}
      .btn-cb{background:#2a2214;border-color:#a16207;color:#fde68a;font-weight:500}
      .btn-busy{background:#1e1b33;border-color:#6366f1;color:#e0e7ff;font-weight:500}
      .btn-wrong{background:#291720;border-color:#9f1239;color:#fecdd3;font-weight:500}
      .btn-vm{background:#152538;border-color:#0284c7;color:#bae6fd;font-weight:500}
      .btn-dnc{background:#2b1115;border-color:#dc2626;color:#fca5a5;font-weight:600}
      .btn-ai{background:#13282b;border-color:#0d9488;color:#99f6e4;font-weight:500}
      .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;background:#1e2f4d;color:#e2e8f0;border:1px solid #334b75}
      .alert-low{background:#450a0a;color:#fecaca;border-color:#f87171}
      .due{color:#facc15;font-weight:bold}
      table{width:100%;border-collapse:collapse;font-size:13.5px;margin-top:6px}
      th,td{border-bottom:1px solid #243554;padding:10px 9px;text-align:left;vertical-align:middle}
      th{color:#94a3b8;font-weight:600}
    `;

    const js = `
     const ALL_STATUSES=["New","Interested","Not Interested","No Answer","Callback","Busy","Wrong Number","Voicemail","Do Not Call","AI / Bot Answered","Archived"];
      let rtc,callObj,cid,timerInt=null,callSecs=0,lastCallSecs=0,isMuted=false,audioCtx=null,wasActive=false,autoTimer=null,isDialing=false,savingDisp=false,hangupAt=0,graceTimer=null,xlsxReady=false;
      let authUser="",authPass="",authRole="",leads=[],recordings=[],activeIdx=-1,activeLeadId=null,leadFilter="ALL",adminMenu="dashboard",qcSort="all";
      let ranges={dash:"today",leads:"today",cb:"today",qc:"today",hist:"today",rep:"today"};
      let pages={dash:1,leads:1,cb:1,qc:1,hist:1,rep:1};
      let sizes={dash:20,leads:20,cb:20,qc:20,hist:20,rep:20};
      let fileQueue=[],isUploadingQueue=false,isPaused=false,agentsMap={},draftTimer=null,draftDirty=false;
      const g=(id)=>document.getElementById(id);
      document.body.classList.add("login-mode");

      const s=document.createElement("script");
      s.src=["https://","cdn.jsdelivr",".net/npm/@telnyx/webrtc@2.29.0/lib/bundle.min.js"].join("");
      s.onload=()=>{const u=localStorage.getItem("mns_u"),p=localStorage.getItem("mns_p");if(u&&p){g("u").value=u;g("p").value=p;doLogin(true);}};
      document.head.appendChild(s);

      const xl=document.createElement("script");
      xl.src=["https://","cdn.jsdelivr",".net/npm/xlsx@0.18.5/dist/xlsx.full.min.js"].join("");
      xl.onload=()=>{xlsxReady=true;};
      document.head.appendChild(xl);

      function authHeaders(){return{"Content-Type":"application/json","x-user":authUser,"x-pass":authPass};}

      function isTypingField(){
        const el=document.activeElement;
        return el && (el.id==="l-note" || el.id==="l-cal");
      }

      function setDispButtonsDisabled(disabled){
        ["d-int","d-not","d-na","d-cb","d-busy","d-wrong","d-vm","d-dnc","d-ai"].forEach(id=>{const b=g(id);if(b)b.disabled=disabled;});
      }

      function syncDispButtons(){
        if(authRole!=="agent") return;
        const inCall=Boolean(callObj && callObj.state!=="destroy");
        const inGrace=(Date.now()-hangupAt)<1050;
        const lock=savingDisp || inCall || inGrace;
        setDispButtonsDisabled(lock);
        if(g("draft-state")){
          if(savingDisp) g("draft-state").innerText="Saving...";
          else if(inCall) g("draft-state").innerText="Hang up first";
          else if(inGrace) g("draft-state").innerText="Wait 1s...";
          else if(draftDirty) g("draft-state").innerText="Saving draft...";
          else g("draft-state").innerText="Auto-save ready";
        }
      }

      function scheduleDraftSave(){
        if(authRole!=="agent" || !activeLeadId) return;
        draftDirty=true;
        syncDispButtons();
        if(draftTimer) clearTimeout(draftTimer);
        draftTimer=setTimeout(()=>flushDraft(activeLeadId),1500);
      }

      async function flushDraft(targetId){
        if(draftTimer){clearTimeout(draftTimer);draftTimer=null;}
        const id=targetId||activeLeadId;
        if(!draftDirty || !id || authRole!=="agent") return;
        draftDirty=false;
        const notes=g("l-note")?g("l-note").value:"";
        const callback_at=g("l-cal")?g("l-cal").value:"";
        try{
          await fetch("/api/leads/"+id,{method:"PATCH",headers:authHeaders(),body:JSON.stringify({notes,callback_at,duration:Math.max(callSecs,lastCallSecs)})});
          syncDispButtons();
        }catch(e){
          draftDirty=true;
        }
      }

      function openCalPicker(){
        const el=g("l-cal");if(!el)return;
        if(typeof el.showPicker==="function") el.showPicker();
        else el.focus();
      }

      function applyRoleUI(role){
        authRole=role;
        const isAdmin=role==="admin";
        g("admin-shell").style.display=isAdmin?"block":"none";
        g("agent-shell").style.display=isAdmin?"none":"block";
        g("dialer-view").style.display=isAdmin?"none":"block";
        g("workspace").style.maxWidth=isAdmin?"1300px":"980px";
        syncDispButtons();
      }

      function setAdminMenu(m){
        adminMenu=m;
        ["dashboard","leads","callbacks","qc","history","report"].forEach(k=>{
          const b=g("m-"+k);if(b)b.className=(k===m?"active-tab":"");
          const p=g("p-"+k);if(p)p.style.display=(k===m?"block":"none");
        });
        if(m==="dashboard") renderDashboard();
        if(m==="leads"){renderBatches();renderTable();}
        if(m==="callbacks") renderCallbacks();
        if(m==="qc") renderRecordings();
        if(m==="history") renderHistory();
        if(m==="report") renderFullReport();
      }

      function setFilter(f){
        leadFilter=f;pages.leads=1;
        ["ALL",...ALL_STATUSES].forEach(k=>{
          const b=g("tab-"+k);if(b)b.className=(k===f?"active-tab":"");
        });
        renderTable();
      }

      function matchRange(dateStr,mode,fromStr,toStr){
        if(mode==="all") return true;
        const dt=dateStr?new Date(String(dateStr).replace(" ","T")):null;
        if(!dt || isNaN(dt.getTime())) return false;
        const now=new Date();
        const today=new Date(now.getFullYear(),now.getMonth(),now.getDate());
        const yesterday=new Date(today); yesterday.setDate(today.getDate()-1);
        const weekStart=new Date(today); weekStart.setDate(today.getDate()-today.getDay());
        const lastWeekStart=new Date(weekStart); lastWeekStart.setDate(weekStart.getDate()-7);
        if(mode==="today") return dt>=today;
        if(mode==="yesterday") return dt>=yesterday && dt<today;
        if(mode==="week") return dt>=weekStart;
        if(mode==="lastweek") return dt>=lastWeekStart && dt<weekStart;
        if(mode==="custom"){
          const f=fromStr?new Date(fromStr+"T00:00:00"):null;
          const t=toStr?new Date(toStr+"T23:59:59"):null;
          if(f && dt<f) return false;
          if(t && dt>t) return false;
        }
        return true;
      }

      function setSectionRange(sec,mode){
        ranges[sec]=mode;pages[sec]=1;
        ["today","yesterday","week","lastweek","all","custom"].forEach(k=>{
          const b=g(sec+"-r-"+k);if(b)b.className=(k===mode?"active-tab":"");
        });
        const c=g(sec+"-custom");if(c)c.style.display=mode==="custom"?"flex":"none";
        if(sec==="dash") renderDashboard();
        if(sec==="leads"){renderBatches();renderTable();}
        if(sec==="cb") renderCallbacks();
        if(sec==="qc") renderRecordings();
        if(sec==="hist") renderHistory();
        if(sec==="rep") renderFullReport();
      }

      function changePage(sec,delta){
        pages[sec]=Math.max(1,(pages[sec]||1)+delta);
        if(sec==="dash") renderDashboard();
        if(sec==="leads") renderTable();
        if(sec==="cb") renderCallbacks();
        if(sec==="qc") renderRecordings();
        if(sec==="hist") renderHistory();
        if(sec==="rep") renderFullReport();
      }

      function changeSize(sec,val){
        sizes[sec]=Number(val)||20;pages[sec]=1;
        if(sec==="dash") renderDashboard();
        if(sec==="leads") renderTable();
        if(sec==="cb") renderCallbacks();
        if(sec==="qc") renderRecordings();
        if(sec==="hist") renderHistory();
        if(sec==="rep") renderFullReport();
      }

      function pagerHtml(sec,total){
        const sz=sizes[sec]||20;
        const maxP=Math.max(1,Math.ceil(total/sz));
        const p=Math.min(pages[sec]||1,maxP);
        pages[sec]=p;
        return "<div class='pager'><span>Showing "+total+" records | Page "+p+" of "+maxP+"</span><div style='display:flex;gap:6px'><button "+(p<=1?"disabled":"")+" onclick=\\"changePage('"+sec+"',-1)\\">← Prev</button><button "+(p>=maxP?"disabled":"")+" onclick=\\"changePage('"+sec+"',1)\\">Next →</button></div></div>";
      }

      function clearHistoryFilters(){
        g("h-agent").value=""; g("h-phone").value=""; g("h-status").value="";
        g("hist-from").value=""; g("hist-to").value="";
        setSectionRange("hist","today");
      }

      function togglePause(){
        isPaused=!isPaused;
        if(autoTimer){clearTimeout(autoTimer);autoTimer=null;}
        const b=g("pauseBtn");
        if(b){b.innerText=isPaused?"Resume Auto-Dial":"Pause Auto-Dial";b.className=isPaused?"pause-btn paused":"pause-btn";}
        if(g("st")) g("st").innerText=isPaused?"⏸ Paused (Auto-dial off)":"● Ready to Call";
      }

      function ownerSelectHtml(id,currentOwner){
        let opts="<option value=''>Shared Pool (All)</option>";
        for(let k in agentsMap){
          const sel=(currentOwner||"").toLowerCase()===k?" selected":"";
          opts+="<option value='"+k+"'"+sel+">"+agentsMap[k].name+"</option>";
        }
        return "<select onchange='reassignLead("+id+",this.value)' style='padding:4px;margin:0;font-size:11px'>"+opts+"</select>";
      }

      async function reassignLead(id,owner){
        const r=await fetch("/api/leads/"+id,{method:"PATCH",headers:authHeaders(),body:JSON.stringify({owner})});
        if(!r.ok){alert("Failed to assign lead");return;}
        await fetchLeads();
      }

      async function loadBalance(){
        if(authRole!=="admin") return;
        const r=await fetch("/api/balance",{headers:authHeaders()});
        const d=await r.json();
        const el=g("bal-signal");
        if(!el) return;
        if(d.balance===null || d.balance===undefined || isNaN(d.balance)){
          el.className="pill"; el.innerText="Balance: Unavailable"; return;
        }
        const low=Number(d.balance) <= Number(d.lowThreshold||15);
        el.className=low?"pill alert-low":"pill";
        el.innerText=(low?"⚠ Low Balance: ":"Balance: ")+"$"+Number(d.balance).toFixed(2)+" "+d.currency;
      }

      function fmtMinSec(sec){
        const s=Math.max(0,Number(sec||0));
        return String(Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0")+" min";
      }

      function renderDashboard(){
        if(authRole!=="admin") return;
        const fromStr=g("dash-from")&&g("dash-from").value||"";
        const toStr=g("dash-to")&&g("dash-to").value||"";
        const scoped=leads.filter(x=>matchRange(x.updated_at||x.created_at,ranges.dash,fromStr,toStr));
        const totalCalls=scoped.length;
        const unanswered=scoped.filter(x=>["No Answer","New","Busy","Voicemail","Wrong Number"].includes(x.status)).length;
        const answered=Math.max(0,totalCalls-unanswered);
        const talkSec=scoped.reduce((s,x)=>s+Number(x.duration||0),0);
        const maxSec=scoped.reduce((m,x)=>Math.max(m,Number(x.duration||0)),0);
        const avgSec=answered?Math.round(talkSec/answered):0;
        const ratio=totalCalls?Math.round((answered/totalCalls)*100):0;
        const cbCount=scoped.filter(x=>x.status==="Callback").length;
        const remNew=leads.filter(x=>x.status==="New").length;

        g("k-total").innerText=totalCalls+" calls";
        g("k-ans").innerText=answered+" calls";
        g("k-unans").innerText=unanswered+" calls";
        g("k-talk").innerText=fmtMinSec(talkSec);
        g("k-avg").innerText=fmtMinSec(avgSec);
        g("k-max").innerText=fmtMinSec(maxSec);
        g("k-ratio").innerText=ratio+" %";
        g("k-cb").innerText=cbCount+" callbacks";

        const sig=g("queue-signal");
        if(remNew===0){sig.className="pill alert-low";sig.innerText="Queue empty — upload daily leads";}
        else if(remNew<=5){sig.className="pill due";sig.innerText="Low queue alert: "+remNew+" new leads left";}
        else{sig.className="pill";sig.innerText="Queue healthy: "+remNew+" new leads waiting";}

        const circ=2*Math.PI*46;
        const ansLen=totalCalls?(answered/totalCalls)*circ:0;
        g("donut-ans").setAttribute("stroke-dasharray",ansLen.toFixed(1)+" "+circ.toFixed(1));
        g("donut-pct").textContent=ratio+"%";
        g("donut-sub").textContent=answered+" of "+totalCalls+" answered";

        const rows=[];
        for(let k in agentsMap){
          const a=agentsMap[k],st={id:a.id,name:a.name,key:k,active:a.active,total:0,int:0,ni:0,na:0,cb:0,busy:0,wrong:0,vm:0,dnc:0,ai:0,sec:0};
          scoped.forEach(x=>{
            if((x.owner||"").toLowerCase()!==k) return;
            st.total++; st.sec+=Number(x.duration||0);
            if(x.status==="Interested")st.int++;
            else if(x.status==="Not Interested")st.ni++;
            else if(x.status==="No Answer")st.na++;
            else if(x.status==="Callback")st.cb++;
            else if(x.status==="Busy")st.busy++;
            else if(x.status==="Wrong Number")st.wrong++;
            else if(x.status==="Voicemail")st.vm++;
            else if(x.status==="Do Not Call")st.dnc++;
            else if(x.status==="AI / Bot Answered")st.ai++;
          });
          rows.push(st);
        }
        const sz=sizes.dash||20;
        const maxP=Math.max(1,Math.ceil(rows.length/sz));
        pages.dash=Math.min(pages.dash||1,maxP);
        const slice=rows.slice((pages.dash-1)*sz,pages.dash*sz);
        g("alist").innerHTML=slice.map(st=>
          "<div class='row'><div><b>#"+st.id+" "+st.name+"</b> ("+st.key+")<br><span style='color:#94a3b8'>Calls: "+st.total+" | Int: "+st.int+" | NI: "+st.ni+" | NA: "+st.na+" | CB: "+st.cb+" | Busy: "+st.busy+" | Wrong: "+st.wrong+" | VM: "+st.vm+" | DNC: "+st.dnc+" | AI: "+st.ai+" | Talk: "+Math.floor(st.sec/60)+"m "+(st.sec%60)+"s</span></div><span style='color:"+(st.active?"#4ade80":"#f87171")+"'>"+(st.active?"Active":"Paused")+"</span></div>"
        ).join("");
        g("dash-pager").innerHTML=pagerHtml("dash",rows.length);
      }

      function renderBatches(){
        const tb=g("batchRows");if(!tb)return;
        const fromStr=g("leads-from")&&g("leads-from").value||"";
        const toStr=g("leads-to")&&g("leads-to").value||"";
        const scoped=leads.filter(x=>matchRange(x.created_at||x.updated_at,ranges.leads,fromStr,toStr));
        const map={};
        scoped.forEach(x=>{
          const key=x.batch_label||"Legacy-Import";
          if(!map[key]) map[key]={label:key,date:x.created_at||x.updated_at||"-",count:0,newCount:0};
          map[key].count++;
          if(x.status==="New") map[key].newCount++;
        });
        const rows=Object.values(map);
        if(!rows.length){tb.innerHTML="<tr><td colspan='5'>No upload batches in selected range.</td></tr>";return;}
        tb.innerHTML=rows.map(b=>{
          const safe=b.label.replace(/'/g,"");
          return "<tr><td><b>"+b.label+"</b></td><td>"+b.date+"</td><td>"+b.count+"</td><td>"+b.newCount+"</td><td style='display:flex;gap:6px'><button style='padding:4px 8px;font-size:11px;background:#0284c7' onclick=\\"downloadBatchCSV('"+safe+"')\\">CSV</button><button style='padding:4px 8px;font-size:11px;background:#16a34a' onclick=\\"requeueBatch('"+safe+"')\\">Re-Queue</button></td></tr>";
        }).join("");
      }

      function downloadBatchCSV(batchLabel){
        const list=leads.filter(x=>(x.batch_label||"Legacy-Import")===batchLabel);
        exportRowsCSV(list,"leads_"+batchLabel.replace(/[^a-zA-Z0-9_-]/g,"_")+".csv");
      }

      function matchRecycleDate(x,status,recycleDate,fromStr,toStr){
        if(x.status!==status) return false;
        if(recycleDate){
          const targetField=status==="Callback"?(x.callback_at||""):(x.updated_at||x.created_at||"");
          return String(targetField).startsWith(recycleDate);
        }
        const rangeField=status==="Callback"?(x.callback_at||x.updated_at||x.created_at):(x.updated_at||x.created_at);
        return matchRange(rangeField,ranges.leads,fromStr,toStr);
      }

      function downloadStatusCSV(status){
        const fromStr=g("leads-from")&&g("leads-from").value||"";
        const toStr=g("leads-to")&&g("leads-to").value||"";
        const recycleDate=(g("cb-dl-date")&&g("cb-dl-date").value)||"";
        const list=leads.filter(x=>matchRecycleDate(x,status,recycleDate,fromStr,toStr));
        exportRowsCSV(list,status.toLowerCase().replace(/[^a-z0-9]+/g,"_")+(recycleDate?"_"+recycleDate:"")+".csv");
      }

      async function requeueStatusLeads(status){
        const owner=g("assignOwner")?g("assignOwner").value:"";
        const fromStr=g("leads-from")&&g("leads-from").value||"";
        const toStr=g("leads-to")&&g("leads-to").value||"";
        const recycleDate=(g("cb-dl-date")&&g("cb-dl-date").value)||"";
        const list=leads.filter(x=>matchRecycleDate(x,status,recycleDate,fromStr,toStr));
        if(!list.length){alert("No matching "+status+" leads found.");return;}
        for(const x of list){
          await fetch("/api/leads/"+x.id,{method:"PATCH",headers:authHeaders(),body:JSON.stringify({status:"New",owner})});
        }
        g("upload-msg").innerText="Re-queued "+list.length+" "+status+" leads.";
        await fetchLeads();
      }

      async function requeueBatch(batchLabel){
        const owner=g("assignOwner")?g("assignOwner").value:"";
        const target=leads.filter(x=>(x.batch_label||"Legacy-Import")===batchLabel);
        if(!target.length) return;
        for(const x of target){
          await fetch("/api/leads/"+x.id,{method:"PATCH",headers:authHeaders(),body:JSON.stringify({status:"New",owner})});
        }
        g("upload-msg").innerText="Re-queued "+target.length+" leads from "+batchLabel+".";
        await fetchLeads();
      }
        async function archiveOldNewQueue(){
    if(authRole!=="admin"){alert("Access denied");return;}
    const keepBatch=(g("batchName")&&g("batchName").value.trim())||"";
    const msg=keepBatch
      ? "Archive all pending New leads except batch " + keepBatch + "?"
      : "Archive ALL pending New leads so agent queue becomes 0?";
    if(!confirm(msg)) return;
    const r=await fetch("/api/leads/archive-new",{method:"POST",headers:authHeaders(),body:JSON.stringify({keepBatch})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){alert(d.error||"Failed to archive queue");return;}
    if(g("upload-msg")) g("upload-msg").innerText="Archived " + (d.archived||0) + " old New leads.";
    await fetchLeads();
  }

      function getFilteredLeadsTable(){
        const q=(g("l-search")&&g("l-search").value||"").trim().toLowerCase();
        const ag=(g("l-agent-filter")&&g("l-agent-filter").value||"").toLowerCase();
        const fromStr=g("leads-from")&&g("leads-from").value||"";
        const toStr=g("leads-to")&&g("leads-to").value||"";
        return leads.filter(x=>{
          if(leadFilter!=="ALL" && x.status!==leadFilter) return false;
          if(ag && (x.owner||"").toLowerCase()!==ag) return false;
          if(q && !String(x.name||"").toLowerCase().includes(q) && !String(x.phone||"").includes(q) && !String(x.batch_label||"").toLowerCase().includes(q)) return false;
          return matchRange(x.created_at||x.updated_at,ranges.leads,fromStr,toStr);
        });
      }

      function renderTable(){
        if(authRole!=="admin") return;
        const tb=g("leadRows");if(!tb)return;
        const filtered=getFilteredLeadsTable();
        if(!filtered.length){tb.innerHTML="<tr><td colspan='7'>No leads match this filter.</td></tr>";g("leads-pager").innerHTML=pagerHtml("leads",0);return;}
        const sz=sizes.leads||20,maxP=Math.max(1,Math.ceil(filtered.length/sz));
        pages.leads=Math.min(pages.leads||1,maxP);
        const slice=filtered.slice((pages.leads-1)*sz,pages.leads*sz);
        tb.innerHTML=slice.map(x=>{
          const isDue=x.status==="Callback"&&x.callback_at&&new Date(x.callback_at)<=new Date();
          return "<tr><td>"+(x.name||"")+"</td><td>"+(x.phone||"")+"</td><td>"+(x.batch_label||"-")+"</td><td>"+(x.status||"")+"</td><td>"+ownerSelectHtml(x.id,x.owner)+"</td><td>"+(x.notes||"-")+"</td><td class='"+(isDue?"due":"")+"'>"+(x.callback_at||"-")+"</td></tr>";
        }).join("");
        g("leads-pager").innerHTML=pagerHtml("leads",filtered.length);
      }

      function getFilteredHistory(){
        const ag=(g("h-agent")&&g("h-agent").value||"").toLowerCase();
        const ph=(g("h-phone")&&g("h-phone").value||"").trim();
        const st=(g("h-status")&&g("h-status").value||"");
        const fromStr=g("hist-from")&&g("hist-from").value||"";
        const toStr=g("hist-to")&&g("hist-to").value||"";
        return leads.filter(x=>{
          if(ag && (x.owner||"").toLowerCase()!==ag) return false;
          if(ph && !String(x.phone||"").includes(ph) && !String(x.name||"").toLowerCase().includes(ph.toLowerCase())) return false;
          if(st && x.status!==st) return false;
          return matchRange(x.updated_at||x.created_at,ranges.hist,fromStr,toStr);
        });
      }

      function renderHistory(){
        const tb=g("histRows");if(!tb)return;
        const list=getFilteredHistory();
        const calls=list.length;
        const answered=list.filter(x=>!["No Answer","New","Busy","Voicemail","Wrong Number"].includes(x.status)).length;
        const talkSec=list.reduce((s,x)=>s+Number(x.duration||0),0);
        const pct=calls?Math.round((answered/calls)*100):0;
        g("h-summary").innerHTML="<span class='pill'>CALLS <b>"+calls+"</b></span> <span class='pill'>ANSWERED <b>"+answered+" ("+pct+"%)</b></span> <span class='pill'>TALK <b>"+Math.floor(talkSec/3600)+"h "+Math.floor((talkSec%3600)/60)+"m</b></span>";
        if(!list.length){tb.innerHTML="<tr><td colspan='7'>No call history for selected range.</td></tr>";g("hist-pager").innerHTML=pagerHtml("hist",0);return;}
        const sz=sizes.hist||20,maxP=Math.max(1,Math.ceil(list.length/sz));
        pages.hist=Math.min(pages.hist||1,maxP);
        const slice=list.slice((pages.hist-1)*sz,pages.hist*sz);
        tb.innerHTML=slice.map(x=>{
          const d=Number(x.duration||0);
          const dur=Math.floor(d/60)+":"+String(d%60).padStart(2,"0");
          return "<tr><td>"+(x.updated_at||"-")+"</td><td>"+(x.owner||"Shared")+"</td><td>"+(x.phone||"")+"</td><td>"+dur+"</td><td><span class='pill'>"+(x.status||"")+"</span></td><td>"+(x.notes||"-")+"</td><td>"+(x.callback_at||"-")+"</td></tr>";
        }).join("");
        g("hist-pager").innerHTML=pagerHtml("hist",list.length);
      }

      function renderCallbacks(){
        const tb=g("cbRows");if(!tb)return;
        const q=(g("cb-search")&&g("cb-search").value||"").trim().toLowerCase();
        const fromStr=g("cb-from")&&g("cb-from").value||"";
        const toStr=g("cb-to")&&g("cb-to").value||"";
        const cbs=leads.filter(x=>x.status==="Callback"
          && (!q || String(x.name||"").toLowerCase().includes(q) || String(x.phone||"").includes(q) || String(x.owner||"").toLowerCase().includes(q))
          && matchRange(x.callback_at||x.updated_at,ranges.cb,fromStr,toStr))
          .sort((a,b)=>String(a.callback_at||"").localeCompare(String(b.callback_at||"")));
        if(!cbs.length){tb.innerHTML="<tr><td colspan='6'>No callbacks for selected range.</td></tr>";g("cb-pager").innerHTML=pagerHtml("cb",0);return;}
        const sz=sizes.cb||20,maxP=Math.max(1,Math.ceil(cbs.length/sz));
        pages.cb=Math.min(pages.cb||1,maxP);
        const slice=cbs.slice((pages.cb-1)*sz,pages.cb*sz);
        tb.innerHTML=slice.map(x=>{
          const isDue=x.callback_at&&new Date(x.callback_at)<=new Date();
          return "<tr><td>"+(x.name||"")+"</td><td>"+(x.phone||"")+"</td><td class='"+(isDue?"due":"")+"'>"+(x.callback_at||"-")+"</td><td>"+(x.owner||"Shared")+"</td><td>"+(x.notes||"-")+"</td><td><button style='padding:4px 8px;font-size:11px;background:#16a34a' onclick=\\"requeueCallback("+x.id+",'"+(x.owner||"")+"')\\">Re-Queue</button></td></tr>";
        }).join("");
        g("cb-pager").innerHTML=pagerHtml("cb",cbs.length);
      }

      async function requeueCallback(id,owner){
        const r=await fetch("/api/leads/"+id,{method:"PATCH",headers:authHeaders(),body:JSON.stringify({status:"New",owner})});
        if(r.ok){await fetchLeads();setAdminMenu("leads");}
      }

      function renderFullReport(){
        const tb=g("repRows");if(!tb)return;
        const fromStr=g("rep-from")&&g("rep-from").value||"";
        const toStr=g("rep-to")&&g("rep-to").value||"";
        const scoped=leads.filter(x=>matchRange(x.updated_at||x.created_at,ranges.rep,fromStr,toStr));
        const stats={};
        for(let k in agentsMap) stats[k]={name:agentsMap[k].name,total:0,int:0,ni:0,na:0,cb:0,busy:0,wrong:0,vm:0,dnc:0,ai:0,sec:0};
        scoped.forEach(x=>{
          const o=(x.owner||"").toLowerCase();
          if(!stats[o]) return;
          stats[o].total++; stats[o].sec+=Number(x.duration||0);
          if(x.status==="Interested")stats[o].int++;
          else if(x.status==="Not Interested")stats[o].ni++;
          else if(x.status==="No Answer")stats[o].na++;
          else if(x.status==="Callback")stats[o].cb++;
          else if(x.status==="Busy")stats[o].busy++;
          else if(x.status==="Wrong Number")stats[o].wrong++;
          else if(x.status==="Voicemail")stats[o].vm++;
          else if(x.status==="Do Not Call")stats[o].dnc++;
          else if(x.status==="AI / Bot Answered")stats[o].ai++;
        });
        const allRows=Object.keys(stats).map(k=>stats[k]);
        const sz=sizes.rep||20,maxP=Math.max(1,Math.ceil(allRows.length/sz));
        pages.rep=Math.min(pages.rep||1,maxP);
        const slice=allRows.slice((pages.rep-1)*sz,pages.rep*sz);
        tb.innerHTML=slice.map(s=>{
          const conv=s.total?Math.round((s.int/s.total)*100):0;
          return "<tr><td>"+s.name+"</td><td>"+s.total+"</td><td>"+s.int+"</td><td>"+conv+"%</td><td>"+s.ni+"</td><td>"+s.na+"</td><td>"+s.cb+"</td><td>"+s.busy+"</td><td>"+s.wrong+"</td><td>"+s.vm+"</td><td>"+s.dnc+"</td><td>"+s.ai+"</td><td>"+Math.floor(s.sec/60)+"m "+(s.sec%60)+"s</td></tr>";
        }).join("");
        g("rep-pager").innerHTML=pagerHtml("rep",allRows.length);
      }

      function safeRefresh(){
        try{
          if(g("upload-msg")) g("upload-msg").innerText="Refreshing...";
          if(typeof fetchLeads==="function") fetchLeads();
        }catch(err){
          console.error("Refresh error:",err);
          location.reload();
        }
      }

      async function fetchLeads(){
        const msg=g("upload-msg");
        try{
          const prevId=activeLeadId;
          if(prevId && draftDirty) await flushDraft(prevId);
          const r=await fetch("/api/leads",{headers:authHeaders()});
          const txt=await r.text();
          let d={};
          try{d=JSON.parse(txt);}catch(_){d={error:txt.slice(0,120)||"Server error"};}
          if(!r.ok){
            if(msg) msg.innerText="Server "+r.status+": "+(d.error||"Failed to load leads");
            return;
          }
          if(d.role) applyRoleUI(d.role);
          if(d.agents) agentsMap=d.agents;
          leads=Array.isArray(d.leads)?d.leads:[];
          if(authRole==="agent"){
            if(prevId){
              const found=leads.findIndex(x=>x.id===prevId);
              activeIdx=found!==-1?found:(leads.length?0:-1);
            }else{
              activeIdx=leads.length?0:-1;
            }
            activeLeadId=activeIdx!==-1?leads[activeIdx].id:null;
          }else if(leads.length && (activeIdx===-1 || activeIdx>=leads.length)){
            activeIdx=0;
          }
          renderAgentLeadCard(); renderDashboard(); renderBatches(); renderTable(); renderCallbacks(); renderHistory(); renderFullReport();
          if(msg) msg.innerText="Refreshed";
        }catch(e){
          if(msg) msg.innerText="Refresh failed: "+(e.message||e);
        }
      }

      function rowsToLeads(rows){
        const batch=[];
        for(const out of rows){
          const cells=(out||[]).map(v=>String(v==null?"":v).trim());
          if(!cells.some(Boolean)) continue;
          const h0=cells[0].toLowerCase();
          if(h0==="id" && (cells[2]||"").toLowerCase()==="name") continue;
          if(h0==="name" && (cells[2]||"").toLowerCase().includes("phone")) continue;
          const isExportFormat=/^\\d+$/.test(cells[0]) && cells.length>=7 && /\\+?\\d[\\d\\s\\-()]{6,}/.test(cells[4]||"");
          if(isExportFormat){
            const phone=cells[4].replace(/[^+0-9]/g,"");
            if(!phone) continue;
            batch.push({name:cells[2]||"Unknown",company:cells[3]||"",phone,email:cells[5]||"",address:cells[6]||""});
            continue;
          }
          let phoneIdx=-1;
          for(let i=0;i<cells.length;i++){
            const digits=cells[i].replace(/[^+0-9]/g,"");
            if(digits.length>=7 && /\\+?[0-9][0-9\\s\\-()]{6,}/.test(cells[i])){phoneIdx=i;break;}
          }
          if(phoneIdx===-1) continue;
          const phone=cells[phoneIdx].replace(/[^+0-9]/g,"");
          const name=phoneIdx>=2?cells[0]:(cells[0]||"Unknown");
          const company=phoneIdx>=2?cells[1]:"";
          const email=cells[phoneIdx+1]||"";
          const address=cells.slice(phoneIdx+2).filter(Boolean).join(", ");
          batch.push({name:name||"Unknown",company,phone,email,address});
        }
        return batch;
      }

      function parseCSVText(raw){
        const lines=String(raw||"").split(/\\r?\\n/).map(l=>l.trim()).filter(Boolean);
        const rows=[];
        for(const line of lines){
          const delim=line.includes("\\t")?"\\t":(line.includes(";")&&!line.includes(",")?";":",");
          const out=[];let cur="";let q=false;
          for(let i=0;i<line.length;i++){const ch=line[i];if(ch==='"'){q=!q;}else if(ch===delim&&!q){out.push(cur.trim());cur="";}else cur+=ch;}
          out.push(cur.trim());
          rows.push(out);
        }
        return rowsToLeads(rows);
      }

      async function parseAnyFile(file){
        const name=(file.name||"").toLowerCase();
        const isExcel=name.endsWith(".xlsx") || name.endsWith(".xls") || name.endsWith(".ods");
        if(isExcel && window.XLSX){
          const buf=await file.arrayBuffer();
          const wb=window.XLSX.read(buf,{type:"array"});
          const ws=wb.Sheets[wb.SheetNames[0]];
          const rows=window.XLSX.utils.sheet_to_json(ws,{header:1,raw:false});
          return rowsToLeads(rows);
        }
        const text=await file.text();
        return parseCSVText(text);
      }

      function onCsvFiles(ev){
        const files=Array.from((ev && ev.target && ev.target.files) || []);if(!files.length)return;
        files.forEach(f=>fileQueue.push(f));
        renderFileQueue();
        if(!isUploadingQueue) processFileQueue();
      }

      function renderFileQueue(){
        const el=g("file-queue");if(!el)return;
        el.innerText=fileQueue.length?("Queued files (FIFO): "+fileQueue.map(f=>f.name).join(" → ")):"";
      }

      async function processFileQueue(){
        if(isUploadingQueue || !fileQueue.length) return;
        isUploadingQueue=true;
        const owner=g("assignOwner").value;
        const allowDup=Boolean(g("allowDupChk")&&g("allowDupChk").checked);
        while(fileQueue.length){
          const f=fileQueue.shift();
          renderFileQueue();
          const batchLabel=(g("batchName")&&g("batchName").value.trim())||(f.name.replace(/\\.[^.]+$/,"")+"-"+new Date().toISOString().slice(11,16));
          const parsed=await parseAnyFile(f);
          const batch=parsed.map(x=>Object.assign({},x,{owner}));
          await uploadBatchChunks(batch,batchLabel,allowDup,f.name);
        }
        isUploadingQueue=false;
        renderFileQueue();
        if(g("fileInput")) g("fileInput").value="";
        await fetchLeads();
      }

      async function uploadBatchChunks(batch,batchLabel,allowDup,label){
        if(!batch.length){if(g("upload-msg"))g("upload-msg").innerText="Skipped "+label+" (no valid phone rows).";return;}
        let totalIns=0,totalSkip=0;
        for(let i=0;i<batch.length;i+=250){
          const chunk=batch.slice(i,i+250);
          if(g("upload-msg"))g("upload-msg").innerText="Uploading "+label+" ("+Math.min(i+250,batch.length)+"/"+batch.length+")...";
          const r=await fetch("/api/leads",{method:"POST",headers:authHeaders(),body:JSON.stringify({leads:chunk,batchLabel,allowDup})});
          const txt=await r.text();
          let d={};
          try{d=JSON.parse(txt);}catch(_){d={error:txt.slice(0,120)||"Server error"};}
          if(!r.ok){if(g("upload-msg"))g("upload-msg").innerText=d.error||("Upload failed ("+r.status+")");return;}
          totalIns+=(d.inserted||0); totalSkip+=(d.skipped||0);
        }
        if(g("upload-msg"))g("upload-msg").innerText="Completed "+label+": +"+totalIns+" leads (skipped "+totalSkip+") -> "+batchLabel;
      }

      async function importLeads(){
        if(authRole!=="admin"){alert("Access denied");return;}
        const raw=g("csvInput").value.trim(),owner=g("assignOwner").value;
        const batchLabel=(g("batchName")&&g("batchName").value.trim())||"";
        const allowDup=Boolean(g("allowDupChk")&&g("allowDupChk").checked);
        if(!raw && g("fileInput") && g("fileInput").files && g("fileInput").files.length){
          onCsvFiles({target:g("fileInput")});
          return;
        }
        const batch=parseCSVText(raw).map(x=>Object.assign({},x,{owner}));
        if(!batch.length){if(g("upload-msg"))g("upload-msg").innerText="No valid rows found (need Name,Company,Phone,Email,Address or Excel/CSV file).";return;}
        await uploadBatchChunks(batch,batchLabel,allowDup,"manual-input");
        g("csvInput").value="";if(g("batchName"))g("batchName").value="";
        await fetchLeads();
      }

      function renderAgentLeadCard(){
        if(authRole!=="agent") return;
        const item=leads[activeIdx];
        const remaining=leads.filter(x=>x.status==="New").length;
        if(g("q-count")) g("q-count").innerText=remaining?("Remaining Queue: "+remaining):"Queue Empty — Wait for Admin Upload";
        if(!item){activeLeadId=null;["l-name","l-company","l-phone","l-email","l-address"].forEach(id=>{if(g(id))g(id).innerText="-";});if(g("l-status"))g("l-status").innerText="Empty";syncDispButtons();return;}
        const isSameLead=activeLeadId===item.id;
        activeLeadId=item.id;
        g("l-name").innerText=item.name||"-";g("l-company").innerText=item.company||"-";g("l-phone").innerText=item.phone||"-";g("l-email").innerText=item.email||"-";g("l-address").innerText=item.address||"-";g("l-status").innerText=item.status;
        if(!isSameLead || !isTypingField()){
          g("l-cal").value=item.callback_at||"";
          g("l-note").value=item.notes||"";
        }
        syncDispButtons();
      }

      async function saveDisposition(status){
        if(savingDisp) return;
        const inCall=Boolean(callObj && callObj.state!=="destroy");
        const inGrace=(Date.now()-hangupAt)<1050;
        if(inCall || inGrace){syncDispButtons();return;}
        const item=leads[activeIdx]||leads.find(x=>x.id===activeLeadId);
        if(!item)return;
        savingDisp=true;
        syncDispButtons();
        if(draftTimer){clearTimeout(draftTimer);draftTimer=null;}
        draftDirty=false;
        const durToSave=Math.max(callSecs,lastCallSecs);
        const r=await fetch("/api/leads/"+item.id,{method:"PATCH",headers:authHeaders(),body:JSON.stringify({status,callback_at:g("l-cal").value,notes:g("l-note").value,duration:durToSave})});
        savingDisp=false;
        syncDispButtons();
        if(!r.ok){alert("Failed to save lead update.");return;}
        lastCallSecs=0;activeLeadId=null;activeIdx=-1;
        if(g("draft-state")) g("draft-state").innerText="Saved ("+status+")";
        await fetchLeads();
      }

      function exportRowsCSV(list,filename){
        const hdr=["ID","Batch","Name","Company","Phone","Email","Address","Status","Callback","DurationSec","Owner","CreatedAt","UpdatedAt","Notes"];
        const rows=list.map(x=>[x.id,x.batch_label||"",x.name,x.company,x.phone,x.email,x.address,x.status,x.callback_at,x.duration||0,x.owner||"",x.created_at||"",x.updated_at||"",x.notes||""].map(v=>'"'+String(v||"").replace(/"/g,'""')+'"').join(","));
        const blob=new Blob([hdr.join(",")+"\\n"+rows.join("\\n")],{type:"text/csv"});
        const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=filename;a.click();
      }

      function exportCSV(){
        if(authRole!=="admin"){alert("Access denied");return;}
        const list=adminMenu==="history"?getFilteredHistory():adminMenu==="leads"?getFilteredLeadsTable():leads;
        exportRowsCSV(list,"mns_"+adminMenu+"_report.csv");
      }

      function playRec(id){
        const p=g("recPlayer");if(!p)return;
        p.src="/api/recordings/stream?id="+encodeURIComponent(id)+"&u="+encodeURIComponent(authUser)+"&p="+encodeURIComponent(authPass);
        p.style.display="block";p.play().catch(()=>{});
      }

      function setQcSort(mode){
        qcSort=mode;pages.qc=1;
        ["all","duration","recent"].forEach(k=>{const b=g("qc-"+k);if(b)b.className=(k===mode?"active-tab":"");});
        renderRecordings();
      }

      function renderRecordings(){
        const box=g("recList");if(!box)return;
        const q=(g("qc-search")&&g("qc-search").value||"").trim();
        const fromStr=g("qc-from")&&g("qc-from").value||"";
        const toStr=g("qc-to")&&g("qc-to").value||"";
        let list=recordings.filter(x=>(!q || String(x.to||"").includes(q)) && matchRange(x.created_at,ranges.qc,fromStr,toStr));
        if(qcSort==="duration") list=[...list].sort((a,b)=>b.duration_sec-a.duration_sec);
        else if(qcSort==="recent") list=[...list].sort((a,b)=>String(b.created_at||"").localeCompare(String(a.created_at||"")));
        if(!list.length){box.innerHTML="<div class='row'>No call recordings for selected range.</div>";g("qc-pager").innerHTML=pagerHtml("qc",0);return;}
        const sz=sizes.qc||20,maxP=Math.max(1,Math.ceil(list.length/sz));
        pages.qc=Math.min(pages.qc||1,maxP);
        const slice=list.slice((pages.qc-1)*sz,pages.qc*sz);
        box.innerHTML=slice.map((x,i)=>{
          const dlUrl="/api/recordings/stream?dl=1&id="+encodeURIComponent(x.id)+"&u="+encodeURIComponent(authUser)+"&p="+encodeURIComponent(authPass);
          const badge=(qcSort==="duration"&&pages.qc===1&&i<3)?"<span class='pill due'>QC Priority</span> ":"";
          const actions=x.ready
            ? "<div style='display:flex;gap:6px'><button style='padding:4px 8px;font-size:11px;background:#0284c7' onclick=\\"playRec('"+x.id+"')\\">Play</button><a href='"+dlUrl+"' style='color:#4ade80;font-size:11px;align-self:center'>DL</a></div>"
            : "<span style='color:#94a3b8'>Processing</span>";
          return "<div class='row'><div>"+badge+"<b>"+(x.to||"")+"</b> <span style='color:#facc15;font-weight:bold'>("+(x.duration_sec||0)+"s)</span><br><span style='color:#64748b'>"+(x.created_at||"")+"</span></div>"+actions+"</div>";
        }).join("");
        g("qc-pager").innerHTML=pagerHtml("qc",list.length);
      }

      async function loadRecordings(){
        if(authRole!=="admin") return;
        if(g("recList")) g("recList").innerHTML="Loading...";
        const r=await fetch("/api/recordings",{headers:authHeaders()});
        const d=await r.json();
        recordings=Array.isArray(d.recordings)?d.recordings:[];
        renderRecordings();
      }

      function playTone(type){
        try{
          if(!audioCtx)audioCtx=new(window.AudioContext||window.webkitAudioContext)();
          if(audioCtx.state==="suspended")audioCtx.resume();
          const osc=audioCtx.createOscillator(),gain=audioCtx.createGain();osc.connect(gain);gain.connect(audioCtx.destination);const now=audioCtx.currentTime;
          if(type==="receive"){osc.type="sine";osc.frequency.setValueAtTime(523.25,now);osc.frequency.setValueAtTime(659.25,now+0.1);gain.gain.setValueAtTime(0.15,now);gain.gain.exponentialRampToValueAtTime(0.01,now+0.25);osc.start(now);osc.stop(now+0.25);}
          else if(type==="mute"){osc.type="triangle";osc.frequency.setValueAtTime(isMuted?350:500,now);gain.gain.setValueAtTime(0.1,now);gain.gain.exponentialRampToValueAtTime(0.01,now+0.12);osc.start(now);osc.stop(now+0.12);}
          else if(type==="hangup"){osc.type="sine";osc.frequency.setValueAtTime(480,now);osc.frequency.setValueAtTime(360,now+0.12);gain.gain.setValueAtTime(0.15,now);gain.gain.exponentialRampToValueAtTime(0.01,now+0.3);osc.start(now);osc.stop(now+0.3);}
        }catch(err){}
      }

      function startTimer(){stopTimer();callSecs=0;g("timer").style.display="block";updateTimerUI();timerInt=setInterval(()=>{callSecs++;lastCallSecs=callSecs;updateTimerUI();},1000);}
      function stopTimer(){if(timerInt){clearInterval(timerInt);timerInt=null;}g("timer").style.display="none";g("timer").innerText="00:00";}
      function updateTimerUI(){const m=String(Math.floor(callSecs/60)).padStart(2,"0");const sec=String(callSecs%60).padStart(2,"0");g("timer").innerText=m+":"+sec;}
      function onEnt(ev){if(ev.key==="Enter")doLogin();}

      async function doLogin(auto=false){
        const username=g("u").value.trim().toLowerCase(),password=g("p").value.trim();
        const d=await(await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username,password})})).json();
        if(!d.success){if(!auto)g("msg").innerText=d.error;return;}
        authUser=username;authPass=d.token;localStorage.setItem("mns_u",username);localStorage.setItem("mns_p",d.token);
        document.body.classList.remove("login-mode");
        g("login-view").style.display="none";g("workspace").style.display="flex";applyRoleUI(d.role);
        if(d.role==="admin"){agentsMap=d.agents||{};setAdminMenu("dashboard");loadBalance();loadRecordings();}
        else{g("ag-id").innerText=d.agentId;g("ag-name").innerText=d.fullName;startVoice(d.user);}
        await fetchLeads();
      }

      function signOut(){flushDraft(activeLeadId).finally(()=>{localStorage.removeItem("mns_u");localStorage.removeItem("mns_p");location.reload();});}

      async function startVoice(user){
        const d=await(await fetch("/api/token",{method:"POST",headers:authHeaders(),body:JSON.stringify({user})})).json();
        if(d.error){g("st").innerText=d.error;g("st").style.color="#f87171";return;}
        cid=d.callerId;rtc=new TelnyxWebRTC.TelnyxRTC({login_token:d.token});rtc.remoteElement="aud";
        rtc.on("telnyx.ready",()=>{g("st").innerText="● Ready to Call";g("st").style.color="#4ade80";g("cbtn").disabled=false;syncDispButtons();});
        rtc.on("telnyx.notification",(n)=>{
          if(n.type==="callUpdate"){
            callObj=n.call;g("st").innerText="Status: "+n.call.state;
            syncDispButtons();
            if(n.call.state==="active"&&!wasActive){wasActive=true;playTone("receive");startTimer();}
            if(n.call.state==="destroy"){
              playTone("hangup");stopTimer();wasActive=false;isMuted=false;isDialing=false;hangupAt=Date.now();
              if(draftDirty) flushDraft(activeLeadId);
              const mb=g("mbtn");if(mb){mb.innerText="Mute";mb.classList.remove("active");}
              g("st").innerText="● Ready to Call";g("st").style.color="#4ade80";callObj=null;
              syncDispButtons();
              if(graceTimer) clearTimeout(graceTimer);
              graceTimer=setTimeout(()=>syncDispButtons(),1060);
              if(!isPaused && !isTypingField() && g("autoDialChk") && g("autoDialChk").checked && leads.length){
                if(autoTimer)clearTimeout(autoTimer);
                autoTimer=setTimeout(()=>{
                  if(isPaused || isTypingField() || savingDisp) return;
                  const cur=leads[activeIdx];
                  if(cur&&rtc&&!g("cbtn").disabled&&!isDialing){g("num").value=cur.phone;callNow();}
                },2200);
              }
            }
          }
        });
        rtc.connect();
      }

      function add(x){if(callObj&&callObj.state==="active"){callObj.dtmf(x);g("st").innerText="Sent Key: "+x;}else{g("num").value+=x;}}
      function back(){let v=g("num").value;g("num").value=v.slice(0,-1);}
      function callNow(){
        if(isPaused||isDialing||savingDisp||!rtc||g("cbtn").disabled)return;
        if(autoTimer){clearTimeout(autoTimer);autoTimer=null;}
        const dest=g("num").value.replace(/\\s+/g,"");
        if(dest){isDialing=true;wasActive=false;callObj=rtc.newCall({destinationNumber:dest,callerNumber:cid});syncDispButtons();}
      }
      function toggleMute(){if(!callObj)return;if(isMuted){callObj.unmuteAudio();isMuted=false;g("mbtn").innerText="Mute";g("mbtn").classList.remove("active");}else{callObj.muteAudio();isMuted=true;g("mbtn").innerText="Unmute";g("mbtn").classList.add("active");}playTone("mute");}
      function endNow(){if(callObj)callObj.hangup();}
    `;

    const rangeBar = (sec, def) => `
      <div class="range-bar">
        <button id="${sec}-r-today" ${def==="today"?'class="active-tab"':""} onclick="setSectionRange('${sec}','today')">Today</button>
        <button id="${sec}-r-yesterday" ${def==="yesterday"?'class="active-tab"':""} onclick="setSectionRange('${sec}','yesterday')">Yesterday</button>
        <button id="${sec}-r-week" ${def==="week"?'class="active-tab"':""} onclick="setSectionRange('${sec}','week')">This week</button>
        <button id="${sec}-r-lastweek" ${def==="lastweek"?'class="active-tab"':""} onclick="setSectionRange('${sec}','lastweek')">Last week</button>
        <button id="${sec}-r-all" ${def==="all"?'class="active-tab"':""} onclick="setSectionRange('${sec}','all')">All time</button>
        <button id="${sec}-r-custom" ${def==="custom"?'class="active-tab"':""} onclick="setSectionRange('${sec}','custom')">Pick dates</button>
        <div id="${sec}-custom" style="display:none;gap:6px;align-items:center">
          <input type="date" id="${sec}-from" onchange="setSectionRange('${sec}','custom')" style="margin:0;padding:6px">
          <input type="date" id="${sec}-to" onchange="setSectionRange('${sec}','custom')" style="margin:0;padding:6px">
        </div>
      </div>`;

    const keys = ["1","2","3","4","5","6","7","8","9","*","0","#"].map(k => t("button", `onclick="add('${k}')"`)+k+e("button")).join("");
    const loginHtml = `<div class="box login-card" id="login-view"><img src="https://i.postimg.cc/52LkdnSV/Hacker-(2).png" style="width:96px;height:96px;border-radius:50%;border:2px solid #38bdf8;object-fit:cover;margin:0 auto 14px auto;display:block"><h2 style="margin:0 0 16px 0;font-size:22px">MNS Dialer Login</h2><input id="u" onkeydown="onEnt(event)" placeholder="Username" style="height:44px;font-size:14px;padding:0 12px;margin-bottom:10px"><input id="p" type="password" onkeydown="onEnt(event)" placeholder="Password" style="height:44px;font-size:14px;padding:0 12px;margin-bottom:12px"><button style="background:#2563eb;width:100%;height:46px;font-size:15px;font-weight:bold;margin-top:4px" onclick="doLogin()">Login</button><p id="msg" style="color:#f87171;font-size:13px;margin:12px 0 0 0"></p></div>`;
    const dialerHtml = `<div class="box" id="dialer-view" style="display:none"><div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#94a3b8;margin-bottom:8px;text-align:left"><div>Agent: <b id="ag-id"></b><br>Name: <b id="ag-name"></b></div><span style="color:#f87171;cursor:pointer" onclick="signOut()">Exit</span></div><div id="st" style="font-size:13px;color:#38bdf8;margin-bottom:4px">Connecting...</div><div id="timer" style="font-size:18px;font-weight:bold;color:#facc15;margin-bottom:6px;display:none">00:00</div><input id="num" placeholder="+1 555 123 4567"><div class="grid">${keys}</div><div style="display:flex;justify-content:space-between;gap:4px"><button class="green" id="cbtn" onclick="callNow()" disabled>Call</button><button class="mute" id="mbtn" onclick="toggleMute()">Mute</button><button class="red" onclick="endNow()">Hang Up</button></div><button style="margin-top:7px;width:100%;font-size:12.5px;background:#334155" onclick="back()">Backspace</button><button class="pause-btn" id="pauseBtn" onclick="togglePause()">Pause Auto-Dial</button><label style="display:flex;align-items:center;gap:6px;font-size:12px;color:#cbd5e1;margin-top:9px;justify-content:center"><input type="checkbox" id="autoDialChk" checked style="width:auto;margin:0"> Auto-dial next lead</label></div>`;

    const agentShell = `<div class="crm" id="agent-shell" style="display:none"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h3 style="margin:0">Active Lead Card</h3><div style="display:flex;gap:6px;align-items:center"><span style="font-size:11.5px;color:#94a3b8" id="draft-state">Auto-save ready</span><span class="pill" id="q-count">Queue: 0</span></div></div><div class="kv"><div class="lbl">Name</div><div id="l-name">-</div><div class="lbl">Company</div><div id="l-company">-</div><div class="lbl">Phone</div><div id="l-phone">-</div><div class="lbl">Email</div><div id="l-email">-</div><div class="lbl">Address</div><div id="l-address">-</div><div class="lbl">Status</div><div><span class="pill" id="l-status">Empty</span></div></div><label style="font-size:12px;color:#94a3b8">Calendar / Follow-up Date & Time</label><div class="cal-wrap"><input type="datetime-local" id="l-cal" onchange="scheduleDraftSave()" style="margin:0"><button type="button" class="cal-btn" onclick="openCalPicker()">📅 Pick Date</button></div><label style="font-size:12px;color:#94a3b8">Call Notes</label><textarea id="l-note" rows="2" oninput="scheduleDraftSave()" placeholder="Summary, objection, manager name..."></textarea><div class="actions"><button id="d-int" class="btn-int" onclick="saveDisposition('Interested')">Interested</button><button id="d-not" class="btn-not" onclick="saveDisposition('Not Interested')">Not Interested</button><button id="d-na" class="btn-na" onclick="saveDisposition('No Answer')">No Answer</button><button id="d-cb" class="btn-cb" onclick="saveDisposition('Callback')">Callback</button><button id="d-busy" class="btn-busy" onclick="saveDisposition('Busy')">Busy</button><button id="d-wrong" class="btn-wrong" onclick="saveDisposition('Wrong Number')">Wrong Number</button><button id="d-vm" class="btn-vm" onclick="saveDisposition('Voicemail')">Voicemail</button><button id="d-dnc" class="btn-dnc" onclick="saveDisposition('Do Not Call')">Do Not Call</button><button id="d-ai" class="btn-ai" onclick="saveDisposition('AI / Bot Answered')">AI / Bot Answered</button></div></div>`;

    const adminShell = `<div class="crm admin-card" id="admin-shell" style="display:none">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:8px;flex-wrap:wrap">
        <h3 style="margin:0;font-size:20px">Admin Control Center</h3>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="pill" id="bal-signal">Balance: ...</span>
          <span style="color:#f87171;font-size:12.5px;cursor:pointer" onclick="signOut()">Sign out</span>
        </div>
      </div>
      <div class="nav">
        <button id="m-dashboard" class="active-tab" onclick="setAdminMenu('dashboard')">Dashboard</button>
        <button id="m-leads" onclick="setAdminMenu('leads')">Leads & Assign</button>
        <button id="m-callbacks" onclick="setAdminMenu('callbacks')">Callbacks</button>
        <button id="m-qc" onclick="setAdminMenu('qc')">QC Recordings</button>
        <button id="m-history" onclick="setAdminMenu('history')">History</button>
        <button id="m-report" onclick="setAdminMenu('report')">Full Report</button>
      </div>

      <div id="p-dashboard">
        ${rangeBar("dash", "today")}
        <div class="pill" id="queue-signal" style="margin-bottom:10px">Checking queue...</div>
        <div class="kpis">
          <div class="kpi"><span class="lbl">Total Calls</span><b id="k-total">0 calls</b></div>
          <div class="kpi"><span class="lbl">Answered Call</span><b id="k-ans" style="color:#4ade80">0 calls</b></div>
          <div class="kpi"><span class="lbl">Unanswered Call</span><b id="k-unans" style="color:#f87171">0 calls</b></div>
          <div class="kpi"><span class="lbl">Total Talk Time</span><b id="k-talk" style="color:#facc15">00:00 min</b></div>
          <div class="kpi"><span class="lbl">Avg. Talk Time</span><b id="k-avg" style="color:#facc15">00:00 min</b></div>
          <div class="kpi"><span class="lbl">Max Talk Time</span><b id="k-max" style="color:#facc15">00:00 min</b></div>
          <div class="kpi"><span class="lbl">Answer Ratio</span><b id="k-ratio">0 %</b></div>
          <div class="kpi"><span class="lbl">Callbacks</span><b id="k-cb" style="color:#fb923c">0 callbacks</b></div>
        </div>
        <div class="dash-grid">
          <div class="panel-box">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
              <h4 style="margin:0">Agent Live Activity</h4>
              <select onchange="changeSize('dash',this.value)" style="width:auto;margin:0;padding:4px 8px;font-size:11.5px"><option value="20" selected>20 / page</option><option value="50">50 / page</option><option value="100">100 / page</option></select>
            </div>
            <div id="alist"></div>
            <div id="dash-pager"></div>
          </div>
          <div class="panel-box" style="text-align:center"><h4 style="margin:0 0 8px 0">Answered / Unanswered</h4>
            <svg width="130" height="130" viewBox="0 0 130 130">
              <circle cx="65" cy="65" r="46" fill="none" stroke="#334155" stroke-width="14"/>
              <circle id="donut-ans" cx="65" cy="65" r="46" fill="none" stroke="#22c55e" stroke-width="14" stroke-dasharray="0 300" transform="rotate(-90 65 65)"/>
              <text id="donut-pct" x="65" y="69" text-anchor="middle" fill="#fff" font-size="18" font-weight="bold">0%</text>
            </svg>
            <div id="donut-sub" style="font-size:12px;color:#94a3b8;margin-top:4px">0 of 0 answered</div>
          </div>
        </div>
      </div>

      <div id="p-leads" style="display:none">
        ${rangeBar("leads", "today")}
        <div class="filters">
          <input id="batchName" placeholder="Batch name (optional, e.g. Dec-30-Solar)" style="margin:0">
          <input id="fileInput" type="file" accept=".csv,.tsv,.txt,.xls,.xlsx,.ods" multiple onchange="onCsvFiles(event)" style="margin:0;padding:6px">
          <select id="assignOwner" style="margin:0"><option value="">Shared Pool (All Agents)</option><option value="john">Assign to John (Agent 1)</option><option value="alex">Assign to Alex (Agent 2)</option><option value="sara">Assign to Sara (Agent 3)</option></select>
        </div>
        <div id="file-queue" style="color:#facc15;font-size:12px;margin-bottom:6px"></div>
        <textarea id="csvInput" rows="2" placeholder="Michael Scott,Dunder Mifflin,+15705550101,michael@dunder.com,1725 Slough Ave Scranton PA"></textarea>
        <div class="admin-actions" style="align-items:center">
          <button style="background:#0284c7;font-weight:bold" onclick="importLeads()">Upload to Queue</button>
          <button onclick="exportCSV()">Export Filtered CSV</button>
          <button onclick="safeRefresh()">Refresh</button>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:#cbd5e1"><input type="checkbox" id="allowDupChk" style="width:auto;margin:0"> Allow re-upload duplicates</label>
        </div>
        <div class="admin-actions" style="align-items:center;background:#0b1220;padding:9px;border-radius:10px;border:1px solid #243554">
          <span class="lbl" style="font-size:12px">Recycle Date (Int & CB):</span>
          <input type="date" id="cb-dl-date" style="width:auto;margin:0;padding:6px">
          <button class="btn-int" onclick="downloadStatusCSV('Interested')">Download Interested</button>
          <button class="btn-cb" onclick="requeueStatusLeads('Interested')">Re-Queue Interested</button>
          <button class="btn-cb" onclick="downloadStatusCSV('Callback')">Download Callback</button>
          <button style="background:#16a34a" onclick="requeueStatusLeads('Callback')">Re-Queue Callback</button><button class="red" style="width:auto;padding:6px 10px" onclick="archiveOldNewQueue()">Archive Old New Queue</button>
        </div>
        <p id="upload-msg" style="color:#38bdf8;font-size:12px;margin:8px 0 0 0"></p>
        <h4 style="margin:12px 0 6px 0">Upload History (Download / Re-Queue Older Batches)</h4>
        <div style="max-height:170px;overflow-y:auto"><table><thead><tr><th>Batch</th><th>Uploaded Date</th><th>Total</th><th>New Left</th><th>Actions</th></tr></thead><tbody id="batchRows"></tbody></table></div>
        <div class="filters" style="margin-top:12px">
          <input id="l-search" oninput="renderTable()" placeholder="Search name, phone, batch..." style="margin:0">
          <select id="l-agent-filter" onchange="renderTable()" style="margin:0"><option value="">All Agents</option><option value="john">John</option><option value="alex">Alex</option><option value="sara">Sara</option></select>
          <select onchange="changeSize('leads',this.value)" style="margin:0"><option value="20" selected>Show 20 / page</option><option value="50">Show 50 / page</option><option value="100">Show 100 / page</option></select>
        </div>
        <div class="admin-actions">
          <button id="tab-ALL" class="active-tab" onclick="setFilter('ALL')">All</button>
          <button id="tab-New" onclick="setFilter('New')">New</button>
          <button id="tab-Interested" onclick="setFilter('Interested')">Interested</button>
          <button id="tab-Not Interested" onclick="setFilter('Not Interested')">Not Interested</button>
          <button id="tab-No Answer" onclick="setFilter('No Answer')">No Answer</button>
          <button id="tab-Callback" onclick="setFilter('Callback')">Callback</button>
          <button id="tab-Busy" onclick="setFilter('Busy')">Busy</button>
          <button id="tab-Wrong Number" onclick="setFilter('Wrong Number')">Wrong Number</button>
          <button id="tab-Voicemail" onclick="setFilter('Voicemail')">Voicemail</button>
          <button id="tab-Do Not Call" onclick="setFilter('Do Not Call')">Do Not Call</button>
          <button id="tab-AI / Bot Answered" onclick="setFilter('AI / Bot Answered')">AI / Bot Answered</button><button id="tab-Archived" onclick="setFilter('Archived')">Archived</button>
        </div>
        <div style="max-height:320px;overflow-y:auto"><table><thead><tr><th>Name</th><th>Phone</th><th>Batch</th><th>Status</th><th>Assign Agent</th><th>Notes</th><th>Calendar</th></tr></thead><tbody id="leadRows"></tbody></table></div>
        <div id="leads-pager"></div>
      </div>

      <div id="p-callbacks" style="display:none">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <h4 style="margin:0">Scheduled Follow-Ups / Callbacks</h4>
          <select onchange="changeSize('cb',this.value)" style="width:auto;margin:0;padding:5px 8px"><option value="20" selected>20 / page</option><option value="50">50 / page</option><option value="100">100 / page</option></select>
        </div>
        ${rangeBar("cb", "today")}
        <input id="cb-search" oninput="renderCallbacks()" placeholder="Search callback by name, phone, or agent...">
        <div style="max-height:360px;overflow-y:auto"><table><thead><tr><th>Name</th><th>Phone</th><th>Date/Time</th><th>Agent</th><th>Notes</th><th>Action</th></tr></thead><tbody id="cbRows"></tbody></table></div>
        <div id="cb-pager"></div>
      </div>

      <div id="p-qc" style="display:none">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px">
          <h4 style="margin:0">QC Recordings</h4>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button id="qc-all" class="active-tab" onclick="setQcSort('all')">All</button>
            <button id="qc-duration" onclick="setQcSort('duration')">Most Duration</button>
            <button id="qc-recent" onclick="setQcSort('recent')">Newest</button>
            <select onchange="changeSize('qc',this.value)" style="width:auto;margin:0;padding:5px 8px"><option value="20" selected>20 / page</option><option value="50">50 / page</option><option value="100">100 / page</option></select>
            <button onclick="loadRecordings()">Reload</button>
          </div>
        </div>
        ${rangeBar("qc", "today")}
        <input id="qc-search" oninput="renderRecordings()" placeholder="Search recording by phone number...">
        <audio id="recPlayer" controls style="width:100%;margin-top:8px;display:none"></audio>
        <div id="recList" style="margin-top:8px"></div>
        <div id="qc-pager"></div>
      </div>

      <div id="p-history" style="display:none">
        ${rangeBar("hist", "today")}
        <div class="filters">
          <select id="h-agent" onchange="renderHistory()" style="margin:0"><option value="">All Agents</option><option value="john">John</option><option value="alex">Alex</option><option value="sara">Sara</option></select>
          <input id="h-phone" oninput="renderHistory()" placeholder="Number or name contains..." style="margin:0">
          <select id="h-status" onchange="renderHistory()" style="margin:0"><option value="">All Status</option><option value="Interested">Interested</option><option value="Not Interested">Not Interested</option><option value="No Answer">No Answer</option><option value="Callback">Callback</option><option value="Busy">Busy</option><option value="Wrong Number">Wrong Number</option><option value="Voicemail">Voicemail</option><option value="Do Not Call">Do Not Call</option><option value="AI / Bot Answered">AI / Bot Answered</option><option value="New">New</option></select>
          <select onchange="changeSize('hist',this.value)" style="margin:0"><option value="20" selected>20 / page</option><option value="50">50 / page</option><option value="100">100 / page</option></select>
          <div style="display:flex;gap:6px"><button style="background:#2563eb;flex:1" onclick="renderHistory()">Search</button><button onclick="clearHistoryFilters()">Clear</button></div>
        </div>
        <div id="h-summary" style="margin-bottom:8px"></div>
        <div style="max-height:380px;overflow-y:auto"><table><thead><tr><th>Date / Time</th><th>Agent</th><th>Number</th><th>Talk</th><th>Status</th><th>Notes</th><th>Callback</th></tr></thead><tbody id="histRows"></tbody></table></div>
        <div id="hist-pager"></div>
      </div>

      <div id="p-report" style="display:none">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px">
          <h4 style="margin:0">Full Agent Performance Report</h4>
          <div style="display:flex;gap:6px">
            <select onchange="changeSize('rep',this.value)" style="width:auto;margin:0;padding:5px 8px"><option value="20" selected>20 / page</option><option value="50">50 / page</option><option value="100">100 / page</option></select>
            <button onclick="exportCSV()">Download CSV</button>
          </div>
        </div>
        ${rangeBar("rep", "today")}
        <div style="max-height:380px;overflow-y:auto"><table><thead><tr><th>Agent</th><th>Calls</th><th>Interested</th><th>Conv %</th><th>Not Int</th><th>No Answer</th><th>Callback</th><th>Busy</th><th>Wrong</th><th>VM</th><th>DNC</th><th>AI/Bot</th><th>Talk Time</th></tr></thead><tbody id="repRows"></tbody></table></div>
        <div id="rep-pager"></div>
      </div>
    </div>`;

    const workspace = `<div class="wrap" id="workspace" style="display:none">${dialerHtml}${agentShell}${adminShell}</div>`;

    return new Response(
      t("!DOCTYPE html")+t("html")+t("head")+t("meta",'charset="UTF-8"')+t("meta",'name="viewport" content="width=device-width, initial-scale=1.0"')+t("title")+"MNS Dialer + CRM"+e("title")+t("style")+css+e("style")+e("head")+t("body")+loginHtml+workspace+t("audio",'id="aud" autoplay')+e("audio")+t("script")+js+DIALER_FIX+e("script")+e("body")+e("html"),
      { headers: { "Content-Type": "text/html;charset=UTF-8", "Cache-Control": "no-store" } }
    );
  }
};
