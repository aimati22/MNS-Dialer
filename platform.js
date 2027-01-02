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
  if (Number(id) < 0) {
    const x = await env.DB.prepare("SELECT name FROM supers WHERE id = ? AND active = 1").bind(-Number(id)).first();
    return x ? { id: Number(id), role: "super", name: x.name } : null;
  }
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
,
    "CREATE TABLE IF NOT EXISTS profiles (user_id INTEGER PRIMARY KEY, first TEXT, last TEXT, phone TEXT, country TEXT, address TEXT, skype TEXT, telegram TEXT, whatsapp TEXT, photo TEXT)"
,
    "CREATE TABLE IF NOT EXISTS numbers (id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT NOT NULL UNIQUE, price_micros INTEGER NOT NULL DEFAULT 0, company_id INTEGER, pending INTEGER NOT NULL DEFAULT 0)"
,
    "CREATE TABLE IF NOT EXISTS affiliates (company_id INTEGER PRIMARY KEY, code TEXT)"
,
    "CREATE TABLE IF NOT EXISTS supers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT UNIQUE, password_hash TEXT, password_salt TEXT, active INTEGER NOT NULL DEFAULT 1)",
    "CREATE TABLE IF NOT EXISTS managers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT, photo TEXT)",
    "CREATE TABLE IF NOT EXISTS manager_of (company_id INTEGER PRIMARY KEY, manager_id INTEGER)"
,
    "CREATE TABLE IF NOT EXISTS mail_images (id TEXT PRIMARY KEY, type TEXT, data TEXT)"
  ].map(q => db.prepare(q)));
}

async function addColumns(db) {
  for (const c of ["postal", "district", "state"]) try { await db.prepare("ALTER TABLE profiles ADD COLUMN " + c + " TEXT").run(); } catch (e) {}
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

const PF = ["first", "last", "phone", "country", "address", "skype", "telegram", "whatsapp", "postal", "district", "state"];
async function putProfile(db, uid, b) {
  const old = await db.prepare("SELECT photo FROM profiles WHERE user_id = ?").bind(uid).first();
  const photo = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]{1,60000}$/.test(b.photo || "") ? b.photo : (old && old.photo) || "";
  await db.prepare("INSERT OR REPLACE INTO profiles (user_id, " + PF.join(", ") + ", photo) VALUES (" + Array(PF.length + 2).fill("?").join(",") + ")").bind(uid, ...PF.map(k => String(b[k] || "").slice(0, 200)), photo).run();
}
const saveFor = async (db, b) => { const u = await db.prepare("SELECT id FROM users WHERE email = ?").bind(String(b.email).trim().toLowerCase()).first(); if (u) await putProfile(db, u.id, b); };

const social = st => Object.fromEntries(["facebook", "skype", "instagram", "telegram", "whatsapp"].map(k => [k, st["social_" + k] || ""]));

const b64 = t => { const u = enc.encode(String(t)); let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); };
const clean = v => String(v || "").replace(/[\r\n<>]/g, "").trim();
const aes = async env => crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", enc.encode("smtp|" + env.SESSION_SECRET)), "AES-GCM", false, ["encrypt", "decrypt"]);
async function seal(obj, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const c = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(env), enc.encode(JSON.stringify(obj)));
  return hex(iv) + "." + hex(c);
}
async function unseal(v, env) {
  if (!v) return null;
  const [iv, c] = v.split(".").map(h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16))));
  try { return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await aes(env), c))); } catch (e) { return null; }
}
export async function smtpSend(cfg, to, subject, html, connect) {
  const port = Number(cfg.port), opts = { secureTransport: port === 465 ? "on" : "starttls", allowHalfOpen: false };
  let sock = connect({ hostname: cfg.host, port }, opts), reader, writer, buf = "";
  const open = () => { reader = sock.readable.getReader(); writer = sock.writable.getWriter(); };
  const reply = async () => {
    for (;;) {
      const m = buf.match(/^(?:\d{3}-.*\r\n)*(\d{3})(?: .*)?\r\n/);
      if (m) { buf = buf.slice(m[0].length); return { code: Number(m[1]), text: m[0].trim() }; }
      let timer;
      const r = await Promise.race([reader.read(), new Promise((_, no) => { timer = setTimeout(() => no(new Error("Mail server did not answer")), 20000); })]);
      clearTimeout(timer);
      if (r.done) throw new Error("Mail server closed the connection");
      buf += new TextDecoder().decode(r.value);
    }
  };
  const cmd = async (line, want) => {
    if (line !== null) await writer.write(enc.encode(line + "\r\n"));
    const r = await reply();
    if (want && Math.floor(r.code / 100) !== want) throw new Error(r.text.slice(0, 200));
    return r;
  };
  const sent = [], failed = [];
  try {
    open();
    await cmd(null, 2);
    await cmd("EHLO dialer", 2);
    if (port !== 465) {
      await cmd("STARTTLS", 2);
      reader.releaseLock(); writer.releaseLock();
      sock = sock.startTls(); open(); buf = "";
      await cmd("EHLO dialer", 2);
    }
    await cmd("AUTH LOGIN", 3); await cmd(b64(cfg.user), 3); await cmd(b64(cfg.pass), 2);
    const from = clean(cfg.from || cfg.user), head = s => "=?UTF-8?B?" + b64(clean(s).slice(0, 120)) + "?=";
    for (const address of to) {
      const rcpt = clean(address);
      await cmd("MAIL FROM:<" + from + ">", 2);
      if ((await cmd("RCPT TO:<" + rcpt + ">")).code >= 300) { failed.push(rcpt); await cmd("RSET", 2); continue; }
      await cmd("DATA", 3);
      const msg = ["From: " + head(cfg.fromName || from) + " <" + from + ">", "To: <" + rcpt + ">", "Subject: " + head(subject), "Date: " + new Date().toUTCString(),
        "Message-ID: <" + crypto.randomUUID() + "@" + from.split("@")[1] + ">", "List-Unsubscribe: <mailto:" + from + "?subject=unsubscribe>",
        "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", b64(html).replace(/.{76}/g, "$&\r\n"), "."].join("\r\n");
      await cmd(msg, 2); sent.push(rcpt);
    }
    await writer.write(enc.encode("QUIT\r\n"));
  } catch (e) { return { sent, failed, error: e.message }; }
  finally { try { await sock.close(); } catch (e) {} }
  return { sent, failed };
}
async function mailApi(req, env, db, me, b, url) {
  const st = await settings(db), cfg = await unseal(st.smtp, env);
  const people = (await db.prepare("SELECT u.email, c.name, 'Admin' type, CASE c.status WHEN 'pending' THEN 'pending' WHEN 'active' THEN CASE WHEN u.active = 1 THEN 'active' ELSE 'inactive' END ELSE 'inactive' END status FROM users u JOIN companies c ON c.id = u.company_id WHERE u.role = 'admin' "
    + "UNION ALL SELECT email, name, 'Manager', 'active' FROM managers UNION ALL SELECT email, name, 'Super Admin', CASE WHEN active = 1 THEN 'active' ELSE 'inactive' END FROM supers").all()).results;
  if (req.method !== "POST") return json({ people, smtp: cfg ? { host: cfg.host, port: cfg.port, user: cfg.user, from: cfg.from, fromName: cfg.fromName, hasPass: true } : {}, main: me.id === 0 });
  if (b.action === "smtp") {
    if (me.id !== 0) return fail("Only the main super admin can change mail settings", 403);
    const c = { host: clean(b.host), port: Number(b.port), user: clean(b.user), pass: String(b.pass || "") || (cfg && cfg.host === clean(b.host) ? cfg.pass : ""), from: clean(b.from), fromName: clean(b.fromName) };
    if (!c.host || !c.user || !c.pass || (c.port !== 465 && c.port !== 587)) return fail("Enter host, port 465 or 587, username and password");
    await db.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('smtp', ?)").bind(await seal(c, env)).run();
    return json({ ok: true });
  }
  if (b.action === "image") {
    const m = String(b.data || "").match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+\/=]{1,400000})$/);
    if (!m) return fail("Image is too large or not supported");
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO mail_images (id, type, data) VALUES (?,?,?)").bind(id, m[1], m[2]).run();
    return json({ url: url.origin + "/app/img/" + id });
  }
  if (!cfg) return fail("Save your mail settings first");
  const known = new Set(people.map(p => p.email));
  const to = b.action === "test" ? [cfg.from || cfg.user] : (Array.isArray(b.to) ? b.to : []).filter(x => known.has(x)).slice(0, 20);
  if (!to.length) return fail("Choose at least one person");
  const { connect } = await import("cloudflare:sockets");
  const r = await smtpSend(cfg, to, b.subject, String(b.html || "").slice(0, 200000), connect);
  await log(db, "Newsletter: " + r.sent.length + " sent, subject " + clean(b.subject).slice(0, 60));
  return json(r);
}

