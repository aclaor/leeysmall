// LeeysPremium affiliate program. Affiliates apply at /affiliate (email + password), share /?aff=CODE,
// and earn a commission on paid orders from shoppers who came through their link (remembered 30 days).
// The owner, or an employee given the Affiliates tab, runs it in /admin → Affiliates.
import { hashPw, checkPw } from "./staff.js";
const DEF = { enabled: true, rate: 10, basis: "sale", min_payout: 25, auto_approve: false };
export const affCode = (c) => String(c || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || null;
let ready = false;
async function tables(env) {
  if (ready) return; ready = true;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS aff_settings (k TEXT PRIMARY KEY, v TEXT)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS affiliates (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, name TEXT, code TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'pending', rate REAL, payout TEXT, promo TEXT, note TEXT, created_at TEXT DEFAULT (datetime('now')))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS aff_comm (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, order_id TEXT UNIQUE, customer TEXT, amount REAL, base REAL, rate REAL,
      commission REAL, status TEXT DEFAULT 'pending', created_at TEXT DEFAULT (datetime('now')), paid_at TEXT)`),
  ]);
}
export async function affSettings(env) {
  await tables(env);
  const r = await env.DB.prepare("SELECT v FROM aff_settings WHERE k='settings'").first();
  try { return { ...DEF, ...(r ? JSON.parse(r.v) : {}) }; } catch { return { ...DEF }; }
}
// called when an order becomes paid
export async function affOnPaid(env, o) {
  const c = affCode(o.aff); if (!c) return;
  const st = await affSettings(env); if (!st.enabled) return;
  const a = await env.DB.prepare("SELECT * FROM affiliates WHERE code=? AND status='approved'").bind(c).first();
  if (!a || a.email === String(o.email || "").toLowerCase()) return; // no self-referrals
  const base = st.basis === "profit" ? Math.max(0, (o.total || 0) - (o.cost_total || 0) - (o.shipping || 0)) : (o.total || 0) - (o.shipping || 0);
  const rate = a.rate != null ? a.rate : st.rate, com = Math.round(base * rate) / 100;
  if (com <= 0) return;
  await env.DB.prepare("INSERT OR IGNORE INTO aff_comm (code, order_id, customer, amount, base, rate, commission) VALUES (?,?,?,?,?,?,?)").bind(c, o.id, o.email, o.total, Math.round(base * 100) / 100, rate, com).run();
}
async function stats(env, codes) {
  const out = {}; for (const c of codes) out[c] = { clicks: 0, orders: 0, revenue: 0, pending: 0, approved: 0, paid: 0 };
  for (const r of (await env.DB.prepare("SELECT target, SUM(n) n FROM stats WHERE kind='aff_click' GROUP BY target").all()).results) if (out[r.target]) out[r.target].clicks = r.n;
  for (const r of (await env.DB.prepare("SELECT code, status, COUNT(*) n, SUM(amount) amt, SUM(commission) com FROM aff_comm GROUP BY code, status").all()).results) {
    const o = out[r.code]; if (!o || r.status === "rejected") continue;
    o.orders += r.n; o.revenue += r.amt || 0; if (o[r.status] != null) o[r.status] += r.com || 0;
  }
  for (const c in out) for (const k of ["revenue", "pending", "approved", "paid"]) out[c][k] = Math.round(out[c][k] * 100) / 100;
  return out;
}
async function cookieFor(env, hmac, a) {
  const exp = String(Date.now() + 30 * 86400000), e = btoa(a.email).replace(/=/g, "");
  return `lp_aff=${e}.${exp}.${await hmac(env, "af:" + a.email + ":" + exp + ":" + a.pass)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`;
}
async function fromCookie(req, env, hmac) {
  const c = (req.headers.get("cookie") || "").match(/(?:^|;\s*)lp_aff=([^;]+)/); if (!c) return null;
  const [e, exp, sig] = c[1].split("."); let email; try { email = atob(e); } catch { return null; }
  if (!(Number(exp) > Date.now())) return null;
  const a = await env.DB.prepare("SELECT * FROM affiliates WHERE email=?").bind(email).first();
  return a && sig === (await hmac(env, "af:" + a.email + ":" + exp + ":" + a.pass)) ? a : null;
}
const okEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const s = (v, n = 300) => String(v == null ? "" : v).trim().slice(0, n);

// public: /api/aff/*
export async function affPublic(req, env, path, m, { json, bad, body, hmac }) {
  await tables(env);
  const st = await affSettings(env);
  if (path === "/api/aff/settings") return json({ enabled: st.enabled, rate: st.rate, basis: st.basis, min_payout: st.min_payout });
  if (path === "/api/aff/signup" && m === "POST") {
    if (!st.enabled) return bad("The affiliate program is closed right now.");
    const b = await body(req), email = s(b.email, 200).toLowerCase(), pw = String(b.password || "");
    if (!okEmail(email)) return bad("Enter a valid email");
    if (pw.length < 8) return bad("Password needs 8+ characters");
    if (!s(b.payout)) return bad("Tell us how you want to be paid (e.g. your PayPal email)");
    if (await env.DB.prepare("SELECT 1 FROM affiliates WHERE email=?").bind(email).first()) return bad("That email already has an affiliate account — sign in instead.");
    const name = s(b.name, 80) || email.split("@")[0];
    let code = affCode(b.code) || affCode(name.replace(/\s+/g, "")) || "aff"; code = code.slice(0, 16);
    if (code.length < 3 || (await env.DB.prepare("SELECT 1 FROM affiliates WHERE code=?").bind(code).first())) code = code.slice(0, 12) + Math.random().toString(36).slice(2, 6);
    const a = { email, pass: await hashPw(pw) };
    await env.DB.prepare("INSERT INTO affiliates (email, pass, name, code, status, payout, promo) VALUES (?,?,?,?,?,?,?)").bind(email, a.pass, name, code, st.auto_approve ? "approved" : "pending", s(b.payout), s(b.promo, 500)).run();
    return json({ ok: true }, 200, { "set-cookie": await cookieFor(env, hmac, a) });
  }
  if (path === "/api/aff/login" && m === "POST") {
    const b = await body(req), a = await env.DB.prepare("SELECT * FROM affiliates WHERE email=?").bind(s(b.email, 200).toLowerCase()).first();
    if (!a || !(await checkPw(String(b.password || ""), a.pass))) { await new Promise((r) => setTimeout(r, 700)); return bad("Wrong email or password", 401); }
    return json({ ok: true }, 200, { "set-cookie": await cookieFor(env, hmac, a) });
  }
  if (path === "/api/aff/logout") return json({ ok: true }, 200, { "set-cookie": "lp_aff=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
  const a = await fromCookie(req, env, hmac);
  if (!a) return bad("Not signed in", 401);
  if (path === "/api/aff/me") {
    const x = (await stats(env, [a.code]))[a.code];
    const comm = (await env.DB.prepare("SELECT order_id, base, commission, status, created_at, paid_at FROM aff_comm WHERE code=? ORDER BY id DESC LIMIT 100").bind(a.code).all()).results;
    return json({ settings: { rate: st.rate, basis: st.basis, min_payout: st.min_payout }, affiliate: { name: a.name, email: a.email, code: a.code, status: a.status, rate: a.rate != null ? a.rate : st.rate, payout: a.payout }, stats: x, commissions: comm });
  }
  if (path === "/api/aff/payout" && m === "POST") {
    const b = await body(req); if (!s(b.payout)) return bad("Enter your payout details");
    await env.DB.prepare("UPDATE affiliates SET payout=? WHERE id=?").bind(s(b.payout), a.id).run(); return json({ ok: true });
  }
  if (path === "/api/aff/password" && m === "POST") {
    const b = await body(req); if (!(await checkPw(String(b.current || ""), a.pass))) return bad("Current password is wrong");
    if (String(b.password || "").length < 8) return bad("New password needs 8+ characters");
    const pass = await hashPw(String(b.password)); await env.DB.prepare("UPDATE affiliates SET pass=? WHERE id=?").bind(pass, a.id).run();
    return json({ ok: true }, 200, { "set-cookie": await cookieFor(env, hmac, { email: a.email, pass }) });
  }
  return bad("Not found", 404);
}

// admin: /api/admin/affiliates
export async function affAdmin(req, env, m, { json, bad, body }) {
  await tables(env);
  if (m === "GET") {
    const st = await affSettings(env);
    const affs = (await env.DB.prepare("SELECT id, email, name, code, status, rate, payout, promo, note, created_at FROM affiliates ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, id DESC").all()).results;
    const x = await stats(env, affs.map((a) => a.code));
    const comm = (await env.DB.prepare("SELECT c.*, a.name FROM aff_comm c LEFT JOIN affiliates a ON a.code=c.code ORDER BY CASE c.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, c.id DESC LIMIT 300").all()).results;
    return json({ settings: st, affiliates: affs.map((a) => ({ ...a, stats: x[a.code] })), commissions: comm });
  }
  const b = await body(req), id = Number(b.id) || 0;
  if (b.action === "settings") {
    const v = { enabled: !!b.enabled, rate: Math.min(90, Math.max(0, Number(b.rate) || 0)), basis: b.basis === "profit" ? "profit" : "sale", min_payout: Math.max(0, Number(b.min_payout) || 0), auto_approve: !!b.auto_approve };
    await env.DB.prepare("INSERT INTO aff_settings (k, v) VALUES ('settings', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(v)).run();
  } else if (b.action === "affiliate") {
    if (["pending", "approved", "paused", "rejected"].includes(b.status)) await env.DB.prepare("UPDATE affiliates SET status=? WHERE id=?").bind(b.status, id).run();
    if ("rate" in b) await env.DB.prepare("UPDATE affiliates SET rate=? WHERE id=?").bind(b.rate === "" || b.rate == null ? null : Math.min(90, Math.max(0, Number(b.rate))), id).run();
  } else if (b.action === "commission") {
    if (!["pending", "approved", "paid", "rejected"].includes(b.status)) return bad("Bad status");
    await env.DB.prepare("UPDATE aff_comm SET status=?, paid_at=CASE WHEN ?='paid' THEN datetime('now') ELSE NULL END WHERE id=?").bind(b.status, b.status, id).run();
  } else if (b.action === "payall") {
    const a = await env.DB.prepare("SELECT code FROM affiliates WHERE id=?").bind(id).first();
    if (a) await env.DB.prepare("UPDATE aff_comm SET status='paid', paid_at=datetime('now') WHERE code=? AND status='approved'").bind(a.code).run();
  } else return bad("Unknown action");
  return json({ ok: true });
}
