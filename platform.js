const enc = new TextEncoder();
const STATUSES = ["New", "No Answer", "Callback", "Interested", "Appointment", "Sold", "Not Interested", "Do Not Call"];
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
,
    "CREATE TABLE IF NOT EXISTS crm_leads (id INTEGER PRIMARY KEY AUTOINCREMENT, company_id INTEGER NOT NULL, agent_id INTEGER, name TEXT, phone TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'New', notes TEXT DEFAULT '', updated_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id, phone))",
    "CREATE TABLE IF NOT EXISTS dnc (company_id INTEGER NOT NULL, phone TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (company_id, phone))"
  ].map(q => db.prepare(q)));
}

async function addUser(db, companyId, b, role) {
  const email = String(b.email || "").trim().toLowerCase(), pass = String(b.password || "");
  if (!/^\S+@\S+\.\S+$/.test(email)) return "Enter a valid email";
  if (pass.length < 8) return "Password must be at least 8 characters";
  if (await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) return "This email is already used";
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

  const newPass = async (where, args) => {
    const pass = String(b.password || "");
    if (pass.length < 8) return fail("Password must be at least 8 characters");
    const salt = crypto.randomUUID();
    await db.prepare("UPDATE users SET password_hash = ?, password_salt = ? WHERE " + where).bind(await hashPass(pass, salt), salt, ...args).run();
    return json({ ok: true });
  };

  if (path === "signup" && req.method === "POST") {
    const name = String(b.company || "").trim().slice(0, 80);
    if (!name) return fail("Enter a company name");
    const c = await db.prepare("INSERT INTO companies (name) VALUES (?) RETURNING id").bind(name).first();
    const err = await addUser(db, c.id, b, "admin");
    if (err) { await db.prepare("DELETE FROM companies WHERE id = ?").bind(c.id).run(); return fail(err); }
    return json({ ok: true });
  }
  if (path === "login" && req.method === "POST") {
    const email = String(b.email || "").trim().toLowerCase();
    if (email === "admin") return b.password === env.SUPER_ADMIN_PASS ? json({ token: await token(0, env) }) : fail("Wrong password", 401);
    const u = await db.prepare("SELECT * FROM users WHERE email = ? AND active = 1").bind(email).first();
    if (!u || u.password_hash !== await hashPass(String(b.password || ""), u.password_salt)) return fail("Wrong email or password", 401);
    return json({ token: await token(u.id, env) });
  }

  const me = await who(req, env);
  if (!me) return fail("Please log in again", 401);

  if (me.role === "super") {
    if (path === "company" && req.method === "POST") {
      const id = Number(b.id);
      if (b.action === "create") {
        const name = String(b.company || "").trim().slice(0, 80);
        if (!name) return fail("Enter a company name");
        const c = await db.prepare("INSERT INTO companies (name, status) VALUES (?, 'active') RETURNING id").bind(name).first();
        const err = await addUser(db, c.id, b, "admin");
        if (err) { await db.prepare("DELETE FROM companies WHERE id = ?").bind(c.id).run(); return fail(err); }
        return json({ ok: true });
      }
      if (b.action === "delete") {
        await db.batch([db.prepare("DELETE FROM users WHERE company_id = ?").bind(id), db.prepare("DELETE FROM companies WHERE id = ?").bind(id)]);
        return json({ ok: true });
      }
      if (b.action === "password") return newPass("company_id = ? AND role = 'admin'", [id]);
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
    const tx = await db.prepare("SELECT t.amount_micros, t.created_at, c.name FROM transactions t LEFT JOIN companies c ON c.id = t.company_id ORDER BY t.id DESC LIMIT 100").all();
    return json({ role: "super", companies: r.results, tx: tx.results });
  }

  if (path === "leads") {
    if (me.status !== "active") return fail("Your account is not active", 403);
    const cid = me.company_id, admin = me.role === "admin", id = Number(b.id);
    if (req.method === "POST" && b.action === "import") {
      if (!admin) return fail("Not allowed", 403);
      const agent = await db.prepare("SELECT id FROM users WHERE id = ? AND company_id = ? AND role = 'agent'").bind(Number(b.agent), cid).first();
      let added = 0, skipped = 0;
      const lines = String(b.text || "").split("\n").filter(x => x.trim());
      if (lines.length > 400) return fail("Maximum 400 leads per upload");
      for (const line of lines) {
        const cols = line.split(",").map(x => x.replace(/"/g, "").trim());
        const phone = (cols.length > 1 ? cols[1] : cols[0]).replace(/\D/g, "");
        if (phone.length < 7 || await db.prepare("SELECT 1 x FROM dnc WHERE company_id = ? AND phone = ?").bind(cid, phone).first() || await db.prepare("SELECT 1 x FROM crm_leads WHERE company_id = ? AND phone = ?").bind(cid, phone).first()) { skipped++; continue; }
        await db.prepare("INSERT INTO crm_leads (company_id, agent_id, name, phone) VALUES (?,?,?,?)").bind(cid, agent ? agent.id : null, cols.length > 1 ? cols[0].slice(0, 80) : "", phone).run();
        added++;
      }
      return json({ added, skipped });
    }
    const mine = admin ? "" : " AND agent_id = " + Number(me.id);
    if (req.method === "POST") {
      const lead = await db.prepare("SELECT * FROM crm_leads WHERE id = ? AND company_id = ?" + mine).bind(id, cid).first();
      if (!lead) return fail("Lead not found", 404);
      if (b.action === "delete") {
        if (!admin) return fail("Not allowed", 403);
        await db.prepare("DELETE FROM crm_leads WHERE id = ?").bind(id).run();
      } else {
        const status = STATUSES.includes(b.status) ? b.status : lead.status;
        await db.prepare("UPDATE crm_leads SET status = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(status, String(b.notes || "").slice(0, 1000), id).run();
        if (status === "Do Not Call") await db.prepare("INSERT OR IGNORE INTO dnc (company_id, phone) VALUES (?,?)").bind(cid, lead.phone).run();
      }
      return json({ ok: true });
    }
    const r = await db.prepare("SELECT * FROM crm_leads WHERE company_id = ?" + mine + " ORDER BY id DESC LIMIT 500").bind(cid).all();
    return json({ leads: r.results });
  }

  if (path === "agent" && req.method === "POST") {
    if (me.role !== "admin" || me.status !== "active") return fail("Your account is not active", 403);
    if (b.action === "password") return newPass("id = ? AND company_id = ? AND role = 'agent'", [Number(b.id), me.company_id]);
    if (b.action === "delete") await db.prepare("DELETE FROM users WHERE id = ? AND company_id = ? AND role = 'agent'").bind(Number(b.id), me.company_id).run();
    else if (b.id) await db.prepare("UPDATE users SET active = 1 - active WHERE id = ? AND company_id = ? AND role = 'agent'").bind(Number(b.id), me.company_id).run();
    else { const err = await addUser(db, me.company_id, b, "agent"); if (err) return fail(err); }
    return json({ ok: true });
  }
  const agents = me.role === "admin" ? (await db.prepare("SELECT id, name, email, active FROM users WHERE company_id = ? AND role = 'agent'").bind(me.company_id).all()).results : [];
  const tx = me.role === "admin" ? (await db.prepare("SELECT amount_micros, created_at FROM transactions WHERE company_id = ? ORDER BY id DESC LIMIT 100").bind(me.company_id).all()).results : [];
  return json({ tx, role: me.role, company: me.company, status: me.status, balance: me.balance_micros / 1e6, rate: me.rate_micros_per_min / 1e6, agents });
}

const PAGE = String.raw`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dialer Panel</title><style>
*{box-sizing:border-box}body{margin:0;font-family:Inter,system-ui,sans-serif;background:#0a0f1f;color:#e6ecff}
.auth{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:radial-gradient(circle at 20% 20%,#1d4ed855,transparent 50%),radial-gradient(circle at 80% 80%,#7c3aed44,transparent 50%)}
.box{width:360px;max-width:100%}.shell{display:flex;min-height:100vh}
nav{width:210px;background:#0f172a;padding:18px;border-right:1px solid #1e293b}nav button{display:block;width:100%;text-align:left;background:none}nav button.on{background:#2563eb}
main{flex:1;padding:24px;min-width:0}.card{background:#111a30;border:1px solid #25304d;border-radius:16px;padding:20px;margin-bottom:16px;overflow-x:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin-bottom:16px}.grid .card{margin:0}.big{font-size:28px;font-weight:700;color:#60a5fa}
input,select,textarea{width:100%;font:inherit;background:#0a0f1f;color:#fff;border:1px solid #334155;border-radius:10px;padding:11px;margin:5px 0}
button{font:inherit;background:linear-gradient(135deg,#2563eb,#4f46e5);color:#fff;border:0;border-radius:9px;padding:9px 14px;margin:3px;cursor:pointer}.red{background:#b91c1c}.gray{background:#334155}
table{width:100%;border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid #25304d;text-align:left}
@media(max-width:700px){.shell{display:block}nav{width:100%}nav button{display:inline-block;width:auto}main{padding:12px}}
</style></head><body><div id="app"></div><script>
var app=document.getElementById("app"),T=sessionStorage.getItem("t"),D,tab="Dashboard";
function esc(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return "&#"+c.charCodeAt(0)+";"})}
function val(i){return document.getElementById(i).value}
function inp(i,p,t){return '<input id="'+i+'" placeholder="'+p+'" type="'+(t||"text")+'">'}
function btn(t,f,c){return '<button class="'+(c||"")+'" onclick="'+f+'">'+t+'</button>'}
function card(h){return '<div class="card">'+h+'</div>'}
function money(m){return "$"+(m/1e6).toFixed(2)}
function stat(n,l){return card('<div class="big">'+n+'</div>'+l)}
function table(head,rows){return card('<table><tr><th>'+head.join("</th><th>")+'</th></tr>'+rows.map(function(r){return '<tr><td>'+r.join("</td><td>")+'</td></tr>'}).join("")+'</table>')}
async function api(p,b){var r=await fetch("/app/"+p,{method:b?"POST":"GET",headers:{"x-token":T||""},body:b?JSON.stringify(b):undefined});var d=await r.json();if(!r.ok){alert(d.error);if(r.status===401&&p!=="login")out()}return r.ok?d:null}
function out(){T=null;tab="Dashboard";sessionStorage.removeItem("t");auth()}
function auth(s){app.innerHTML='<div class="auth"><div class="box card">'+(s?"<h2>Create account</h2>"+inp("sc","Company name")+inp("se","Email")+inp("sp","Password (8+)","password")+btn("Sign up","signup()")+btn("Back to login","auth()","gray"):"<h2>Welcome back</h2>"+inp("le","Email")+inp("lp","Password","password")+btn("Log in","login()")+btn("Create account","auth(1)","gray"))+'</div></div>'}
async function login(){var d=await api("login",{email:val("le"),password:val("lp")});if(d){T=d.token;sessionStorage.setItem("t",T);load()}}
async function signup(){if(await api("signup",{company:val("sc"),email:val("se"),password:val("sp")})){alert("Account created. Waiting for approval.");auth()}}
var L=[];
async function load(){D=await api("me");if(!D)return;L=[];if(D.role!=="super"&&D.status==="active"){var r=await api("leads");if(r)L=r.leads}draw()}
function go(t){tab=t;draw()}
function draw(){var S=D.role==="super",tabs=S?["Dashboard","Companies","Transactions"]:D.role==="admin"?["Dashboard","Leads","Agents","Transactions"]:["Dashboard","Leads"],h="<h1>"+tab+"</h1>";
if(tab==="Dashboard"){if(S){var c=D.companies;h+='<div class="grid">'+stat(c.length,"Companies")+stat(c.filter(function(x){return x.status==="pending"}).length,"Waiting approval")+stat(money(c.reduce(function(a,x){return a+x.balance_micros},0)),"Total balance")+stat(c.reduce(function(a,x){return a+x.agents},0),"Agents")+'</div>'}
else h+='<div class="grid">'+stat("$"+D.balance.toFixed(2),"Balance")+stat("$"+D.rate,"Rate per minute")+stat(esc(D.status),esc(D.company))+stat(L.length,"Leads")+stat(count("Appointment"),"Appointments")+stat(count("Sold"),"Sold")+'</div>'}
if(tab==="Leads"){if(D.role==="admin")h+=card('<h3>Import leads</h3><p>One per line: name,phone. Max 400.</p><input type="file" accept=".csv,.txt" onchange="readFile(this)"><textarea id="lt" rows="5" placeholder="John Smith,+15551234567"></textarea><select id="la"><option value="">Unassigned</option>'+D.agents.map(function(a){return '<option value="'+Number(a.id)+'">'+esc(a.name||a.email)+'</option>'}).join("")+'</select>'+btn("Import","imp()"));
h+=table(["Name","Phone","Status","Notes","Actions"],L.map(function(l){var i=Number(l.id);return [esc(l.name),esc(l.phone),'<select id="s'+i+'">'+["New","No Answer","Callback","Interested","Appointment","Sold","Not Interested","Do Not Call"].map(function(x){return '<option'+(x===l.status?" selected":"")+'>'+x+'</option>'}).join("")+'</select>','<input id="n'+i+'" value="'+esc(l.notes)+'">',btn("Save","save("+i+")")+(D.role==="admin"?btn("Delete","rm("+i+")","red"):"")]}))}
if(tab==="Companies"){h+=card("<h3>Add company</h3>"+inp("nc","Company name")+inp("ne","Admin email")+inp("np","Password (8+)","password")+btn("Create","create()"));
h+=table(["Company","Status","Balance","Rate/min","Agents","Actions"],D.companies.map(function(c){var i=Number(c.id);return [esc(c.name)+"<br><small>"+esc(c.email)+"</small>",esc(c.status),money(c.balance_micros),"$"+c.rate_micros_per_min/1e6,c.agents,(c.status==="active"?btn("Suspend","co("+i+",{status:'suspended'})","gray"):btn("Approve","co("+i+",{status:'active'})"))+btn("Set rate","ask("+i+",'rate','Rate per minute in USD')")+btn("Add / deduct","ask("+i+",'amount','Amount in USD (use - to deduct)')")+btn("Password","pw('company',"+i+")","gray")+btn("Delete","del("+i+")","red")]}))}
if(tab==="Agents"){h+=card("<h3>Add agent</h3>"+inp("an","Name")+inp("ae","Email")+inp("ap","Password (8+)","password")+btn("Add agent","addAgent()"));
h+=table(["Name","Email","Status","Actions"],D.agents.map(function(a){var i=Number(a.id);return [esc(a.name),esc(a.email),a.active?"Active":"Disabled",btn(a.active?"Disable":"Enable","ag("+i+")","gray")+btn("Password","pw('agent',"+i+")","gray")+btn("Delete","ag("+i+",'delete')","red")]}))}
if(tab==="Transactions")h+=table(S?["Date (UTC)","Company","Amount"]:["Date (UTC)","Amount"],D.tx.map(function(t){var r=[esc(t.created_at),money(t.amount_micros)];if(S)r.splice(1,0,esc(t.name||"Deleted"));return r}));
app.innerHTML='<div class="shell"><nav><h2>Dialer</h2>'+tabs.map(function(t){return btn(t,"go('"+t+"')",t===tab?"on":"")}).join("")+btn("Refresh","load()")+btn("Log out","out()")+'</nav><main>'+h+'</main></div>'}
function count(s){return L.filter(function(l){return l.status===s}).length}
function readFile(f){var r=new FileReader();r.onload=function(){document.getElementById("lt").value=r.result};r.readAsText(f.files[0])}
async function imp(){var d=await api("leads",{action:"import",text:val("lt"),agent:val("la")});if(d){alert("Added "+d.added+", skipped "+d.skipped);load()}}
async function save(id){if(await api("leads",{id:id,status:val("s"+id),notes:val("n"+id)}))load()}
async function rm(id){if(confirm("Delete this lead?")&&await api("leads",{id:id,action:"delete"}))load()}
async function co(id,x){x.id=id;if(await api("company",x))load()}
function ask(id,k,q){var v=prompt(q);if(v){var x={};x[k]=v;co(id,x)}}
function del(id){if(confirm("Delete this company and all its users?"))co(id,{action:"delete"})}
async function pw(p,id){var v=prompt("New password (8+ characters)");if(v&&await api(p,{id:id,action:"password",password:v}))alert("Password changed")}
async function create(){if(await api("company",{action:"create",company:val("nc"),email:val("ne"),password:val("np")}))load()}
async function addAgent(){if(await api("agent",{name:val("an"),email:val("ae"),password:val("ap")}))load()}
async function ag(id,a){if((!a||confirm("Delete this agent?"))&&await api("agent",{id:id,action:a}))load()}
T?load():auth();
</script></body></html>`;
