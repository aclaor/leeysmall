// Employees for the admin area. The owner signs in with ADMIN_PASSWORD (full access);
// employees sign in with their email + a password the owner sets, and only see the tabs they were given.
// Performance: each employee has a referral link (?emp=CODE). Visits, checkouts and paid orders from
// shoppers who arrived through it (within 30 days) are credited to them, plus a log of their admin actions.
export const PERMS = { dashboard: "Dashboard", insights: "Insights", orders: "Orders", reviews: "Reviews", draws: "Prize Draw", spinwin: "Spin & Win",
  messages: "Messages", products: "Products", import: "Import from CJ", live: "Live & Video", promos: "Promotions", discounts: "Vouchers",
  subscribers: "Subscribers", tiles: "Homepage tiles", setup: "Setup", affiliates: "Affiliates" };

// Which tab an admin API call belongs to. "*" = harmless lookups every signed-in employee needs; "owner" = owner only.
export function permFor(path, m) {
  const p = path.replace(/^\/api\/admin\//, "");
  if (p === "me" || p === "me/password" || p === "chats/unread") return "*";
  if (m === "GET" && (/^products(\/[\w-]+)?$/.test(p) || p === "collections" || p === "cat-rules")) return "*";
  if (p.startsWith("staff")) return "owner";
  const first = p.split("/")[0];
  return ({ stats: "dashboard", sync: "dashboard", insights: "insights", "cart-offer": "insights", orders: "orders", reviews: "reviews", draws: "draws",
    turnstile: "draws", spins: "spinwin", chats: "messages", products: "products", "cat-rules": "products", cj: "import", live: "live", media: "live",
    promos: "promos", gifts: "promos", discounts: "discounts", subscribers: "subscribers", tiles: "tiles", hero: "tiles", seo: "setup", collections: "setup", affiliates: "affiliates" })[first] || "owner";
}

const enc = new TextEncoder(), hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export async function hashPw(pw, salt = crypto.randomUUID()) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return salt + ":" + hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, k, 256));
}
export const checkPw = async (pw, stored) => !!stored && (await hashPw(pw, stored.split(":")[0])) === stored;
const parse = (s) => { try { return JSON.parse(s || "[]"); } catch { return []; } };
export const cleanCode = (c) => String(c || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20) || null;

// cookie: lm_staff=<email b64>.<expiry>.<signature>; the signature includes the password hash, so a password reset signs them out
export async function staffCookie(env, hmac, s) {
  const exp = String(Date.now() + 7 * 86400000), e = btoa(s.email).replace(/=/g, "");
  return `lm_staff=${e}.${exp}.${await hmac(env, "st:" + s.email + ":" + exp + ":" + s.pass)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800`;
}
export async function staffFromCookie(req, env, hmac) {
  const c = (req.headers.get("cookie") || "").match(/(?:^|;\s*)lm_staff=([^;]+)/);
  if (!c || !env.ADMIN_PASSWORD) return null;
  const [e, exp, sig] = c[1].split(".");
  let email; try { email = atob(e); } catch { return null; }
  if (!(Number(exp) > Date.now())) return null;
  const s = await env.DB.prepare("SELECT * FROM staff WHERE email=? AND active=1").bind(email).first();
  if (!s || sig !== (await hmac(env, "st:" + s.email + ":" + exp + ":" + s.pass))) return null;
  env.DB.prepare("UPDATE staff SET last_seen=datetime('now') WHERE email=?").bind(email).run().catch(() => {});
  return { email, owner: false, name: s.name, code: s.code, perms: parse(s.perms).filter((p) => PERMS[p]) };
}

