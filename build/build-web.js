/* Assembles web/ into a single deployable page under web-dist/.
   One file keeps the deploy to "upload this folder" — the only thing it
   fetches is the Supabase client from a pinned CDN build. */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const SUPABASE_VERSION = "2.45.4";
const CDN = `https://cdn.jsdelivr.net/npm/@supabase/supabase-js@${SUPABASE_VERSION}/dist/umd/supabase.js`;

const cfgPath = path.join(ROOT, "web", "config.json");
if (!fs.existsSync(cfgPath)) {
  console.error("web/config.json is missing — it carries the Supabase URL and anon key.");
  console.error('Create it as: { "supabaseUrl": "https://<project>.supabase.co", "supabaseAnonKey": "<anon key>" }');
  process.exit(1);
}
const cfg = JSON.parse(read("web/config.json"));
for (const k of ["supabaseUrl", "supabaseAnonKey"]) {
  if (!cfg[k]) { console.error(`config.json has no ${k}`); process.exit(1); }
}

/* A build stamp, so "did my deploy actually land?" is answerable by looking
   at the page instead of hunting for a feature that may or may not be there. */
const { execSync } = require("child_process");
let commit = "";
try { commit = execSync("git rev-parse --short HEAD", { cwd: ROOT }).toString().trim(); } catch (e) {}
const stamp = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC"
  + (commit ? " · " + commit : "");
const version = process.env.TC_VERSION || "";

const carriers = read("data/carriers.json").trim();

/* The brand mark is vector, inlined into the page. It is drawn from the
   artwork file rather than redrawn by hand, and it has to be on screen the
   moment the sign-in card paints. */
const logoSvg = read("app/logo.svg").trim();
/* A second file, not the same art scaled down: the tile carries the spacing
   between marks, so the watermark repeats as a scatter, not a hard grid. */
const tileSvg = read("app/logo-tile.svg").trim();
/* A data URI in CSS cannot carry a raw # or a literal quote. */
const svgUri = (svg) => "data:image/svg+xml," + encodeURIComponent(svg).replace(/'/g, "%27");

const css = read("app/style.css").split("__TC_LOGO_TILE__").join(svgUri(tileSvg));
const data = read("web/data.js");
const app = read("web/app.js");

for (const [name, body] of Object.entries({ "data.js": data, "app.js": app })) {
  if (body.includes("</scr" + "ipt>")) {
    console.error(`${name} contains a literal closing script tag, which would end the block early.`);
    process.exit(1);
  }
}

const TITLE = process.env.TC_TITLE || "Thrive LOA Producer Desk";

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLE}</title>
<meta name="description" content="Inbound calls, deals, commissions and goals for the LOA floor.">
<meta name="robots" content="noindex, nofollow">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600&display=swap">
<style id="tc-style">${css}</style>
</head>
<body>
<div id="root"></div>
<script id="tc-carriers" type="application/json">${carriers}</script>
<script>
/* The anon key is meant to live in the browser: it grants nothing on its
   own. Every rule about who may read or change what is enforced by
   row-level security in Postgres against the signed-in user. */
window.TC_CONFIG = ${JSON.stringify({
  supabaseUrl: cfg.supabaseUrl,
  supabaseAnonKey: cfg.supabaseAnonKey,
  build: stamp,
  version: version
}, null, 2)};
window.TC_LOGO = ${JSON.stringify(logoSvg)};
</script>
<script src="${CDN}" crossorigin="anonymous"></script>
<script id="tc-data">${data}</script>
<script id="tc-code">${app}</script>
</body>
</html>
`;

const outDir = path.join(ROOT, "web-dist");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "index.html"), html);

console.log(`web-dist/index.html  ${(Buffer.byteLength(html) / 1024).toFixed(1)} KB  ·  ${JSON.parse(carriers).carriers.length} carriers  ·  supabase-js ${SUPABASE_VERSION}`);
console.log(`build stamp: ${version ? version + "  ·  " : ""}${stamp}`);
console.log(`project: ${cfg.supabaseUrl}`);
