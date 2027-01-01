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
,
    "CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)",
    "CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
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

const log = (db, t) => db.prepare("INSERT INTO logs (text) VALUES (?)").bind(t).run();
const settings = async db => Object.fromEntries((await db.prepare("SELECT k, v FROM settings").all()).results.map(x => [x.k, x.v]));
const OAUTH = {
  google: { auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scope: "openid email", id: "GOOGLE_CLIENT_ID", secret: "GOOGLE_CLIENT_SECRET" },
  github: { auth: "https://github.com/login/oauth/authorize", token: "https://github.com/login/oauth/access_token", scope: "user:email", id: "GITHUB_CLIENT_ID", secret: "GITHUB_CLIENT_SECRET" }
};
const back = hash => new Response(null, { status: 302, headers: { Location: "/app#" + hash } });

async function oauth(req, env, url, step, name) {
  const o = OAUTH[name];
  if (!o || !env[o.id] || !env[o.secret]) return back("e=" + encodeURIComponent("This sign-in is not set up yet"));
  const redirect = url.origin + "/app/callback/" + name;
  if (step === "oauth") {
    const state = crypto.randomUUID();
    return new Response(null, { status: 302, headers: {
      Location: o.auth + "?" + new URLSearchParams({ client_id: env[o.id], redirect_uri: redirect, response_type: "code", scope: o.scope, state }),
      "Set-Cookie": "st=" + state + "; HttpOnly; Secure; SameSite=Lax; Path=/app; Max-Age=600" } });
  }
  const state = url.searchParams.get("state");
  if (!state || !(req.headers.get("Cookie") || "").includes("st=" + state)) return back("e=Please+try+again");
  const t = await (await fetch(o.token, { method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams({ client_id: env[o.id], client_secret: env[o.secret], code: url.searchParams.get("code") || "", redirect_uri: redirect, grant_type: "authorization_code" }) })).json();
  if (!t.access_token) return back("e=Sign-in+failed");
  const h = { Authorization: "Bearer " + t.access_token, "User-Agent": "dialer" };
  let email = "";
  if (name === "google") {
    const g = await (await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: h })).json();
    if (g.email_verified) email = g.email;
  } else {
    const list = await (await fetch("https://api.github.com/user/emails", { headers: h })).json();
    email = (Array.isArray(list) && list.find(x => x.primary && x.verified) || {}).email;
  }
  if (!email) return back("e=No+verified+email");
  email = email.toLowerCase();
  const db = env.DB;
  let u = await db.prepare("SELECT id, password_hash, active FROM users WHERE email = ?").bind(email).first();
  if (u && (u.password_hash !== "oauth" || !u.active)) return back("e=Please+log+in+with+your+password");
  if (!u) {
    if ((await settings(db)).signups === "off") return back("e=Sign+up+is+closed");
    const c = await db.prepare("INSERT INTO companies (name, rate_micros_per_min) VALUES (?,?) RETURNING id").bind(email.split("@")[0], Math.round(Number((await settings(db)).default_rate || 0) * 1e6)).first();
    u = await db.prepare("INSERT INTO users (company_id, email, role, password_hash, password_salt) VALUES (?,?,'admin','oauth','-') RETURNING id").bind(c.id, email).first();
    await log(db, "Signup via " + name + ": " + email);
  }
  return back("t=" + await token(u.id, env));
}