const LABELS = { POST: "created/ran", PUT: "updated", PATCH: "changed", DELETE: "deleted" };
export async function logAction(env, me, m, path) {
  if (!me || me.owner || m === "GET" || path === "/api/admin/me/password") return;
  const p = path.replace(/^\/api\/admin\//, ""), tab = PERMS[permFor(path, m)] || p.split("/")[0];
  try { await env.DB.prepare("INSERT INTO staff_log (email, action) VALUES (?,?)").bind(me.email, `${tab}: ${LABELS[m] || m} ${p}`.slice(0, 200)).run(); } catch {}
}

const ZERO = () => ({ visits: 0, checkouts: 0, orders: 0, revenue: 0, profit: 0, actions: 0 });
export async function performance(env, days) {
  const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10), out = {}, get = (c) => (out[c] ||= ZERO());
  const st = (await env.DB.prepare("SELECT target, kind, SUM(n) n FROM stats WHERE day>=? AND kind IN ('emp_visit','emp_checkout') GROUP BY target, kind").bind(since).all()).results;
  for (const r of st) get(r.target)[r.kind === "emp_visit" ? "visits" : "checkouts"] += r.n;
  const od = (await env.DB.prepare("SELECT emp, COUNT(*) n, SUM(total) rev, SUM(total-cost_total) profit FROM orders WHERE emp IS NOT NULL AND status NOT IN ('pending','cancelled','refunded') AND date(created_at)>=? GROUP BY emp").bind(since).all()).results;
  for (const r of od) Object.assign(get(r.emp), { orders: r.n, revenue: r.rev || 0, profit: r.profit || 0 });
  const acts = (await env.DB.prepare("SELECT s.code, COUNT(*) n FROM staff_log l JOIN staff s ON s.email=l.email WHERE date(l.at)>=? GROUP BY s.code").bind(since).all()).results;
  for (const r of acts) get(r.code).actions = r.n;
  return { since, perf: out, zero: ZERO };
}

// /api/admin/me, /api/admin/me/password, /api/admin/staff
export async function staffApi(req, env, me, path, m, url, json, bad, body) {
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 30));
  if (path === "/api/admin/me" && m === "GET") {
    const out = { ...me, allPerms: PERMS };
    if (!me.owner) {
      const { perf, zero } = await performance(env, days);
      out.days = days; out.perf = perf[me.code] || zero();
      out.log = (await env.DB.prepare("SELECT action, at FROM staff_log WHERE email=? ORDER BY id DESC LIMIT 50").bind(me.email).all()).results;
      out.orders = (await env.DB.prepare("SELECT id, total, status, created_at FROM orders WHERE emp=? AND status!='pending' ORDER BY created_at DESC LIMIT 30").bind(me.code).all()).results;
    }
    return json(out);
  }
  if (path === "/api/admin/me/password" && m === "POST") {
    if (me.owner) return bad("The owner password is the ADMIN_PASSWORD secret in Cloudflare.");
    const b = await body(req), s = await env.DB.prepare("SELECT pass FROM staff WHERE email=?").bind(me.email).first();
    if (!(await checkPw(String(b.current || ""), s?.pass))) return bad("Current password is wrong");
    if (String(b.password || "").length < 8) return bad("New password needs 8+ characters");
    await env.DB.prepare("UPDATE staff SET pass=? WHERE email=?").bind(await hashPw(String(b.password)), me.email).run();
    return json({ ok: true, relogin: true });
  }
  if (path === "/api/admin/staff" && m === "GET") {
    const { perf, zero } = await performance(env, days);
    const staff = (await env.DB.prepare("SELECT email, name, perms, code, active, created_at, last_seen FROM staff ORDER BY active DESC, created_at").all()).results;
    const log = (await env.DB.prepare("SELECT email, action, at FROM staff_log ORDER BY id DESC LIMIT 100").all()).results;
    return json({ days, perms: PERMS, log, staff: staff.map((s) => ({ ...s, perms: parse(s.perms), perf: perf[s.code] || zero() })) });
  }
  if (path === "/api/admin/staff" && m === "POST") {
    const b = await body(req), email = String(b.email || "").trim().toLowerCase().slice(0, 200);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad("Enter a valid email");
    if (b.action === "remove") { await env.DB.prepare("DELETE FROM staff WHERE email=?").bind(email).run(); return json({ ok: true }); }
    const old = await env.DB.prepare("SELECT * FROM staff WHERE email=?").bind(email).first();
    const pw = String(b.password || "");
    if (!old && pw.length < 8) return bad("Set a starting password (8+ characters) for the new employee");
    if (pw && pw.length < 8) return bad("Password needs 8+ characters");
    const name = String(b.name || "").trim().slice(0, 80) || old?.name || email.split("@")[0];
    const perms = (Array.isArray(b.perms) ? b.perms : parse(old?.perms)).filter((p) => PERMS[p]);
    const code = old?.code || (name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "emp") + Math.random().toString(36).slice(2, 5);
    const pass = pw ? await hashPw(pw) : old.pass, active = b.active === false ? 0 : 1;
    await env.DB.prepare(`INSERT INTO staff (email,name,pass,perms,code,active) VALUES (?,?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET name=excluded.name, pass=excluded.pass, perms=excluded.perms, active=excluded.active`).bind(email, name, pass, JSON.stringify(perms), code, active).run();
    return json({ ok: true, code });
  }
  return null;
}