export async function platform(req, env, url) {
  if (url.pathname === "/app") return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  if (!env.DB || !env.SESSION_SECRET || !env.SUPER_ADMIN_PASS) return fail("Server setup missing", 500);
  const db = env.DB, path = url.pathname.slice(5);
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  await setup(db);
  await addColumns(db);
  if (path.startsWith("img/")) {
    const im = await db.prepare("SELECT type, data FROM mail_images WHERE id = ?").bind(path.slice(4)).first();
    if (!im) return new Response("Not found", { status: 404 });
    return new Response(Uint8Array.from(atob(im.data), c => c.charCodeAt(0)), { headers: { "Content-Type": im.type, "Cache-Control": "public, max-age=31536000" } });
  }

  if (url.pathname === "/app/terms") return doc("Terms & Conditions", "Draft. You must follow all calling, consent and Do Not Call laws. Spam, fraud and robocalls are forbidden and accounts may be suspended. Balances are prepaid.");
  if (url.pathname === "/app/privacy") return doc("Privacy Policy", "Draft. We store your account, lead and usage data only to run the service. We do not sell it.");
  const [, step, prov] = url.pathname.slice(1).split("/");
  if (step === "oauth" || step === "callback") return oauth(req, env, url, step, prov);
  if (path === "config") { const st = await settings(db); return json({ cc: (req.cf && req.cf.country) || "", site: env.TURNSTILE_SITE_KEY || "", signups: st.signups !== "off" }); }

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
    await saveFor(db, b);
    await log(db, "Signup: " + b.email + " (marketing: " + (b.marketing ? "yes" : "no") + ")");
    return json({ ok: true });
  }
  if (path === "login" && req.method === "POST") {
    const email = String(b.email || "").trim().toLowerCase();
    if (email === "admin") return b.password === env.SUPER_ADMIN_PASS ? json({ token: await token(0, env) }) : fail("Wrong password", 401);
    const su = await db.prepare("SELECT * FROM supers WHERE email = ? AND active = 1").bind(email).first();
    if (su) return su.password_hash === await hashPass(String(b.password || ""), su.password_salt) ? json({ token: await token(-su.id, env) }) : fail("Wrong email or password", 401);
    const u = await db.prepare("SELECT * FROM users WHERE email = ? AND active = 1").bind(email).first();
    if (!u || u.password_hash !== await hashPass(String(b.password || ""), u.password_salt)) return fail("Wrong email or password", 401);
    return json({ token: await token(u.id, env) });
  }

  const me = await who(req, env);
  if (!me) return fail("Please log in again", 401);

  if (path === "numbers") {
    const sup = me.role === "super", id = Number(b.id);
    if (!sup && (me.role !== "admin" || me.status !== "active")) return fail("Not allowed", 403);
    if (req.method === "POST") {
      if (sup && b.action === "add") {
        const num = String(b.number || "").replace(/[^\d+]/g, "");
        if (num.length < 8) return fail("Enter a valid number");
        await db.prepare("INSERT OR IGNORE INTO numbers (number, price_micros) VALUES (?,?)").bind(num, Math.max(0, Math.round(Number(b.price || 0) * 1e6))).run();
      } else if (sup && b.action === "delete") await db.prepare("DELETE FROM numbers WHERE id = ?").bind(id).run();
      else if (sup && b.action === "release") await db.prepare("UPDATE numbers SET company_id = NULL WHERE id = ?").bind(id).run();
      else if (b.action === (sup ? "sell" : "buy")) {
        const cid = sup ? Number(b.company) : me.company_id;
        const res = await db.batch([
          db.prepare("UPDATE numbers SET company_id = ?, pending = 1 WHERE id = ? AND company_id IS NULL AND price_micros <= (SELECT balance_micros FROM companies WHERE id = ?)").bind(cid, id, cid),
          db.prepare("UPDATE companies SET balance_micros = balance_micros - COALESCE((SELECT price_micros FROM numbers WHERE id = ? AND pending = 1), 0) WHERE id = ?").bind(id, cid),
          db.prepare("INSERT INTO transactions (company_id, type, amount_micros) SELECT company_id, 'number', -price_micros FROM numbers WHERE id = ? AND pending = 1").bind(id),
          db.prepare("UPDATE numbers SET pending = 0 WHERE id = ?").bind(id)
        ]);
        if (!res[0].meta.changes) return fail("Not enough balance or number already sold");
      } else return fail("Not allowed", 403);
      await log(db, "Number " + b.action + " (" + (sup ? "admin" : "company " + me.company_id) + ")");
      return json({ ok: true });
    }
    const q = "SELECT n.id, n.number, n.price_micros, n.company_id, c.name company FROM numbers n LEFT JOIN companies c ON c.id = n.company_id";
    const r = sup ? await db.prepare(q).all() : await db.prepare(q + " WHERE n.company_id IS NULL OR n.company_id = ?").bind(me.company_id).all();
    return json({ numbers: r.results });
  }
  if (path === "profile") {
    const uid = me.role === "super" ? Number(b.id || url.searchParams.get("id") || me.id) : me.id;
    if (req.method === "POST") { await putProfile(db, uid, b); await log(db, "Profile updated: user " + uid); return json({ ok: true }); }
    const p = await db.prepare("SELECT * FROM profiles WHERE user_id = ?").bind(uid).first();
    const u = await db.prepare("SELECT email FROM users WHERE id = ?").bind(uid).first();
    return json({ ...p, user_id: uid, email: u && u.email });
  }
  const st = await settings(db);
  const pic = await db.prepare("SELECT photo FROM profiles WHERE user_id = ?").bind(me.id).first();
  if (me.role === "super") {
    if (path === "user" && req.method === "POST") {
      const u = await db.prepare("SELECT id, email, role FROM users WHERE id = ?").bind(Number(b.id)).first();
      if (!u) return fail("User not found", 404);
      await log(db, "Admin: user " + b.action + " " + u.email);
      if (b.action === "login") return json({ token: await token(u.id, env) });
      if (b.action === "password") return newPass("id = ?", [u.id]);
      if (b.action === "toggle") await db.prepare("UPDATE users SET active = 1 - active WHERE id = ?").bind(u.id).run();
      if (b.action === "delete") {
        await db.batch([db.prepare("UPDATE crm_leads SET agent_id = NULL WHERE agent_id = ?").bind(u.id), db.prepare("DELETE FROM users WHERE id = ?").bind(u.id), db.prepare("DELETE FROM profiles WHERE user_id = ?").bind(u.id)]);
      }
      if (b.action === "email") {
        const email = String(b.email || "").trim().toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(email)) return fail("Enter a valid email");
        if (await db.prepare("SELECT 1 x FROM users WHERE email = ?").bind(email).first()) return fail("This email is already used");
        await db.prepare("UPDATE users SET email = ? WHERE id = ?").bind(email, u.id).run();
      }
      return json({ ok: true });
    }
    if (path === "affiliate" && req.method === "POST") {
      await db.prepare("INSERT OR REPLACE INTO affiliates (company_id, code) VALUES (?,?)").bind(Number(b.id), String(b.value || "").slice(0, 40)).run();
      await log(db, "Admin: affiliate ID changed (company " + Number(b.id) + ")");
      return json({ ok: true });
    }
    if (path === "report") {
      const range = [url.searchParams.get("from") || "", url.searchParams.get("to") || "9999"];
      const money = (cond) => "(SELECT COALESCE(SUM(amount_micros),0) FROM transactions WHERE company_id = c.id AND " + cond + " AND created_at BETWEEN ?1 AND ?2)";
      const rows = await db.prepare("SELECT c.id, c.name, c.status, c.balance_micros, c.rate_micros_per_min, c.created_at, a.code affiliate, u.id uid, u.email, p.first, p.last, p.phone, p.country, p.address, p.skype, p.telegram, p.whatsapp, "
        + "(SELECT COUNT(*) FROM users WHERE company_id = c.id AND role = 'agent') agents, (SELECT COUNT(*) FROM users WHERE company_id = c.id AND role = 'agent' AND active = 1) active_agents, "
        + "(SELECT COUNT(*) FROM numbers WHERE company_id = c.id) numbers, (SELECT COUNT(*) FROM crm_leads WHERE company_id = c.id) leads, (SELECT SUM(status = 'Appointment') FROM crm_leads WHERE company_id = c.id) appts, (SELECT SUM(status = 'Sold') FROM crm_leads WHERE company_id = c.id) sold, "
        + money("type = 'manual' AND amount_micros > 0") + " added, " + money("type = 'manual' AND amount_micros < 0") + " deducted, " + money("type = 'number'") + " numspend "
        + "FROM companies c LEFT JOIN users u ON u.id = (SELECT MIN(id) FROM users WHERE company_id = c.id AND role = 'admin') LEFT JOIN profiles p ON p.user_id = u.id LEFT JOIN affiliates a ON a.company_id = c.id ORDER BY c.id DESC").bind(...range).all();
      const gone = await db.prepare("SELECT company_id, SUM(CASE WHEN type = 'manual' AND amount_micros > 0 THEN amount_micros ELSE 0 END) added, SUM(CASE WHEN type = 'manual' AND amount_micros < 0 THEN amount_micros ELSE 0 END) deducted, SUM(CASE WHEN type = 'number' THEN amount_micros ELSE 0 END) numspend FROM transactions WHERE company_id NOT IN (SELECT id FROM companies) AND created_at BETWEEN ?1 AND ?2 GROUP BY company_id").bind(...range).all();
      const ledger = await db.prepare("SELECT id, company_id, type, amount_micros, created_at FROM transactions ORDER BY id").all();
      return json({ rows: rows.results, gone: gone.results, tx: ledger.results });
    }
    if (path === "mail") return mailApi(req, env, db, me, b, url);
    if (path === "team") {
      const st2 = await settings(db);
      if (req.method !== "POST") {
        const mg = await db.prepare("SELECT id, name, email FROM managers").all(), as_ = await db.prepare("SELECT company_id, manager_id FROM manager_of").all();
        const sp = await db.prepare("SELECT id, name, email FROM supers").all();
        return json({ mainCode: st2.code_0 || 1500, managers: mg.results.map(x => ({ ...x, code: st2["mcode_" + x.id] || 500 + x.id })), assign: Object.fromEntries(as_.results.map(x => [x.company_id, x.manager_id])), supers: sp.results.map(x => ({ ...x, code: st2["code_" + -x.id] })) });
      }
      const put = (k, v) => db.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?,?)").bind(k, String(v).slice(0, 300)).run();
      const email = String(b.email || "").trim().toLowerCase(), name = String(b.name || "").trim().slice(0, 60);
      if (b.action === "addSuper" || b.action === "addManager") {
        if (!name || !/^\S+@\S+\.\S+$/.test(email)) return fail("Enter a name and a valid email");
        if (b.action === "addManager") {
          const m = await db.prepare("INSERT INTO managers (name, email, photo) VALUES (?,?,?) RETURNING id").bind(name, email, /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]{1,60000}$/.test(b.photo || "") ? b.photo : "").first();
          await putProfile(db, -1000000 - m.id, b);
        }
        else {
          if (String(b.password || "").length < 8) return fail("Password must be at least 8 characters");
          if (await db.prepare("SELECT 1 x FROM supers WHERE email = ?1 UNION SELECT 1 FROM users WHERE email = ?1").bind(email).first()) return fail("This email is already used");
          const salt = crypto.randomUUID();
          await db.prepare("INSERT INTO supers (name, email, password_hash, password_salt) VALUES (?,?,?,?)").bind(name, email, await hashPass(b.password, salt), salt).run();
          const n = await db.prepare("SELECT id FROM supers WHERE email = ?").bind(email).first();
          await putProfile(db, -n.id, b);
        }
      } else if (b.action === "delSuper") {
        if (me.id === -Number(b.id)) return fail("You cannot delete yourself");
        await db.prepare("DELETE FROM supers WHERE id = ?").bind(Number(b.id)).run();
      } else if (b.action === "delManager") await db.batch([db.prepare("DELETE FROM managers WHERE id = ?").bind(Number(b.id)), db.prepare("DELETE FROM manager_of WHERE manager_id = ?").bind(Number(b.id))]);
      else if (b.action === "assign") await db.prepare("INSERT OR REPLACE INTO manager_of (company_id, manager_id) VALUES (?,?)").bind(Number(b.company), Number(b.manager)).run();
      else if (b.action === "social") { for (const k of ["facebook", "skype", "instagram", "telegram", "whatsapp"]) await put("social_" + k, /^(https:\/\/|skype:)/.test(b[k] || "") ? b[k] : ""); }
      else if (b.action === "setcode") {
        const v = String(b.value || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 20), id = Number(b.id);
        if (!v) return fail("Enter an ID");
        if (b.kind === "admin") await db.prepare("INSERT OR REPLACE INTO affiliates (company_id, code) VALUES (?,?)").bind(id, v).run();
        else await put((b.kind === "manager" ? "mcode_" + id : "code_" + -id), v);
      }
      else if (b.action === "news") {
        const list = (await db.prepare("SELECT u.email FROM users u JOIN companies c ON c.id = u.company_id WHERE u.role = 'admin' AND u.active = 1 AND c.status = 'active'").all()).results.map(x => x.email);
        if (!env.RESEND_API_KEY || !env.MAIL_FROM) return json({ emails: list });
        for (let i = 0; i < list.length; i += 100) {
          const r = await fetch("https://api.resend.com/emails/batch", { method: "POST", headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify(list.slice(i, i + 100).map(to => ({ from: env.MAIL_FROM, to: [to], subject: String(b.subject || ""), text: String(b.message || "") + "\n\nReply \"unsubscribe\" to stop these emails." }))) });
          if (!r.ok) return fail("Email service error after " + i + " emails");
        }
        await log(db, "Newsletter sent: " + String(b.subject || "").slice(0, 80));
        return json({ sent: list.length });
      }
      await log(db, "Team: " + b.action);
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
        await saveFor(db, b);
        return json({ ok: true });
      }
      if (b.action === "delete") {
        await db.batch([db.prepare("DELETE FROM profiles WHERE user_id IN (SELECT id FROM users WHERE company_id = ?)").bind(id), db.prepare("DELETE FROM users WHERE company_id = ?").bind(id), db.prepare("DELETE FROM companies WHERE id = ?").bind(id)]);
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
    const tx = await db.prepare("SELECT t.amount_micros, t.created_at, c.name FROM transactions t LEFT JOIN companies c ON c.id = t.company_id ORDER BY t.id DESC LIMIT 5000").all();
    const users = await db.prepare("SELECT u.id, u.company_id, u.email, u.role, u.active, u.created_at, c.name FROM users u JOIN companies c ON c.id = u.company_id ORDER BY u.id DESC LIMIT 500").all();
    const logs = await db.prepare("SELECT text, created_at FROM logs ORDER BY id DESC LIMIT 100").all();
    const n = await db.prepare("SELECT COUNT(*) n FROM crm_leads").first();
    const leads = await db.prepare("SELECT l.id, l.name, l.phone, l.status, l.updated_at, c.name company FROM crm_leads l LEFT JOIN companies c ON c.id = l.company_id ORDER BY l.id DESC LIMIT 500").all();
    const dnc = await db.prepare("SELECT d.company_id, d.phone, d.created_at, c.name company FROM dnc d LEFT JOIN companies c ON c.id = d.company_id LIMIT 500").all();
    const dep = await db.prepare("SELECT COALESCE(SUM(amount_micros),0) n FROM transactions WHERE amount_micros > 0").first();
    const report = await db.prepare("SELECT c.name, (SELECT COUNT(*) FROM crm_leads WHERE company_id = c.id) leads, (SELECT SUM(status = 'Appointment') FROM crm_leads WHERE company_id = c.id) appts, (SELECT SUM(status = 'Sold') FROM crm_leads WHERE company_id = c.id) sold, (SELECT COUNT(*) FROM numbers WHERE company_id = c.id) numbers, (SELECT COALESCE(SUM(amount_micros),0) FROM transactions WHERE company_id = c.id AND amount_micros > 0) added, (SELECT COALESCE(SUM(amount_micros),0) FROM transactions WHERE company_id = c.id AND amount_micros < 0) spent FROM companies c").all();
    return json({ report: report.results, leads: leads.results, dnc: dnc.results, deposits: dep.n, role: "super", cc: req.cf && req.cf.country, name: me.name, code: st["code_" + me.id] || 1500 - me.id, social: social(st), photo: pic && pic.photo, companies: r.results, tx: tx.results, users: users.results, logs: logs.results, leadCount: n.n, st });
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
  const agents = me.role === "admin" ? (await db.prepare("SELECT id, name, email, active, created_at FROM users WHERE company_id = ? AND role = 'agent'").bind(me.company_id).all()).results : [];
  const tx = me.role === "admin" ? (await db.prepare("SELECT amount_micros, created_at FROM transactions WHERE company_id = ? ORDER BY id DESC LIMIT 100").bind(me.company_id).all()).results : [];
  const code = await db.prepare("SELECT code FROM affiliates WHERE company_id = ?").bind(me.company_id).first();
  const manager = await db.prepare("SELECT m.name, m.email, m.photo FROM manager_of o JOIN managers m ON m.id = o.manager_id WHERE o.company_id = ?").bind(me.company_id).first();
  return json({ cc: req.cf && req.cf.country, code: (code && code.code) || 2000 + me.company_id, manager, social: social(st), photo: pic && pic.photo, notice: st.notice || "", tx, role: me.role, company: me.company, status: me.status, balance: me.balance_micros / 1e6, rate: me.rate_micros_per_min / 1e6, agents });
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
.head{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap}.period input{width:auto}
.strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));margin:14px 0;border:1px solid #eef0f4;border-radius:10px}.strip>div{padding:14px;border-right:1px solid #eef0f4}.strip b{font-size:24px}.strip hr{height:4px;border:0;background:#e5e7eb}
.ch text{font-size:10px;fill:#94a3b8}.badge{background:#ef4444;color:#fff;border-radius:20px;padding:1px 8px;font-size:12px}nav button svg{vertical-align:middle}.avatar img{width:100%;height:100%;border-radius:50%}
.shell button.gray{background:#eef2f7;color:#334155}.shell nav button:hover{background:#ffe4e6}
.shell{font-size:13px;background:#fff}.shell input,.shell select,.shell textarea,.shell button{font-size:13px;padding:7px 10px;border-radius:5px}
.shell nav{width:200px;padding:0;text-align:left}.shell nav h2{text-align:center;font-size:16px;margin:18px 0}.shell nav h2 img{width:64px;height:64px;border-radius:50%;display:block;margin:0 auto 6px}
.shell nav button{margin:0;border-radius:0;padding:10px 18px;border-left:4px solid transparent}.shell nav button.on{background:#f8f9fb;color:#111;border-left-color:#ec4899}
.me{text-align:center;padding:18px;border-top:1px solid #eee;margin-top:20px}.me .avatar{margin:0 auto 6px;display:flex;align-items:center;justify-content:center;background:#fce7f3;overflow:hidden;width:56px;height:56px}
.shell main{padding:0 22px 22px;background:#fff}.shell header{border-bottom:1px solid #eee;margin:0 -22px 14px;padding:8px 18px;color:#64748b}
.shell button.ic{background:none;color:#64748b;padding:5px;margin:0}sup{color:#ef4444}.shell .avatar{width:34px;height:34px;padding:0;overflow:hidden}
.title{font-weight:400;color:#64748b;font-size:20px;margin:6px 0 14px}
.shell .card{border-radius:4px;box-shadow:none;padding:16px}.shell .card:hover{box-shadow:inset 0 -2px 8px #f43f5e33}
.strip{border:0;margin:8px 0}.strip>div{border:0;color:#94a3b8}.strip b{font-size:20px;font-weight:400;color:#334155}.strip hr{height:2px;width:36px;margin:8px 0 0}
.ch{max-height:260px}.ch path{stroke-width:1.6}.ch circle{r:2.2}.ch text{font-size:8px}
.form{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:4px 14px;max-width:900px}.form h3,.form p,.form textarea,.form .logo{grid-column:1/-1}.form button{justify-self:start}.form .logo{justify-self:center}
.shell table{font-size:13px}.shell th{color:#94a3b8;font-weight:500}.shell td button{padding:4px 8px;font-size:12px}.period select{padding:6px}
.mini nav{width:58px}.mini nav .me,.mini nav h2 i{display:none}.mini nav h2 img{width:34px;height:34px}
@media(max-width:700px){.shell nav,.mini nav{width:100%}.me{display:none}.shell header{flex-wrap:wrap}}
.flag{width:20px;vertical-align:middle}.cp{position:relative}.shell .cpb{width:100%;text-align:left;background:#fff;color:#111;border:1px solid #d1d5db;margin:5px 0}.cpl{position:absolute;z-index:30;left:0;right:0;max-height:220px;overflow:auto;background:#fff;border:1px solid #ddd;border-radius:8px}.cpl a{display:block;padding:7px 10px;color:#111;text-decoration:none}.cpl a:hover{background:#eef2ff}
.ct{display:flex;gap:6px}.ct select{width:130px}#md{position:fixed;inset:0;z-index:50;background:#0f172a88;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:30px 12px;min-height:0}#md .card{width:620px;max-width:100%;align-content:start}#md h3{display:flex;justify-content:space-between}#md .x{background:none;color:#64748b}
.bar{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px}.shell input.find,.shell main>input[oninput^="find"]{display:block;width:240px;margin-left:auto;border-radius:20px}
.shell .card.pro{max-width:560px;margin:0 auto;text-align:center}.menu{min-width:190px}.menu a{display:block;padding:8px 6px;text-decoration:none;color:#334155!important;border-radius:6px}.menu a:hover{background:#f1f5f9}.shell .drop{border-radius:16px}.shell .avatar{width:40px;height:40px;border-radius:50%}
.shell nav{width:230px}.shell nav h2{margin:28px 0 24px;font-size:19px}.shell nav h2 img{width:104px;height:104px}.me{display:flex;flex-direction:column;align-items:center;gap:5px;font-size:14px}.me img{width:96px;height:96px;border-radius:50%}.soc{display:flex;gap:8px;margin-top:6px}.soc a{width:34px;height:34px;border-radius:50%;background:#ec4899;color:#fff!important;display:flex;align-items:center;justify-content:center;text-decoration:none;font-weight:700}
.mini nav{width:58px}.mini nav h2 img{width:34px;height:34px}.mini .me{display:none}
.ch{max-height:none!important}.ch text{font-size:11px!important}.shell nav button.sub{padding:6px 18px 6px 46px;font-size:12px}.idc a{text-decoration:none}.shell input.ide{width:90px;display:inline-block}.ct .cp{width:130px;flex:none}.ct .cpl{width:280px;right:auto}.two .card{min-width:0}
#ed{grid-column:1/-1;min-height:260px;border:1px solid #d1d5db;border-radius:6px;padding:14px;outline:none;font-size:15px}#ed img{max-width:100%}.tool{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:4px;align-items:center}.tool button{margin:0;background:#eef2f7!important;color:#334155}.tool select{width:auto}.tool label{margin:0}.tool input[type=color]{width:34px;padding:0;vertical-align:middle}
.up{border:1px dashed #cbd5e1;border-radius:6px;padding:8px}.in{display:inline-block;margin-right:14px}.people{grid-column:1/-1;max-height:220px;overflow:auto;border:1px solid #eee;border-radius:6px;padding:4px 10px}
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
var f=s?fields("s")+inp("sc","Company name")+inp("se","Email address")+pass("sp")+inp("sp2","Confirm password","password")+'<label><input type="checkbox" id="tm"> I agree to the <a href="/app/terms" target="_blank">Terms</a> and <a href="/app/privacy" target="_blank">Privacy Policy</a></label><label><input type="checkbox" id="mk"> Send me marketing emails</label><div id="cap"></div>'+btn("Create account","signup()","wide"):inp("le","Email address")+pass("lp")+'<div class="row"><label><input type="checkbox" id="rm"> Remember me</label><a href="#" onclick="forgot();return false">Forgot password?</a></div>'+btn("Login to Portal","login()","wide");
var social='<div class="or">OR CONTINUE WITH</div><div class="row"><a class="sb" href="/app/oauth/google">Google</a><a class="sb" href="/app/oauth/github">GitHub</a></div>';
app.innerHTML='<div class="auth"><div class="box">'+(LOGO?'<img class="logo" src="'+LOGO+'" alt="">':'')+'<h2>MNS Dialer Login</h2>'+f+social+'<p class="small">'+(s?'Already have an account? <a href="#" onclick="auth();return false">Log in</a>':(CFG.signups?'New here? <a href="#" onclick="auth(1);return false">Create account</a>':''))+'</p></div></div>';
if(s&&CFG.site){var render=function(){turnstile.render("#cap",{sitekey:CFG.site,callback:function(t){CFG.cap=t}})};if(window.turnstile)render();else{var j=document.createElement("script");j.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";j.onload=render;document.head.appendChild(j)}}}
async function login(){var d=await api("login",{email:val("le"),password:val("lp")});if(d){T=d.token;sessionStorage.setItem("t",T);try{if(document.getElementById("rm").checked)localStorage.setItem("t",T);else localStorage.removeItem("t")}catch(e){}load()}}
function eye(i){var x=document.getElementById(i);x.type=x.type==="password"?"text":"password"}
function forgot(){alert("Please contact your administrator to reset your password.")}
async function signup(){if(await api("signup",{company:val("sc"),email:val("se"),password:val("sp"),terms:document.getElementById("tm").checked,marketing:document.getElementById("mk").checked,captcha:CFG.cap})){alert("Account created. Waiting for approval.");auth()}}
async function load(){D=await api("me");if(!D)return;L=[];if(D.role!=="super"&&D.status==="active"){var r=await api("leads");if(r)L=r.leads}draw()}
function go(t){tab=t;draw()}
function draw(){var S=D.role==="super",tabs=S?["Dashboard","Admins","Managers","Super Admins","Reports","Transactions","Newsletter","Activity","Settings","Profile"]:D.role==="admin"?["Dashboard","Leads","Agents","Transactions","Profile"]:["Dashboard","Leads","Profile"],h="<h1>"+tab+"</h1>";
if(tab==="Dashboard")h+=dash(S);
if(tab==="Leads"){if(D.role==="admin")h+=card('<h3>Import leads</h3><p>One per line: name,phone. Max 400.</p><input type="file" accept=".csv,.txt" onchange="readFile(this)"><textarea id="lt" rows="5" placeholder="John Smith,+15551234567"></textarea><select id="la"><option value="">Unassigned</option>'+D.agents.map(function(a){return '<option value="'+Number(a.id)+'">'+esc(a.name||a.email)+'</option>'}).join("")+'</select>'+btn("Import","imp()"));
h+=table(["Name","Phone","Status","Notes","Actions"],L.map(function(l){var i=Number(l.id);return [esc(l.name),esc(l.phone),'<select id="s'+i+'">'+["New","No Answer","Callback","Interested","Appointment","Sold","Not Interested","Do Not Call"].map(function(x){return '<option'+(x===l.status?" selected":"")+'>'+x+'</option>'}).join("")+'</select>','<input id="n'+i+'" value="'+esc(l.notes)+'">',btn("Save","save("+i+")")+(D.role==="admin"?btn("Delete","rm("+i+")","red"):"")]}))}
if(tab==="Companies"){h+=card("<h3>Add company</h3>"+fields("n")+inp("nc","Company name")+inp("ne","Admin email")+inp("np","Password (8+)","password")+btn("Create","create()"));
h+=table(["Company","Status","Balance","Rate/min","Agents","Actions"],D.companies.map(function(c){var i=Number(c.id);return [esc(c.name)+"<br><small>"+esc(c.email)+"</small>",esc(c.status),money(c.balance_micros),"$"+c.rate_micros_per_min/1e6,c.agents,(c.status==="active"?btn("Suspend","co("+i+",{status:'suspended'})","gray"):btn("Approve","co("+i+",{status:'active'})"))+btn("Set rate","ask("+i+",'rate','Rate per minute in USD')")+btn("Add / deduct","ask("+i+",'amount','Amount in USD (use - to deduct)')")+btn("Log in as admin","asAdmin("+i+")")+btn("Rename","rename("+i+")","gray")+btn("Password","pw('company',"+i+")","gray")+btn("Delete","del("+i+")","red")]}))}
if(tab==="Agents"){h+=card("<h3>Add agent</h3>"+inp("an","Name")+inp("ae","Email")+inp("ap","Password (8+)","password")+btn("Add agent","addAgent()"));
h+=table(["Name","Email","Status","Actions"],D.agents.map(function(a){var i=Number(a.id);return [esc(a.name),esc(a.email),a.active?"Active":"Disabled",btn(a.active?"Disable":"Enable","ag("+i+")","gray")+btn("Password","pw('agent',"+i+")","gray")+btn("Delete","ag("+i+",'delete')","red")]}))}
if(tab==="Users")h+=table(["Email","Company","Role","Status","Actions"],D.users.map(function(u){var i=Number(u.id);return [esc(u.email),esc(u.name),esc(u.role),u.active?"Active":"Disabled",btn("Log in as","as("+i+")")+btn("Profile","openProfile("+i+")","gray")+btn("Change email","editMail("+i+")","gray")+btn("Password","pw('user',"+i+")","gray")+btn(u.active?"Disable":"Enable","us("+i+",'toggle')","gray")+btn("Delete","us("+i+",'delete')","red")]}));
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
var CC="AF AL DZ AD AO AG AR AM AU AT AZ BS BH BD BB BY BE BZ BJ BT BO BA BW BR BN BG BF BI CV KH CM CA CF TD CL CN CO KM CG CD CR CI HR CU CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HK HU IS IN ID IR IQ IE IL IT JM JP JO KZ KE KI KW KG LA LV LB LS LR LY LI LT LU MO MG MW MY MV ML MT MH MR MU MX FM MD MC MN ME MA MZ MM NA NR NP NL NZ NI NE NG KP MK NO OM PK PW PS PA PG PY PE PH PL PT PR QA RO RU RW KN LC VC WS SM ST SA SN RS SC SL SG SK SI SB SO ZA KR SS ES LK SD SR SE CH SY TW TJ TZ TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VA VE VN YE ZM ZW".split(" ");
var FL={first:"First name",last:"Last name",phone:"Phone",address:"Address",skype:"Skype",telegram:"Telegram",whatsapp:"WhatsApp"},P={},PHOTO="";
function countries(id,v){var n=new Intl.DisplayNames(["en"],{type:"region"});return '<select id="'+id+'"><option value="">Select country</option>'+CC.map(function(c){return n.of(c)}).sort().map(function(x){return '<option'+(x===v?" selected":"")+'>'+esc(x)+'</option>'}).join("")+'</select>'}
function fields(p,d){d=d||{};return Object.keys(FL).map(function(k){return '<input id="'+p+k+'" placeholder="'+FL[k]+'" value="'+esc(d[k])+'">'}).join("")+countries(p+"country",d.country)}
function read(p,o){Object.keys(FL).concat("country").forEach(function(k){o[k]=val(p+k)});return o}
async function signup(){if(await api("signup",read("s",{company:val("sc"),email:val("se"),password:val("sp"),terms:document.getElementById("tm").checked,marketing:document.getElementById("mk").checked,captcha:CFG.cap}))){alert("Account created. Waiting for approval.");auth()}}
async function create(){if(await api("company",read("n",{action:"create",company:val("nc"),email:val("ne"),password:val("np")})))load()}
async function openProfile(id){var d=await api("profile"+(id?"?id="+id:""));if(d){P=d;PHOTO=d.photo||"";tab="Profile";draw()}}
function photo(f){var i=new Image();i.onload=function(){var c=document.createElement("canvas");c.width=c.height=128;var m=Math.min(i.width,i.height);c.getContext("2d").drawImage(i,(i.width-m)/2,(i.height-m)/2,m,m,0,0,128,128);PHOTO=c.toDataURL("image/jpeg",.8);document.getElementById("pimg").src=PHOTO};i.src=URL.createObjectURL(f.files[0])}
async function saveProfile(){if(await api("profile",read("p",{id:P.user_id,photo:PHOTO}))){alert("Profile saved");load()}}
var RANGE="30",FROM="",TO="",MODE="v";
function day(d){return d.toLocaleDateString("en-CA")}
function ago(n){var d=new Date();d.setDate(d.getDate()-n);return day(d)}
function span(){var n=new Date(),w=(n.getDay()+6)%7,t=day(n);if(RANGE==="today")return [t,t];if(RANGE==="yest")return [ago(1),ago(1)];if(RANGE==="week")return [ago(w),t];if(RANGE==="lweek")return [ago(w+7),ago(w+1)];if(RANGE==="month")return [t.slice(0,8)+"01",t];if(RANGE==="custom")return [FROM||t,TO||t];if(RANGE==="all")return ["2020-01-01",t];return [ago(29),t]}
function local(s){return day(new Date(String(s).replace(" ","T")+"Z"))}
function within(list,k,a,b){return list.filter(function(x){var d=local(x[k]);return d>=a&&d<=b})}
function dates(){var s=span();return '<div class="period"><select onchange="RANGE=this.value;draw()">'+[["today","Today"],["yest","Yesterday"],["week","This week"],["lweek","Last week"],["month","This month"],["30","Last 30 days"],["all","All time"],["custom","Pick dates"]].map(function(o){return '<option value="'+o[0]+'"'+(o[0]===RANGE?" selected":"")+'>'+o[1]+'</option>'}).join("")+'</select>'+(RANGE==="custom"?'<input type="date" value="'+s[0]+'" onchange="FROM=this.value;draw()"><input type="date" value="'+s[1]+'" onchange="TO=this.value;draw()">':"")+'</div>'}
function curve(p){return p.map(function(q,i){if(!i)return "M"+q;var a=p[i-1],m=(a[0]+q[0])/2;return "C"+[m,a[1]]+" "+[m,q[1]]+" "+q}).join("")}
function chart(series,keys){var max=1;series.forEach(function(s){s.d.forEach(function(v){max=Math.max(max,v)})});var X=function(i){return keys.length<2?320:40+i*600/(keys.length-1)},Y=function(v){return 200-v*180/max};
var g=[0,.25,.5,.75,1].map(function(f){var y=Y(max*f);return '<line x1="40" x2="640" y1="'+y+'" y2="'+y+'" stroke="#eef0f4"/><text x="0" y="'+(y+3)+'">'+Math.round(max*f*10)/10+'</text>'}).join("");
var l=series.map(function(s){var p=s.d.map(function(v,i){return [X(i),Y(v)]});return '<path fill="none" stroke="'+s.c+'" stroke-width="2.5" d="'+curve(p)+'"/>'+p.map(function(q,i){return '<circle cx="'+q[0]+'" cy="'+q[1]+'" r="'+(keys.length>45?1.5:3.5)+'" fill="'+s.c+'"><title>'+keys[i]+" · "+s.n+": "+s.d[i]+'</title></circle>'}).join("")}).join("");
var step=Math.ceil(keys.length/7),x=keys.map(function(k,i){return i%step?"":'<text text-anchor="middle" x="'+X(i)+'" y="222">'+k.slice(5)+'</text>'}).join("");
return '<svg class="ch" viewBox="-5 0 665 230" width="100%">'+g+l+x+'</svg><small>'+series.map(function(s){return '<span style="color:'+s.c+'">●</span> '+s.n}).join(" &nbsp; ")+'</small>'}
function dash(S){var s=span(),len=Math.round((new Date(s[1])-new Date(s[0]))/864e5)+1,p=new Date(s[0]);p.setDate(p.getDate()-len);var prev=[day(p),day(new Date(new Date(s[0])-864e5))],all=S?D.leads:L,now=within(all,"updated_at",s[0],s[1]),old=within(all,"updated_at",prev[0],prev[1]);
var by=function(l,t){return l.filter(function(x){return !t||x.status===t}).length};
var pct=function(a,b){if(!b)return "";var v=Math.round((a-b)*100/b);return ' <small style="color:'+(v<0?"#ef4444":"#22c55e")+'">'+(v<0?"▼ ":"▲ ")+Math.abs(v)+'%</small>'};
var kp=[["Leads worked","",'#38bdf8'],["Appointments","Appointment","#22c55e"],["Callbacks","Callback","#facc15"],["Sold","Sold","#ef4444"]].map(function(k){return {n:k[0],t:k[1],c:k[2],v:by(now,k[1]),p:pct(by(now,k[1]),by(old,k[1]))}});
var extra=S?[["Total admins",D.users.filter(function(u){return u.role==="admin"}).length],["Total added",money(D.deposits)]]:[["Balance","$"+D.balance.toFixed(2)],["Rate / min","$"+D.rate]];
var keys=[],d=new Date(s[0]+"T12:00");while(day(d)<=s[1]&&keys.length<120){keys.push(day(d));d.setDate(d.getDate()+1)}
var series=MODE==="v"?kp.map(function(k){return {n:k.n,c:k.c,d:keys.map(function(x){return by(within(all,"updated_at",x,x),k.t)})}}):[["Added","#22c55e",1],["Deducted","#ef4444",-1]].map(function(m){return {n:m[0]+" ($)",c:m[1],d:keys.map(function(x){return within(D.tx||[],"created_at",x,x).reduce(function(a,t){return t.amount_micros*m[2]>0?a+Math.abs(t.amount_micros)/1e6:a},0)})}});
var pend=S?D.companies.filter(function(x){return x.status==="pending"}).map(function(x){return "<p>"+esc(x.name)+" "+btn("Approve","co("+Number(x.id)+",{status:'active'})")+"</p>"}):all.filter(function(x){return x.status==="Callback"}).map(function(x){return "<p>"+esc(x.name)+" · "+esc(x.phone)+"</p>"});
var nt=notes(),badge=function(n){return ' <span class="badge">'+n+'</span>'};
return card('<div class="head"><b>'+(S?"Network summary":"Summary")+'</b>'+dates()+'</div>'+btn("Volume","MODE='v';draw()",MODE==="v"?"":"gray")+btn("Finances","MODE='f';draw()",MODE==="f"?"":"gray")+'<div class="strip">'+kp.map(function(k){return '<div><b>'+k.v+'</b>'+k.p+'<br>'+k.n+'<hr style="background:'+k.c+'"></div>'}).join("")+extra.map(function(e){return '<div><b>'+e[1]+'</b><br>'+e[0]+'<hr></div>'}).join("")+'</div>'+chart(series,keys))+'<div class="two">'+card("<b>Pending Records</b>"+badge(pend.length)+(pend.slice(0,8).join("")||"<p>Nothing pending</p>"))+card("<b>Notifications</b>"+badge(nt.length)+"<p>"+(nt.join("</p><p>")||"No notifications")+"</p>")+'</div>'}
var SVG={Dashboard:"M3 4h18v12H3zM8 20h8M7 13v-3M12 13V7M17 13v-5",Companies:"M4 21V4h10v17M14 9h6v12M2 21h20M7 8h4M7 12h4M7 16h4",Users:"M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 4-6 8-6s8 2 8 6","All Leads":"M3 5h18v14H3zM7 10h4M7 14h10",Leads:"M3 5h18v14H3zM7 10h4M7 14h10",Agents:"M4 14v-2a8 8 0 0116 0v2M4 14h3v5H4zM17 14h3v5h-3z",DNC:"M12 3a9 9 0 100 18 9 9 0 000-18zM6 6l12 12",Transactions:"M3 6h18v12H3zM3 10h18",Activity:"M3 12h4l3-8 4 16 3-8h4",Settings:"M4 7h16M4 17h16M9 4v6M15 14v6",Profile:"M3 4h18v16H3zM9 11a2 2 0 100-4 2 2 0 000 4zM6 16c1-3 5-3 6 0M14 9h4M14 13h4"};
var baseDraw=draw;
draw=function(){var K={Companies:["companies","created_at"],Users:["users","created_at"],"All Leads":["leads","updated_at"],DNC:["dnc","created_at"],Transactions:["tx","created_at"],Activity:["logs","created_at"],Agents:["agents","created_at"],Leads:[0,"updated_at"]}[tab],s=span(),all,L0=L;
if(K){if(K[0]){all=D[K[0]];D[K[0]]=within(all||[],K[1],s[0],s[1])}else L=within(L,K[1],s[0],s[1])}
baseDraw();if(K&&K[0])D[K[0]]=all;L=L0;
var m=document.querySelector("main");if(!m)return;
if(K)m.querySelector("header").insertAdjacentHTML("afterend",dates());
document.querySelectorAll("nav button[title]").forEach(function(b){var t=b.title;b.innerHTML='<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7"><path d="'+SVG[t]+'"/></svg> <i>'+t+'</i>'});
if(D.photo)m.querySelector(".avatar").innerHTML='<img src="'+esc(D.photo)+'" alt="">';
if(tab==="Profile")m.insertAdjacentHTML("beforeend",card('<img id="pimg" class="logo" src="'+esc(PHOTO)+'" alt="Photo"><br><input type="file" accept="image/*" onchange="photo(this)"><p>'+esc(P.email||"Super Admin")+'</p>'+fields("p",P)+btn("Save profile","saveProfile()")))};
var baseGo=go;go=function(t){if(t==="Profile")openProfile();else baseGo(t)};
var NUM=[];
var baseLoad=load;
load=async function(){await baseLoad();if(D&&(D.role==="super"||(D.role==="admin"&&D.status==="active"))){var r=await api("numbers");if(r){NUM=r.numbers;draw()}}};
curve=function(p){return "M"+p.join("L")};
var baseChart=chart;
chart=function(series,keys){var s=span();if(s[0]===s[1]&&MODE==="v"){var all=within(D.role==="super"?D.leads:L,"updated_at",s[0],s[0]),st=["","Appointment","Callback","Sold"];keys=[];for(var h=0;h<24;h++)keys.push("     "+h+"h");series.forEach(function(x,j){x.d=keys.map(function(k,h){return all.filter(function(l){return (!st[j]||l.status===st[j])&&new Date(l.updated_at.replace(" ","T")+"Z").getHours()===h}).length})})}return baseChart(series,keys)};
function icon(d){return '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6"><path d="'+d+'"/></svg>'}
SVG.Numbers="M5 3h4l2 5-3 2c1 3 3 5 6 6l2-3 5 2v4c0 1-1 2-2 2C10 21 3 14 3 5c0-1 1-2 2-2z";SVG.Reports="M4 20V10M10 20V4M16 20v-7M22 20H2";
function full(){if(document.fullscreenElement)document.exitFullscreen();else document.documentElement.requestFullscreen()}
function numAdd(){send("numbers",{action:"add",number:val("nn"),price:val("npr")})}
function numAct(a,id){if(confirm("Are you sure?"))send("numbers",{action:a,id:id,company:a==="sell"?val("sel"+id):0})}
function numbersView(){var S=D.role==="super";return (S?card("<h3>Add number to stock</h3>"+inp("nn","+15551234567")+inp("npr","Selling price (USD)","number")+btn("Add number","numAdd()")):"")+table(["Number","Price","Owner","Action"],NUM.map(function(n){var i=Number(n.id);return [esc(n.number),money(n.price_micros),n.company_id?esc(n.company||"Yours"):"Available",S?(n.company_id?btn("Release","numAct('release',"+i+")","gray"):pick("sel"+i)+btn("Sell","numAct('sell',"+i+")"))+btn("Delete","numAct('delete',"+i+")","red"):(n.company_id?"Owned":btn("Buy","numAct('buy',"+i+")"))]}))}
function reportsView(){return table(["Company (all time)","Leads","Appointments","Sold","Numbers","Money added","Spent"],D.report.map(function(r){return [esc(r.name),r.leads,r.appts||0,r.sold||0,r.numbers,money(r.added),money(-r.spent)]}))}
var draw1=draw;
draw=function(){draw1();var m=document.querySelector("main");if(!m)return;var S=D.role==="super";
if(tab==="Numbers")m.insertAdjacentHTML("beforeend",numbersView());
if(tab==="Reports")m.insertAdjacentHTML("beforeend",reportsView());
var bal=S?D.companies.reduce(function(a,c){return a+c.balance_micros},0)/1e6:D.balance,who=S?"Super Admin":D.company,av=D.photo?'<img src="'+esc(D.photo)+'" alt="">':esc(who.charAt(0).toUpperCase());
var h=m.querySelector("header");
h.innerHTML='<button class="ic" onclick="mini()">'+icon("M3 5h18M9 12h12M3 19h18M3 9l3 3-3 3")+'</button><span class="sp"></span><button class="ic" onclick="full()">'+icon("M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7")+'</button><span>'+(S?"Client balances":"Balance")+': <b>$'+bal.toFixed(2)+'</b></span><button class="ic" onclick="load()">'+icon("M20 11a8 8 0 10-2 6M20 4v7h-7")+'</button><button class="ic" onclick="toggleBox(\'nb\')">'+icon("M6 16V10a6 6 0 0112 0v6l2 2H4zM10 21h4")+(notes().length?'<sup>'+notes().length+'</sup>':"")+'</button><button class="ic" onclick="help()">Help</button><span>'+esc(who)+'</span><button class="avatar" onclick="openProfile()">'+av+'</button><div id="nb" class="drop" hidden>'+(notes().join("<hr>")||"No notifications")+'</div>';
h.insertAdjacentHTML("afterend",'<h2 class="title">'+tab+'</h2>');
var nav=document.querySelector("nav");nav.querySelector("h2").innerHTML=(LOGO?'<img src="'+LOGO+'" alt="">':"")+' <i>MNS Dialer</i>';
nav.querySelectorAll("button").forEach(function(b){if(b.textContent.trim()==="Refresh")b.remove()});
nav.insertAdjacentHTML("beforeend",'<div class="me"><div class="avatar">'+av+'</div><b>'+esc(who)+'</b><br><small>'+esc(D.role)+'</small></div>');
m.querySelectorAll(".card").forEach(function(c){if(!c.querySelector("table,svg.ch")&&c.querySelectorAll("input,select").length>1)c.classList.add("form")});
m.querySelectorAll("input").forEach(function(i){i.autocomplete=i.type==="password"?"new-password":"off"})};
var REP=null,RKEY="",VIEW=0;
var load3=load;load=async function(){RKEY="";REP=null;await load3()};
function utc(d,t){return new Date(d+"T"+t).toISOString().slice(0,19).replace("T"," ")}
async function getRep(){var s=span(),k=s.join();if(k===RKEY)return;RKEY=k;var r=await api("report?from="+encodeURIComponent(utc(s[0],"00:00:00"))+"&to="+encodeURIComponent(utc(s[1],"23:59:59")));if(r){REP=r;draw()}}
function acc(i){return "MNS-"+String(i).padStart(5,"0")}
function aff(r){return r.affiliate||"AFF-"+(1000+r.id)}
function stState(v){return v==="active"?"Active":v==="pending"?"Pending":"Inactive"}
function sum(k){return REP.rows.reduce(function(a,r){return a+Number(r[k]||0)},0)}
function go3(id){VIEW=id;tab="Admins";draw()}
function editAff(id){var v=prompt("Affiliate ID");if(v)api("affiliate",{id:id,value:v}).then(function(r){if(r)load()})}
function delAdmin(id){if(confirm("Delete permanently? Use Deactivate to keep the account. Payment records are kept."))co(id,{action:"delete"})}
function actions(r){var i=Number(r.id),u=Number(r.uid);return (r.status==="active"?btn("Deactivate","co("+i+",{status:'suspended'})","gray"):btn("Activate","co("+i+",{status:'active'})"))+(u?btn("Log in","as("+u+")")+btn("Edit info","openProfile("+u+")","gray")+btn("Email","editMail("+u+")","gray"):"")+btn("Password","pw('company',"+i+")","gray")+btn("Company name","rename("+i+")","gray")+btn("Account ID","editAff("+i+")","gray")+btn("Add / deduct","ask("+i+",'amount','Amount in USD (use - to deduct)')")+btn("Set rate","ask("+i+",'rate','Rate per minute in USD')","gray")+btn("Delete","delAdmin("+i+")","red")}
function detail(r){var bal=0,rows=REP.tx.filter(function(t){return t.company_id===r.id}).map(function(t){bal+=t.amount_micros;return {created_at:t.created_at,c:[esc(local(t.created_at)),esc(t.id),esc(t.type),money(t.amount_micros),money(bal)]}}),s=span();
var info=[["Account ID",acc(r.id)],["Company",r.name],["Name",(r.first||"")+" "+(r.last||"")],["Email",r.email],["Phone",r.phone],["Country",r.country],["Address",r.address],["Skype",r.skype],["Telegram",r.telegram],["WhatsApp",r.whatsapp],["Status",stState(r.status)],["Joined",local(r.created_at)],["Rate / min","$"+r.rate_micros_per_min/1e6]];
var nums=[["Balance now",money(r.balance_micros)],["Money added",money(r.added)],["Deducted",money(-r.deducted)],["Spent on numbers",money(-r.numspend)],["Numbers owned",r.numbers],["Agents",r.agents],["Active agents",r.active_agents],["Leads",r.leads],["Appointments",r.appts||0],["Sold",r.sold||0]];
return btn("← All admins","go3(0)","gray")+card("<h3>"+esc(r.name)+"</h3>"+actions(r))+'<div class="grid">'+nums.map(function(x){return stat(x[1],x[0])}).join("")+'</div>'+table(["Detail","Value"],info.map(function(x){return [x[0],esc(x[1])]}))+"<h3>Ledger</h3>"+table(["Date","Ref","Type","Amount","Balance after"],within(rows,"created_at",s[0],s[1]).map(function(x){return x.c}))}
function adminsView(){if(!REP)return card("Loading...");var r=REP.rows.find(function(x){return x.id===VIEW});if(r)return detail(r);
var c=function(v){return REP.rows.filter(function(x){return stState(x.status)===v}).length};
return '<div class="grid">'+stat(REP.rows.length,"Total admins")+stat(c("Active"),"Active")+stat(c("Inactive"),"Inactive")+stat(c("Pending"),"Pending")+'</div>'+card("<h3>Create admin account</h3>"+fields("n")+inp("nc","Company name")+inp("ne","Email")+inp("np","Password (8+)","password")+btn("Create","create()"))+'<input placeholder="Search name, ID, email, phone..." oninput="find(this.value)">'+table(["Account / Affiliate ID","Admin","Status","Balance","Agents",""],REP.rows.map(function(r){return [acc(r.id)+"<br><small>"+esc(aff(r))+"</small>","<b>"+esc(r.name)+"</b><br><small>"+esc(r.email)+" "+esc(r.phone)+"</small>",stState(r.status),money(r.balance_micros),r.agents,btn("Open","go3("+Number(r.id)+")")+(r.uid?btn("Log in","as("+Number(r.uid)+")","gray"):"")]}))}
var COLS=["Account ID","Affiliate ID","Company","Email","Status","Balance now","Added","Deducted","Numbers spend","Numbers","Agents","Leads","Appointments","Sold"];
function line(r){var m=function(v){return (Number(v||0)/1e6).toFixed(2)};return [acc(r.id),aff(r),r.name,r.email,stState(r.status),m(r.balance_micros),m(r.added),m(-r.deducted),m(-r.numspend),r.numbers,r.agents,r.leads,r.appts||0,r.sold||0]}
function reportRows(){var all=REP.rows.map(line),t=["TOTAL","","","",""];for(var i=5;i<COLS.length;i++){var v=all.reduce(function(a,r){return a+Number(r[i])},0);t.push(i<9?v.toFixed(2):v)}all.push(t);REP.gone.forEach(function(g){var m=function(v){return (v/1e6).toFixed(2)};all.push(["Deleted #"+g.company_id,"","","","Deleted","",m(g.added),m(-g.deducted),m(-g.numspend),"","","","",""])});return all}
function reportsView(){return dates()+(REP?btn("Download CSV","repCsv()")+table(COLS.map(function(c,i){return i>4&&i<9?c+" ($)":c}),reportRows().map(function(r){return r.map(esc)}))+"<small>Balance, numbers, agents and leads show today's values. Money columns follow the selected dates.</small>":card("Loading..."))}
function repCsv(){var t=[COLS].concat(reportRows()).map(function(r){return r.map(function(v){return '"'+String(v==null?"":v).replace(/^[=+@]/,"'$&").replace(/"/g,'""')+'"'}).join(",")}).join("\n"),a=document.createElement("a");a.href=URL.createObjectURL(new Blob([t]));a.download="admin-report.csv";a.click()}
var dash3=dash;
dash=function(S){if(!S)return dash3(S);if(!REP)return card(dates()+"Loading...");var s=span(),keys=[],d=new Date(s[0]+"T12:00");if(s[0]<"2025-01-01")d=new Date(ago(89)+"T12:00");while(day(d)<=s[1]&&keys.length<400){keys.push(day(d));d.setDate(d.getDate()+1)}
var ser=function(n,c,sign){return {n:n,c:c,d:keys.map(function(k){return within(REP.tx,"created_at",k,k).reduce(function(a,t){return t.amount_micros*sign>0?a+Math.abs(t.amount_micros)/1e6:a},0)})}};
var cnt=function(v){return REP.rows.filter(function(x){return stState(x.status)===v}).length};
var k=[[REP.rows.length,"Total admins"],[cnt("Active"),"Active"],[cnt("Pending"),"Pending"],[money(sum("balance_micros")),"Client balances"],[money(sum("added")),"Money added"],[money(-sum("numspend")),"Number sales"]];
return card(dates()+'<div class="strip">'+k.map(function(x){return '<div><b>'+x[0]+'</b><br>'+x[1]+'</div>'}).join("")+'</div>'+chart3(ser("Added ($)","#22c55e",1),ser("Deducted ($)","#ef4444",-1),keys))+card("<b>Waiting for approval</b>"+(REP.rows.filter(function(x){return x.status==="pending"}).map(function(x){return "<p>"+esc(x.name)+" "+btn("Activate","co("+Number(x.id)+",{status:'active'})")+"</p>"}).join("")||"<p>Nothing pending</p>"))};
function chart3(a,b,keys){var m=MODE;MODE="f";var h=chart([a,b],keys);MODE=m;return h}
var draw3=draw;
draw=function(){draw3();if(D.role!=="super")return;var m=document.querySelector("main");if(m&&tab==="Admins")m.insertAdjacentHTML("beforeend",(VIEW?dates():"")+adminsView());if(["Dashboard","Admins","Reports"].indexOf(tab)>=0)getRep()};
SVG.Admins=SVG.Users;
var DIAL={},T4=null;
"AF93 AL355 DZ213 AD376 AO244 AG1 AR54 AM374 AU61 AT43 AZ994 BS1 BH973 BD880 BB1 BY375 BE32 BZ501 BJ229 BT975 BO591 BA387 BW267 BR55 BN673 BG359 BF226 BI257 CV238 KH855 CM237 CA1 CF236 TD235 CL56 CN86 CO57 KM269 CG242 CD243 CR506 CI225 HR385 CU53 CY357 CZ420 DK45 DJ253 DM1 DO1 EC593 EG20 SV503 GQ240 ER291 EE372 SZ268 ET251 FJ679 FI358 FR33 GA241 GM220 GE995 DE49 GH233 GR30 GD1 GT502 GN224 GW245 GY592 HT509 HN504 HK852 HU36 IS354 IN91 ID62 IR98 IQ964 IE353 IL972 IT39 JM1 JP81 JO962 KZ7 KE254 KI686 KW965 KG996 LA856 LV371 LB961 LS266 LR231 LY218 LI423 LT370 LU352 MO853 MG261 MW265 MY60 MV960 ML223 MT356 MH692 MR222 MU230 MX52 FM691 MD373 MC377 MN976 ME382 MA212 MZ258 MM95 NA264 NR674 NP977 NL31 NZ64 NI505 NE227 NG234 KP850 MK389 NO47 OM968 PK92 PW680 PS970 PA507 PG675 PY595 PE51 PH63 PL48 PT351 PR1 QA974 RO40 RU7 RW250 KN1 LC1 VC1 WS685 SM378 ST239 SA966 SN221 RS381 SC248 SL232 SG65 SK421 SI386 SB677 SO252 ZA27 KR82 SS211 ES34 LK94 SD249 SR597 SE46 CH41 SY963 TW886 TJ992 TZ255 TH66 TL670 TG228 TO676 TT1 TN216 TR90 TM993 TV688 UG256 UA380 AE971 GB44 US1 UY598 UZ998 VU678 VA39 VE58 VN84 YE967 ZM260 ZW263".split(" ").forEach(function(x){DIAL[x.slice(0,2)]=x.slice(2)});
var RN=new Intl.DisplayNames(["en"],{type:"region"});
function flag(c){return '<img class="flag" loading="lazy" src="https://flagcdn.com/w20/'+c.toLowerCase()+'.png" alt=""> '}
function countries(id,v){var list=Object.keys(DIAL).sort(function(a,b){return RN.of(a).localeCompare(RN.of(b))}),sel=list.find(function(c){return RN.of(c)===v});
return '<div class="cp"><input type="hidden" id="'+id+'" value="'+esc(v)+'"><button type="button" class="cpb" onclick="var l=this.nextSibling;l.hidden=!l.hidden">'+(sel?flag(sel)+esc(v):"Select country")+' ▾</button><div class="cpl" hidden><input placeholder="Search country" oninput="cfind(this)">'+list.map(function(c){return '<a href="#" data-c="'+c+'" onclick="cpick(this,\''+id+'\');return false">'+flag(c)+esc(RN.of(c))+' <small>+'+DIAL[c]+'</small></a>'}).join("")+'</div></div>'}
function cfind(i){var q=i.value.toLowerCase();i.parentNode.querySelectorAll("a").forEach(function(a){a.hidden=a.textContent.toLowerCase().indexOf(q)<0})}
function cpick(a,id){var c=a.dataset.c,h=document.getElementById(id);h.value=RN.of(c);h.nextSibling.innerHTML=flag(c)+esc(RN.of(c))+" ▾";a.parentNode.hidden=true;var p=document.getElementById(id.replace("country","phone"));if(p)p.value="+"+DIAL[c]+" "+p.value.replace(/^\+\d+\s*/,"")}
function fields(p,d){d=d||{};var t=["whatsapp","skype","telegram"].find(function(k){return d[k]})||"whatsapp";var f=function(k,l){return '<input id="'+p+k+'" placeholder="'+l+'" value="'+esc(d[k])+'">'};
return f("first","First name")+f("last","Last name")+countries(p+"country",d.country)+f("phone","Phone")+f("address","Address")+'<div class="ct"><select id="'+p+'ctype">'+[["whatsapp","WhatsApp"],["skype","Skype"],["telegram","Telegram"]].map(function(o){return '<option value="'+o[0]+'"'+(o[0]===t?" selected":"")+'>'+o[1]+'</option>'}).join("")+'</select><input id="'+p+'cval" placeholder="Contact ID / number" value="'+esc(d[t])+'"></div>'}
function read(p,o){["first","last","phone","country","address"].forEach(function(k){o[k]=val(p+k)});o[val(p+"ctype")]=val(p+"cval");return o}
function modal(title,body){closeM();var d=document.createElement("div");d.id="md";d.className="shell";d.innerHTML='<div class="card form"><h3>'+title+'<button class="x" onclick="closeM()">✕</button></h3>'+body+'</div>';document.body.appendChild(d);d.querySelectorAll("input").forEach(function(i){i.autocomplete=i.type==="password"?"new-password":"off"})}
function closeM(){var d=document.getElementById("md");if(d)d.remove()}
var send4=send;create=async function(){if(await api("company",read("n",{action:"create",company:val("nc"),email:val("ne"),password:val("np")}))){closeM();load()}};
function newAdmin(){modal("Create admin account",fields("n")+inp("nc","Company name")+inp("ne","Email")+inp("np","Password (8+)","password")+btn("Create account","create()"))}
function acc(i){var r=REP&&REP.rows.find(function(x){return x.id===i});return "#"+((r&&r.affiliate)||2000+i)}
function editAff(id){var v=prompt("New account ID number");if(v)api("affiliate",{id:id,value:v}).then(function(r){if(r)load()})}
function adminsView(){if(!REP)return card("Loading...");var r=REP.rows.find(function(x){return x.id===VIEW});if(r)return detail(r);
return '<div class="bar">'+btn("+ Create account","newAdmin()")+'<input class="find" placeholder="Search..." oninput="find(this.value)"></div>'+table(["Account ID","Admin","Manager","Status","Balance","Agents",""],REP.rows.map(function(r){var i=Number(r.id),m=T4?T4.assign[i]:0;return [acc(i),"<b>"+esc(r.name)+"</b><br><small>"+esc(r.email)+" "+esc(r.phone)+"</small>",T4?'<select onchange="team({action:\'assign\',company:'+i+',manager:this.value})"><option value="0">None</option>'+T4.managers.map(function(x){return '<option value="'+Number(x.id)+'"'+(x.id===m?" selected":"")+'>'+esc(x.name)+'</option>'}).join("")+'</select>':"",stState(r.status),money(r.balance_micros),r.agents,btn("Open","go3("+i+")")+(r.uid?btn("Log in","as("+Number(r.uid)+")","gray"):"")]}))}
COLS=["Account ID","Company","Email","Status","Balance now","Added","Deducted","Agents","Leads","Appointments","Sold"];
function line(r){var m=function(v){return (Number(v||0)/1e6).toFixed(2)};return [acc(r.id),r.name,r.email,stState(r.status),m(r.balance_micros),m(r.added),m(-r.deducted),r.agents,r.leads,r.appts||0,r.sold||0]}
function reportRows(){var all=REP.rows.map(line),t=["TOTAL","","",""];for(var i=4;i<COLS.length;i++){var v=all.reduce(function(a,r){return a+Number(r[i])},0);t.push(i<7?v.toFixed(2):v)}all.push(t);REP.gone.forEach(function(g){all.push(["Deleted #"+g.company_id,"","","Deleted","",(g.added/1e6).toFixed(2),(-g.deducted/1e6).toFixed(2),"","","",""])});return all}
function reportsView(){return dates()+(REP?btn("Download CSV","repCsv()")+table(COLS,reportRows().map(function(r){return r.map(esc)}))+"<small>Money is in USD. Added and Deducted follow the dates; other columns show today's values.</small>":card("Loading..."))}
async function getT(){var r=await api("team");if(r){T4=r;draw()}}
async function team(b){if(await api("team",b)){closeM();T4=null;load()}}
function small(f,cb){var i=new Image();i.onload=function(){var c=document.createElement("canvas");c.width=c.height=128;var m=Math.min(i.width,i.height);c.getContext("2d").drawImage(i,(i.width-m)/2,(i.height-m)/2,m,m,0,0,128,128);cb(c.toDataURL("image/jpeg",.8))};i.src=URL.createObjectURL(f)}
var MPIC="";
function newPerson(a){MPIC="";modal(a==="addSuper"?"Create super admin":"Add manager",inp("tn","Name")+inp("te","Email")+(a==="addSuper"?inp("tp","Password (8+)","password"):'<input type="file" accept="image/*" onchange="small(this.files[0],function(u){MPIC=u})">')+btn("Create","team({action:'"+a+"',name:val('tn'),email:val('te'),password:document.getElementById('tp')?val('tp'):'',photo:MPIC})"))}
function myCode(){var v=prompt("Your new ID number");if(v)team({action:"mycode",value:v})}
function newsText(){return {action:"news",subject:val("ws"),message:val("wm")}}
async function sendNews(){if(!confirm("Send this email to all active admins?"))return;var r=await api("team",newsText());if(!r)return;if(r.sent!=null)alert("Sent to "+r.sent+" admins");else location.href="mailto:?bcc="+r.emails.join(",")+"&subject="+encodeURIComponent(val("ws"))+"&body="+encodeURIComponent(val("wm"))}
function page(){if(!T4)return card("Loading...");
if(tab==="Managers")return '<div class="bar">'+btn("+ Add manager","newPerson('addManager')")+'</div>'+table(["Name","Email","Admins",""],T4.managers.map(function(x){return [esc(x.name),esc(x.email),Object.values(T4.assign).filter(function(v){return v===x.id}).length,btn("Delete","team({action:'delManager',id:"+Number(x.id)+"})","red")]}));
if(tab==="Super Admins")return '<div class="bar">'+btn("+ Create super admin","newPerson('addSuper')")+'</div>'+table(["ID","Name","Email",""],T4.supers.map(function(x){return ["#"+esc(x.code||1500+x.id),esc(x.name),esc(x.email),btn("Delete","team({action:'delSuper',id:"+Number(x.id)+"})","red")]}));
if(tab==="Newsletter")return card("<h3>Newsletter to admins</h3>"+inp("ws","Subject")+'<textarea id="wm" rows="8" placeholder="Write your message"></textarea>'+btn("Send","sendNews()"));
return ""}
var LINKS=["facebook","skype","instagram","telegram","whatsapp"];
var tabsPrev="",draw4=draw;
draw=function(){if(tab!==tabsPrev){tabsPrev=tab;RANGE="30"}draw4();var m=document.querySelector("main"),nav=document.querySelector("nav");if(!m)return;var S=D.role==="super";
if(S&&["Admins","Managers","Super Admins"].indexOf(tab)>=0&&!T4)getT();
if(S&&["Managers","Super Admins","Newsletter"].indexOf(tab)>=0){if(tab==="Newsletter"&&!T4)getT();m.insertAdjacentHTML("beforeend",page())}
if(S&&tab==="Settings")m.insertAdjacentHTML("beforeend",card("<h3>Touch Us links</h3>"+LINKS.map(function(k){return '<input id="so_'+k+'" placeholder="'+k+' link (https://...)" value="'+esc((D.social||{})[k])+'">'}).join("")+btn("Save links","saveLinks()")));
var pro=tab==="Profile"&&m.querySelector("#pimg");if(pro)pro.closest(".card").classList.add("form","pro");
var h=m.querySelector("header"),av=h.querySelector(".avatar"),label=av.previousElementSibling;
label.innerHTML="<b>"+esc(S?(D.name||"Super Admin"):D.company)+"</b> (#"+esc(D.code)+")";av.setAttribute("onclick","toggleBox('um')");
var item=function(t,f){return '<a href="#" onclick="'+f+';return false">'+t+'</a>'};
h.insertAdjacentHTML("beforeend",'<div id="um" class="drop menu" hidden>'+item("Profile","go('Profile')")+item("Billing","go('Transactions')")+(S?item("Settings","go('Settings')"):"")+(sessionStorage.getItem("st")?item("Back to Super Admin","back()"):"")+item("Log out","out()")+'</div>');
nav.querySelectorAll("button:not([title]),.me").forEach(function(x){x.remove()});
var g=D.manager,s=D.social||{};
nav.insertAdjacentHTML("beforeend",(g?'<div class="me">'+(g.photo?'<img src="'+esc(g.photo)+'" alt="">':"")+'<b>'+esc(g.name)+'</b><small>Your Manager</small><a href="mailto:'+esc(g.email)+'">✉ '+esc(g.email)+'</a></div>':"")+'<div class="me"><b>Touch Us!</b><div class="soc">'+LINKS.filter(function(k){return s[k]}).map(function(k){return '<a target="_blank" rel="noopener" title="'+k+'" href="'+esc(s[k])+'">'+({facebook:"f",skype:"S",instagram:"◎",telegram:"✈",whatsapp:"✆"})[k]+'</a>'}).join("")+'</div></div>')};
function saveLinks(){var b={action:"social"};LINKS.forEach(function(k){b[k]=val("so_"+k)});team(b)}
SVG.Managers=SVG.Users;SVG["Super Admins"]=SVG.Profile;SVG.Newsletter="M3 6h18v12H3zM3 7l9 7 9-7";
var RSUB="Admins",SHOW=5;
function myCC(){return (D&&D.cc)||CFG.cc||"BD"}
function picker(id,cc,dial){var list=Object.keys(DIAL).sort(function(a,b){return RN.of(a).localeCompare(RN.of(b))}),show=function(c){return flag(c)+(dial?"+"+DIAL[c]:esc(RN.of(c)))+" ▾"};
return '<div class="cp"><input type="hidden" id="'+id+'" value="'+esc(dial?"+"+DIAL[cc]:RN.of(cc))+'"><button type="button" class="cpb" onclick="var l=this.nextSibling;l.hidden=!l.hidden">'+show(cc)+'</button><div class="cpl" hidden><input placeholder="Search" oninput="cfind(this)">'+list.map(function(c){return '<a href="#" data-c="'+c+'" onclick="cpick(this,\''+id+'\');return false">'+flag(c)+esc(RN.of(c))+(dial?" <small>+"+DIAL[c]+"</small>":"")+'</a>'}).join("")+'</div></div>'}
function setPick(id,c){var h=document.getElementById(id);if(!h)return;var dial=id.slice(-4)==="dial";h.value=dial?"+"+DIAL[c]:RN.of(c);h.nextSibling.innerHTML=flag(c)+(dial?h.value:esc(h.value))+" ▾"}
cpick=function(a,id){setPick(id,a.dataset.c);a.parentNode.hidden=true;if(id.slice(-7)==="country")setPick(id.slice(0,-7)+"dial",a.dataset.c)};
var REQ={first:"First name",last:"Last name",country:"Country",phone:"Phone number",address:"Address",postal:"Postal code",district:"District",state:"State"};
fields=function(p,d){d=d||{};var cc=Object.keys(DIAL).find(function(c){return RN.of(c)===d.country})||myCC();if(!DIAL[cc])cc="BD";
var ph=String(d.phone||""),m=ph.match(/^(\+\d+)\s*(.*)$/),pc=m?Object.keys(DIAL).find(function(c){return "+"+DIAL[c]===m[1]})||cc:cc,t=["whatsapp","skype","telegram"].find(function(k){return d[k]})||"whatsapp";
var f=function(k,l){return '<input id="'+p+k+'" placeholder="'+l+' *" value="'+esc(d[k])+'">'};
return f("first","First name")+f("last","Last name")+picker(p+"country",cc)+'<div class="ct">'+picker(p+"dial",pc,true)+'<input id="'+p+'num" type="tel" placeholder="Phone number *" value="'+esc(m?m[2]:ph)+'"></div>'+f("address","Address")+f("postal","Postal code")+f("district","District")+f("state","State")+'<div class="ct"><select id="'+p+'ctype"><option value="whatsapp">WhatsApp</option><option value="skype"'+(t==="skype"?" selected":"")+'>Skype</option><option value="telegram"'+(t==="telegram"?" selected":"")+'>Telegram</option></select><input id="'+p+'cval" placeholder="Contact ID / number" value="'+esc(d[t])+'"></div>'};
read=function(p,o){["first","last","country","address","postal","district","state"].forEach(function(k){o[k]=val(p+k).trim()});var n=val(p+"num").trim();o.phone=n?val(p+"dial")+" "+n:"";o[val(p+"ctype")]=val(p+"cval");return o};
function ok(o,a,b){var miss=Object.keys(REQ).filter(function(k){return !o[k]}).map(function(k){return REQ[k]});if(miss.length){alert("Please fill: "+miss.join(", "));return false}if(a&&val(a)!==val(b)){alert("Passwords do not match");return false}return true}
function two(p){return inp(p,"Password (8+) *","password")+inp(p+"2","Confirm password *","password")}
signup=async function(){var o=read("s",{company:val("sc"),email:val("se"),password:val("sp"),terms:document.getElementById("tm").checked,marketing:document.getElementById("mk").checked,captcha:CFG.cap});if(ok(o,"sp","sp2")&&await api("signup",o)){alert("Account created. Waiting for approval.");auth()}};
create=async function(){var o=read("n",{action:"create",company:val("nc"),email:val("ne"),password:val("np")});if(ok(o,"np","np2")&&await api("company",o)){closeM();load()}};
newAdmin=function(){modal("Create admin account",fields("n")+inp("nc","Company name *")+inp("ne","Email *")+two("np")+btn("Create account","create()"))};
newPerson=function(a){var sup=a==="addSuper";modal(sup?"Create super admin":"Create manager",fields("t")+inp("te","Email *")+(sup?two("tp"):'<input type="file" accept="image/*" onchange="small(this.files[0],function(u){MPIC=u})">')+btn("Create account","addPerson('"+a+"')"));MPIC=""};
function addPerson(a){var o=read("t",{action:a,email:val("te"),photo:MPIC});o.name=(o.first+" "+o.last).trim();if(a==="addSuper")o.password=val("tp");if(ok(o,a==="addSuper"?"tp":null,"tp2"))team(o)}
function idCell(k,id,code){return '<span class="idc" data-k="'+k+'" data-i="'+Number(id)+'" data-v="'+esc(code)+'">#'+esc(code)+' <a href="#" title="Edit ID" onclick="editId(this.parentNode);return false">✎</a></span>'}
function editId(s){s.innerHTML='<input class="ide" value="'+s.dataset.v+'">'+btn("Save","saveId(this.parentNode)")+btn("Cancel","draw()","gray")}
function saveId(s){team({action:"setcode",kind:s.dataset.k,id:Number(s.dataset.i),value:s.querySelector("input").value})}
function find_(){return '<input class="find" placeholder="Search..." oninput="find(this.value)">'}
var adm0=adminsView;adminsView=function(){var h=adm0();if(REP&&!VIEW)REP.rows.forEach(function(r){h=h.replace("<td>"+acc(r.id)+"</td>","<td>"+idCell("admin",r.id,acc(r.id).slice(1))+"</td>")});return h};
page=function(){if(!T4)return card("Loading...");
var bar=function(t,a){return '<div class="bar">'+btn(t,"newPerson('"+a+"')")+find_()+'</div>'};
if(tab==="Managers")return bar("+ Create manager","addManager")+table(["ID","Name","Email","Admins",""],T4.managers.map(function(x){return [idCell("manager",x.id,x.code),esc(x.name),esc(x.email),Object.values(T4.assign).filter(function(v){return v===x.id}).length,btn("Delete","team({action:'delManager',id:"+Number(x.id)+"})","red")]}));
if(tab==="Super Admins")return bar("+ Create super admin","addSuper")+table(["ID","Name","Email",""],[[idCell("super",0,T4.mainCode),"Main Super Admin","admin",""]].concat(T4.supers.map(function(x){return [idCell("super",x.id,x.code||1500+x.id),esc(x.name),esc(x.email),btn("Delete","team({action:'delSuper',id:"+Number(x.id)+"})","red")]})));
if(tab==="Newsletter")return card("<h3>Newsletter to admins</h3>"+inp("ws","Subject")+'<textarea id="wm" rows="8" placeholder="Write your message"></textarea>'+btn("Send","sendNews()"));return ""};
var adminRep=reportsView;
reportsView=function(){if(RSUB==="Admins")return adminRep();if(!REP||!T4){if(!T4)getT();return card("Loading...")}var s=span();
if(RSUB==="Payments"){var nm=function(i){var r=REP.rows.find(function(x){return x.id===i});return r?r.name:"Deleted #"+i};return dates()+find_()+table(["Date","Ref","Admin","Type","Amount"],within(REP.tx,"created_at",s[0],s[1]).reverse().map(function(t){return [esc(local(t.created_at)),esc(t.id),esc(nm(t.company_id)),esc(t.type),money(t.amount_micros)]}))}
if(RSUB==="Managers")return dates()+find_()+table(["ID","Manager","Admins","Active","Client balances","Money added","Agents"],T4.managers.map(function(m){var a=REP.rows.filter(function(r){return T4.assign[r.id]===m.id}),t=function(k){return a.reduce(function(x,r){return x+Number(r[k]||0)},0)};return [esc(m.code),esc(m.name),a.length,a.filter(function(r){return r.status==="active"}).length,money(t("balance_micros")),money(t("added")),t("agents")]}));
return find_()+table(["ID","Name","Email"],[[esc(T4.mainCode),"Main Super Admin","admin"]].concat(T4.supers.map(function(x){return [esc(x.code||1500+x.id),esc(x.name),esc(x.email)]})))};
var dash5=dash;
dash=function(S){var h=dash5(S);if(!S||!REP)return h;var n=SHOW||1e9;
h+='<div class="bar"><b>Overview</b><label>Show <select onchange="SHOW=Number(this.value);draw()">'+[5,10,20,50,0].map(function(v){return '<option value="'+v+'"'+(v===SHOW?" selected":"")+'>'+(v||"All")+'</option>'}).join("")+'</select></label></div>';
h+='<div class="two">'+table(["Admin","Status","Balance","Agents"],REP.rows.slice(0,n).map(function(r){return [esc(r.name),stState(r.status),money(r.balance_micros),r.agents]}))+table(["Manager","Email","Admins"],(T4?T4.managers:[]).slice(0,n).map(function(m){return [esc(m.name),esc(m.email),Object.values(T4.assign).filter(function(v){return v===m.id}).length]}))+'</div>';
return h+"<b>Recent activity</b>"+table(["Date","Event"],D.logs.slice(0,n).map(function(l){return [esc(local(l.created_at)),esc(l.text)]}))};
baseChart=function(series,keys){var max=1;series.forEach(function(s){s.d.forEach(function(v){max=Math.max(max,v)})});var X=function(i){return keys.length<2?625:50+i*1140/(keys.length-1)},Y=function(v){return 270-v*250/max};
var g=[0,.25,.5,.75,1].map(function(f){var y=Y(max*f);return '<line x1="50" x2="1190" y1="'+y+'" y2="'+y+'" stroke="#eef0f4"/><text x="6" y="'+(y+4)+'">'+Math.round(max*f*10)/10+'</text>'}).join("");
var l=series.map(function(s){var p=s.d.map(function(v,i){return X(i)+","+Y(v)}).join(" ");return '<polygon fill="'+s.c+'" opacity=".07" points="'+X(0)+',270 '+p+' '+X(keys.length-1)+',270"/><polyline fill="none" stroke="'+s.c+'" stroke-width="2.5" stroke-linejoin="round" points="'+p+'"/>'+s.d.map(function(v,i){return '<circle cx="'+X(i)+'" cy="'+Y(v)+'" r="3" fill="'+s.c+'"><title>'+keys[i]+" · "+s.n+": "+v+'</title></circle>'}).join("")}).join("");
var step=Math.ceil(keys.length/31),x=keys.map(function(k,i){return i%step?"":'<text text-anchor="end" transform="translate('+X(i)+',286) rotate(-45)">'+k.slice(-5)+'</text>'}).join("");
return '<svg class="ch" viewBox="0 0 1200 320" width="100%">'+g+l+x+'</svg><small>'+series.map(function(s){return '<span style="color:'+s.c+'">●</span> '+s.n}).join(" &nbsp; ")+'</small>'};
var draw5=draw;
draw=function(){draw5();var nav=document.querySelector("nav");if(!nav||D.role!=="super")return;if((tab==="Dashboard"||tab==="Reports")&&!T4)getT();
nav.querySelectorAll('button[title="Settings"],button[title="Profile"]').forEach(function(x){x.remove()});
var r=nav.querySelector('button[title="Reports"]');if(r&&tab==="Reports")r.insertAdjacentHTML("afterend",["Admins","Managers","Super Admins","Payments"].map(function(x){return '<button class="sub'+(x===RSUB?" on":"")+'" onclick="RSUB=\''+x+'\';draw()">'+x+' report</button>'}).join(""))};
var MAIL=null,NL={subject:"",title:"",logo:"",banner:"",body:"",foot:"",footimg:"",types:{Admin:1},status:"all",off:{}};
async function getMail(){var r=await api("mail");if(r){MAIL=r;draw()}}
function who(){return MAIL.people.filter(function(p){return NL.types[p.type]&&(NL.status==="all"||p.status===NL.status)})}
function chosen(){var seen={};return who().filter(function(p){var ok=!NL.off[p.email]&&!seen[p.email];seen[p.email]=1;return ok}).map(function(p){return p.email})}
function fmt(c,v){document.getElementById("ed").focus();document.execCommand(c,false,v||null);NL.body=document.getElementById("ed").innerHTML}
function tb(t,c,tip){return '<button type="button" title="'+tip+'" onmousedown="event.preventDefault()" onclick="fmt(\''+c+'\')">'+t+'</button>'}
function upload(f,cb){var i=new Image();i.onload=async function(){var w=Math.min(600,i.width),c=document.createElement("canvas");c.width=w;c.height=i.height*w/i.width;var x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);x.drawImage(i,0,0,c.width,c.height);var r=await api("mail",{action:"image",data:c.toDataURL("image/jpeg",.82)});if(r)cb(r.url)};i.src=URL.createObjectURL(f)}
function setImg(k,f){upload(f,function(u){NL[k]=u;draw()})}
function bodyImg(f){upload(f,function(u){fmt("insertImage",u)})}
function addLink(){var u=prompt("Link address","https://");if(u)fmt("createLink",u)}
function pickImg(k,t){return '<label class="up">'+t+(NL[k]?' ✓ <a href="#" onclick="NL.'+k+'=\'\';draw();return false">remove</a>':"")+'<input type="file" accept="image/*" onchange="setImg(\''+k+'\',this.files[0])"></label>'}
function html(){var img=function(u,w){return u?'<img src="'+u+'" width="'+w+'" style="max-width:100%;display:block;margin:0 auto">':""};
return '<div style="background:#f3f4f6;padding:20px"><div style="max-width:600px;margin:auto;background:#fff;font-family:Arial,sans-serif;color:#222">'+(NL.logo||NL.title?'<div style="padding:18px;text-align:center">'+img(NL.logo,120)+'<h2 style="margin:8px 0 0">'+esc(NL.title)+'</h2></div>':"")+img(NL.banner,600)+'<div style="padding:24px;font-size:15px;line-height:1.6">'+NL.body+'</div><div style="padding:18px;text-align:center;font-size:12px;color:#777;border-top:1px solid #eee">'+img(NL.footimg,160)+'<p>'+esc(NL.foot).replace(/\n/g,"<br>")+'</p></div></div></div>'}
function preview(){modal("Preview",'<iframe sandbox style="width:100%;height:60vh;border:0;grid-column:1/-1"></iframe>');document.querySelector("#md iframe").srcdoc=html()}
function smtpForm(){var s=MAIL.smtp;return card("<h3>Mail account (SMTP)</h3><select onchange=\"preset(this.value)\"><option value=''>Choose provider (or type your own)</option><option value='smtp.gmail.com|465'>Gmail</option><option value='smtp.mail.me.com|587'>Apple iCloud</option><option value='smtp.office365.com|587'>Microsoft 365 (work or school)</option></select>"+[["mh","SMTP host",s.host],["mp","Port (465 or 587)",s.port],["mu","Username (your email)",s.user],["mf","From email (optional)",s.from],["mn","From name",s.fromName]].map(function(x){return '<input id="'+x[0]+'" placeholder="'+x[1]+'" value="'+esc(x[2])+'">'}).join("")+inp("mw",s.hasPass?"Password saved (leave empty to keep)":"App password / SMTP password","password")+btn("Save mail settings","saveSmtp()")+btn("Send test to myself","mailTest()","gray"))}
function preset(v){if(!v)return;var a=v.split("|");document.getElementById("mh").value=a[0];document.getElementById("mp").value=a[1]}
async function saveSmtp(){if(await api("mail",{action:"smtp",host:val("mh"),port:val("mp"),user:val("mu"),from:val("mf"),fromName:val("mn"),pass:val("mw")})){alert("Saved");getMail()}}
async function mailTest(){var r=await api("mail",{action:"test",subject:NL.subject||"Test email",html:html()});if(r)alert(r.error?"Failed: "+r.error:"Test sent. Check your inbox.")}
async function mailSend(){var to=chosen();if(!NL.subject||!NL.body)return alert("Write a subject and a message");if(!to.length)return alert("Choose at least one person");if(!confirm("Send to "+to.length+" people?"))return;var ok=0,bad=0;for(var i=0;i<to.length;i+=20){var r=await api("mail",{action:"send",to:to.slice(i,i+20),subject:NL.subject,html:html()});if(!r)break;ok+=r.sent.length;bad+=r.failed.length;if(r.error){alert("Stopped: "+r.error);break}}alert("Sent: "+ok+(bad?", rejected: "+bad:""))}
function newsView(){if(!MAIL){getMail();return card("Loading...")}
var box=function(k,p){return '<input placeholder="'+p+'" value="'+esc(NL[k])+'" oninput="NL.'+k+'=this.value">'};
var bar='<div class="tool">'+tb("<b>B</b>","bold","Bold")+tb("<i>I</i>","italic","Italic")+tb("<u>U</u>","underline","Underline")+tb("• List","insertUnorderedList","Bullets")+tb("1. List","insertOrderedList","Numbers")+tb("⇤","justifyLeft","Left")+tb("↔","justifyCenter","Center")+tb("⇥","justifyRight","Right")+'<select onchange="fmt(\'fontSize\',this.value);this.value=\'\'"><option value="">Size</option><option value="2">Small</option><option value="3">Normal</option><option value="5">Large</option><option value="6">Heading</option></select><label>Text <input type="color" onchange="fmt(\'foreColor\',this.value)"></label><label>Highlight <input type="color" value="#ffff00" onchange="fmt(\'hiliteColor\',this.value)"></label><button type="button" onmousedown="event.preventDefault()" onclick="addLink()">🔗 Link</button><label>Photo <input type="file" accept="image/*" onchange="bodyImg(this.files[0])"></label></div>';
var aud=["Admin","Manager","Super Admin"].map(function(t){return '<label class="in"><input type="checkbox"'+(NL.types[t]?" checked":"")+' onchange="NL.types[\''+t+'\']=this.checked;draw()"> '+t+'s</label>'}).join("")+'<select onchange="NL.status=this.value;draw()">'+["all","active","inactive","pending"].map(function(x){return '<option value="'+x+'"'+(x===NL.status?" selected":"")+'>'+x.charAt(0).toUpperCase()+x.slice(1)+'</option>'}).join("")+'</select><div class="people">'+who().map(function(p){return '<label><input type="checkbox" data-e="'+esc(p.email)+'"'+(NL.off[p.email]?"":" checked")+' onchange="NL.off[this.dataset.e]=!this.checked"> '+esc(p.name)+' <small>'+esc(p.email)+' · '+p.type+' · '+p.status+'</small></label>'}).join("")+'</div>'+btn("Select all","pickAll(false)","gray")+btn("Clear","pickAll(true)","gray");
return (MAIL.main?smtpForm():"")+card("<h3>Header</h3>"+box("subject","Email subject")+box("title","Header title")+pickImg("logo","Header logo")+pickImg("banner","Banner photo"))+card("<h3>Message</h3>"+bar+'<div id="ed" contenteditable="true" oninput="NL.body=this.innerHTML">'+NL.body+'</div>')+card("<h3>Footer</h3><textarea rows='3' placeholder='Footer text: company, address, contact' oninput='NL.foot=this.value'>"+esc(NL.foot)+"</textarea>"+pickImg("footimg","Footer photo"))+card("<h3>Send to</h3>"+aud)+btn("Preview","preview()","gray")+btn("Send newsletter","mailSend()")}
function pickAll(off){who().forEach(function(p){NL.off[p.email]=off});draw()}
var page6=page;page=function(){return tab==="Newsletter"?newsView():page6()};
var H=location.hash.slice(1);if(H){history.replaceState(null,"","/app");var P=new URLSearchParams(H);if(P.get("t")){T=P.get("t");sessionStorage.setItem("t",T)}if(P.get("e"))alert(P.get("e"))}
T?load():auth();
</script></body></html>`;