const doc = (title, text) => new Response('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + title + '</title><body style="font-family:system-ui;max-width:700px;margin:40px auto;padding:16px"><h1>' + title + "</h1><p>" + text + "</p>", { headers: { "Content-Type": "text/html" } });

export async function platform(req, env, url) {
  if (url.pathname === "/app") return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  if (!env.DB || !env.SESSION_SECRET || !env.SUPER_ADMIN_PASS) return fail("Server setup missing", 500);
  const db = env.DB, path = url.pathname.slice(5);
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  await setup(db);

  if (url.pathname === "/app/terms") return doc("Terms & Conditions", "Draft. You must follow all calling, consent and Do Not Call laws. Spam, fraud and robocalls are forbidden and accounts may be suspended. Balances are prepaid.");
  if (url.pathname === "/app/privacy") return doc("Privacy Policy", "Draft. We store your account, lead and usage data only to run the service. We do not sell it.");
  const [, step, prov] = url.pathname.slice(1).split("/");
  if (step === "oauth" || step === "callback") return oauth(req, env, url, step, prov);
  if (path === "config") { const st = await settings(db); return json({ site: env.TURNSTILE_SITE_KEY || "", signups: st.signups !== "off" }); }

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
    const st = await settings(db);
    const drop = async msg => { await db.prepare("DELETE FROM companies WHERE id = ?").bind(c.id).run(); return fail(msg); };
    if (st.signups === "off") return drop("Sign up is closed");
    if (!b.terms) return drop("Please accept the Terms");
    if (env.TURNSTILE_SECRET) {
      const v = await (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: String(b.captcha || "") }) })).json();
      if (!v.success) return drop("Captcha failed, try again");
    }
    const err = await addUser(db, c.id, b, "admin");
    if (err) return drop(err);
    await db.prepare("UPDATE companies SET rate_micros_per_min = ? WHERE id = ?").bind(Math.round(Number(st.default_rate || 0) * 1e6), c.id).run();
    await log(db, "Signup: " + b.email + " (marketing: " + (b.marketing ? "yes" : "no") + ")");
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

  const st = await settings(db);
  if (me.role === "super") {
    if (path === "user" && req.method === "POST") {
      const u = await db.prepare("SELECT id, email, role FROM users WHERE id = ?").bind(Number(b.id)).first();
      if (!u) return fail("User not found", 404);
      await log(db, "Admin: user " + b.action + " " + u.email);
      if (b.action === "login") return json({ token: await token(u.id, env) });
      if (b.action === "password") return newPass("id = ?", [u.id]);
      if (b.action === "toggle") await db.prepare("UPDATE users SET active = 1 - active WHERE id = ?").bind(u.id).run();
      if (b.action === "delete") {
        await db.batch([db.prepare("UPDATE crm_leads SET agent_id = NULL WHERE agent_id = ?").bind(u.id), db.prepare("DELETE FROM users WHERE id = ?").bind(u.id)]);
      }
      if (b.action === "email") {
        const email = String(b.email || "").trim().toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(email)) return fail("Enter a valid email");
        if (await db.prepare("SELECT 1 x FROM users WHERE email = ?").bind(email).first()) return fail("This email is already used");
        await db.prepare("UPDATE users SET email = ? WHERE id = ?").bind(email, u.id).run();
      }
      return json({ ok: true });
    }
    if (path === "newagent" && req.method === "POST") {
      if (!await db.prepare("SELECT 1 x FROM companies WHERE id = ?").bind(Number(b.company)).first()) return fail("Choose a company");
      const err = await addUser(db, Number(b.company), b, "agent");
      if (err) return fail(err);
      await log(db, "Admin: added agent " + b.email);
      return json({ ok: true });
    }
    if (path === "xlead" && req.method === "POST") {
      await db.prepare("DELETE FROM crm_leads WHERE id = ?").bind(Number(b.id)).run();
      await log(db, "Admin: deleted lead " + Number(b.id));
      return json({ ok: true });
    }
    if (path === "dnc" && req.method === "POST") {
      const phone = String(b.phone || "").replace(/\D/g, ""), cid = Number(b.company);
      if (phone.length < 7 || !cid) return fail("Choose a company and enter a valid phone");
      await db.prepare(b.remove ? "DELETE FROM dnc WHERE company_id = ? AND phone = ?" : "INSERT OR IGNORE INTO dnc (company_id, phone) VALUES (?,?)").bind(cid, phone).run();
      await log(db, "Admin: DNC " + (b.remove ? "removed " : "added ") + phone);
      return json({ ok: true });
    }
    if (path === "settings" && req.method === "POST") {
      const put = (k, v) => db.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?,?)").bind(k, String(v).slice(0, 300));
      await db.batch([put("signups", b.signups === "off" ? "off" : "on"), put("default_rate", Number(b.rate) > 0 ? Number(b.rate) : 0), put("notice", b.notice || "")]);
      await log(db, "Settings changed");
      return json({ ok: true });
    }
    if (path === "company" && req.method === "POST") {
      const id = Number(b.id);
      await log(db, "Admin: " + (b.action || b.status || (b.amount ? "balance " + b.amount : "rate " + b.rate)) + " (company " + (id || b.company) + ")");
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
      if (b.action === "rename") {
        const name = String(b.name || "").trim().slice(0, 80);
        if (!name) return fail("Enter a company name");
        await db.prepare("UPDATE companies SET name = ? WHERE id = ?").bind(name, id).run();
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
    const users = await db.prepare("SELECT u.id, u.company_id, u.email, u.role, u.active, c.name FROM users u JOIN companies c ON c.id = u.company_id ORDER BY u.id DESC LIMIT 500").all();
    const logs = await db.prepare("SELECT text, created_at FROM logs ORDER BY id DESC LIMIT 100").all();
    const n = await db.prepare("SELECT COUNT(*) n FROM crm_leads").first();
    const leads = await db.prepare("SELECT l.id, l.name, l.phone, l.status, l.updated_at, c.name company FROM crm_leads l LEFT JOIN companies c ON c.id = l.company_id ORDER BY l.id DESC LIMIT 500").all();
    const dnc = await db.prepare("SELECT d.company_id, d.phone, c.name company FROM dnc d LEFT JOIN companies c ON c.id = d.company_id LIMIT 500").all();
    const dep = await db.prepare("SELECT COALESCE(SUM(amount_micros),0) n FROM transactions WHERE amount_micros > 0").first();
    return json({ leads: leads.results, dnc: dnc.results, deposits: dep.n, role: "super", companies: r.results, tx: tx.results, users: users.results, logs: logs.results, leadCount: n.n, st });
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
  return json({ notice: st.notice || "", tx, role: me.role, company: me.company, status: me.status, balance: me.balance_micros / 1e6, rate: me.rate_micros_per_min / 1e6, agents });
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
.auth{background:radial-gradient(circle at 18% 28%,#163a52,transparent 45%),radial-gradient(circle at 82% 82%,#431b2e,transparent 45%),#0b1220}
.auth .box{width:380px;max-width:100%;padding:28px;border-radius:22px;text-align:center;border:1px solid #38bdf8aa;background:#ffffff10;box-shadow:0 0 40px #0ea5e944,inset 0 0 25px #38bdf822}
.logo{width:96px;height:96px;border-radius:50%;border:2px solid #38bdf8;object-fit:cover}a{color:#7dd3fc}
.sb{display:block;border:1px solid #38bdf866;border-radius:10px;padding:11px;margin:8px 0;text-decoration:none;color:#fff}.wide{width:100%;margin:8px 0;padding:12px}
label{display:block;text-align:left;margin:8px 0;font-size:14px}label input{width:auto}
.auth .box,.card,nav button{transition:.25s ease}
.auth .box:hover{border-color:#fda4af;background:linear-gradient(155deg,rgba(244,63,94,.18),rgba(15,23,42,.65));box-shadow:inset 0 -4px 18px rgba(244,63,94,.68),0 14px 38px rgba(225,29,72,.36)}
nav button:hover{background:rgba(244,63,94,.22);box-shadow:inset 0 -4px 14px rgba(244,63,94,.65)}
.tabs,.row{display:flex;gap:8px;align-items:center;justify-content:space-between}.tabs button{flex:1;background:#0a0f1f}.tabs button.on{background:#4f46e5}
.pw{position:relative}.pw span{position:absolute;right:12px;top:15px;cursor:pointer}.or{margin:16px 0 8px;font-size:12px;color:#94a3b8}.row .sb{flex:1}.row label{margin:4px 0}
@keyframes shake{20%,60%{transform:translateX(-5px)}40%,80%{transform:translateX(5px)}}
button.hit,.sb.hit,nav button.hit{animation:shake .4s;background:#e11d48!important;color:#fff!important}
.small{font-size:13px;margin:14px 0 0}
.shell{background:#f3f5f9;color:#1f2937}.shell nav{background:#fff;border-color:#e5e7eb}.shell nav button{background:none;color:#475569;box-shadow:none}.shell nav button.on{background:#e0edff;color:#2563eb}
.shell nav i{font-style:normal}.mini nav{width:74px;padding:10px}.mini nav i{display:none}
.shell .card{background:#fff;border-color:#e5e7eb;box-shadow:0 2px 10px #0f172a0d}.shell .card:hover{box-shadow:inset 0 -3px 12px #f43f5e55,0 6px 18px #e11d4822}
.shell input,.shell select,.shell textarea{background:#fff;color:#111827;border-color:#d1d5db}.shell td,.shell th{border-color:#eef0f4}.shell .big{color:#111827}.shell a{color:#2563eb}
header{display:flex;gap:8px;align-items:center;position:relative;margin-bottom:16px}.sp{flex:1}header .ghost{background:#fff;color:#334155;border:1px solid #e5e7eb}.avatar{border-radius:50%;width:40px;height:40px;padding:0}
.drop{position:absolute;right:0;top:48px;z-index:5;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px;box-shadow:0 10px 30px #0002;max-width:300px}
.period{text-align:right}.period select{width:auto}.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
@media(max-width:700px){.mini nav{width:100%}}
</style></head><body><div id="app"></div><script>
var app=document.getElementById("app"),T=sessionStorage.getItem("t")||localStorage.getItem("t"),D,tab="Dashboard";
function esc(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return "&#"+c.charCodeAt(0)+";"})}
function val(i){return document.getElementById(i).value}
function inp(i,p,t){return '<input id="'+i+'" placeholder="'+p+'" type="'+(t||"text")+'">'}
function btn(t,f,c){return '<button class="'+(c||"")+'" onclick="'+f+'">'+t+'</button>'}
function card(h){return '<div class="card">'+h+'</div>'}
function money(m){return "$"+(m/1e6).toFixed(2)}
function stat(n,l){return card('<div class="big">'+n+'</div>'+l)}
function table(head,rows){return card('<table><tr><th>'+head.join("</th><th>")+'</th></tr>'+rows.map(function(r){return '<tr><td>'+r.join("</td><td>")+'</td></tr>'}).join("")+'</table>')}
async function api(p,b){var r=await fetch("/app/"+p,{method:b?"POST":"GET",headers:{"x-token":T||""},body:b?JSON.stringify(b):undefined});var d=await r.json();if(!r.ok){alert(d.error);if(r.status===401&&p!=="login")out()}return r.ok?d:null}
function out(){localStorage.removeItem("t");sessionStorage.removeItem("st");T=null;tab="Dashboard";sessionStorage.removeItem("t");auth()}
var CFG={};
var LOGO="https://i.postimg.cc/52LkdnSV/Hacker-(2).png";
async function auth(s){CFG=await (await fetch("/app/config")).json();
var pass=function(i){return '<div class="pw">'+inp(i,"Password","password")+'<span onclick="eye(\''+i+'\')">👁</span></div>'};
var f=s?inp("sc","Company name")+inp("se","Email address")+pass("sp")+'<label><input type="checkbox" id="tm"> I agree to the <a href="/app/terms" target="_blank">Terms</a> and <a href="/app/privacy" target="_blank">Privacy Policy</a></label><label><input type="checkbox" id="mk"> Send me marketing emails</label><div id="cap"></div>'+btn("Create account","signup()","wide"):inp("le","Email address")+pass("lp")+'<div class="row"><label><input type="checkbox" id="rm"> Remember me</label><a href="#" onclick="forgot();return false">Forgot password?</a></div>'+btn("Login to Portal","login()","wide");
var social='<div class="or">OR CONTINUE WITH</div><div class="row"><a class="sb" href="/app/oauth/google">Google</a><a class="sb" href="/app/oauth/github">GitHub</a></div>';
app.innerHTML='<div class="auth"><div class="box">'+(LOGO?'<img class="logo" src="'+LOGO+'" alt="">':'')+'<h2>MNS Dialer Login</h2>'+f+social+'<p class="small">'+(s?'Already have an account? <a href="#" onclick="auth();return false">Log in</a>':(CFG.signups?'New here? <a href="#" onclick="auth(1);return false">Create account</a>':''))+'</p></div></div>';
if(s&&CFG.site){var render=function(){turnstile.render("#cap",{sitekey:CFG.site,callback:function(t){CFG.cap=t}})};if(window.turnstile)render();else{var j=document.createElement("script");j.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";j.onload=render;document.head.appendChild(j)}}}
async function login(){var d=await api("login",{email:val("le"),password:val("lp")});if(d){T=d.token;sessionStorage.setItem("t",T);try{if(document.getElementById("rm").checked)localStorage.setItem("t",T);else localStorage.removeItem("t")}catch(e){}load()}}
function eye(i){var x=document.getElementById(i);x.type=x.type==="password"?"text":"password"}
function forgot(){alert("Please contact your administrator to reset your password.")}
async function signup(){if(await api("signup",{company:val("sc"),email:val("se"),password:val("sp"),terms:document.getElementById("tm").checked,marketing:document.getElementById("mk").checked,captcha:CFG.cap})){alert("Account created. Waiting for approval.");auth()}}
async function load(){D=await api("me");if(!D)return;L=[];if(D.role!=="super"&&D.status==="active"){var r=await api("leads");if(r)L=r.leads}draw()}
function go(t){tab=t;draw()}
function draw(){var S=D.role==="super",tabs=S?["Dashboard","Companies","Users","All Leads","DNC","Transactions","Activity","Settings"]:D.role==="admin"?["Dashboard","Leads","Agents","Transactions"]:["Dashboard","Leads"],h="<h1>"+tab+"</h1>";
if(tab==="Dashboard")h+=dash(S);
if(tab==="Leads"){if(D.role==="admin")h+=card('<h3>Import leads</h3><p>One per line: name,phone. Max 400.</p><input type="file" accept=".csv,.txt" onchange="readFile(this)"><textarea id="lt" rows="5" placeholder="John Smith,+15551234567"></textarea><select id="la"><option value="">Unassigned</option>'+D.agents.map(function(a){return '<option value="'+Number(a.id)+'">'+esc(a.name||a.email)+'</option>'}).join("")+'</select>'+btn("Import","imp()"));
h+=table(["Name","Phone","Status","Notes","Actions"],L.map(function(l){var i=Number(l.id);return [esc(l.name),esc(l.phone),'<select id="s'+i+'">'+["New","No Answer","Callback","Interested","Appointment","Sold","Not Interested","Do Not Call"].map(function(x){return '<option'+(x===l.status?" selected":"")+'>'+x+'</option>'}).join("")+'</select>','<input id="n'+i+'" value="'+esc(l.notes)+'">',btn("Save","save("+i+")")+(D.role==="admin"?btn("Delete","rm("+i+")","red"):"")]}))}
if(tab==="Companies"){h+=card("<h3>Add company</h3>"+inp("nc","Company name")+inp("ne","Admin email")+inp("np","Password (8+)","password")+btn("Create","create()"));
h+=table(["Company","Status","Balance","Rate/min","Agents","Actions"],D.companies.map(function(c){var i=Number(c.id);return [esc(c.name)+"<br><small>"+esc(c.email)+"</small>",esc(c.status),money(c.balance_micros),"$"+c.rate_micros_per_min/1e6,c.agents,(c.status==="active"?btn("Suspend","co("+i+",{status:'suspended'})","gray"):btn("Approve","co("+i+",{status:'active'})"))+btn("Set rate","ask("+i+",'rate','Rate per minute in USD')")+btn("Add / deduct","ask("+i+",'amount','Amount in USD (use - to deduct)')")+btn("Log in as admin","asAdmin("+i+")")+btn("Rename","rename("+i+")","gray")+btn("Password","pw('company',"+i+")","gray")+btn("Delete","del("+i+")","red")]}))}
if(tab==="Agents"){h+=card("<h3>Add agent</h3>"+inp("an","Name")+inp("ae","Email")+inp("ap","Password (8+)","password")+btn("Add agent","addAgent()"));
h+=table(["Name","Email","Status","Actions"],D.agents.map(function(a){var i=Number(a.id);return [esc(a.name),esc(a.email),a.active?"Active":"Disabled",btn(a.active?"Disable":"Enable","ag("+i+")","gray")+btn("Password","pw('agent',"+i+")","gray")+btn("Delete","ag("+i+",'delete')","red")]}))}
if(tab==="Users")h+=table(["Email","Company","Role","Status","Actions"],D.users.map(function(u){var i=Number(u.id);return [esc(u.email),esc(u.name),esc(u.role),u.active?"Active":"Disabled",btn("Log in as","as("+i+")")+btn("Change email","editMail("+i+")","gray")+btn("Password","pw('user',"+i+")","gray")+btn(u.active?"Disable":"Enable","us("+i+",'toggle')","gray")+btn("Delete","us("+i+",'delete')","red")]}));
if(tab==="Users")h=card("<h3>Add agent</h3>"+pick("xc")+inp("xn","Name")+inp("xe","Email")+inp("xp","Password (8+)","password")+btn("Add agent","newAgent()"))+h;
if(tab==="All Leads")h+='<input placeholder="Search leads..." oninput="find(this.value)">'+table(["Company","Name","Phone","Status",""],D.leads.map(function(l){return [esc(l.company),esc(l.name),esc(l.phone),esc(l.status),btn("Delete","xl("+Number(l.id)+")","red")]}));
if(tab==="DNC")h+=card("<h3>Block a number</h3>"+pick("dc")+inp("dp","Phone number")+btn("Add to DNC","dncAdd()"))+table(["Company","Phone",""],D.dnc.map(function(x){return [esc(x.company),esc(x.phone),btn("Remove","dncDel("+Number(x.company_id)+",'"+Number(x.phone)+"')","red")]}));
if(tab==="Activity")h+=table(["Date (UTC)","Event"],D.logs.map(function(l){return [esc(l.created_at),esc(l.text)]}));
if(tab==="Settings")h+=card('<h3>Platform settings</h3>New sign ups<select id="so"><option value="on">Open</option><option value="off"'+(D.st.signups==="off"?" selected":"")+'>Closed</option></select>Default rate per minute (USD)<input id="sr" type="number" value="'+esc(D.st.default_rate)+'">Notice shown to all companies<input id="sn" value="'+esc(D.st.notice)+'">'+btn("Save settings","saveSet()"));
if(!S&&D.notice)h=card(esc(D.notice))+h;
if(S&&tab==="Companies")h='<input placeholder="Search companies..." oninput="find(this.value)">'+h+btn("Export CSV","csv()");
if(tab==="Transactions")h+=table(S?["Date (UTC)","Company","Amount"]:["Date (UTC)","Amount"],D.tx.map(function(t){var r=[esc(t.created_at),money(t.amount_micros)];if(S)r.splice(1,0,esc(t.name||"Deleted"));return r}));
var IC={Dashboard:"📊",Companies:"🏢",Users:"👥","All Leads":"📇",DNC:"⛔",Transactions:"💳",Activity:"🕘",Settings:"⚙️",Leads:"📇",Agents:"🎧"};
h='<header><button class="ghost" onclick="mini()">☰</button><b>'+tab+'</b><span class="sp"></span><button class="ghost" onclick="toggleBox(\'nb\')">🔔 '+notes().length+'</button><button class="ghost" onclick="help()">❓ Help</button><button class="avatar" onclick="toggleBox(\'um\')">'+(S?"S":esc((D.company||"U").charAt(0).toUpperCase()))+'</button><div id="nb" class="drop" hidden>'+notes().join("<hr>")+'</div><div id="um" class="drop" hidden>'+(S?"Super Admin":esc(D.company))+"<br>"+btn("Log out","out()")+'</div></header>'+h.replace("<h1>"+tab+"</h1>","");
app.innerHTML='<div class="shell'+(MINI?" mini":"")+'"><nav><h2>📞</h2>'+tabs.map(function(t){return '<button title="'+t+'" class="'+(t===tab?"on":"")+'" onclick="go(\''+t+'\')">'+IC[t]+' <i>'+t+'</i></button>'}).join("")+(sessionStorage.getItem("st")?btn("Back to Super Admin","back()","red"):"")+btn("Refresh","load()")+btn("Log out","out()")+'</nav><main>'+h+'</main></div>';if(LAST)document.querySelectorAll("nav button").forEach(function(x){if(x.textContent===LAST)x.classList.add("hit")});LAST=""}
function count(s){return L.filter(function(l){return l.status===s}).length}
function readFile(f){var r=new FileReader();r.onload=function(){document.getElementById("lt").value=r.result};r.readAsText(f.files[0])}
async function imp(){var d=await api("leads",{action:"import",text:val("lt"),agent:val("la")});if(d){alert("Added "+d.added+", skipped "+d.skipped);load()}}
async function save(id){if(await api("leads",{id:id,status:val("s"+id),notes:val("n"+id)}))load()}
async function rm(id){if(confirm("Delete this lead?")&&await api("leads",{id:id,action:"delete"}))load()}
function find(q){q=q.toLowerCase();document.querySelectorAll("tr").forEach(function(r,i){if(i)r.hidden=r.textContent.toLowerCase().indexOf(q)<0})}
function csv(){var t="company,email,status,balance\n"+D.companies.map(function(c){return [c.name,c.email,c.status,c.balance_micros/1e6].map(function(v){v=String(v).replace(/^[=+@]/,"'$&").replace(/"/g,'""');return '"'+v+'"'}).join(",")}).join("\n");var a=document.createElement("a");a.href=URL.createObjectURL(new Blob([t]));a.download="companies.csv";a.click()}
async function saveSet(){if(await api("settings",{signups:val("so"),rate:val("sr"),notice:val("sn")}))load()}
async function as(id){var d=await api("user",{id:id,action:"login"});if(d){sessionStorage.setItem("st",T);T=d.token;sessionStorage.setItem("t",T);tab="Dashboard";load()}}
function asAdmin(c){var u=D.users.find(function(x){return x.company_id===c&&x.role==="admin"});if(u)as(u.id);else alert("This company has no admin user")}
function back(){T=sessionStorage.getItem("st");sessionStorage.setItem("t",T);sessionStorage.removeItem("st");tab="Dashboard";load()}
async function us(id,a){if((a!=="delete"||confirm("Delete this user?"))&&await api("user",{id:id,action:a}))load()}
async function editMail(id){var v=prompt("New email");if(v&&await api("user",{id:id,action:"email",email:v}))load()}
function rename(id){var v=prompt("New company name");if(v)co(id,{action:"rename",name:v})}
function pick(i){return '<select id="'+i+'">'+D.companies.map(function(c){return '<option value="'+Number(c.id)+'">'+esc(c.name)+'</option>'}).join("")+'</select>'}
async function send(p,b){if(await api(p,b))load()}
function newAgent(){send("newagent",{company:val("xc"),name:val("xn"),email:val("xe"),password:val("xp")})}
function xl(id){if(confirm("Delete this lead?"))send("xlead",{id:id})}
function dncAdd(){send("dnc",{company:val("dc"),phone:val("dp")})}
function dncDel(c,n){if(confirm("Remove from DNC?"))send("dnc",{company:c,phone:n,remove:1})}
var DAYS=30,MINI=window.innerWidth<700,LAST="";
function mini(){MINI=!MINI;draw()}
function toggleBox(i){var x=document.getElementById(i);x.hidden=!x.hidden}
function help(){alert("Need help? Contact your administrator or support.")}
function setDays(v){DAYS=Number(v);draw()}
function since(list,k){var t=new Date(Date.now()-(DAYS-1)*864e5).toISOString().slice(0,10);return list.filter(function(x){return String(x[k]).slice(0,10)>=t})}
function notes(){var n=[];if(D.role==="super"){var p=D.companies.filter(function(c){return c.status==="pending"}).length;if(p)n.push(p+" companies waiting for approval");D.logs.slice(0,5).forEach(function(l){n.push(esc(l.text))})}else{if(D.notice)n.push(esc(D.notice));if(D.status!=="active")n.push("Your account is "+esc(D.status));if(D.role==="admin"&&D.balance<5)n.push("Low balance: $"+D.balance.toFixed(2));var c=count("Callback");if(c)n.push(c+" callbacks waiting")}return n}
function chart(list){var cols=["#38bdf8","#22c55e","#ef4444"],sets=[function(){return true},function(x){return x.status==="Appointment"},function(x){return x.status==="Sold"}],keys=[],i;for(i=DAYS-1;i>=0;i--)keys.push(new Date(Date.now()-i*864e5).toISOString().slice(0,10));
var data=sets.map(function(f){return keys.map(function(k){return list.filter(function(x){return f(x)&&String(x.updated_at).slice(0,10)===k}).length})}),max=Math.max.apply(null,data[0].concat(1));
var svg='<svg viewBox="0 0 600 180" width="100%">'+[10,90,170].map(function(y){return '<line x1="0" x2="600" y1="'+y+'" y2="'+y+'" stroke="#e5e7eb"/>'}).join("")+data.map(function(d,j){return '<polyline fill="none" stroke="'+cols[j]+'" stroke-width="2.5" points="'+d.map(function(v,k){return (k*600/Math.max(DAYS-1,1))+","+(170-v*160/max)}).join(" ")+'"/>'}).join("")+'</svg>';
return card('<b>Lead activity</b> <small>max '+max+' per day · <span style="color:#38bdf8">● Updated</span> <span style="color:#22c55e">● Appointments</span> <span style="color:#ef4444">● Sold</span></small>'+svg+'<small>'+keys[0]+' → '+keys[DAYS-1]+' (UTC)</small>')}
function dash(S){var all=S?D.leads:L,l=since(all,"updated_at"),c=function(s){return l.filter(function(x){return x.status===s}).length};
var k=S?[[D.companies.length,"Companies"],[D.users.length,"Users"],[D.leadCount,"Total leads"],[money(D.deposits),"Total added"],[c("Appointment"),"Appointments"],[c("Sold"),"Sold"]]:[["$"+D.balance.toFixed(2),"Balance"],["$"+D.rate,"Rate / min"],[l.length,"Leads"],[c("Callback"),"Callbacks"],[c("Appointment"),"Appointments"],[c("Sold"),"Sold"]];
var cl=["#38bdf8","#22c55e","#facc15","#ef4444","#a78bfa","#14b8a6"];
var pend=S?D.companies.filter(function(x){return x.status==="pending"}).map(function(x){return "<p>"+esc(x.name)+" "+btn("Approve","co("+Number(x.id)+",{status:'active'})")+"</p>"}):all.filter(function(x){return x.status==="Callback"}).slice(0,8).map(function(x){return "<p>"+esc(x.name)+" · "+esc(x.phone)+"</p>"});
return '<div class="period"><select onchange="setDays(this.value)">'+[[7,"Last 7 days"],[30,"Last 30 days"],[90,"Last 90 days"]].map(function(o){return '<option value="'+o[0]+'"'+(o[0]===DAYS?" selected":"")+'>'+o[1]+'</option>'}).join("")+'</select></div><div class="grid">'+k.map(function(x,i){return card('<div class="big">'+x[0]+'</div>'+x[1]+'<div style="height:4px;border-radius:4px;margin-top:8px;background:'+cl[i]+'"></div>')}).join("")+'</div>'+chart(all)+'<div class="two">'+card("<b>"+(S?"Pending approvals":"Pending callbacks")+"</b>"+(pend.join("")||"<p>Nothing pending</p>"))+card("<b>Notifications</b><p>"+(notes().join("</p><p>")||"No notifications")+"</p>")+'</div>'}
document.addEventListener("click",function(e){var x=e.target.closest("button,.sb");if(!x)return;LAST=x.closest("nav")?x.textContent:"";x.classList.remove("hit");void x.offsetWidth;x.classList.add("hit");setTimeout(function(){x.classList.remove("hit")},500)},true);
async function co(id,x){x.id=id;if(await api("company",x))load()}
function ask(id,k,q){var v=prompt(q);if(v){var x={};x[k]=v;co(id,x)}}
function del(id){if(confirm("Delete this company and all its users?"))co(id,{action:"delete"})}
async function pw(p,id){var v=prompt("New password (8+ characters)");if(v&&await api(p,{id:id,action:"password",password:v}))alert("Password changed")}
async function create(){if(await api("company",{action:"create",company:val("nc"),email:val("ne"),password:val("np")}))load()}
async function addAgent(){if(await api("agent",{name:val("an"),email:val("ae"),password:val("ap")}))load()}
async function ag(id,a){if((!a||confirm("Delete this agent?"))&&await api("agent",{id:id,action:a}))load()}
var H=location.hash.slice(1);if(H){history.replaceState(null,"","/app");var P=new URLSearchParams(H);if(P.get("t")){T=P.get("t");sessionStorage.setItem("t",T)}if(P.get("e"))alert(P.get("e"))}
T?load():auth();
</script></body></html>`;
