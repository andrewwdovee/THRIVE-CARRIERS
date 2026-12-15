/* Builds a preview of the deployed desk as a single page, for looking at
   rather than running the business on.

   The live desk talks to Supabase. A published artifact cannot reach it —
   the sandbox blocks every request that is not an allow-listed CDN — so the
   preview swaps in the same in-memory store the tests use and seeds it from
   data/state.json. Everything else is byte-for-byte the deployed build: the
   same CSS, the same data layer, the same app.

   Changes made in the preview are held in memory and vanish on reload. That
   is the point: look at it, then deploy. */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const svgUri = (svg) => "data:image/svg+xml," + encodeURIComponent(svg).replace(/'/g, "%27");

const logoSvg = read("app/logo.svg").trim();
const tileSvg = read("app/logo-tile.svg").trim();

const carriers = read("data/carriers.json").trim();
const css = read("app/style.css").split("__TC_LOGO_TILE__").join(svgUri(tileSvg));
const fake = read("test/fake-supabase.js");
const data = read("web/data.js");
const app = read("web/app.js");

const { execSync } = require("child_process");
let commit = "";
try { commit = execSync("git rev-parse --short HEAD", { cwd: ROOT }).toString().trim(); } catch (e) {}
const stamp = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC"
  + (commit ? " · " + commit : "");
const version = (process.env.TC_VERSION || "") + " preview";

/* ---- seed: the app-shaped state file, turned back into database rows ---- */
const state = JSON.parse(read("data/state.json"));
const PREVIEW_PASSWORD = "preview";

const roleOut = (r) => (r === "admin" ? "owner" : "producer");
const profiles = state.agents.map((a) => ({
  id: a.id, name: a.name, email: a.email, phone: a.phone || "",
  level: String(a.level), role: roleOut(a.role), status: a.status,
  applied_on: a.appliedOn || null, started_on: a.startedOn || null,
  approved_on: a.approvedOn || null, approved_by: a.approvedBy || null,
  created_at: a.createdAt
}));
/* Everyone signs in with the same throwaway password. There are no real
   credentials in this file. */
const users = state.agents.map((a) => ({ id: a.id, email: a.email, password: PREVIEW_PASSWORD }));

const deals = state.deals.map((d) => ({
  id: d.id, agent_id: d.agentId, date: d.date, client: d.client,
  carrier_id: d.carrierId, product: d.product, mp: d.mp, ap: d.ap,
  face_amount: d.faceAmount, status: d.status, policy_no: d.policyNo || "",
  notes: d.notes || "", agent_pct: d.agentPct, house_pct: d.housePct,
  agent_level_at_write: d.agentLevelAtWrite || "", house_level_at_write: d.houseLevelAtWrite || "",
  draft_date: d.draftDate || null, paid_out: !!d.paidOut, paid_out_on: d.paidOutOn || null,
  created_at: d.createdAt
}));
const calls = state.calls.map((c) => ({
  id: c.id, agent_id: c.agentId, date: c.date, calls: c.calls,
  note: c.note || "", created_at: c.createdAt
}));
const goals = Object.keys((state.goals && state.goals.byAgent) || {}).map((id) => {
  const g = state.goals.byAgent[id];
  return { id: "g_" + id, agent_id: id, calls: g.calls || 0, deals: g.deals || 0,
           premium: g.premium || 0, commission: g.commission || 0 };
});
const org = {
  id: 1, name: state.org.name, house_level: String(state.org.houseLevel),
  cost_per_call: Number(state.org.costPerCall), default_level: String(state.org.defaultLevel),
  advance_rate: Number(state.org.advanceRate == null ? 75 : state.org.advanceRate),
  goals: (state.goals && state.goals.org) || {}
};

const seed = { org: [org], profiles, calls, deals, goals, grid: [] };

for (const [name, body] of Object.entries({ "data.js": data, "app.js": app, "fake": fake })) {
  if (body.includes("</scr" + "ipt>")) {
    console.error(`${name} contains a literal closing script tag.`);
    process.exit(1);
  }
}

const owner = state.agents.find((a) => a.role === "admin") || state.agents[0];

const html = `<title>${process.env.TC_TITLE || "Thrive Desk Preview"}</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600&display=swap">
<style id="tc-style">${css}</style>
<style>
/* Only the preview has this: a standing note that nothing here is saved. */
.preview-flag {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 99;
  background: #10243D; color: #C9DCF5; border-top: 1px solid rgba(255,255,255,.14);
  font-size: 12px; line-height: 1.45; padding: 8px 16px; text-align: center;
}
.preview-flag b { color: #fff; }
body { padding-bottom: 46px; }
</style>
<div id="root"></div>
<div class="preview-flag">
  <b>Preview.</b> This is the deployed page running on a copy of your data held in the browser —
  nothing you change here is saved, and reloading starts over.
  Sign in as <b>${owner.email}</b> with the password <b>${PREVIEW_PASSWORD}</b>.
</div>
<script id="tc-carriers" type="application/json">${carriers}</script>
<script>
window.TC_CONFIG = ${JSON.stringify({ supabaseUrl: "preview://in-memory", supabaseAnonKey: "preview", build: stamp, version: version }, null, 2)};
window.TC_LOGO = ${JSON.stringify(logoSvg)};
</script>
<script id="tc-fake">${fake}</script>
<script>
(function () {
  var F = window.__FAKE, S = ${JSON.stringify(seed)};
  Object.keys(S).forEach(function (t) { F.rows[t] = S[t]; });
  F.users = ${JSON.stringify(users)};
})();
</script>
<script id="tc-data">${data}</script>
<script id="tc-code">${app}</script>
`;

const outDir = path.join(ROOT, "preview");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "index.html"), html);

console.log(`preview/index.html  ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`);
console.log(`  ${profiles.length} people · ${deals.length} deals · ${calls.length} call days`);
console.log(`  sign in: ${owner.email} / ${PREVIEW_PASSWORD}`);
console.log(`  build: ${version.trim()} · ${stamp}`);
