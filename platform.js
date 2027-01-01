const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
const fail = (m, s = 400) => json({ error: m }, s);

async function hashPass(pass, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: enc.encode(salt), iterations: 20000, hash: "SHA-256" }, k, 256));
}
async function sign(text, secret) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode("app|" + text)));
}
const token = async (id, env) => { const t = id + "." + (Date.now() + 43200000); return t + "." + await sign(t, env.SESSION_SECRET); };

async function who(req, env) {
  const [id, exp, sig] = (req.headers.get("x-token") || "").split(".");
  if (!sig || !(Number(exp) > Date.now()) || sig !== await sign(id + "." + exp, env.SESSION_SECRET)) return null;
  if (id === "0") return { id: 0, role: "super" };
  return env.DB.prepare("SELECT u.id, u.role, u.company_id, c.status, c.name company, c.balance_micros, c.rate_micros_per_min FROM users u JOIN companies c ON c.id = u.company_id WHERE u.id = ? AND u.active = 1").bind(id).first();
}

async function setup(db) {
  await db.batch([
    "CREATE TABLE IF NOT EXISTS companies (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', balance_micros INTEGER NOT NULL DEFAULT 0, rate_micros_per_min INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id INTEGER, email TEXT NOT NULL UNIQUE, name TEXT, role TEXT NOT NULL, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP)",
    "CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id INTEGER NOT NULL, type TEXT NOT NULL, amount_micros INTEGER NOT NULL, reference TEXT UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ].map(q => db.prepare(q)));
}

async function addUser(db, companyId, b, role) {
  const email = String(b.email || "").trim().toLowerCase(), pass = String(b.password || "");
  if (!/^\S+@\S+\.\S+$/.test(email)) return "সঠিক ইমেইল দিন";
  if (pass.length < 8) return "পাসওয়ার্ড কমপক্ষে ৮ অক্ষর";
  if (await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) return "এই ইমেইল আগেই আছে";
  const salt = crypto.randomUUID();
  await db.prepare("INSERT INTO users (company_id, email, name, role, password_hash, password_salt) VALUES (?,?,?,?,?,?)")
    .bind(companyId, email, String(b.name || "").slice(0, 60), role, await hashPass(pass, salt), salt).run();
}

export async function platform(req, env, url) {
  if (url.pathname === "/app") return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  if (!env.DB || !env.SESSION_SECRET || !env.SUPER_ADMIN_PASS) return fail("Server setup missing", 500);
  const db = env.DB, path = url.pathname.slice(5);
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  await setup(db);

  if (path === "signup" && req.method === "POST") {
    const name = String(b.company || "").trim().slice(0, 80);
    if (!name) return fail("কোম্পানির নাম দিন");
    const c = await db.prepare("INSERT INTO companies (name) VALUES (?) RETURNING id").bind(name).first();
    const err = await addUser(db, c.id, b, "admin");
    if (err) { await db.prepare("DELETE FROM companies WHERE id = ?").bind(c.id).run(); return fail(err); }
    return json({ ok: true });
  }
  if (path === "login" && req.method === "POST") {
    const email = String(b.email || "").trim().toLowerCase();
    if (email === "admin") return b.password === env.SUPER_ADMIN_PASS ? json({ token: await token(0, env) }) : fail("ভুল পাসওয়ার্ড", 401);
    const u = await db.prepare("SELECT * FROM users WHERE email = ? AND active = 1").bind(email).first();
    if (!u || u.password_hash !== await hashPass(String(b.password || ""), u.password_salt)) return fail("ভুল ইমেইল বা পাসওয়ার্ড", 401);
    return json({ token: await token(u.id, env) });
  }

  const me = await who(req, env);
  if (!me) return fail("আবার লগইন করুন", 401);

  if (me.role === "super") {
    if (path === "company" && req.method === "POST") {
      const id = Number(b.id);
      if (b.status === "active" || b.status === "suspended") await db.prepare("UPDATE companies SET status = ? WHERE id = ?").bind(b.status, id).run();
      if (Number(b.rate) > 0) await db.prepare("UPDATE companies SET rate_micros_per_min = ? WHERE id = ?").bind(Math.round(b.rate * 1e6), id).run();
      const amt = Math.round(Number(b.amount || 0) * 1e6);
      if (amt) await db.batch([
        db.prepare("UPDATE companies SET balance_micros = balance_micros + ? WHERE id = ?").bind(amt, id),
        db.prepare("INSERT INTO transactions (company_id, type, amount_micros) VALUES (?, 'manual', ?)").bind(id, amt)
      ]);
      return json({ ok: true });
    }
    const r = await db.prepare("SELECT c.*, (SELECT email FROM users WHERE company_id = c.id AND role = 'admin' LIMIT 1) email, (SELECT COUNT(*) FROM users WHERE company_id = c.id AND role = 'agent') agents FROM companies c ORDER BY c.id DESC").all();
    return json({ role: "super", companies: r.results });
  }

  if (path === "agent" && req.method === "POST") {
    if (me.role !== "admin" || me.status !== "active") return fail("অ্যাকাউন্ট এখনো চালু হয়নি", 403);
    if (b.id) await db.prepare("UPDATE users SET active = 1 - active WHERE id = ? AND company_id = ? AND role = 'agent'").bind(Number(b.id), me.company_id).run();
    else { const err = await addUser(db, me.company_id, b, "agent"); if (err) return fail(err); }
    return json({ ok: true });
  }
  const agents = me.role === "admin" ? (await db.prepare("SELECT id, name, email, active FROM users WHERE company_id = ? AND role = 'agent'").bind(me.company_id).all()).results : [];
  return json({ role: me.role, company: me.company, status: me.status, balance: me.balance_micros / 1e6, rate: me.rate_micros_per_min / 1e6, agents });
}

const PAGE = String.raw`<!DOCTYPE html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dialer Panel</title><style>
body{margin:0;font-family:system-ui,sans-serif;background:linear-gradient(135deg,#0b1220,#172554);min-height:100vh;color:#e5edff}
main{max-width:900px;margin:auto;padding:20px}
.card{background:#ffffff0f;border:1px solid #ffffff22;border-radius:16px;padding:18px;margin:14px 0;box-shadow:0 10px 30px #0005}
input,button{font:inherit;border-radius:10px;padding:10px;border:1px solid #ffffff33;margin:4px;box-sizing:border-box}
input{background:#0b1220;color:#fff}button{background:#2563eb;color:#fff;cursor:pointer}
.big{font-size:28px;font-weight:700;color:#38bdf8}
</style></head><body><main id="app"></main><script>
var app=document.getElementById("app"),T=sessionStorage.getItem("t");
function esc(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return "&#"+c.charCodeAt(0)+";"})}
function val(i){return document.getElementById(i).value}
function inp(i,p,t){return '<input id="'+i+'" placeholder="'+p+'" type="'+(t||"text")+'">'}
function btn(t,f){return '<button onclick="'+f+'">'+t+'</button>'}
function card(h){return '<div class="card">'+h+'</div>'}
async function api(p,b){var r=await fetch("/app/"+p,{method:b?"POST":"GET",headers:{"x-token":T||""},body:b?JSON.stringify(b):undefined});var d=await r.json();if(!r.ok){alert(d.error);if(r.status===401)out()}return r.ok?d:null}
function out(){T=null;sessionStorage.removeItem("t");auth()}
function auth(){app.innerHTML=card("<h2>লগইন</h2>"+inp("le","ইমেইল")+inp("lp","পাসওয়ার্ড","password")+btn("লগইন","login()"))+card("<h2>নতুন কোম্পানি সাইন আপ</h2>"+inp("sc","কোম্পানির নাম")+inp("se","ইমেইল")+inp("sp","পাসওয়ার্ড (৮+)","password")+btn("সাইন আপ","signup()"))}
async function login(){var d=await api("login",{email:val("le"),password:val("lp")});if(d){T=d.token;sessionStorage.setItem("t",T);load()}}
async function signup(){if(await api("signup",{company:val("sc"),email:val("se"),password:val("sp")})){alert("সাইন আপ হয়েছে। অনুমোদনের পর চালু হবে।");auth()}}
async function load(){var d=await api("me");if(!d)return;var h=btn("লগআউট","out()")+btn("রিফ্রেশ","load()");
if(d.role==="super"){h+="<h1>সুপার অ্যাডমিন</h1>"+card('<div class="big">'+d.companies.length+"</div>মোট কোম্পানি");
d.companies.forEach(function(c){var i=Number(c.id);h+=card("<h3>"+esc(c.name)+" · "+esc(c.status)+"</h3>"+esc(c.email)+" · এজেন্ট "+c.agents+"<br>ব্যালেন্স $"+(c.balance_micros/1e6).toFixed(2)+" · রেট $"+(c.rate_micros_per_min/1e6)+"/মিনিট<br>"+btn("চালু","co("+i+",{status:'active'})")+btn("বন্ধ","co("+i+",{status:'suspended'})")+"<br>"+inp("r"+i,"প্রতি মিনিট রেট $","number")+btn("রেট সেভ","co("+i+",{rate:val('r"+i+"')})")+"<br>"+inp("a"+i,"ব্যালেন্স যোগ $","number")+btn("যোগ করুন","co("+i+",{amount:val('a"+i+"')})"))})}
else{h+="<h1>"+esc(d.company)+"</h1>"+card('<div class="big">$'+d.balance.toFixed(2)+"</div>ব্যালেন্স · রেট $"+d.rate+"/মিনিট · অবস্থা: "+esc(d.status));
if(d.role==="admin"){h+=card("<h3>নতুন এজেন্ট</h3>"+inp("an","নাম")+inp("ae","ইমেইল")+inp("ap","পাসওয়ার্ড (৮+)","password")+btn("যোগ করুন","addAgent()"));
d.agents.forEach(function(a){h+=card(esc(a.name)+" · "+esc(a.email)+" "+btn(a.active?"বন্ধ করুন":"চালু করুন","toggle("+Number(a.id)+")"))})}
else h+=card("ডায়ালার শীঘ্রই আসছে।")}
app.innerHTML=h}
async function co(id,x){x.id=id;if(await api("company",x))load()}
async function addAgent(){if(await api("agent",{name:val("an"),email:val("ae"),password:val("ap")}))load()}
async function toggle(id){if(await api("agent",{id:id}))load()}
T?load():auth();
</script></body></html>`;
