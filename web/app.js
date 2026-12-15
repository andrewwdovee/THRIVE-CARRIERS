/* =========================================================================
   Thrive LOA Producer Desk
   -------------------------------------------------------------------------
   Two desks in one page:
     OWNER   — funds the marketing, carries the chargebacks, sees everything
     PRODUCER — takes inbound calls, writes the business, sees only their book

   Data lives in Postgres behind Supabase. Identity is Supabase Auth, and
   who may read or change what is decided by row-level security in the
   database — not by this file. Anything here is convenience; the rules are
   enforced whether or not this page asks nicely.

   State is loaded once on sign-in and kept in memory to render from; every
   change is a targeted write, so two people saving at once no longer
   collide.
   ========================================================================= */
(function () {
  "use strict";

  /* ---------------------------------------------------------------- data */
  var CATALOG = JSON.parse(document.getElementById("tc-carriers").textContent);
  var HOUSE_LEVELS = CATALOG.levels;          // carrier grid: 150 … 80
  var CARRIERS = CATALOG.carriers;
  var CARRIER_BY_ID = {};
  CARRIERS.forEach(function (c) { CARRIER_BY_ID[c.id] = c; });

  /* An LOA producer's contract is a straight share of annualized premium. */
  var AGENT_LEVELS = ["50", "45", "40", "35", "30", "25", "20", "15", "10", "5", "0"];

  /* Six statuses, in the order a policy actually moves. */
  var STATUSES = [
    { k: "underwriting",label: "In underwriting",    tone: "warn", group: "pending" },
    { k: "approved",    label: "Approved, not paid", tone: "key",  group: "pending" },
    { k: "issued_paid", label: "Issued & paid",      tone: "good", group: "paid"    },
    { k: "nsf",         label: "Insufficient funds", tone: "bad",  group: "lost"    },
    { k: "declined",    label: "Declined",           tone: "bad",  group: "lost"    },
    { k: "chargeback",  label: "Chargeback",         tone: "bad",  group: "lost"    }
  ];
  /* Retired statuses fold into the six above so no deal is orphaned. */
  var STATUS_ALIAS = {
    submitted: "underwriting", not_taken: "declined",
    withdrawn: "declined",     lapsed: "chargeback"
  };
  var STATUS_BY_K = {};
  STATUSES.forEach(function (s) { STATUS_BY_K[s.k] = s; });

  /* The agency name lives in the database, but a signed-out visitor cannot
     read it — the org row needs an approved account. The sign-in and sign-up
     screens are exactly where the name matters most, so the brand is a
     constant here and the stored value takes over once someone is in. */
  var BRAND = "Thrive Companies LOA";
  function orgName() { return state.org.name || BRAND; }

  /* The Thrive mark, from the artwork file itself rather than redrawn.
     The build inlines it as a data URI so it is on screen the instant the
     page parses — it has to be right before anyone has even signed in. */
  function logoMark(extra) {
    var svg = window.TC_LOGO || "";
    if (!svg) return '<div class="bar"></div>';   /* build without artwork */
    /* Inline rather than an <img> so it takes its colour from whatever it
       sits on and stays sharp at any size and any pixel density. */
    return '<span class="brandmark ' + (extra || "") + '">' + svg + "</span>";
  }

  /** Which build is actually being served — visible without signing in. */
  function buildStamp() {
    var c = window.TC_CONFIG || {};
    return (c.version ? c.version + " \u00b7 " : "") + (c.build || "unknown build");
  }
  function buildLine() {
    return '<p class="hint" style="text-align:center;margin:14px 0 0;opacity:.7">'
      + esc(buildStamp()) + "</p>";
  }

  /* Filled by loadAll() on sign-in. Same shape the views have always used. */
  var state = { org: {}, agents: [], calls: [], deals: [], goals: { org: {}, byAgent: {} }, grid: {} };
  var booted = false;

  /* ------------------------------------------------------------- helpers */
  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function uid(p) { return (p || "id") + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function money(n, dp) {
    var d = dp == null ? 0 : dp;
    var s = Math.abs(num(n)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
    return (num(n) < 0 ? "-$" : "$") + s;
  }
  function pct(n, dp) { return (isFinite(n) ? num(n).toFixed(dp == null ? 1 : dp) : "0.0") + "%"; }
  function intf(n) { return Math.round(num(n)).toLocaleString("en-US"); }
  function dec(n, dp) { return num(n).toFixed(dp == null ? 1 : dp); }
  function ratio(a, b) { return b > 0 ? (a / b) * 100 : 0; }
  function todayISO() {
    var d = new Date(), z = d.getTimezoneOffset() * 60000;
    return new Date(d - z).toISOString().slice(0, 10);
  }
  function addDays(iso, n) {
    var d = new Date(iso + "T12:00:00");
    d.setDate(d.getDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function monthStart(iso) { return iso.slice(0, 8) + "01"; }
  function prettyDate(iso) {
    if (!iso) return "—";
    var d = new Date(iso + "T12:00:00");
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "2-digit" });
  }
  function sumBy(arr, key) { var t = 0; for (var i = 0; i < arr.length; i++) t += num(arr[i][key]); return t; }
  function byId(id) { return document.getElementById(id); }
  function val(id) { var el = byId(id); return el ? el.value.trim() : ""; }
  function normEmail(e) { return String(e || "").trim().toLowerCase(); }

  /* ------------------------------------------------------------- theme */
  /* Light, dark, or follow the machine. This is a per-person, per-device
     preference, so it lives in the browser rather than in the database — a
     producer who likes dark on their laptop has said nothing about the
     phone they check on at night, and nothing about anyone else. The
     stylesheet already defines all three states; this only sets the flag.

     Storage can throw outright (private windows, blocked site data), so
     every read and write is guarded and the page renders fine without it. */
  var THEME_KEY = "tc-theme";
  var THEMES = [
    ["system", "System", "Follow this device"],
    ["light",  "Light",  "Always light"],
    ["dark",   "Dark",   "Always dark"]
  ];
  function themePref() {
    try {
      var v = window.localStorage.getItem(THEME_KEY);
      return v === "light" || v === "dark" ? v : "system";
    } catch (e) { return "system"; }
  }
  function applyTheme(pref) {
    var el = document.documentElement;
    if (pref === "light" || pref === "dark") el.setAttribute("data-theme", pref);
    else el.removeAttribute("data-theme");
  }
  function setTheme(pref) {
    try { 
      if (pref === "system") window.localStorage.removeItem(THEME_KEY);
      else window.localStorage.setItem(THEME_KEY, pref);
    } catch (e) {}
    applyTheme(pref);
  }
  /** The switch itself. Same control wherever it appears. */
  function themeSection() {
    var cur = themePref();
    return '<div class="panel"><div class="panel-head"><h3>Appearance</h3>'
      + '<span class="note">Saved on this device, for you only</span></div>'
      + '<div class="panel-body">'
      + '<div class="themepick" role="group" aria-label="Colour theme">'
      + THEMES.map(function (t) {
          var on = t[0] === cur;
          return '<button type="button" class="themebtn' + (on ? " on" : "") + '"'
            + ' data-act="set-theme" data-theme="' + t[0] + '"'
            + ' aria-pressed="' + (on ? "true" : "false") + '">'
            + themeSwatch(t[0])
            + "<strong>" + esc(t[1]) + "</strong>"
            + '<span class="dim">' + esc(t[2]) + "</span></button>";
        }).join("")
      + "</div></div></div>";
  }
  /* A miniature of the desk in each theme, so the choice is visible rather
     than a word you have to try. */
  function themeSwatch(kind) {
    var a = kind === "dark" ? "#0B1119" : "#FFFFFF";
    var b = kind === "dark" ? "#060C14" : "#071A31";
    var c = kind === "dark" ? "#22303F" : "#DCE3EC";
    if (kind === "system") { a = "#FFFFFF"; b = "#071A31"; c = "#DCE3EC"; }
    return '<span class="swatch" aria-hidden="true">'
      + '<svg viewBox="0 0 60 40" width="60" height="40">'
      + '<rect x="0" y="0" width="60" height="40" rx="4" fill="' + a + '" stroke="' + c + '"/>'
      + '<rect x="0" y="0" width="60" height="11" rx="4" fill="' + b + '"/>'
      + '<rect x="0" y="7" width="60" height="4" fill="' + b + '"/>'
      + '<rect x="6" y="17" width="22" height="4" rx="2" fill="' + c + '"/>'
      + '<rect x="6" y="25" width="34" height="4" rx="2" fill="' + c + '"/>'
      + (kind === "system"
          ? '<path d="M30 0 H60 V40 H30 Z" fill="#0B1119"/>'
            + '<rect x="30" y="0" width="30" height="11" fill="#060C14"/>'
            + '<rect x="32" y="25" width="8" height="4" rx="2" fill="#22303F"/>'
          : "")
      + "</svg></span>";
  }

  /* Password fields carry a reveal toggle. Typing a password you cannot see
     is where most sign-in failures actually come from — people mistype it,
     get told the password is wrong, and give up. The eye sits inside the
     field so the layout does not shift when it appears. */
  var EYE_OPEN = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">'
    + '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"'
    + ' d="M1.8 12S5.9 5.2 12 5.2 22.2 12 22.2 12 18.1 18.8 12 18.8 1.8 12 1.8 12Z"/>'
    + '<circle cx="12" cy="12" r="3.1" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">'
    + '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"'
    + ' d="M1.8 12S5.9 5.2 12 5.2c1.5 0 2.9.4 4.1 1M20 8.4c1.4 1.7 2.2 3.6 2.2 3.6S18.1 18.8 12 18.8c-1.7 0-3.2-.5-4.5-1.2"/>'
    + '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M9.9 9.9a3.1 3.1 0 0 0 4.2 4.2"/>'
    + '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M3.6 3.6 20.4 20.4"/></svg>';

  /** One password input with a show/hide eye. `attrs` is anything extra the
      caller needs on the input (placeholder, required, autocomplete). */
  function pwField(id, label, attrs, hint) {
    return '<div class="field"><label for="' + esc(id) + '">' + esc(label) + "</label>"
      + '<div class="pw-wrap"><input type="password" id="' + esc(id) + '" ' + (attrs || "") + ">"
      + '<button type="button" class="pw-eye" data-act="pw-eye" data-for="' + esc(id) + '"'
      + ' aria-controls="' + esc(id) + '" aria-pressed="false" aria-label="Show password"'
      + ' title="Show password">' + EYE_OPEN + "</button></div>"
      + (hint ? '<span class="hint">' + hint + "</span>" : "")
      + "</div>";
  }
  function costPerCall() { return num(state.org.costPerCall) || 0; }
  /** Carriers advance a share of the first year up front. Commission is paid
      on that advance, not on the full twelve months:
        $125/mo x 12 = $1,500 annualized x 75% = $1,125 x 30% = $337.50. */
  function advanceRate() {
    var r = state.org.advanceRate;
    return (r == null ? 75 : num(r)) / 100;
  }
  function advancedAP(d) { return num(d.ap) * advanceRate(); }
  function agentCommOn(d) { return advancedAP(d) * num(d.agentPct) / 100; }
  function houseCommOn(d) { return advancedAP(d) * num(d.housePct) / 100; }
  function spreadOn(d) { return advancedAP(d) * (num(d.housePct) - num(d.agentPct)) / 100; }
  /** A call count is a whole number — no 5.7 calls. */
  function wholeCalls(v) { return Math.max(0, Math.floor(num(v))); }

  /* Passwords are Supabase Auth's problem now — hashed server side, never
     in this page, with session tokens and email-based resets. The PBKDF2
     code that used to live here is gone with the page-as-database model. */

  function agentById(id) {
    for (var i = 0; i < state.agents.length; i++) if (state.agents[i].id === id) return state.agents[i];
    return null;
  }
  function houseIdx(lv) { var i = HOUSE_LEVELS.indexOf(String(lv)); return i < 0 ? 0 : i; }
  /* Thrive's own rate per product, editable on the Commission grid tab. The
     shipped carrier schedule is the fallback, never overwritten — clearing an
     override drops the product straight back onto it. */
  function gridRoot() {
    if (!state.grid) state.grid = {};
    return state.grid;
  }
  function overrideFor(cid, name) {
    var c = (state.grid || {})[cid];
    if (!c) return null;
    var v = c[name];
    return v == null || v === "" ? null : num(v);
  }
  /** Catalog products plus any the owner added by hand. */
  function productsOf(cid) {
    var c = CARRIER_BY_ID[cid];
    var out = c ? c.products.slice() : [];
    var ov = (state.grid || {})[cid];
    if (ov) {
      var seen = {};
      out.forEach(function (p) { seen[p.name] = 1; });
      Object.keys(ov).sort().forEach(function (n) {
        if (!seen[n]) out.push({ name: n, rates: null, custom: true });
      });
    }
    return out;
  }
  function productRates(cid, name) {
    var ps = productsOf(cid);
    for (var i = 0; i < ps.length; i++) if (ps[i].name === name) return ps[i].rates;
    return null;
  }
  /** A commission % off the carrier grid at any grid level. */
  function gridRate(cid, name, level) {
    var r = productRates(cid, name);
    if (!r) return null;
    var v = r[houseIdx(level)];
    return typeof v === "number" ? v : null;
  }
  /** What the carrier pays Thrive on this product: the owner's own figure if
      they have set one, otherwise the schedule at Thrive's contract level. */
  function houseRateFor(cid, name) {
    var ov = overrideFor(cid, name);
    return ov == null ? gridRate(cid, name, state.org.houseLevel) : ov;
  }
  /** What this person earns on this product: owners off the grid at their
      own level, LOA producers as a flat share of annualized premium. */
  function compPctFor(agent, cid, name) {
    if (!agent) return 0;
    if (agent.role === "admin") {
      /* An owner writing at the agency's own level earns the agency's rate,
         overrides included. */
      if (String(agent.level) === String(state.org.houseLevel)) return num(houseRateFor(cid, name));
      var r = gridRate(cid, name, agent.level);
      return r == null ? 0 : r;
    }
    return num(agent.level);
  }

  /* The old page-as-database carried its own migrations from version to
     version. Postgres owns the shape now, so schema changes are migrations
     in SQL and there is nothing to fix up at boot. */

  /* ----------------------------------------------------------- ui memory */
  var ui = {};
  try { ui = JSON.parse(sessionStorage.getItem("tc_ui") || "{}") || {}; } catch (e) { ui = {}; }
  function setUI(k, v) { ui[k] = v; try { sessionStorage.setItem("tc_ui", JSON.stringify(ui)); } catch (e) {} }
  function getUI(k, d) { return ui[k] === undefined ? d : ui[k]; }

  /* The signed-in user is Supabase's answer, not ours: session.agentId is
     the auth user's id, and the profile row is what the database let us
     read back for it. */
  var session = { agentId: null, readOnly: false, notice: null, exportBox: null, authUser: null };
  function me() { return session.agentId ? agentById(session.agentId) : null; }
  function isOwner() { var m = me(); return !!m && m.role === "admin"; }
  /** Signed in with Supabase but not yet approved by an owner. */
  function isPending() {
    var m = me();
    return !!session.authUser && (!m || m.status === "pending");
  }

  /* -------------------------------------------------------------- saving */
  /* Every write is one statement against one table. `save()` wraps the
     promise so the chip, the error text and the re-render are handled in a
     single place, and so a rule refused by the database surfaces as plain
     language rather than a stack trace. */
  var pending = 0;

  function chip(text) {
    var el = byId("tc-saving");
    if (!el) { el = document.createElement("div"); el.id = "tc-saving"; el.className = "saving"; document.body.appendChild(el); }
    el.textContent = text;
    el.hidden = false;
    return el;
  }
  function chipOff() { var el = byId("tc-saving"); if (el) el.hidden = true; }

  /** Turn a database refusal into something a person can act on. */
  function dbMessage(err) {
    var m = String((err && (err.message || err.error_description)) || "");
    if (/only an owner can settle a commission/i.test(m)) {
      return "Only Thrive can mark a commission paid out.";
    }
    if (/only an owner can change role, level, status/i.test(m)) {
      return "Only Thrive can change a contract level, role or status.";
    }
    if (/row-level security/i.test(m)) {
      return "You do not have access to change that.";
    }
    if (/duplicate key|unique constraint/i.test(m)) {
      return "That day is already logged — edit the existing row instead.";
    }
    if (/JWT|token is expired|invalid claim/i.test(m)) {
      return "Your session expired. Sign in again.";
    }
    if (/Failed to fetch|NetworkError/i.test(m)) {
      return "Cannot reach the server. Check your connection and try again.";
    }
    return m || "That did not save. Try again in a moment.";
  }

  /**
   * Run a write. `apply` folds the returned row back into local state so
   * the desk reflects what the database actually stored, not what we hoped
   * it would.
   */
  function save(promise, apply) {
    pending++;
    chip("Saving\u2026");
    return promise.then(function (row) {
      if (apply) apply(row);
      pending--;
      if (pending <= 0) { pending = 0; chip("Saved"); setTimeout(chipOff, 1200); }
      render();
      return row;
    }).catch(function (err) {
      pending = Math.max(0, pending - 1);
      chipOff();
      session.notice = { type: "err", text: dbMessage(err) };
      render();
      throw err;
    });
  }

  /* Local-state helpers, so a write's result lands in the right place. */
  function upsertLocal(list, row) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === row.id) { list[i] = row; return row; }
    }
    list.push(row);
    return row;
  }
  function removeLocal(list, id) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) { list.splice(i, 1); return; }
    }
  }

  /* ------------------------------------------------------------- metrics */
  function inRange(iso, from, to) { return iso >= from && iso <= to; }

  function rangeBounds() {
    var mode = getUI("range", "mtd");
    var t = todayISO();
    if (mode === "mtd")   return { from: monthStart(t), to: t, label: "Month to date" };
    if (mode === "d30")   return { from: addDays(t, -29), to: t, label: "Last 30 days" };
    if (mode === "d7")    return { from: addDays(t, -6), to: t, label: "Last 7 days" };
    if (mode === "today") return { from: t, to: t, label: "Today" };
    if (mode === "ytd")   return { from: t.slice(0, 4) + "-01-01", to: t, label: "Year to date" };
    if (mode === "custom") return { from: getUI("from", monthStart(t)), to: getUI("to", t), label: "Custom range" };
    return { from: "0000-01-01", to: "9999-12-31", label: "All time" };
  }

  /** Roll up inbound calls + written business for a set of agents. */
  function metrics(agentIds, from, to) {
    var setOf = {};
    agentIds.forEach(function (id) { setOf[id] = 1; });
    var calls = state.calls.filter(function (c) { return setOf[c.agentId] && inRange(c.date, from, to); });
    var deals = state.deals.filter(function (d) { return setOf[d.agentId] && inRange(d.date, from, to); });

    var m = { callRows: calls, deals: deals };
    m.callsTaken = sumBy(calls, "calls");
    m.daysLogged = calls.filter(function (c) { return num(c.calls) > 0; }).length;
    m.marketingCost = m.callsTaken * costPerCall();
    m.written = deals.length;
    m.mpWritten = sumBy(deals, "mp");
    m.apWritten = sumBy(deals, "ap");

    var paid = [], pend = [], lost = [];
    deals.forEach(function (d) {
      var g = statusOf(d.status).group;
      if (g === "paid") paid.push(d); else if (g === "pending") pend.push(d); else lost.push(d);
    });
    m.paid = paid; m.pending = pend; m.lost = lost;
    m.mpPaid = sumBy(paid, "mp");
    m.apPaid = sumBy(paid, "ap");
    m.apPending = sumBy(pend, "ap");
    m.advPaid = paid.reduce(function (t, d) { return t + advancedAP(d); }, 0);
    m.apLost = sumBy(lost, "ap");

    function agentComm(list) { return list.reduce(function (t, d) { return t + agentCommOn(d); }, 0); }
    function houseComm(list) { return list.reduce(function (t, d) { return t + houseCommOn(d); }, 0); }
    m.agentCommWritten = agentComm(deals);
    m.agentCommPaid = agentComm(paid);
    m.houseGrossPaid = houseComm(paid);
    m.spreadPaid = m.houseGrossPaid - m.agentCommPaid;
    m.net = m.spreadPaid - m.marketingCost;

    /* ---- projected ----------------------------------------------------
       What the book is worth if every deal still in play ends up issuing
       and paying: the business that already has, plus everything still in
       underwriting or approved. Deals that fell off — declined, NSF,
       chargeback — will never pay, so they are not projected income.

       Marketing is the one line that does not move between the two. The
       calls were bought whether or not the policy sticks, so the same
       figure is subtracted from both columns. */
    m.live = paid.concat(pend);
    m.mpLive = sumBy(m.live, "mp");
    m.apLive = sumBy(m.live, "ap");
    m.advLive = m.live.reduce(function (t, d) { return t + advancedAP(d); }, 0);
    m.agentCommProj = agentComm(m.live);
    m.houseGrossProj = houseComm(m.live);
    m.spreadProj = m.houseGrossProj - m.agentCommProj;
    m.netProj = m.spreadProj - m.marketingCost;
    /* The share of the projected commission that has actually landed. This
       is the number that answers "how much of what we wrote is real yet". */
    m.realized = ratio(m.houseGrossPaid, m.houseGrossProj);
    /* Still to come: what the pipeline adds if it all pays. */
    m.houseGrossPipe = m.houseGrossProj - m.houseGrossPaid;
    m.agentCommPipe = m.agentCommProj - m.agentCommPaid;
    m.netPipe = m.netProj - m.net;

    m.callsPerDeal = m.written ? m.callsTaken / m.written : 0;
    m.callsPerPaid = paid.length ? m.callsTaken / paid.length : 0;
    m.closeRate = ratio(m.written, m.callsTaken);
    m.placement = ratio(m.apPaid, m.apWritten);
    m.avgMp = m.written ? m.mpWritten / m.written : 0;
    m.costPerDeal = m.written ? m.marketingCost / m.written : 0;
    m.costPerPaid = paid.length ? m.marketingCost / paid.length : 0;
    m.roi = m.marketingCost > 0 ? ratio(m.net, m.marketingCost) : 0;
    return m;
  }

  function daysBetween(a, b) {
    return Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 86400000);
  }
  /**
   * Policies the carrier should have drafted by now that are still sitting in
   * the pipeline. They stay on the list until the status moves out of it —
   * issued & paid, or one of the ways a deal falls off. Pass `ahead` to look
   * forward instead: draft dates landing in the next N days.
   */
  function draftDue(ahead) {
    var t = todayISO(), mine = me();
    var from = ahead ? addDays(t, 1) : "0000-01-01";
    var to = ahead ? addDays(t, ahead) : t;
    return state.deals.filter(function (d) {
      if (!d.draftDate || statusOf(d.status).group !== "pending") return false;
      if (!isOwner() && (!mine || d.agentId !== mine.id)) return false;
      return d.draftDate >= from && d.draftDate <= to;
    }).sort(function (a, b) { return a.draftDate < b.draftDate ? -1 : 1; });
  }

  function activeAgents() { return state.agents.filter(function (a) { return a.status === "active"; }); }
  function producerIds() { return state.agents.map(function (a) { return a.id; }); }

  /* ------------------------------------------------------------ fragments */
  /** `opts.proj` adds the projected figure under the actual one. It is set
      apart rather than styled like a second headline: the big number on a
      tile is always what has really happened. */
  function tile(label, value, opts) {
    opts = opts || {};
    var cls = "tile" + (opts.tone ? " is-" + opts.tone : "");
    var vcls = "v" + (opts.sign === "pos" ? " pos" : opts.sign === "neg" ? " neg" : "");
    return '<div class="' + cls + '">'
      + '<p class="eyebrow">' + esc(label) + "</p>"
      + '<span class="' + vcls + '">' + esc(value) + "</span>"
      + (opts.proj ? '<span class="proj-line"><span class="proj-k">Projected</span>'
          + '<span class="proj-v">' + esc(opts.proj) + "</span></span>" : "")
      + (opts.foot ? '<span class="foot">' + esc(opts.foot) + "</span>" : "")
      + "</div>";
  }
  function statusOf(k) { return STATUS_BY_K[k] || STATUS_BY_K[STATUS_ALIAS[k]] || STATUSES[0]; }
  function statusPill(k) {
    var s = statusOf(k);
    return '<span class="pill ' + s.tone + '">' + esc(s.label) + "</span>";
  }
  /* An owner is contracted on the carrier grid (150-80); an LOA producer
     is contracted as a flat share of annualized premium (50-0). Each role
     only ever sees its own ladder. */
  function levelsFor(role) { return role === "admin" ? HOUSE_LEVELS : AGENT_LEVELS; }
  function levelOptionsFor(role, sel) {
    return levelsFor(role).map(function (l) {
      return '<option value="' + l + '"' + (String(sel) === l ? " selected" : "") + ">" + l + "%</option>";
    }).join("");
  }
  function agentLevelOptions(sel) { return levelOptionsFor("agent", sel); }
  function houseLevelOptions(sel) {
    return HOUSE_LEVELS.map(function (l) {
      return '<option value="' + l + '"' + (String(sel) === l ? " selected" : "") + ">" + l + "%</option>";
    }).join("");
  }
  function carrierOptions(sel) {
    return '<option value="">Select carrier…</option>' + CARRIERS.map(function (c) {
      return '<option value="' + esc(c.id) + '"' + (sel === c.id ? " selected" : "") + ">" + esc(c.name) + "</option>";
    }).join("");
  }
  /* Only people actually on the floor. The list used to include everyone in
     the roster, so a deal or a logged day could be written onto an account
     that was still waiting for approval, or had been declined outright.
     Whoever the deal already names stays selectable, so opening an old deal
     for a since-deactivated producer does not silently reassign it. */
  function agentOptions(sel, includeAll) {
    var out = includeAll ? '<option value="">All producers</option>' : "";
    return out + state.agents.filter(function (a) {
      return a.status === "active" || a.id === sel;
    }).map(function (a) {
      return '<option value="' + esc(a.id) + '"' + (sel === a.id ? " selected" : "") + ">" + esc(a.name)
        + (a.status !== "active" ? " (" + esc(a.status) + ")" : "") + "</option>";
    }).join("");
  }
  function statusOptions(sel) {
    return STATUSES.map(function (s) {
      return '<option value="' + s.k + '"' + (sel === s.k ? " selected" : "") + ">" + esc(s.label) + "</option>";
    }).join("");
  }
  function noticeBar() {
    if (!session.notice) return "";
    var n = session.notice;
    return '<div class="msg ' + (n.type === "warnbar" ? "warnbar" : n.type) + '" style="margin-bottom:16px">' + esc(n.text) + "</div>";
  }
  function rangeControls() {
    var r = rangeBounds(), mode = getUI("range", "mtd");
    var opts = [["today", "Today"], ["d7", "Last 7 days"], ["d30", "Last 30 days"], ["mtd", "Month to date"], ["ytd", "Year to date"], ["all", "All time"], ["custom", "Custom…"]];
    var h = '<div class="filters">'
      + '<div class="field"><label for="f-range">Period</label><select id="f-range" data-act="range">'
      + opts.map(function (o) { return '<option value="' + o[0] + '"' + (mode === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("")
      + "</select></div>";
    if (mode === "custom") {
      h += '<div class="field"><label for="f-from">From</label><input type="date" id="f-from" data-act="from" value="' + esc(r.from) + '"></div>'
        +  '<div class="field"><label for="f-to">To</label><input type="date" id="f-to" data-act="to" value="' + esc(r.to) + '"></div>';
    }
    /* The picker's own label says the period; the raw ISO span beside it was
       noise on every page that carries these controls. */
    return h + "</div>";
  }
  /** A heading that divides one long page into parts — same voice as a page
      head, sized down so the page still reads as a single page. */
  function sectionHead(eyebrow, title, sub) {
    return '<div class="section-head"><p class="eyebrow">' + esc(eyebrow) + "</p>"
      + "<h2>" + esc(title) + "</h2>"
      + (sub ? '<p class="sub">' + esc(sub) + "</p>" : "") + "</div>";
  }
  function emptyState(title, body) {
    return '<div class="empty"><strong>' + esc(title) + "</strong>" + esc(body) + "</div>";
  }

  /* ================================================================ AUTH */
  function renderAuth() {
    var root = byId("root");
    var setup = false;   /* the first owner is made in SQL, once, at setup */
    var tab = getUI("authTab", "signin");
    if (session.authUser) tab = "waiting";

    var top = '<div class="auth-top"><div class="wordmark">' + logoMark("big") + '<div class="lock">'
      + "<h1>" + esc(orgName()) + "</h1><p>LOA Producer Desk</p>"
      + "</div></div></div>";

    var body;
    if (setup) {
      body = "";   /* unreachable: the first owner is promoted in SQL, once */
    } else if (tab === "waiting") {
      var mine = me();
      body = '<div class="auth-body">'
        + '<div class="msg ok" style="line-height:1.6">Signed in as <strong>' + esc(session.authUser.email) + "</strong>.</div>"
        + (mine && mine.status === "declined"
            ? '<p style="margin:0;color:var(--muted);line-height:1.65">This account was not approved. Contact your manager at ' + esc(orgName()) + ".</p>"
            : mine && mine.status === "inactive"
            ? '<p style="margin:0;color:var(--muted);line-height:1.65">This account is inactive. Ask ' + esc(orgName()) + " to reactivate it.</p>"
            : '<p style="margin:0;color:var(--muted);line-height:1.65">' + esc(orgName())
              + " has to approve you before you can see the desk. You will not be able to get in until then \u2014 check back, or ask your manager to approve you.</p>")
        + '<button class="btn ghost" data-act="signout">Sign out</button>'
        + "</div>";
    } else if (tab === "blocked") {
      body = '<div class="auth-body">'
        + '<div class="msg warnbar" style="line-height:1.6"><strong>Your application did not go through.</strong></div>'
        + '<p style="margin:0;color:var(--muted);line-height:1.65">This link opened the desk in view-only mode, so nothing you enter can be saved. '
        + esc(orgName()) + ' never received your application, and creating it again on this link will not change that.</p>'
        + '<p style="margin:0;color:var(--muted);line-height:1.65">Ask ' + esc(orgName())
        + ' to share the desk with you with <strong style="color:var(--ink)">edit access</strong>, then apply again \u2014 or to add you directly from their end.</p>'
        + '<button class="btn ghost" data-act="auth-tab" data-tab="signin">Back to sign in</button>'
        + "</div>";
    } else if (tab === "pending") {
      body = '<div class="auth-body">'
        + '<div class="msg ok" style="line-height:1.6">Account created for <strong>' + esc(getUI("pendingEmail", "")) + "</strong>.</div>"
        + '<p style="margin:0;color:var(--muted);line-height:1.6">Check that inbox for a confirmation link. Once you have confirmed it and '
        + esc(orgName()) + " has approved you, you are in.</p>"
        + '<p style="margin:0;color:var(--muted);line-height:1.6;font-size:12.5px">No email after a few minutes? Look in spam. '
        + "If several people signed up in the same hour we can hit a sending limit \u2014 tell "
        + esc(orgName()) + " and they can let you in directly.</p>"
        + '<button class="btn ghost" data-act="auth-tab" data-tab="signin">Back to sign in</button>'
        + "</div>";
    } else if (tab === "signup") {
      body = '<div class="auth-body">'
        + '<p style="margin:0;color:var(--muted)">Create your producer account. ' + esc(orgName()) + " approves it before you get in.</p>"
        /* This used to warn that the owner had to grant access before an
           application could be submitted — true of the old artifact, false
           here, and it talked people out of signing up at all. */
        + '<div class="msg info" style="line-height:1.55">Anyone can create an account. '
        + esc(orgName()) + " reviews it before you can see any of the floor's numbers.</div>"
        + '<div class="field"><label for="u-name">Full name</label><input type="text" id="u-name" placeholder="Jordan Reyes" autocomplete="name"></div>'
        + '<div class="field"><label for="u-email">Email</label><input type="email" id="u-email" placeholder="jordan@example.com" autocomplete="email"></div>'
        + pwField("u-pw", "Password", 'placeholder="At least 8 characters" autocomplete="new-password"')
        + pwField("u-pw2", "Confirm password", 'autocomplete="new-password"')
        + '<div id="auth-msg"></div>'
        + '<button class="btn accent" data-act="do-signup">Create account</button>'
        + "</div>";
    } else {
      body = '<div class="auth-body">'
        + '<div class="field"><label for="l-email">Email</label><input type="email" id="l-email" autocomplete="username"></div>'
        + pwField("l-pw", "Password", 'autocomplete="current-password"')
        + '<div id="auth-msg"></div>'
        + '<button class="btn accent" data-act="do-signin">Sign in</button>'
        + "</div>";
    }

    var tabs = (setup || tab === "pending" || tab === "blocked" || tab === "waiting") ? "" : '<div class="auth-tabs">'
      + '<button data-act="auth-tab" data-tab="signin"' + (tab === "signin" ? ' aria-current="page"' : "") + ">Sign in</button>"
      + '<button data-act="auth-tab" data-tab="signup"' + (tab === "signup" ? ' aria-current="page"' : "") + ">Create an account</button>"
      + "</div>";

    root.innerHTML = '<div class="auth-shell"><div>'
      + '<div class="auth-card">' + top + tabs + body + "</div>"
      + buildLine()
      + "</div></div>";
  }

  function authMsg(text, kind) {
    var el = byId("auth-msg");
    if (el) el.innerHTML = '<div class="msg ' + (kind || "err") + '">' + esc(text) + "</div>";
  }

  /**
   * Sign-up and sign-in fail in ways that are nobody's fault and easy to act
   * on — a shared mail quota, a cooldown, a typo'd address. Raw Supabase
   * text ("email rate limit exceeded") reads like a broken site, so each one
   * is named plainly along with what to do about it.
   */
  function authError(err) {
    var m = String((err && (err.message || err.error_description)) || "");
    var code = (err && (err.code || err.error)) || "";

    /* The mail quota. Everyone signing up in the same hour shares it. */
    if (/email rate limit exceeded/i.test(m) || /over_email_send_rate_limit/i.test(code)) {
      return "Too many sign-ups have gone through in the last hour, so the confirmation email could not be sent. "
        + "This is a limit on our email service, not a problem with your details. Wait an hour and try again, "
        + "or ask Thrive to add you directly.";
    }
    /* Supabase's per-address cooldown, usually 60 seconds. */
    var wait = m.match(/after (\d+) seconds?/i);
    if (wait) {
      return "Give it " + wait[1] + " seconds and try again \u2014 there is a short wait between attempts on the same email.";
    }
    if (/rate limit|too many requests/i.test(m) || /429/.test(String(err && err.status))) {
      return "Too many attempts just now. Wait a minute and try again.";
    }
    if (/already registered|already been registered|User already/i.test(m)) {
      return "An account already uses that email. Sign in instead, or use Forgot password.";
    }
    if (/Email logins are disabled|Signups not allowed|signup_disabled/i.test(m)) {
      return "Sign-ups are switched off right now. Ask Thrive to let you in.";
    }
    if (/Password should be at least|weak.?password/i.test(m)) {
      return "That password is too short or too easy to guess. Use at least " + PW_MIN + " characters.";
    }
    if (/Invalid login/i.test(m)) {
      return "That email and password do not match an account.";
    }
    if (/Email not confirmed|email_not_confirmed/i.test(m)) {
      return "Check your inbox and click the confirmation link first, then sign in.";
    }
    if (/Unable to validate email|invalid format|is invalid/i.test(m)) {
      return "That email address does not look right. Check it and try again.";
    }
    if (/Failed to fetch|NetworkError|ERR_INTERNET/i.test(m)) {
      return "Cannot reach the server. Check your connection and try again.";
    }
    return m || "That did not work. Try again in a moment.";
  }

  /* A second click while the first request is still out produces a second
     account attempt, and the answer to that one is "already registered" —
     which reads as a bug to the person double-clicking. Hold the button. */
  var authBusy = false;
  function authLock(on, label) {
    authBusy = on;
    ["do-signin", "do-signup"].forEach(function (a) {
      var b = document.querySelector('[data-act="' + a + '"]');
      if (!b) return;
      b.disabled = on;
      if (on) {
        if (!b.getAttribute("data-label")) b.setAttribute("data-label", b.textContent);
        if (label) b.textContent = label;
      } else if (b.getAttribute("data-label")) {
        b.textContent = b.getAttribute("data-label");
        b.removeAttribute("data-label");
      }
    });
  }

  var PW_MIN = 8;

  /* Supabase owns the credential. These three just carry the answer back to
     the screen; nothing about a password is computed or stored here. */

  function doSignin() {
    if (authBusy) return;
    var email = normEmail(val("l-email")), pw = val("l-pw");
    if (!email || !pw) return authMsg("Enter your email and password.");
    authMsg("Signing in\u2026", "info");
    authLock(true, "Signing in\u2026");
    TCDB.auth.signIn(email, pw).then(function (r) {
      authLock(false);
      if (r.error) return authMsg(authError(r.error));
      /* onAuthStateChange picks it up from here: it loads the book and
         renders whichever desk this person is entitled to. */
    }).catch(function (e) { authLock(false); authMsg(authError(e)); });
  }

  /** Open signup. The database makes the profile, pending, every time. */
  function doSignup() {
    if (authBusy) return;
    var name = val("u-name"), email = normEmail(val("u-email")),
        pw = val("u-pw"), pw2 = val("u-pw2");
    if (!name) return authMsg("Enter your full name.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return authMsg("Enter a valid email address.");
    if (pw.length < PW_MIN) return authMsg("Choose a password of at least " + PW_MIN + " characters.");
    if (pw !== pw2) return authMsg("Those passwords do not match.");
    authMsg("Creating your account\u2026", "info");
    authLock(true, "Creating\u2026");
    TCDB.auth.signUp(email, pw, name).then(function (r) {
      authLock(false);
      if (r.error) return authMsg(authError(r.error));
      /* With email confirmation on there is no session yet; say so rather
         than dropping them on a blank screen. */
      if (!r.data || !r.data.session) {
        setUI("authTab", "pending");
        setUI("pendingEmail", email);
        render();
      }
    }).catch(function (e) { authLock(false); authMsg(authError(e)); });
  }

  /* =============================================================== SHELL */
  /* The commission grid and the roster live inside Settings — they configure
     the desk rather than report on it, and the rail stays short. */
  var OWNER_TABS = [
    ["overview", "Overview"], ["analytics", "Analytics"], ["producers", "Producers"],
    ["deals", "All deals"], ["pnl", "Profitability"],
    ["notifications", "Notifications"], ["settings", "Settings"]
  ];
  var AGENT_TABS = [["mydesk", "My desk"], ["myanalytics", "Analytics"], ["mycalls", "Daily calls"],
    ["mydeals", "My deals"], ["notifications", "Notifications"]];

  function tabsFor() { return isOwner() ? OWNER_TABS : AGENT_TABS; }
  /* Reached from the masthead rather than the rail — everyone needs it, but
     not often enough to spend a tab on it. */
  var OFF_RAIL = { account: 1 };
  function currentView() {
    var tabs = tabsFor();
    var cur = getUI("view", "");
    if (OFF_RAIL[cur]) return cur;
    for (var i = 0; i < tabs.length; i++) if (tabs[i][0] === cur) return cur;
    return tabs[0][0];
  }

  function navTabs() {
    var cur = currentView();
    var waiting = isOwner() ? pendingAgents().length : 0;
    var due = draftDue().length;
    return '<nav class="rail"><div class="rail-in">' + tabsFor().map(function (t) {
      var n = t[0] === "settings" ? waiting : t[0] === "notifications" ? due : 0;
      var badge = n ? '<span class="tab-badge">' + n + "</span>" : "";
      return '<button data-act="nav" data-view="' + t[0] + '"' + (cur === t[0] ? ' aria-current="page"' : "") + ">" + esc(t[1]) + badge + "</button>";
    }).join("") + "</div></nav>";
  }

  function masthead() {
    var m = me(), owner = isOwner();
    var due = draftDue().length;
    return '<header class="mast' + (owner ? " is-owner" : "") + '"><div class="mast-in">'
      + '<div class="wordmark">' + logoMark() + '<div class="lock">'
      + "<h1>" + esc(orgName()) + "</h1><p>" + (owner ? "Owner desk" : "LOA Producer Desk") + "</p></div></div>"
      + '<div class="mast-right">'
      /* Sits beside the contract chip and stays until the status moves. */
      + (due
          ? '<button class="alert-chip" data-act="nav" data-view="notifications" title="'
            + esc(due + " polic" + (due === 1 ? "y has" : "ies have") + " passed their draft date and still need a status") + '">'
            + '<i></i>' + due + " to update</button>"
          : "")
      + (owner
          ? '<span class="lvl-chip">AGENCY <b>' + esc(state.org.houseLevel) + "%</b></span>"
          : '<span class="lvl-chip">CONTRACT <b>' + esc(m.level) + "%</b></span>")
      + '<button class="whoami" data-act="nav" data-view="account" title="Your account and password">'
      + '<p class="eyebrow">' + (owner ? "Owner" : "Producer") + "</p><strong>" + esc(m.name) + "</strong></button>"
      + '<button class="btn ghost sm" data-act="signout" style="color:#C7D6E8;border-color:rgba(255,255,255,.22)">Sign out</button>'
      + "</div></div></header>";
  }

  function render() {
    var root = byId("root");
    if (!root) return;
    /* Having an account is not the same as being let in. Anyone whose
       profile is not active — pending, declined, deactivated — gets the
       auth shell and its explanation, never the desk. The database would
       hand them an empty book anyway; an empty desk would just be a
       confusing way to say "not yet". */
    var m = me();
    if (!m || m.status !== "active") { renderAuth(); return; }
    var view = currentView();
    var inner = view === "overview" ? viewOverview()
      : view === "analytics" ? viewAnalytics()
      : view === "myanalytics" ? viewMyAnalytics()
      : view === "producers" ? viewProducers()
      : view === "deals" ? viewAllDeals()
      : view === "pnl" ? viewPnl()
      : view === "notifications" ? viewNotifications()
      : view === "settings" ? viewSettings()
      : view === "account" ? viewAccount()
      : view === "mycalls" ? viewMyCalls()
      : view === "mydeals" ? viewMyDeals()
      : viewMyDesk();
    root.innerHTML = masthead() + navTabs() + '<main class="wrap">' + noticeBar() + inner + "</main>";
    refreshCalc();
  }

  /* ==================================================================== */
  /*                        PRODUCER DESK                                 */
  /* ==================================================================== */

  function viewMyDesk() {
    var m = me(), r = rangeBounds();
    var k = metrics([m.id], r.from, r.to);
    var recent = k.deals.slice().sort(function (a, b) { return b.date < a.date ? -1 : 1; }).slice(0, 8);

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p>"
      + "<h2>Your book</h2>"
      + '<p class="sub">Inbound calls in, policies out. You are paid ' + esc(m.level)
      + "% of the carrier advance on business that issues and pays — Thrive carries the marketing and the chargebacks.</p>"
      + "</div><div>" + rangeControls() + "</div></div>";

    h += '<div class="tiles t3">'
      + tile("Calls taken", intf(k.callsTaken), { foot: k.daysLogged + " day" + (k.daysLogged === 1 ? "" : "s") + " logged" })
      + tile("Deals closed", intf(k.written), { foot: k.daysLogged ? dec(k.written / k.daysLogged, 1) + " a day" : "Log a day to compare" })
      + tile("Close rate", k.callsTaken ? pct(k.closeRate, 1) : "\u2014", { tone: "key",
          foot: k.written ? "1 deal per " + dec(k.callsPerDeal, 1) + " calls" : "Deals \u00f7 calls taken" })
      + tile("Annualized premium", money(k.apWritten), { foot: k.written ? "Avg " + money(k.avgMp * 12) + " / deal" : "Monthly \u00d7 12" })
      + tile("Issued & paid", money(k.apPaid), { tone: "good",
          proj: money(k.apLive), foot: pct(k.placement, 0) + " of what you wrote" })
      /* A producer wants to know what is coming, not only what has landed.
         Projected is every deal of theirs still in play at their contract
         level; the headline stays what has actually paid. */
      + tile("Your commission", money(k.agentCommPaid), { tone: "good",
          proj: money(k.agentCommProj),
          foot: k.pending.length
            ? money(k.agentCommProj - k.agentCommPaid) + " more if all " + intf(k.pending.length) + " in underwriting pay"
            : "Paid business only" })
      + "</div>";

    /* Logging a day lives on the Daily calls tab; the desk is for reading. */
    h += '<div class="panel"><div class="panel-head"><h3>Recent deals</h3>'
      + '<button class="btn accent sm" data-act="nav" data-view="mydeals">Write a deal</button></div>'
      + '<div class="panel-body flush">' + dealsTable(recent, false, false) + "</div></div>";
    return h;
  }

  function callsForm(agentId, date, withPicker) {
    var row = null;
    state.calls.forEach(function (c) { if (c.agentId === agentId && c.date === date) row = c; });
    var d = row || { date: date, calls: "", note: "" };
    return '<form data-act="save-calls" data-agent="' + esc(agentId) + '">'
      + '<div class="grid g2">'
      + (withPicker ? '<div class="field"><label for="c-agent">Producer</label><select id="c-agent" data-act="callagent">' + agentOptions(agentId, false) + "</select></div>" : "")
      + '<div class="field"><label for="c-date">Date</label><input type="date" id="c-date" value="' + esc(d.date) + '" max="' + todayISO() + '" required></div>'
      + '<div class="field"><label for="c-calls">Inbound calls taken</label><input type="number" id="c-calls" min="0" step="1" inputmode="numeric" pattern="[0-9]*" data-act="calls-int" value="' + esc(d.calls) + '" required></div>'
      + '<div class="field"><label for="c-note">Notes</label><input type="text" id="c-note" value="' + esc(d.note || "") + '" placeholder="Phones slow after 2pm, three no-shows…"></div>'
      + "</div>"
      + (withPicker ? '<div id="c-cost" class="msg info mono" style="margin-top:14px"></div>' : "")
      + '<div class="row end" style="margin-top:14px">'
      + (row ? '<span class="hint" style="margin-right:auto">Already submitted for ' + esc(prettyDate(d.date)) + " — saving replaces it.</span>" : "")
      + '<button class="btn accent" type="submit">Submit daily calls</button></div>'
      + "</form>";
  }

  function viewMyCalls() {
    var m = me(), r = rangeBounds();
    var rows = state.calls.filter(function (c) { return c.agentId === m.id && inRange(c.date, r.from, r.to); })
      .sort(function (a, b) { return b.date < a.date ? -1 : 1; });
    var k = metrics([m.id], r.from, r.to);
    var dealsByDate = {};
    k.deals.forEach(function (d) { dealsByDate[d.date] = (dealsByDate[d.date] || 0) + 1; });

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>Daily calls</h2>"
      + '<p class="sub">Every inbound call you took, by day. This is the denominator for your close rate — log it even on a day you write nothing.</p></div>'
      + "<div>" + rangeControls() + "</div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>Submit today\u2019s numbers</h3>'
      + '<span class="note">Date, inbound calls, and a note if the day needs one.</span></div>'
      + '<div class="panel-body">' + callsForm(m.id, getUI("callDate", todayISO())) + "</div></div>";

    var body = rows.map(function (c) {
      var closed = dealsByDate[c.date] || 0;
      return "<tr>"
        + '<td class="mono">' + esc(prettyDate(c.date)) + "</td>"
        + '<td class="n">' + intf(c.calls) + "</td>"
        + '<td class="n">' + intf(closed) + "</td>"
        + '<td class="n">' + (closed ? dec(num(c.calls) / closed, 1) : "—") + "</td>"
        + '<td class="dim">' + esc(c.note || "") + "</td>"
        + '<td class="n"><button class="btn ghost sm" data-act="edit-day" data-date="' + esc(c.date) + '">Edit</button> '
        + '<button class="btn danger sm" data-act="del-day" data-id="' + esc(c.id) + '">Delete</button></td>'
        + "</tr>";
    }).join("");

    h += '<div class="panel"><div class="panel-head"><h3>Logged days</h3><span class="note">' + rows.length + " day" + (rows.length === 1 ? "" : "s") + " in range</span></div>"
      + '<div class="panel-body flush">'
      + (rows.length
        ? '<div class="tblwrap"><table class="data"><thead><tr><th>Date</th><th class="n">Calls</th><th class="n">Deals closed</th><th class="n">Calls / deal</th><th>Notes</th><th></th></tr></thead><tbody>'
          + body
          + '<tr class="total"><td>Total</td><td class="n">' + intf(k.callsTaken) + '</td><td class="n">' + intf(k.written) + '</td><td class="n">' + (k.written ? dec(k.callsPerDeal, 1) : "—") + "</td><td></td><td></td></tr>"
          + "</tbody></table></div>"
        : emptyState("No days logged yet", "Save a day above and it lands here."))
      + "</div></div>";
    return h;
  }

  function viewMyDeals() {
    var m = me(), r = rangeBounds();
    var fStatus = getUI("dealStatus", ""), q = getUI("dealSearch", "");
    var mine = state.deals.filter(function (d) {
      return d.agentId === m.id && inRange(d.date, r.from, r.to) && (!fStatus || d.status === fStatus);
    });
    var deals = mine.filter(function (d) { return dealMatches(d, q, false); })
      .sort(function (a, b) { return b.date < a.date ? -1 : 1; });

    var editing = getUI("editDeal", "");
    var editDeal = null;
    if (editing) state.deals.forEach(function (d) { if (d.id === editing && d.agentId === m.id) editDeal = d; });

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>My deals</h2>"
      + '<p class="sub">Everything you have written. Search for a deal to update its status as the carrier moves it — only “Issued &amp; paid” counts toward your commission, and “Paid out” tells you whether Thrive has settled it with you yet.</p></div>'
      + "<div>" + rangeControls() + "</div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>' + (editDeal ? "Edit deal" : "New deal") + "</h3></div>"
      + '<div class="panel-body">' + dealForm(editDeal) + "</div></div>";

    h += '<div class="panel"><div class="panel-body"><div class="filters top">'
      + searchField(mine.length, deals.length)
      + '<div class="field"><label for="f-dstatus">Status</label><select id="f-dstatus" data-act="dealstatus"><option value="">All statuses</option>' + statusOptions(fStatus) + "</select></div>"
      + "</div></div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>' + deals.length + " deal" + (deals.length === 1 ? "" : "s") + "</h3>"
      + '<span class="note">' + (q ? "Matching \u201c" + esc(q) + "\u201d" : "Newest first") + "</span></div>"
      + '<div class="panel-body flush">' + dealsTable(deals, false, false) + "</div></div>";
    return h;
  }

  /* ==================================================================== */
  /*                          SHARED: DEALS                               */
  /* ==================================================================== */

  /** Everything you might reasonably type to find a deal again. */
  function dealHaystack(d, withAgent) {
    var c = CARRIER_BY_ID[d.carrierId] || {};
    var bits = [d.client, d.policyNo, c.name, d.product, d.date, prettyDate(d.date),
                d.draftDate, d.draftDate ? prettyDate(d.draftDate) : "",
                statusOf(d.status).label, d.notes, "$" + num(d.mp).toFixed(2), num(d.mp).toFixed(0),
                d.paidOut ? "paid out" : "not paid out unpaid owed"];
    if (withAgent) bits.push((agentById(d.agentId) || {}).name);
    return bits.join(" \u2022 ").toLowerCase();
  }
  /** Every whitespace-separated term has to appear somewhere in the row. */
  function dealMatches(d, q, withAgent) {
    if (!q) return true;
    var hay = dealHaystack(d, withAgent);
    var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    for (var i = 0; i < terms.length; i++) if (hay.indexOf(terms[i]) < 0) return false;
    return true;
  }
  function searchField(total, shown) {
    var q = getUI("dealSearch", "");
    return '<div class="field searchbox"><label for="f-dsearch">Find a deal</label>'
      + '<input type="search" id="f-dsearch" data-act="dealsearch" value="' + esc(q)
      + '" placeholder="Client, policy number, carrier, date\u2026" autocomplete="off">'
      + (q
        ? '<span class="hint">' + shown + " of " + total + " deal" + (total === 1 ? "" : "s")
          + ' \u00b7 <button type="button" class="linkbtn" data-act="dealsearch-clear">Clear</button></span>'
        : '<span class="hint">Type any part of a client name, policy number, carrier or date.</span>')
      + "</div>";
  }

  /** Has the producer actually been handed their commission yet? Every deal
      starts at No, and only the owner can move it — the producer reads it. */
  function payoutCell(d, editable) {
    var yes = !!d.paidOut;
    var pill = '<span class="pill ' + (yes ? "good" : "bad") + '">' + (yes ? "Yes" : "No") + "</span>";
    if (!editable) return pill;
    return '<button class="pillbtn" data-act="toggle-paid" data-id="' + esc(d.id) + '" title="Mark commission '
      + (yes ? "unpaid" : "paid") + '">' + pill + "</button>";
  }

  function dealsTable(deals, showAgent, showHouse) {
    if (!deals.length) return emptyState("No deals in this range", "Write one and it lands here.");
    var owner = isOwner();
    var rows = deals.map(function (d) {
      var c = CARRIER_BY_ID[d.carrierId];
      var comm = agentCommOn(d);
      var spread = spreadOn(d);
      return "<tr>"
        + '<td class="mono nowrap">' + esc(prettyDate(d.date)) + "</td>"
        + (showAgent ? '<td class="who">' + esc((agentById(d.agentId) || {}).name || "\u2014") + "</td>" : "")
        + '<td class="who">' + esc(d.client || "\u2014") + "</td>"
        + "<td>" + esc(c ? c.name : d.carrierId) + "</td>"
        + '<td class="dim">' + esc(d.product || "\u2014") + "</td>"
        + '<td class="n">' + money(d.ap) + "</td>"
        + '<td class="n">' + (d.agentPct ? pct(d.agentPct, 0) : "\u2014") + "</td>"
        + '<td class="n">' + money(comm) + "</td>"
        + '<td class="ctr">' + payoutCell(d, owner) + "</td>"
        + (showHouse ? '<td class="n">' + money(spread) + "</td>" : "")
        + "<td>" + statusPill(d.status) + "</td>"
        + '<td class="mono nowrap">' + esc(d.draftDate ? prettyDate(d.draftDate) : "\u2014") + "</td>"
        + '<td class="mono dim nowrap">' + esc(d.policyNo || "\u2014") + "</td>"
        + '<td class="n"><button class="btn ghost sm" data-act="edit-deal" data-id="' + esc(d.id) + '">Edit</button></td>'
        + "</tr>";
    }).join("");

    var totComm = deals.reduce(function (t, d) { return t + agentCommOn(d); }, 0);
    var totSpread = deals.reduce(function (t, d) { return t + spreadOn(d); }, 0);
    var owed = deals.reduce(function (t, d) {
      return t + (statusOf(d.status).group === "paid" && !d.paidOut ? agentCommOn(d) : 0);
    }, 0);

    return '<div class="tblwrap"><table class="data"><thead><tr>'
      + "<th>Date</th>" + (showAgent ? "<th>Producer</th>" : "")
      + '<th>Client</th><th>Carrier</th><th>Product</th>'
      + '<th class="n">Annualized</th><th class="n">Comp %</th><th class="n">Commission</th>'
      + '<th class="ctr">Paid out</th>'
      + (showHouse ? '<th class="n">House spread</th>' : "")
      + "<th>Status</th><th>Draft date</th><th>Policy #</th><th></th>"
      + "</tr></thead><tbody>" + rows
      + '<tr class="total"><td>Total</td>' + (showAgent ? "<td></td>" : "")
      + "<td>" + deals.length + " deal" + (deals.length === 1 ? "" : "s") + "</td><td></td><td></td>"
      + '<td class="n">' + money(sumBy(deals, "ap")) + '</td><td></td><td class="n">' + money(totComm) + "</td>"
      + '<td class="ctr">' + (owed > 0 ? '<span class="dim nowrap">' + money(owed) + " owed</span>" : "") + "</td>"
      + (showHouse ? '<td class="n">' + money(totSpread) + "</td>" : "")
      + "<td></td><td></td><td></td><td></td></tr>"
      + "</tbody></table></div>";
  }

  function dealForm(deal) {
    var m = me(), owner = isOwner();
    var d = deal || {
      id: "", agentId: owner ? "" : m.id, date: todayISO(), client: "", carrierId: "", product: "",
      mp: "", faceAmount: "", status: "underwriting", policyNo: "", notes: "",
      agentPct: "", housePct: "", paidOut: false, draftDate: ""
    };
    var prods = productsOf(d.carrierId);
    var prodSel = '<select id="d-product" data-act="product"' + (prods.length ? "" : " disabled") + ">"
      + '<option value="">' + (d.carrierId ? (prods.length ? "Select product…" : "No grid on file for this carrier") : "Pick a carrier first") + "</option>"
      + prods.map(function (p) { return '<option value="' + esc(p.name) + '"' + (d.product === p.name ? " selected" : "") + ">" + esc(p.name) + "</option>"; }).join("")
      + "</select>";

    return '<form data-act="save-deal" data-id="' + esc(d.id) + '">'
      + '<div class="grid g2">'
      + (owner ? '<div class="field"><label for="d-agent">Writing producer</label><select id="d-agent" data-act="dealagentpick" required><option value="">Select producer…</option>' + agentOptions(d.agentId, false) + "</select></div>" : "")
      + '<div class="field"><label for="d-date">Date written</label><input type="date" id="d-date" value="' + esc(d.date) + '" required></div>'
      + '<div class="field"><label for="d-client">Client name</label><input type="text" id="d-client" value="' + esc(d.client) + '" placeholder="Doris Whitfield" required></div>'
      + '<div class="field"><label for="d-carrier">Carrier</label><select id="d-carrier" data-act="carrier" required>' + carrierOptions(d.carrierId) + "</select></div>"
      + '<div class="field"><label for="d-product">Product</label>' + prodSel + "</div>"
      + '<div class="field"><label for="d-mp">Monthly premium</label><input type="number" id="d-mp" min="0" step="0.01" data-act="recalc" value="' + esc(d.mp) + '" required></div>'
      + '<div class="field"><label for="d-face">Base amount</label><input type="number" id="d-face" min="0" step="1" value="' + esc(d.faceAmount) + '"></div>'
      + '<div class="field"><label for="d-status">Status</label><select id="d-status">' + statusOptions(d.status) + "</select></div>"
      + '<div class="field"><label for="d-policy">Policy number</label><input type="text" id="d-policy" value="' + esc(d.policyNo) + '"></div>'
      + '<div class="field"><label for="d-draft">Policy draft date</label><input type="date" id="d-draft" value="' + esc(d.draftDate || "") + '"><span class="hint">The day the carrier pulls first premium.</span></div>'
      + '<div class="field"><label for="d-paid">Agent paid</label>'
      + (owner
          ? '<select id="d-paid">'
            + '<option value="0"' + (d.paidOut ? "" : " selected") + ">No</option>"
            + '<option value="1"' + (d.paidOut ? " selected" : "") + ">Yes</option>"
            + '</select><span class="hint">Whether the producer has been handed this commission. Only you can set it.</span>'
          : '<select disabled aria-readonly="true"><option>' + (d.paidOut ? "Yes" : "No") + "</option></select>"
            + '<span class="hint">Set by Thrive when the commission is actually paid out.</span>')
      + "</div>"
      + (owner ? '<div class="field"><label for="d-apct">Producer comp %</label><input type="number" id="d-apct" min="0" max="100" step="0.5" data-act="recalc" value="' + esc(d.agentPct) + '"><span class="hint">Defaults to the producer’s contract level. Override only if you paid something else.</span></div>' : "")
      + (owner ? '<div class="field"><label for="d-hpct">Agency comp %</label><input type="number" id="d-hpct" min="0" step="0.5" data-act="recalc" value="' + esc(d.housePct) + '"><span class="hint">From the carrier grid at ' + esc(state.org.houseLevel) + "%.</span></div>" : "")
      + "</div>"
      + '<div class="field" style="margin-top:14px"><label for="d-notes">Notes</label><textarea id="d-notes" placeholder="Draft date, bank info pending, replacement…">' + esc(d.notes) + "</textarea></div>"
      + '<div id="d-calc" class="msg info mono" style="margin-top:14px"></div>'
      + '<div class="row end" style="margin-top:14px">'
      + (d.id ? '<button class="btn danger" type="button" data-act="del-deal" data-id="' + esc(d.id) + '">Delete deal</button>' : "")
      + (d.id ? '<button class="btn ghost" type="button" data-act="cancel-edit">Cancel</button>' : "")
      + '<button class="btn accent" type="submit">' + (d.id ? "Save changes" : "Add deal") + "</button></div>"
      + "</form>";
  }

  /** Live math under the deal form, and the marketing line under the calls form. */
  function refreshCalc() {
    var box = byId("d-calc");
    if (box) {
      var mp = num(val("d-mp")), ap = mp * 12;
      var agent = byId("d-agent") ? agentById(byId("d-agent").value) : me();
      var apct = byId("d-apct") ? num(val("d-apct")) : compPctFor(agent || me(), val("d-carrier"), val("d-product"));
      var advPct = advanceRate() * 100, adv = ap * advanceRate();
      var comm = adv * apct / 100;
      var txt = money(mp, 2) + "/mo  \u00d7  12  =  " + money(ap) + " annualized"
        + "  \u00d7  " + dec(advPct, 0) + "% advance  =  " + money(adv, 2)
        + "  \u00d7  " + (apct || 0) + "%  =  " + money(comm, 2) + " to the producer";
      if (byId("d-hpct")) {
        var hp = num(val("d-hpct"));
        if (hp > 0) {
          var hc = adv * hp / 100;
          txt += "   \u2502   agency " + money(hc, 2) + "   \u2502   spread " + money(hc - comm, 2);
        }
      }
      box.textContent = txt;
    }
    /* What Thrive pays for an inbound call is owner-only. The element only
       renders on the owner's calls form; the role check keeps it that way. */
    var cbox = isOwner() ? byId("c-cost") : null;
    if (cbox) {
      var n = num(val("c-calls"));
      cbox.textContent = intf(n) + " call" + (n === 1 ? "" : "s") + "  ×  " + money(costPerCall()) + "  =  " + money(n * costPerCall()) + " in marketing";
    }
  }

  /* ==================================================================== */
  /*                            OWNER DESK                                */
  /* ==================================================================== */

  function viewOverview() {
    var r = rangeBounds();
    var ids = producerIds();
    var k = metrics(ids, r.from, r.to);
    var producers = activeAgents().filter(function (a) { return a.role !== "admin"; });
    var logging = producers.filter(function (a) {
      var pk = metrics([a.id], r.from, r.to);
      return pk.callsTaken > 0 || pk.written > 0;
    }).length;
    var profitable = k.net >= 0;

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>The floor</h2>"
      + '<p class="sub">Every inbound call costs ' + money(costPerCall()) + ". The question this page answers is how many of them turn into premium that actually pays.</p></div>"
      + "<div>" + rangeControls() + "</div></div>";

    h += '<div class="tiles">'
      + tile("Calls taken", intf(k.callsTaken), { foot: money(k.marketingCost) + " in marketing" })
      + tile("Deals closed", intf(k.written), { foot: k.written ? money(k.costPerDeal) + " of calls each" : "No deals yet" })
      + tile("Close rate", k.callsTaken ? pct(k.closeRate, 1) : "\u2014", { tone: "key",
          foot: k.written ? "1 deal per " + dec(k.callsPerDeal, 1) + " calls" : "Deals \u00f7 calls taken" })
      + tile("Issued & paid", money(k.apPaid), { tone: "good",
          proj: money(k.apLive),
          foot: k.paid.length + " polic" + (k.paid.length === 1 ? "y" : "ies") + " \u00b7 " + pct(k.placement, 0) + " placement" })
      + "</div>";

    /* The money the owner actually asked to see, in the order it is earned.
       Each tile shows what has actually paid, with what the live book is
       projected to pay underneath it — the two questions are always asked
       together, so they belong on the same tile. */
    h += '<div class="tiles" style="margin-top:12px">'
      + tile("Gross commission", money(k.houseGrossPaid), { tone: "key",
          proj: money(k.houseGrossProj), foot: "Carriers paid Thrive on " + money(k.advPaid) + " advanced" })
      + tile("Agent commission", money(k.agentCommPaid), { tone: "warn",
          proj: money(k.agentCommProj), foot: "Out to producers on " + k.paid.length + " placed deal" + (k.paid.length === 1 ? "" : "s") })
      + tile("Marketing", money(k.marketingCost), { tone: "warn",
          foot: intf(k.callsTaken) + " inbound calls at " + money(costPerCall()) + " \u00b7 same either way" })
      + tile("Total Thrive commission", money(k.net), { tone: profitable ? "good" : "bad", sign: profitable ? "pos" : "neg",
          proj: money(k.netProj), foot: "After producers and marketing" })
      + "</div>";

    h += '<div class="panel"><div class="panel-head"><h3>Where the commission goes</h3>'
      + '<span class="note">On the ' + dec(advanceRate() * 100, 0) + '% advance \u00b7 projected = every live deal, actual = issued &amp; paid</span></div>'
      + '<div class="panel-body flush">' + commissionLadder(k) + "</div></div>";

    h += '<div class="tiles" style="margin-top:18px">'
      + tile("Monthly premium", money(k.mpWritten), { foot: "Avg " + money(k.avgMp) + " / deal" })
      + tile("Close rate on paid", k.callsTaken ? pct(ratio(k.paid.length, k.callsTaken), 1) : "\u2014", { tone: k.paid.length ? "good" : "",
          foot: k.paid.length ? money(k.costPerPaid) + " a paid deal" : "Nothing paid yet" })
      + tile("Producers on the board", intf(logging), { foot: "of " + producers.length + " active" })
      + tile("Return on marketing", k.marketingCost > 0 ? pct(k.roi, 0) : "\u2014", { tone: profitable ? "good" : "bad",
          foot: k.marketingCost > 0 ? money(k.net) + " on " + money(k.marketingCost) : "Log calls to see this" })
      + "</div>";

    h += producerTable(r, false);
    return h;
  }

  /** Gross commission down to net, one line per step, in two columns.
      Projected is the whole live book — what these deals pay if they all
      issue. Actual is what has issued and paid so far. The gap between the
      columns is the pipeline, which is the thing that was invisible before:
      six deals written on Monday showed as nothing until the carrier drafted
      them. Every figure still traces back to premium x advance x rate. */
  function commissionLadder(k) {
    var lines = [
      ["Gross commission",
       "Carrier commission at Thrive\u2019s " + esc(state.org.houseLevel) + "% on the "
         + dec(advanceRate() * 100, 0) + "% advance",
       k.houseGrossProj, k.houseGrossPaid, ""],
      ["Agent commission",
       "Out to producers on " + k.live.length + " live deal" + (k.live.length === 1 ? "" : "s")
         + ", " + k.paid.length + " of them paid",
       -k.agentCommProj, -k.agentCommPaid, ""],
      ["Marketing",
       intf(k.callsTaken) + " inbound calls at " + money(costPerCall())
         + " \u2014 spent either way, so it does not move",
       -k.marketingCost, -k.marketingCost, ""],
      ["Total Thrive commission", "What the agency keeps after both", k.netProj, k.net, "total"]
    ];
    var colFor = function (v, total) {
      return total ? (v >= 0 ? "var(--good)" : "var(--bad)") : v < 0 ? "var(--bad)" : "var(--ink)";
    };
    return '<div class="tblwrap"><table class="data ladder">'
      + '<thead><tr><th></th><th class="n">Projected</th><th class="n">Actual</th></tr></thead><tbody>'
      + lines.map(function (l) {
        var total = l[4] === "total";
        var w = total ? ";font-weight:700" : "";
        return "<tr" + (total ? ' class="total"' : "") + "><td><strong>" + esc(l[0])
          + '</strong><div class="dim">' + esc(l[1]) + "</div></td>"
          + '<td class="n proj" style="color:' + colFor(l[2], total) + w + '">' + money(l[2], 2) + "</td>"
          + '<td class="n" style="color:' + colFor(l[3], total) + w + '">' + money(l[3], 2) + "</td></tr>";
      }).join("")
      + "</tbody></table></div>"
      + '<div class="ladder-note">'
      + (k.live.length
          ? "<strong>" + pct(k.realized, 0) + "</strong> of the projected commission has landed. "
            + (k.pending.length
                ? intf(k.pending.length) + " deal" + (k.pending.length === 1 ? "" : "s")
                  + " still in underwriting, worth " + money(k.netPipe) + " to Thrive if "
                  + (k.pending.length === 1 ? "it pays" : "they all pay") + "."
                : "Nothing left in underwriting \u2014 the two columns have met.")
          : "No live business in this range.")
      + (k.lost.length
          ? " " + intf(k.lost.length) + " deal" + (k.lost.length === 1 ? "" : "s")
            + " fell off and " + (k.lost.length === 1 ? "is" : "are") + " in neither column."
          : "")
      + "</div>";
  }

  function producerTable(r, detailed) {
    /* Owners appear only once they have actually written or taken calls —
       an idle owner row is noise on a floor report. */
    var rows = activeAgents().map(function (a) {
      return { a: a, k: metrics([a.id], r.from, r.to) };
    }).filter(function (x) {
      return x.a.role !== "admin" || x.k.callsTaken > 0 || x.k.written > 0;
    }).sort(function (x, y) { return y.k.apPaid - x.k.apPaid || y.k.apWritten - x.k.apWritten; });
    if (!rows.length) return "";
    var top = Math.max.apply(null, rows.map(function (x) { return x.k.apWritten; }).concat([1]));
    var team = metrics(producerIds(), r.from, r.to);

    var body = rows.map(function (x) {
      var a = x.a, k = x.k;
      var w = Math.round(ratio(k.apWritten, top));
      return "<tr>"
        + '<td class="who">' + esc(a.name) + (a.role === "admin" ? ' <span class="pill key">Owner</span>' : "") + '<div class="dim">' + esc(a.email) + "</div></td>"
        + '<td class="n">' + esc(a.level) + "%</td>"
        + '<td class="n">' + intf(k.callsTaken) + "</td>"
        + '<td class="n">' + intf(k.written) + "</td>"
        + '<td class="n">' + (k.written ? dec(k.callsPerDeal, 1) : "—") + "</td>"
        + '<td class="n">' + pct(k.closeRate, 1) + "</td>"
        + '<td class="n">' + money(k.mpWritten) + '<div class="bar-mini" style="margin-top:4px"><i style="width:' + w + '%"></i></div></td>'
        + '<td class="n">' + money(k.avgMp) + "</td>"
        + '<td class="n">' + money(k.apPaid) + "</td>"
        + '<td class="n">' + pct(k.placement, 0) + "</td>"
        + '<td class="n">' + money(k.agentCommPaid) + "</td>"
        + '<td class="n proj">' + money(k.agentCommProj) + "</td>"
        + (detailed ? '<td class="n" style="color:' + (k.net >= 0 ? "var(--good)" : "var(--bad)") + ';font-weight:700">' + money(k.net) + "</td>" : "")
        + "</tr>";
    }).join("");

    return '<div class="panel"><div class="panel-head"><h3>Producers</h3><span class="note">Ranked by premium that paid · projected comp is their whole live book</span></div>'
      + '<div class="panel-body flush"><div class="tblwrap"><table class="data ladder"><thead><tr>'
      + '<th>Producer</th><th class="n">Level</th><th class="n">Calls</th><th class="n">Deals</th><th class="n">Calls / deal</th><th class="n">Close %</th>'
      + '<th class="n">Monthly prem.</th><th class="n">Avg deal</th><th class="n">AP paid</th><th class="n">Placement</th>'
      + '<th class="n">Their comp</th><th class="n">Projected</th>'
      + (detailed ? '<th class="n">Net to house</th>' : "")
      + "</tr></thead><tbody>" + body
      + '<tr class="total"><td>Floor</td><td class="n">—</td><td class="n">' + intf(team.callsTaken) + '</td><td class="n">' + intf(team.written)
      + '</td><td class="n">' + (team.written ? dec(team.callsPerDeal, 1) : "—") + '</td><td class="n">' + pct(team.closeRate, 1)
      + '</td><td class="n">' + money(team.mpWritten) + '</td><td class="n">' + money(team.avgMp) + '</td><td class="n">' + money(team.apPaid)
      + '</td><td class="n">' + pct(team.placement, 0) + '</td><td class="n">' + money(team.agentCommPaid) + "</td>"
      + '<td class="n proj">' + money(team.agentCommProj) + "</td>"
      + (detailed ? '<td class="n">' + money(team.net) + "</td>" : "")
      + "</tr></tbody></table></div></div></div>";
  }

  function viewProducers() {
    var r = rangeBounds();
    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>Producers</h2>"
      + '<p class="sub">Calls per deal is the number that matters here: at ' + money(costPerCall())
      + " a call, a producer who closes one in eight costs half what one who closes one in sixteen does.</p></div>"
      + "<div>" + rangeControls() + "</div></div>";
    h += producerTable(r, true);

    var who = getUI("callAgent", "") || (state.agents[0] || {}).id || "";
    if (!agentById(who)) who = (state.agents[0] || {}).id || "";
    if (who) {
      h += '<div class="panel"><div class="panel-head"><h3>Log a day for a producer</h3>'
        + '<span class="note">Producers log their own from their desk — this is for catching up a missed day.</span></div>'
        + '<div class="panel-body">' + callsForm(who, getUI("callDate", todayISO()), true) + "</div></div>";
    }

    /* Per-producer daily call log, so the owner can see the floor day by day */
    var rows = state.calls.filter(function (c) { return inRange(c.date, r.from, r.to); })
      .sort(function (a, b) { return b.date < a.date ? -1 : (b.date > a.date ? 1 : 0); });
    var dealsByKey = {};
    state.deals.forEach(function (d) {
      if (!inRange(d.date, r.from, r.to)) return;
      var key = d.agentId + "|" + d.date;
      dealsByKey[key] = (dealsByKey[key] || 0) + 1;
    });

    h += '<div class="panel"><div class="panel-head"><h3>Call log</h3><span class="note">' + rows.length + " day" + (rows.length === 1 ? "" : "s") + " logged across the floor</span></div>"
      + '<div class="panel-body flush">'
      + (rows.length
        ? '<div class="tblwrap"><table class="data"><thead><tr><th>Date</th><th>Producer</th><th class="n">Calls</th><th class="n">Cost</th><th class="n">Deals</th><th class="n">Calls / deal</th><th>Notes</th></tr></thead><tbody>'
          + rows.map(function (c) {
            var closed = dealsByKey[c.agentId + "|" + c.date] || 0;
            return "<tr><td class=\"mono\">" + esc(prettyDate(c.date)) + "</td>"
              + '<td class="who">' + esc((agentById(c.agentId) || {}).name || "—") + "</td>"
              + '<td class="n">' + intf(c.calls) + "</td>"
              + '<td class="n">' + money(num(c.calls) * costPerCall()) + "</td>"
              + '<td class="n">' + intf(closed) + "</td>"
              + '<td class="n">' + (closed ? dec(num(c.calls) / closed, 1) : "—") + "</td>"
              + '<td class="dim">' + esc(c.note || "") + "</td></tr>";
          }).join("")
          + "</tbody></table></div>"
        : emptyState("No calls logged yet", "Producers log their own days from their desk."))
      + "</div></div>";
    return h;
  }

  function viewAllDeals() {
    var r = rangeBounds();
    var fAgent = getUI("dealAgent", ""), fStatus = getUI("dealStatus", ""),
        fCarrier = getUI("dealCarrier", ""), q = getUI("dealSearch", "");
    var ids = fAgent ? [fAgent] : producerIds();
    var setOf = {}; ids.forEach(function (i) { setOf[i] = 1; });
    var scoped = state.deals.filter(function (d) {
      if (!setOf[d.agentId] || !inRange(d.date, r.from, r.to)) return false;
      if (fStatus && d.status !== fStatus) return false;
      if (fCarrier && d.carrierId !== fCarrier) return false;
      return true;
    });
    var deals = scoped.filter(function (d) { return dealMatches(d, q, true); })
      .sort(function (a, b) { return b.date < a.date ? -1 : 1; });

    var editing = getUI("editDeal", "");
    var editDeal = null;
    if (editing) state.deals.forEach(function (d) { if (d.id === editing) editDeal = d; });

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>All deals</h2>"
      + '<p class="sub">The whole book. Search it, write a deal on any producer’s behalf, and click a “Paid out” cell to mark a commission settled.</p></div>'
      + "<div>" + rangeControls() + "</div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>' + (editDeal ? "Edit deal" : "New deal") + "</h3></div>"
      + '<div class="panel-body">' + dealForm(editDeal) + "</div></div>";

    h += '<div class="panel"><div class="panel-body"><div class="filters top">'
      + searchField(scoped.length, deals.length)
      + '<div class="field"><label for="f-dagent">Producer</label><select id="f-dagent" data-act="dealagent">' + agentOptions(fAgent, true) + "</select></div>"
      + '<div class="field"><label for="f-dstatus">Status</label><select id="f-dstatus" data-act="dealstatus"><option value="">All statuses</option>' + statusOptions(fStatus) + "</select></div>"
      + '<div class="field"><label for="f-dcarrier">Carrier</label><select id="f-dcarrier" data-act="dealcarrier"><option value="">All carriers</option>'
      + CARRIERS.map(function (c) { return '<option value="' + esc(c.id) + '"' + (fCarrier === c.id ? " selected" : "") + ">" + esc(c.name) + "</option>"; }).join("")
      + "</select></div></div></div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>' + deals.length + " deal" + (deals.length === 1 ? "" : "s") + "</h3>"
      + '<span class="note">' + (q ? "Matching \u201c" + esc(q) + "\u201d" : "Newest first") + "</span></div>"
      + '<div class="panel-body flush">' + dealsTable(deals, !fAgent, true) + "</div></div>";
    return h;
  }

  function carrierPanel(deals) {
    var agg = {};
    deals.forEach(function (d) {
      var k = agg[d.carrierId] || (agg[d.carrierId] = { n: 0, mp: 0, ap: 0, paid: 0, apPaid: 0, lost: 0, spread: 0 });
      k.n++; k.mp += num(d.mp); k.ap += num(d.ap);
      var g = statusOf(d.status).group;
      if (g === "paid") { k.paid++; k.apPaid += num(d.ap); k.spread += spreadOn(d); }
      if (g === "lost") k.lost++;
    });
    var list = Object.keys(agg).map(function (id) {
      return { id: id, name: (CARRIER_BY_ID[id] || {}).name || id, k: agg[id] };
    }).sort(function (a, b) { return b.k.apPaid - a.k.apPaid || b.k.ap - a.k.ap; });
    if (!list.length) return "";

    var rows = list.map(function (x) {
      var p = ratio(x.k.apPaid, x.k.ap);
      return "<tr><td class=\"who\">" + esc(x.name) + "</td>"
        + '<td class="n">' + intf(x.k.n) + "</td>"
        + '<td class="n">' + money(x.k.mp) + "</td>"
        + '<td class="n">' + money(x.k.ap) + "</td>"
        + '<td class="n">' + intf(x.k.paid) + "</td>"
        + '<td class="n">' + money(x.k.apPaid) + "</td>"
        + '<td class="n">' + pct(p, 0) + '<div class="bar-mini" style="margin-top:4px"><i class="good" style="width:' + Math.round(p) + '%"></i></div></td>'
        + '<td class="n">' + intf(x.k.lost) + "</td>"
        + '<td class="n">' + money(x.k.spread) + "</td></tr>";
    }).join("");
    return '<div class="panel"><div class="panel-head"><h3>By carrier</h3><span class="note">Which paper actually issues and pays</span></div>'
      + '<div class="panel-body flush"><div class="tblwrap"><table class="data"><thead><tr><th>Carrier</th><th class="n">Deals</th><th class="n">Monthly</th><th class="n">Annualized</th><th class="n">Paid</th><th class="n">AP paid</th><th class="n">Placement</th><th class="n">Fell off</th><th class="n">House spread</th></tr></thead><tbody>'
      + rows + "</tbody></table></div></div></div>";
  }

  function viewPnl() {
    var r = rangeBounds();
    var k = metrics(producerIds(), r.from, r.to);
    var profitable = k.net >= 0;
    var breakeven = k.paid.length ? k.spreadPaid / k.paid.length : 0;

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>Is the program making money?</h2>"
      + '<p class="sub">You buy the calls at ' + money(costPerCall()) + " each and collect at Thrive’s "
      + esc(state.org.houseLevel) + "% contract on business that issues and pays. Producer commission and marketing come out of that.</p></div>"
      + "<div>" + rangeControls() + "</div></div>";

    h += '<div class="tiles t3">'
      + tile("Gross commission", money(k.houseGrossPaid), { tone: "key",
          proj: money(k.houseGrossProj), foot: "On " + money(k.apPaid) + " placed AP" })
      + tile("Agent commission", money(k.agentCommPaid), {
          proj: money(k.agentCommProj), foot: k.paid.length + " placed deal" + (k.paid.length === 1 ? "" : "s") })
      + tile("Marketing", money(k.marketingCost), { tone: "warn", foot: intf(k.callsTaken) + " calls at " + money(costPerCall()) })
      + tile("Total Thrive commission", money(k.net), { tone: profitable ? "good" : "bad", sign: profitable ? "pos" : "neg",
          proj: money(k.netProj), foot: profitable ? "In the black" : "In the red" })
      + tile("Return on marketing", k.marketingCost > 0 ? pct(k.roi, 0) : "—", { tone: profitable ? "good" : "bad", sign: profitable ? "pos" : "neg",
          proj: k.marketingCost > 0 ? pct(ratio(k.netProj, k.marketingCost), 0) : "",
          foot: k.marketingCost > 0 ? money(k.net) + " on " + money(k.marketingCost) : "Log calls to see this" })
      + tile("Spread per placed deal", k.paid.length ? money(breakeven) : "—", { foot: k.paid.length ? "Covers " + dec(breakeven / Math.max(costPerCall(), 1), 0) + " calls" : "Nothing paid yet" })
      + "</div>";

    /* Two columns, same as the owner desk: what the live book projects, and
       what has actually issued and paid. */
    var projPos = k.netProj >= 0;
    var lines = [
      ["Gross commission", k.houseGrossProj, k.houseGrossPaid],
      ["Less agent commission", -k.agentCommProj, -k.agentCommPaid],
      ["Less marketing (" + intf(k.callsTaken) + " inbound calls)", -k.marketingCost, -k.marketingCost]
    ];
    h += '<div class="panel"><div class="panel-head"><h3>Program P&amp;L</h3>'
      + '<span class="note">Projected = every live deal · actual = issued and paid</span></div>'
      + '<div class="panel-body flush"><div class="tblwrap"><table class="data ladder">'
      + '<thead><tr><th></th><th class="n">Projected</th><th class="n">Actual</th></tr></thead><tbody>'
      + lines.map(function (l) {
        return "<tr><td>" + l[0] + "</td>"
          + '<td class="n proj" style="color:' + (l[1] < 0 ? "var(--bad)" : "var(--ink)") + '">' + money(l[1], 2) + "</td>"
          + '<td class="n" style="color:' + (l[2] < 0 ? "var(--bad)" : "var(--ink)") + '">' + money(l[2], 2) + "</td></tr>";
      }).join("")
      + '<tr class="total"><td>Total Thrive commission</td>'
      + '<td class="n proj" style="color:' + (projPos ? "var(--good)" : "var(--bad)") + '">' + money(k.netProj, 2) + "</td>"
      + '<td class="n" style="color:' + (profitable ? "var(--good)" : "var(--bad)") + '">' + money(k.net, 2) + "</td></tr>"
      + "</tbody></table></div>"
      + '<div class="ladder-note">'
      + (k.pending.length
          ? intf(k.pending.length) + " deal" + (k.pending.length === 1 ? "" : "s") + " still in underwriting. "
            + "If " + (k.pending.length === 1 ? "it pays" : "they all pay") + ", Thrive keeps another <strong>"
            + money(k.netPipe) + "</strong> on marketing already spent."
          : "Nothing is in underwriting, so the projection and the actuals agree.")
      + "</div></div></div>";

    var rows = activeAgents().map(function (a) { return { a: a, k: metrics([a.id], r.from, r.to) }; })
      .filter(function (x) { return x.a.role !== "admin" || x.k.callsTaken > 0 || x.k.written > 0; })
      .sort(function (x, y) { return y.k.net - x.k.net; });

    h += '<div class="panel"><div class="panel-head"><h3>Contribution by producer</h3><span class="note">Spread on their placed business, less the calls they burned</span></div>'
      + '<div class="panel-body flush">'
      + (rows.length ? '<div class="tblwrap"><table class="data"><thead><tr><th>Producer</th><th class="n">Level</th><th class="n">Calls</th><th class="n">AP paid</th><th class="n">Gross comm.</th><th class="n">Agent comm.</th><th class="n">Spread</th><th class="n">Marketing</th><th class="n">Net</th><th class="n">ROI</th></tr></thead><tbody>'
        + rows.map(function (x) {
          var pos = x.k.net >= 0;
          return "<tr><td class=\"who\">" + esc(x.a.name) + "</td>"
            + '<td class="n">' + esc(x.a.level) + "%</td>"
            + '<td class="n">' + intf(x.k.callsTaken) + "</td>"
            + '<td class="n">' + money(x.k.apPaid) + "</td>"
            + '<td class="n">' + money(x.k.houseGrossPaid) + "</td>"
            + '<td class="n">' + money(x.k.agentCommPaid) + "</td>"
            + '<td class="n">' + money(x.k.spreadPaid) + "</td>"
            + '<td class="n">' + money(x.k.marketingCost) + "</td>"
            + '<td class="n" style="color:' + (pos ? "var(--good)" : "var(--bad)") + ';font-weight:700">' + money(x.k.net) + "</td>"
            + '<td class="n">' + (x.k.marketingCost > 0 ? pct(x.k.roi, 0) : "—") + "</td></tr>";
        }).join("")
        + "</tbody></table></div>"
        : emptyState("Nothing to weigh yet", "Once deals are marked issued and paid, contribution shows up here."))
      + "</div></div>";

    var bestSpread = k.pending.reduce(function (t, d) { return t + spreadOn(d); }, 0);
    h += '<div class="panel"><div class="panel-head"><h3>Pipeline</h3><span class="note">Not counted above — nothing is money until it pays</span></div>'
      + '<div class="panel-body"><div class="tiles">'
      + tile("Open AP", money(k.apPending), { tone: "warn", foot: k.pending.length + " deal" + (k.pending.length === 1 ? "" : "s") })
      + tile("Spread if it all places", money(bestSpread), { foot: "Best case" })
      + tile("At current placement", money(bestSpread * (k.placement / 100)), { foot: pct(k.placement, 0) + " placement" })
      + tile("Already fell off", money(k.apLost), { tone: "bad", foot: k.lost.length + " deal" + (k.lost.length === 1 ? "" : "s") })
      + "</div></div></div>";
    return h;
  }

  /* =============================================================== ROSTER */
  function pendingAgents() {
    return state.agents.filter(function (a) { return a.status === "pending"; })
      .sort(function (x, y) { return (x.appliedOn || "") < (y.appliedOn || "") ? -1 : 1; });
  }

  /** The roster, the approval queue and the join instructions. Lives inside
      Settings rather than on a tab of its own — who is on the floor and what
      they are contracted at is configuration, not a daily report. */
  function rosterSection() {
    var pend = pendingAgents();
    var roster = state.agents.filter(function (a) { return a.status !== "pending"; });

    var h = sectionHead("Roster", "Agents & approvals",
      "Producers create their own accounts from the sign-in page. Nobody can log in until you approve them here — set their contract level as you do.");

    /* --- approval queue ------------------------------------------------ */
    h += '<div class="panel"><div class="panel-head"><h3>Waiting for approval</h3>'
      + '<span class="note">' + (pend.length ? pend.length + " account" + (pend.length === 1 ? "" : "s") + " to review" : "Nothing waiting") + "</span></div>"
      + '<div class="panel-body flush">'
      + (pend.length
        ? '<div class="tblwrap"><table class="data"><thead><tr><th>Name</th><th>Email</th><th>Applied</th><th class="n">Start them at</th><th>Role</th><th></th></tr></thead><tbody>'
          + pend.map(function (a) {
            return "<tr><td class=\"who\">" + esc(a.name) + "</td>"
              + '<td class="dim">' + esc(a.email) + "</td>"
              + '<td class="mono">' + esc(prettyDate(a.appliedOn || a.createdAt.slice(0, 10))) + "</td>"
              + '<td class="n"><select data-act="pend-level" data-id="' + esc(a.id) + '" style="width:92px">' + levelOptionsFor(a.role, a.level) + "</select></td>"
              + '<td><select data-act="pend-role" data-id="' + esc(a.id) + '" style="width:110px"><option value="agent"' + (a.role === "agent" ? " selected" : "") + ">Producer</option><option value=\"admin\"" + (a.role === "admin" ? " selected" : "") + ">Owner</option></select></td>"
              + '<td class="n"><button class="btn accent sm" data-act="approve-agent" data-id="' + esc(a.id) + '">Approve</button> '
              + '<button class="btn danger sm" data-act="decline-agent" data-id="' + esc(a.id) + '">Decline</button></td></tr>';
          }).join("")
          + "</tbody></table></div>"
        : emptyState("No accounts waiting", "New sign-ups land here for you to approve."))
      + "</div></div>";

    /* --- the roster ---------------------------------------------------- */
    h += '<div class="panel"><div class="panel-head"><h3>Agents</h3><span class="note">' + roster.length + " on the roster</span></div><div class=\"panel-body flush\">"
      + (roster.length
        ? '<div class="tblwrap"><table class="data"><thead><tr><th>Name</th><th>Email</th><th class="n">Level</th><th>Role</th><th>Status</th><th>Started</th><th class="n">Lifetime AP paid</th><th></th></tr></thead><tbody>'
          + roster.map(function (a) {
            var life = metrics([a.id], "0000-01-01", "9999-12-31");
            var pill = a.status === "active" ? '<span class="pill good">Active</span>'
              : a.status === "declined" ? '<span class="pill bad">Declined</span>'
              : '<span class="pill">Inactive</span>';
            return "<tr><td class=\"who\">" + esc(a.name) + "</td><td class=\"dim\">" + esc(a.email) + "</td>"
              + '<td class="n"><select data-act="set-level" data-id="' + esc(a.id) + '" style="width:92px">' + levelOptionsFor(a.role, a.level) + "</select></td>"
              + '<td><select data-act="set-role" data-id="' + esc(a.id) + '" style="width:110px"><option value="agent"' + (a.role === "agent" ? " selected" : "") + ">Producer</option><option value=\"admin\"" + (a.role === "admin" ? " selected" : "") + ">Owner</option></select></td>"
              + "<td>" + pill + "</td>"
              + '<td class="mono">' + esc(a.startedOn ? prettyDate(a.startedOn) : "\u2014") + "</td>"
              + '<td class="n">' + money(life.apPaid) + "</td>"
              + '<td class="n"><button class="btn ghost sm" data-act="toggle-agent" data-id="' + esc(a.id) + '">' + (a.status === "active" ? "Deactivate" : "Reactivate") + "</button></td></tr>";
          }).join("")
          + "</tbody></table></div>"
        : emptyState("Nobody on the roster yet", "Approved accounts show up here."))
      + "</div></div>";

    /* Creating an account for somebody else means minting an auth user,
       which needs a service-role key — and a service-role key in a browser
       would hand every reader the whole database. So people sign themselves
       up and land in the queue above; that is the flow now. */

    /* --- how producers get in ------------------------------------------ */
    h += '<div class="panel"><div class="panel-head"><h3>How producers join</h3></div><div class="panel-body">'
      + '<p style="margin:0 0 10px;color:var(--muted);max-width:70ch;line-height:1.65">Send them this desk\u2019s link. They pick <strong style="color:var(--ink)">Create an account</strong> on the sign-in page, enter their name, email and a password, and land in the queue above. They cannot see any data until you approve them.</p>'
      + '<div class="codebox">' + esc(location.href.split("#")[0]) + "</div>"
      + '<div class="row" style="margin-top:10px"><button class="btn ghost sm" data-act="copy-link" data-link="' + esc(location.href.split("#")[0]) + '">Copy link</button>'
      + '<span class="hint">They need edit access to the artifact for their entries to save.</span></div>'
      + "</div></div>";
    return h;
  }

  /* ========================================================== NOTIFICATIONS */
  /** One row per policy whose draft date has come and gone with the deal
      still open. The status dropdown resolves it here — no round trip. */
  function notifRows(list, showAgent) {
    var t = todayISO();
    return list.map(function (d) {
      var c = CARRIER_BY_ID[d.carrierId], late = daysBetween(d.draftDate, t);
      var when = late === 0 ? '<span class="pill warn">Drafts today</span>'
        : late > 0 ? '<span class="pill bad">' + late + " day" + (late === 1 ? "" : "s") + " past</span>"
        : '<span class="pill">In ' + Math.abs(late) + " days</span>";
      return "<tr>"
        + '<td class="mono nowrap">' + esc(prettyDate(d.draftDate)) + "</td>"
        + '<td class="nowrap">' + when + "</td>"
        + (showAgent ? '<td class="who">' + esc((agentById(d.agentId) || {}).name || "\u2014") + "</td>" : "")
        + '<td class="who">' + esc(d.client || "\u2014") + "</td>"
        + "<td>" + esc(c ? c.name : d.carrierId) + '<div class="dim">' + esc(d.product || "") + "</div></td>"
        + '<td class="n">' + money(d.mp, 2) + "</td>"
        + '<td><select data-act="notif-status" data-id="' + esc(d.id) + '" style="min-width:170px">'
        + statusOptions(d.status) + "</select></td>"
        + '<td class="n"><button class="btn ghost sm" data-act="edit-deal" data-id="' + esc(d.id) + '">Open</button></td>'
        + "</tr>";
    }).join("");
  }

  function viewNotifications() {
    var owner = isOwner();
    var due = draftDue(), soon = draftDue(7);

    var h = '<div class="page-head"><div><p class="eyebrow">Draft dates</p><h2>Notifications</h2>'
      + '<p class="sub">A policy lands here the day the carrier is due to pull its first premium and stays until you say what happened \u2014 mark it issued &amp; paid, or record why it fell off.'
      + (owner ? " You are seeing the whole floor." : "") + "</p></div></div>";

    var head = "<tr><th>Draft date</th><th>Due</th>" + (owner ? "<th>Producer</th>" : "")
      + "<th>Client</th><th>Carrier &amp; product</th>"
      + '<th class="n">Monthly</th><th>Status</th><th class="n"></th></tr>';

    h += '<div class="panel"><div class="panel-head"><h3>Needs a status</h3>'
      + '<span class="note">' + (due.length ? due.length + " polic" + (due.length === 1 ? "y" : "ies") + " past the draft date" : "All clear") + "</span></div>"
      + '<div class="panel-body flush">'
      + (due.length
        ? '<div class="tblwrap"><table class="data"><thead>' + head + "</thead><tbody>"
          + notifRows(due, owner) + "</tbody></table></div>"
        : emptyState("Nothing to chase", "Every policy past its draft date has a settled status."))
      + "</div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>Coming up</h3>'
      + '<span class="note">Drafting in the next 7 days \u00b7 not counted in the badge</span></div>'
      + '<div class="panel-body flush">'
      + (soon.length
        ? '<div class="tblwrap"><table class="data"><thead>' + head + "</thead><tbody>"
          + notifRows(soon, owner) + "</tbody></table></div>"
        : emptyState("Nothing drafting this week", "Policies with a draft date in the next seven days land here."))
      + "</div></div>";
    return h;
  }

  /* ========================================================= COMMISSION GRID */
  /** Thrive's rate on every product it writes. The shipped schedule is the
      default; anything typed here overrides it for deals written from now on.
      A deal snapshots its rate when written, so editing never re-prices the
      book behind you. */
  function gridSection() {
    var cid = getUI("gridCarrier", "") || CARRIERS[0].id;
    if (!CARRIER_BY_ID[cid]) cid = CARRIERS[0].id;
    var carrier = CARRIER_BY_ID[cid];
    var prods = productsOf(cid);
    var setCount = 0;
    CARRIERS.forEach(function (c) {
      var ov = (state.grid || {})[c.id] || {};
      setCount += Object.keys(ov).filter(function (n) { return ov[n] != null && ov[n] !== ""; }).length;
    });

    var h = sectionHead("Carrier schedule", "Commission grid",
      "What each carrier pays Thrive on each product. Your own figure wins; anything you leave blank falls back to the schedule at Thrive’s "
      + state.org.houseLevel + "% contract. Deals snapshot the rate when they are written, so editing here never re-prices business already on the books.");

    h += '<div class="panel"><div class="panel-body"><div class="filters">'
      + '<div class="field" style="flex:1 1 320px;max-width:420px"><label for="g-carrier">Carrier</label>'
      + '<select id="g-carrier" data-act="gridcarrier">'
      + CARRIERS.map(function (c) {
          var ov = (state.grid || {})[c.id] || {};
          var n = Object.keys(ov).filter(function (k2) { return ov[k2] != null && ov[k2] !== ""; }).length;
          return '<option value="' + esc(c.id) + '"' + (c.id === cid ? " selected" : "") + ">" + esc(c.name)
            + " \u2014 " + productsOf(c.id).length + " product" + (productsOf(c.id).length === 1 ? "" : "s")
            + (n ? " \u00b7 " + n + " set" : "") + "</option>";
        }).join("")
      + '</select><span class="hint">' + setCount + " rate" + (setCount === 1 ? "" : "s") + " set by hand across all carriers.</span></div>"
      + "</div></div></div>";

    var body = prods.map(function (pr) {
      var sched = pr.rates ? gridRate(cid, pr.name, state.org.houseLevel) : null;
      var ov = overrideFor(cid, pr.name);
      return "<tr>"
        + '<td class="who">' + esc(pr.name)
        + (pr.custom ? ' <span class="pill key">Added</span>' : "") + "</td>"
        + '<td class="n dim">' + (sched == null ? "\u2014" : dec(sched, 1) + "%") + "</td>"
        + '<td class="n"><input type="number" min="0" step="0.5" style="width:104px;text-align:right" '
        + 'data-act="gridrate" data-carrier="' + esc(cid) + '" data-product="' + esc(pr.name) + '" '
        + 'value="' + (ov == null ? "" : esc(ov)) + '" placeholder="' + (sched == null ? "\u2014" : dec(sched, 1)) + '"></td>'
        + '<td class="n"' + (ov == null ? ' style="color:var(--muted);font-weight:400"' : ' style="font-weight:700"') + ">"
        + dec(houseRateFor(cid, pr.name) || 0, 1) + "%</td>"
        + '<td class="n">' + (ov == null
            ? '<span class="dim">Schedule</span>'
            : '<button class="linkbtn" data-act="gridclear" data-carrier="' + esc(cid) + '" data-product="' + esc(pr.name) + '">Reset</button>')
        + "</td></tr>";
    }).join("");

    h += '<div class="panel"><div class="panel-head"><h3>' + esc(carrier.name) + "</h3>"
      + '<span class="note">Type a rate to override the schedule \u00b7 clear it to fall back</span></div>'
      + '<div class="panel-body flush">'
      + (prods.length
        ? '<div class="tblwrap"><table class="data"><thead><tr><th>Product</th>'
          + '<th class="n">Schedule</th><th class="n">Your rate</th><th class="n">In use</th><th class="n"></th>'
          + "</tr></thead><tbody>" + body + "</tbody></table></div>"
        : emptyState("No products on file for " + carrier.name, "Add one below and set its rate."))
      + "</div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>Add a product</h3>'
      + '<span class="note">For paper that is not on the shipped schedule</span></div><div class="panel-body">'
      + '<form data-act="add-product" data-carrier="' + esc(cid) + '"><div class="grid g2">'
      + '<div class="field"><label for="np-name">Product name</label><input type="text" id="np-name" placeholder="Final Expense \u2014 Level Benefit" required></div>'
      + '<div class="field"><label for="np-rate">Thrive\u2019s rate</label><input type="number" id="np-rate" min="0" step="0.5" placeholder="130" required><span class="hint">Percent of the advanced premium.</span></div>'
      + '</div><div class="row end" style="margin-top:14px"><button class="btn accent" type="submit">Add to ' + esc(carrier.name) + "</button></div></form>"
      + "</div></div>";
    return h;
  }

  /* ================================================================ ACCOUNT */
  /** Your own name, contract and password. Everyone gets this — a producer has
      no Settings tab, and rotating a password cannot be an owner-only act. */
  function viewAccount() {
    var m = me(), owner = isOwner();

    var h = '<div class="page-head"><div><p class="eyebrow">Your account</p><h2>' + esc(m.name) + "</h2>"
      + '<p class="sub">Signed in as ' + esc(m.email) + " \u00b7 "
      + (owner ? "Owner at the agency\u2019s " : "Producer at ") + esc(m.level) + "% contract."
      + (owner ? "" : " Your name and contract level are set by Thrive.") + "</p></div></div>";

    h += themeSection();

    h += '<div class="panel"><div class="panel-head"><h3>Change your password</h3>'
      + '<span class="note">You will stay signed in</span></div><div class="panel-body">'
      + '<form data-act="save-password"><div class="grid g2">'
      + pwField("pw-old", "Current password", 'autocomplete="current-password" required')
      + pwField("pw-new", "New password", 'autocomplete="new-password" required', "At least " + PW_MIN + " characters. Use one you use nowhere else.")
      + pwField("pw-new2", "Confirm new password", 'autocomplete="new-password" required')
      + "</div>"
      + '<div id="pw-msg" style="margin-top:14px"></div>'
      + '<div class="row end" style="margin-top:14px"><button class="btn accent" type="submit">Change password</button></div>'
      + "</form></div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>What a password here can and cannot do</h3></div><div class="panel-body">'
      /* This used to warn that the password hash travelled inside the page —
         true of the old artifact, false here. Passwords now live in the
         authentication service and never reach this page at all. */
      + '<p style="margin:0;color:var(--muted);line-height:1.65;max-width:70ch">Your password is hashed and held by the sign-in service. '
      + 'It is never stored in this page and nobody at ' + esc(orgName()) + ' \u2014 owner included \u2014 can read it. '
      + 'What it does guard is every number on this desk, so pick something long and unique: never a password you also use for email, a carrier portal, or banking.</p>'
      + "</div></div>";
    return h;
  }

  /** Export text on screen rather than as a file. A published artifact that
      declares the downloads capability cannot be shared at all, and a desk
      nobody can open is worse than one you copy out of by hand. */
  function exportBox() {
    var x = session.exportBox;
    if (!x) return '<p class="hint" style="margin-top:10px">Opens the data on screen to copy into a spreadsheet.</p>';
    var lines = x.text.split("\n").length;
    return '<div style="margin-top:14px">'
      + '<div class="row" style="margin-bottom:8px"><strong style="font-size:13px">' + esc(x.name) + "</strong>"
      + '<span class="hint">' + intf(lines) + " line" + (lines === 1 ? "" : "s") + "</span>"
      + '<span class="spacer"></span>'
      + '<button class="btn accent sm" data-act="export-copy">Copy to clipboard</button>'
      + '<button class="btn ghost sm" data-act="export-close">Close</button></div>'
      + '<textarea id="export-text" class="mono" readonly rows="12" spellcheck="false" '
      + 'style="width:100%;font-size:11.5px;line-height:1.5;white-space:pre;overflow-wrap:normal;overflow-x:auto">'
      + esc(x.text) + "</textarea>"
      + '<p class="hint" style="margin-top:6px">Select all and paste straight into Excel, Numbers or Sheets.</p>'
      + "</div>";
  }

  /* ============================================================= SETTINGS */
  function viewSettings() {
    var h = '<div class="page-head"><div><p class="eyebrow">Configuration</p><h2>Settings</h2>'
      + '<p class="sub">Everything that configures the desk: what Thrive is contracted at and what a call costs, who is on the floor, and the rate behind every commission figure.</p></div></div>';

    h += '<div class="panel"><div class="panel-head"><h3>Agency</h3></div><div class="panel-body">'
      + '<form data-act="save-settings"><div class="grid g2">'
      + '<div class="field"><label for="o-name">Agency name</label><input type="text" id="o-name" value="' + esc(state.org.name) + '"></div>'
      + '<div class="field"><label for="o-house">Agency contract level</label><select id="o-house">' + houseLevelOptions(state.org.houseLevel) + '</select><span class="hint">Your contract with the carriers, off the Thrive commission grid.</span></div>'
      + '<div class="field"><label for="o-cpc">Cost per inbound call</label><input type="number" id="o-cpc" min="0" step="1" value="' + esc(state.org.costPerCall) + '"><span class="hint">Every logged call is charged at this rate. Changing it re-prices history.</span></div>'
      + '<div class="field"><label for="o-adv">Carrier advance</label><input type="number" id="o-adv" min="0" max="100" step="1" value="' + esc(state.org.advanceRate == null ? 75 : state.org.advanceRate) + '"><span class="hint">Percent of the first year the carrier pays up front. Commission is figured on this, not on the full twelve months.</span></div>'
      + '<div class="field"><label for="o-deflvl">New sign-ups start at</label><select id="o-deflvl">' + agentLevelOptions(state.org.defaultLevel || "25") + '</select><span class="hint">Pre-fills the level on the approval queue. You can change it per person when approving.</span></div>'
      + '</div><div class="row end" style="margin-top:14px"><button class="btn accent" type="submit">Save settings</button></div></form>'
      + "</div></div>";

    h += themeSection();

    /* Who is on the floor comes first — an account waiting for approval is
       the one thing on this page that is somebody else's blocker. */
    h += rosterSection();
    h += gridSection();

    var life = metrics(producerIds(), "0000-01-01", "9999-12-31");
    h += '<p class="hint" style="margin:26px 0 0">Serving build ' + esc(buildStamp()) + "</p>";

    h += sectionHead("Your book", "Data & limits",
      "Export the whole book, and what to know before this holds real client data.");
    h += '<div class="panel"><div class="panel-head"><h3>Data</h3><span class="note">'
      + state.agents.length + " agents · " + state.calls.length + " logged days · " + state.deals.length + " deals</span></div>"
      + '<div class="panel-body"><div class="row">'
      + '<button class="btn ghost" data-act="export" data-what="deals">Deals (CSV)</button>'
      + '<button class="btn ghost" data-act="export" data-what="calls">Calls (CSV)</button>'
      + '<button class="btn ghost" data-act="export" data-what="json">Everything (JSON)</button>'
      + '</div>'
      + exportBox()
      + '<p class="hint" style="margin-top:10px">Lifetime: ' + intf(life.callsTaken) + " calls, " + life.paid.length + " policies paid, " + money(life.apPaid) + " placed premium.</p></div></div>";

    h += '<div class="panel"><div class="panel-head"><h3>Before this holds real client data</h3></div><div class="panel-body">'
      + '<div class="msg warnbar" style="margin-bottom:12px">This is a working draft, not a hardened system. Three limits to know.</div>'
      + '<ul style="margin:0;padding-left:20px;color:var(--muted);line-height:1.65;max-width:70ch">'
      + "<li><strong style=\"color:var(--ink)\">Passwords are hashed, not hidden.</strong> Nobody can read a password off this page any more \u2014 each one is stored as a PBKDF2 hash over its own salt. But whoever holds the page holds the salt and the hash, so a weak or reused password can still be ground out offline. Insist on a strong, unique one per person.</li>"
      + "<li><strong style=\"color:var(--ink)\">Everyone who can write can write anything.</strong> The owner/producer split is enforced in the interface, not in storage. Producers cannot set Agent paid and never see the cost per call on their desk — but both live in this page’s source, so anyone who views source can read the call cost and a determined user could edit another producer’s numbers.</li>"
      + "<li><strong style=\"color:var(--ink)\">Client names live in the page.</strong> Insured names and policy numbers are PII. Share this desk only with your floor, and move to a real backend before it holds a full book.</li>"
      + "</ul></div></div>";
    return h;
  }


  /* ==================================================================== */
  /*                        ANALYTICS + CHARTS                            */
  /* ==================================================================== */

  /* ---- goals ---------------------------------------------------------- */
  function goalsRoot() {
    if (!state.goals) state.goals = { org: {}, byAgent: {} };
    if (!state.goals.org) state.goals.org = {};
    if (!state.goals.byAgent) state.goals.byAgent = {};
    return state.goals;
  }
  function orgGoals() { return goalsRoot().org; }
  function agentGoals(id) {
    var g = goalsRoot().byAgent;
    if (!g[id]) g[id] = {};
    return g[id];
  }
  /** The commission goal is not typed — it follows from the premium goal, the
      carrier advance and the producer's own contract:
        $25,000 x 75% advance x 30% = $5,625. */
  function commissionGoal(premiumGoal, agent) {
    var a = agent || me();
    return num(premiumGoal) * advanceRate() * (num(a ? a.level : 0) / 100);
  }
  function commissionGoalLine(premiumGoal, agent) {
    var a = agent || me(), lvl = num(a ? a.level : 0);
    return money(premiumGoal, 0) + "  \u00d7  " + dec(advanceRate() * 100, 0) + "%  \u00d7  "
      + dec(lvl, 0) + "%  =  " + money(commissionGoal(premiumGoal, a), 2);
  }

  function daysInMonth(iso) {
    var y = +iso.slice(0, 4), m = +iso.slice(5, 7);
    return new Date(y, m, 0).getDate();
  }
  /** How far through the month we are, as a 0–1 fraction. */
  function monthPace() {
    var t = todayISO();
    return Math.min(1, (+t.slice(8, 10)) / daysInMonth(t));
  }

  /**
   * A goal card: actual against an MTD target, with a pace marker showing
   * where you should be today rather than at month end.
   */
  function goalCard(label, actual, goal, fmt) {
    var f = fmt || intf;
    if (!goal || goal <= 0) {
      return '<div class="goal unset"><p class="eyebrow">' + esc(label) + "</p>"
        + '<div class="top"><span class="v">' + esc(f(actual)) + '</span><span class="of">no goal</span></div>'
        + '<div class="track"><i style="width:0"></i></div>'
        + '<div class="foot"><span class="rest">Set a target below to track pace</span></div></div>';
    }
    var pace = monthPace();
    var expected = goal * pace;
    var done = ratio(actual, goal);
    var ahead = actual >= expected;
    var gap = Math.abs(actual - expected);
    return '<div class="goal"><p class="eyebrow">' + esc(label) + "</p>"
      + '<div class="top"><span class="v">' + esc(f(actual)) + '</span><span class="of">of ' + esc(f(goal)) + "</span></div>"
      + '<div class="track"><i class="' + (ahead ? "ahead" : "behind") + '" style="width:' + Math.min(100, Math.round(done)) + '%"></i>'
      + '<span class="mark-pace" style="left:' + Math.min(100, Math.round(pace * 100)) + '%" title="Where you should be today"></span></div>'
      + '<div class="foot"><span class="st ' + (ahead ? "ahead" : "behind") + '">' + (ahead ? "Ahead" : "Behind") + " by " + esc(f(gap))
      + '</span><span class="rest">· ' + pct(done, 0) + " of target</span></div></div>";
  }

  /* ---- day series ------------------------------------------------------ */
  /** One row per calendar day in range: calls, deals, premium, economics. */
  function daySeries(agentIds, from, to) {
    var setOf = {};
    agentIds.forEach(function (id) { setOf[id] = 1; });
    var byDay = {};
    function slot(d) {
      if (!byDay[d]) byDay[d] = { date: d, calls: 0, deals: 0, paidCount: 0, mp: 0, ap: 0, apPaid: 0, gross: 0, comp: 0 };
      return byDay[d];
    }
    var cursor = from, guard = 0;
    if (from > "0001-01-01" && to < "9000-01-01") {
      while (cursor <= to && guard++ < 800) { slot(cursor); cursor = addDays(cursor, 1); }
    }
    state.calls.forEach(function (c) {
      if (!setOf[c.agentId] || !inRange(c.date, from, to)) return;
      slot(c.date).calls += num(c.calls);
    });
    state.deals.forEach(function (d) {
      if (!setOf[d.agentId] || !inRange(d.date, from, to)) return;
      var s = slot(d.date);
      s.deals += 1; s.mp += num(d.mp); s.ap += num(d.ap);
      if (statusOf(d.status).group === "paid") {
        s.paidCount += 1;
        s.apPaid += num(d.ap);
        s.gross += houseCommOn(d);
        s.comp += agentCommOn(d);
      }
    });
    return Object.keys(byDay).sort().map(function (k) {
      var r = byDay[k];
      r.marketing = r.calls * costPerCall();
      r.net = r.gross - r.comp - r.marketing;
      return r;
    });
  }
  /** Close rate day by day, computed on the running totals rather than the
      day alone — a single day is too small a sample to mean anything. */
  function runningCloseRate(rows, paidOnly) {
    var c = 0, d = 0;
    return rows.map(function (r) {
      c += num(r.calls);
      d += paidOnly ? num(r.paidCount) : num(r.deals);
      return c > 0 ? (d / c) * 100 : 0;
    });
  }
  function pctAxis(v) { return dec(v, 0) + "%"; }

  function runningTotal(rows, key) {
    var t = 0;
    return rows.map(function (r) { t += num(r[key]); return t; });
  }

  /* ---- svg helpers ----------------------------------------------------- */
  var vizSeq = 0;
  /** Round up to a readable step, so gridlines land on whole numbers. */
  function niceStep(x) {
    if (x <= 0) return 1;
    var mag = Math.pow(10, Math.floor(Math.log10(x)));
    var n = x / mag, f = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return f * mag;
  }
  /**
   * A shared scale for the whole chart: one step size, so every gridline
   * lands on a round number even when the series crosses zero.
   */
  function axisScale(minV, maxV, div, int) {
    if (minV > 0) minV = 0;
    if (maxV < 0) maxV = 0;
    var step = niceStep(((maxV - minV) || 1) / div);
    if (int) step = Math.max(1, Math.ceil(step));
    var bot = Math.floor(minV / step) * step;
    var top = Math.ceil(maxV / step) * step;
    var guard = 0;
    while ((top - bot) / step > div + 1 && guard++ < 24) {
      step = niceStep(step * 1.6);
      if (int) step = Math.max(1, Math.ceil(step));
      bot = Math.floor(minV / step) * step;
      top = Math.ceil(maxV / step) * step;
    }
    if (top <= bot) top = bot + step;
    return { bot: bot, top: top, step: step, n: Math.round((top - bot) / step) };
  }
  function shortDate(iso) {
    var d = new Date(iso + "T12:00:00");
    return d.toLocaleDateString("en-US", { month: "numeric", day: "numeric" });
  }

  /**
   * Line chart. `series` is [{name, color, values[], fmt, fill?, dash?}].
   * Every series must share one unit — this never draws a second y-axis.
   */
  function svgLine(labels, series, opts) {
    opts = opts || {};
    var W = opts.width || 640, H = opts.height || 200, P = { t: 12, r: 14, b: 26, l: 52 };
    var iw = W - P.l - P.r, ih = H - P.t - P.b;
    if (!labels.length) return '<div class="empty" style="padding:26px">Nothing logged in this range yet.</div>';

    var maxV = 0;
    series.forEach(function (s) { s.values.forEach(function (v) { if (num(v) > maxV) maxV = num(v); }); });
    var minV = 0;
    series.forEach(function (s) { s.values.forEach(function (v) { if (num(v) < minV) minV = num(v); }); });
    var sc = axisScale(minV, maxV, 4, !!opts.integer);
    var top = sc.top, bot = sc.bot, DIV = sc.n;
    var n = labels.length;
    var x = function (i) { return P.l + (n === 1 ? iw / 2 : (i / (n - 1)) * iw); };
    var span = top - bot || 1;
    var y = function (v) { return P.t + ih - ((num(v) - bot) / span) * ih; };

    var g = "";
    for (var t = 0; t <= DIV; t++) {
      var gv = bot + sc.step * t, gy = y(gv);
      g += '<line class="gridline" x1="' + P.l + '" y1="' + gy.toFixed(1) + '" x2="' + (W - P.r) + '" y2="' + gy.toFixed(1) + '"></line>'
        + '<text class="tick" x="' + (P.l - 7) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end">' + esc((opts.axisFmt || intf)(gv)) + "</text>";
    }
    var every = Math.max(1, Math.ceil(n / 8));
    for (var i = 0; i < n; i++) {
      if (i % every && i !== n - 1) continue;
      g += '<text class="tick" x="' + x(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(shortDate(labels[i])) + "</text>";
    }

    var paths = "";
    series.forEach(function (s) {
      var d = s.values.map(function (v, i) { return (i ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1); }).join(" ");
      if (s.fill && n > 1) {
        paths += '<path d="' + d + " L" + x(n - 1).toFixed(1) + " " + y(Math.max(bot, 0)).toFixed(1) + " L" + x(0).toFixed(1) + " " + y(Math.max(bot, 0)).toFixed(1)
          + ' Z" fill="var(--s1-fill)" stroke="none"></path>';
      }
      paths += '<path class="' + (s.dash ? "pace" : "mark") + '" d="' + d + '"' + (s.dash ? "" : ' stroke="' + s.color + '"') + "></path>";
      if (n <= 32 && !s.dash) {
        s.values.forEach(function (v, i) {
          paths += '<circle class="dot" cx="' + x(i).toFixed(1) + '" cy="' + y(v).toFixed(1) + '" r="3.5" fill="' + s.color + '"></circle>';
        });
      }
    });

    /* hover bands — one per x, carrying every series' value for that day */
    var hits = "";
    var bw = n > 1 ? iw / (n - 1) : iw;
    for (var j = 0; j < n; j++) {
      var tip = "<b>" + shortDate(labels[j]) + "</b>"
        + series.map(function (s) {
          return "<br>" + esc(s.name) + ": <b>" + esc((s.fmt || intf)(s.values[j])) + "</b>";
        }).join("");
      hits += '<rect class="hit" data-tip="' + esc(tip) + '" data-cx="' + x(j).toFixed(1) + '" x="' + (x(j) - bw / 2).toFixed(1)
        + '" y="' + P.t + '" width="' + bw.toFixed(1) + '" height="' + ih + '"></rect>';
    }

    var legend = series.length > 1 ? '<div class="viz-legend">' + series.map(function (s) {
      return "<span><i" + (s.dash ? ' class="dash"' : ' style="background:' + s.color + '"') + "></i>" + esc(s.name) + "</span>";
    }).join("") + "</div>" : "";

    return '<div class="chart" data-viz="' + (++vizSeq) + '"><div class="chart-tip"></div>'
      + '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(opts.alt || "Line chart") + '">'
      + g
      + '<line class="axisline" x1="' + P.l + '" y1="' + (P.t + ih) + '" x2="' + (W - P.r) + '" y2="' + (P.t + ih) + '"></line>'
      + '<line class="crosshair" x1="0" y1="' + P.t + '" x2="0" y2="' + (P.t + ih) + '" style="opacity:0"></line>'
      + paths + hits + "</svg>" + legend + "</div>";
  }

  /** Donut — part-to-whole at a glance, three segments, each direct-labeled
      in the key below. The ring is centred in a square field with the count
      sitting in its hole; the 2px surface stroke is the only gap between
      segments, so no angular padding is needed. */
  function svgDonut(slices, centerLabel, centerValue, fmt) {
    var live = slices.filter(function (s) { return num(s.value) > 0; });
    var total = live.reduce(function (t, s) { return t + num(s.value); }, 0);
    if (total <= 0) return '<div class="empty" style="padding:26px">No deals in this range yet.</div>';
    var f = fmt || intf;
    var W = 224, H = 224, cx = W / 2, cy = H / 2, R = 104, r = 66;
    function pt(ang, rad) {
      return [(cx + Math.cos(ang) * rad).toFixed(2), (cy + Math.sin(ang) * rad).toFixed(2)];
    }

    var a = -Math.PI / 2, arcs = "";
    live.forEach(function (s) {
      var frac = num(s.value) / total;
      var tip = esc(esc(s.name) + ": <b>" + f(s.value) + "</b> \u00b7 " + pct(frac * 100, 0));
      if (live.length === 1) {
        /* One arc cannot close a full circle — its two ends land on the same
           point and the path draws nothing. Stroke a plain ring instead. */
        arcs += '<circle data-tip="' + tip + '" cx="' + cx + '" cy="' + cy + '" r="' + ((R + r) / 2)
          + '" fill="none" stroke="' + s.color + '" stroke-width="' + (R - r) + '"></circle>';
        return;
      }
      var a0 = a, a1 = a + frac * Math.PI * 2;
      a = a1;
      var large = (a1 - a0) > Math.PI ? 1 : 0;
      var o0 = pt(a0, R), o1 = pt(a1, R), i1 = pt(a1, r), i0 = pt(a0, r);
      arcs += '<path class="seg" fill="' + s.color + '" data-tip="' + tip + '"'
        + ' d="M' + o0[0] + " " + o0[1] + " A" + R + " " + R + " 0 " + large + " 1 " + o1[0] + " " + o1[1]
        + " L" + i1[0] + " " + i1[1] + " A" + r + " " + r + " 0 " + large + " 0 " + i0[0] + " " + i0[1] + ' Z"></path>';
    });

    /* Aligned columns beat a ragged run-on line: swatch, name, count, share. */
    var rows = live.map(function (s) {
      return "<div><i style=\"background:" + s.color + '"></i><span class="k">' + esc(s.name) + "</span>"
        + '<span class="v">' + esc(f(s.value)) + "</span>"
        + '<span class="p">' + pct(ratio(num(s.value), total), 0) + "</span></div>";
    }).join("");

    return '<div class="chart donut" data-viz="' + (++vizSeq) + '"><div class="chart-tip"></div>'
      + '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(centerLabel) + '">' + arcs
      + '<text class="center-v" x="' + cx + '" y="' + (cy - 2) + '" text-anchor="middle">' + esc(centerValue) + "</text>"
      + '<text class="center-l" x="' + cx + '" y="' + (cy + 19) + '" text-anchor="middle">' + esc(centerLabel.toUpperCase()) + "</text>"
      + "</svg>"
      + '<div class="donut-key">' + rows + "</div></div>";
  }

  /** Horizontal bars — magnitude, one hue, values direct-labeled. */
  function svgBars(items, opts) {
    opts = opts || {};
    if (!items.length) return '<div class="empty" style="padding:26px">Nothing to rank yet.</div>';
    var f = opts.fmt || money;
    var rows = items.slice(0, opts.limit || 8);
    var maxV = Math.max.apply(null, rows.map(function (i) { return num(i.value); }).concat([1]));
    var rh = 30, W = 640, H = rows.length * rh + 8, labW = opts.labelWidth || 168, valW = 76;
    var bw = W - labW - valW;
    var out = rows.map(function (it, i) {
      var y = i * rh + 4, w = Math.max(2, (num(it.value) / maxV) * bw);
      return '<text class="cat" x="0" y="' + (y + 18) + '">' + esc(it.name.length > 24 ? it.name.slice(0, 23) + "…" : it.name) + "</text>"
        /* The tip round-trips through an attribute and lands in innerHTML, so
           every caller-supplied fragment is escaped once for the attribute and
           once for that innerHTML. Only the <b> here is meant as markup. */
        + '<rect class="bar" data-tip="' + esc(esc(it.name) + ": <b>" + f(it.value) + "</b>" + (it.sub ? " · " + esc(it.sub) : ""))
        + '" x="' + labW + '" y="' + (y + 5) + '" width="' + w.toFixed(1) + '" height="16" fill="' + (opts.color || "var(--s1)") + '"></rect>'
        + '<text class="val" x="' + (labW + w + 8).toFixed(1) + '" y="' + (y + 18) + '">' + esc(f(it.value)) + "</text>";
    }).join("");
    return '<div class="chart" data-viz="' + (++vizSeq) + '"><div class="chart-tip"></div>'
      + '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(opts.alt || "Bar chart") + '">' + out + "</svg></div>";
  }

  function panel(title, note, body) {
    return '<div class="panel"><div class="panel-head"><h3>' + esc(title) + "</h3>"
      + (note ? '<span class="note">' + esc(note) + "</span>" : "") + "</div>"
      + '<div class="panel-body">' + body + "</div></div>";
  }

  /* ---- shared chart blocks --------------------------------------------- */
  function statusDonut(k) {
    return svgDonut([
      { name: "Issued & paid", value: k.paid.length, color: "var(--paid)" },
      { name: "In the pipeline", value: k.pending.length, color: "var(--pipe)" },
      { name: "Fell off", value: k.lost.length, color: "var(--fell)" }
    ], "deals", intf(k.written));
  }
  function carrierBars(deals, opts) {
    var agg = {};
    deals.forEach(function (d) {
      var a = agg[d.carrierId] || (agg[d.carrierId] = { mp: 0, n: 0 });
      a.mp += num(d.mp); a.n++;
    });
    var items = Object.keys(agg).map(function (id) {
      return { name: (CARRIER_BY_ID[id] || {}).name || id, value: agg[id].mp, sub: agg[id].n + " deal" + (agg[id].n === 1 ? "" : "s") };
    }).sort(function (a, b) { return b.value - a.value; });
    return svgBars(items, { fmt: money, alt: "Monthly premium by carrier", limit: (opts && opts.limit) || 8 });
  }

  /* ---- producer analytics ---------------------------------------------- */
  function viewMyAnalytics() {
    var m = me(), r = rangeBounds();
    var k = metrics([m.id], r.from, r.to);
    var rows = daySeries([m.id], r.from, r.to);
    var labels = rows.map(function (d) { return d.date; });
    var g = agentGoals(m.id);
    var mtd = metrics([m.id], monthStart(todayISO()), todayISO());

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>Your numbers</h2>"
      + '<p class="sub">Goals below run month to date — the marker on each bar is where you should be today, not where you need to be on the last day.</p></div>'
      + "<div>" + rangeControls() + "</div></div>";

    h += panel("Month-to-date goals", prettyDate(monthStart(todayISO())) + " → today · " + pct(monthPace() * 100, 0) + " through the month",
      '<div class="goals">'
      + goalCard("Calls taken", mtd.callsTaken, num(g.calls), intf)
      + goalCard("Deals closed", mtd.written, num(g.deals), intf)
      + goalCard("Monthly premium", mtd.mpWritten, num(g.premium), money)
      /* The commission target follows the premium target, so read it from the
         premium rather than the stored figure — they cannot drift apart. */
      + goalCard("Commission paid", mtd.agentCommPaid, commissionGoal(g.premium, m), money)
      + "</div>"
      + '<form data-act="save-goals" data-scope="agent" style="margin-top:18px">'
      + '<p class="eyebrow" style="margin-bottom:9px">Set your monthly targets</p>'
      + '<div class="goalform">'
      + '<div class="field"><label for="g-calls">Calls</label><input type="number" id="g-calls" min="0" step="1" value="' + esc(g.calls || "") + '"></div>'
      + '<div class="field"><label for="g-deals">Deals</label><input type="number" id="g-deals" min="0" step="1" value="' + esc(g.deals || "") + '"></div>'
      + '<div class="field"><label for="g-premium">Monthly premium</label><input type="number" id="g-premium" min="0" step="10" data-act="goalcalc" value="' + esc(g.premium || "") + '"></div>'
      + '<div class="field"><label>Commission goal</label>'
      + '<div id="g-comm" class="msg info mono" style="margin:0;padding:8px 10px;font-size:12px">'
      + esc(commissionGoalLine(num(g.premium), m)) + "</div>"
      + '<span class="hint">Premium goal \u00d7 the ' + dec(advanceRate() * 100, 0)
      + "% advance \u00d7 your " + esc(m.level) + "% contract \u2014 it follows the premium, so there is nothing to type.</span></div>"
      + '</div><div class="row end" style="margin-top:14px"><button class="btn accent" type="submit">Save goals</button></div></form>');

    h += '<div class="charts c2">'
      + panel("Calls per day", "Inbound volume", svgLine(labels, [
          { name: "Calls", color: "var(--s1)", values: rows.map(function (d) { return d.calls; }), fill: true, fmt: intf }
        ], { alt: "Inbound calls per day", integer: true }))
      + panel("Deals closed per day", "Written business", svgLine(labels, [
          { name: "Deals", color: "var(--s1)", values: rows.map(function (d) { return d.deals; }), fill: true, fmt: intf }
        ], { alt: "Deals closed per day", integer: true }))
      + "</div>";

    h += '<div class="charts">'
      + panel("Close rate, running", "Deals \u00f7 calls, cumulative \u2014 " + (k.callsTaken ? pct(k.closeRate, 1) + " for the range" : "no calls logged yet"),
          svgLine(labels, [
            { name: "Every deal written", color: "var(--s1)", values: runningCloseRate(rows, false), fmt: function (v) { return pct(v, 1); } },
            { name: "Deals that issued and paid", color: "var(--paid)", values: runningCloseRate(rows, true), fmt: function (v) { return pct(v, 1); } }
          ], { width: 1180, height: 240, axisFmt: pctAxis, alt: "Running close rate" }))
      + "</div>";

    var cum = runningTotal(rows, "mp");
    var goalLine = [];
    if (num(g.premium) > 0 && rows.length) {
      for (var i = 0; i < rows.length; i++) goalLine.push(num(g.premium) * ((i + 1) / rows.length));
    }
    var prem = [{ name: "Monthly premium written", color: "var(--s1)", values: cum, fill: !goalLine.length, fmt: money }];
    if (goalLine.length) prem.push({ name: "Goal pace", color: "var(--axis)", values: goalLine, dash: true, fmt: money });

    h += '<div class="charts">'
      + panel("Premium written, running total", goalLine.length ? "Against your monthly target" : "Set a premium goal to see your pace line",
          svgLine(labels, prem, { width: 1180, height: 260, axisFmt: money, alt: "Cumulative monthly premium written" }))
      + "</div>";

    h += '<div class="charts c2">'
      + panel("Where your book stands", "Every deal you wrote in range", statusDonut(k))
      + panel("Premium by carrier", "Monthly premium written", carrierBars(k.deals))
      + "</div>";
    return h;
  }

  /* ---- owner analytics -------------------------------------------------- */
  function viewAnalytics() {
    var r = rangeBounds();
    var ids = producerIds();
    var k = metrics(ids, r.from, r.to);
    var rows = daySeries(ids, r.from, r.to);
    var labels = rows.map(function (d) { return d.date; });
    var g = orgGoals();
    var mtd = metrics(ids, monthStart(todayISO()), todayISO());

    var h = '<div class="page-head"><div><p class="eyebrow">' + esc(r.label) + "</p><h2>Analytics</h2>"
      + '<p class="sub">The floor in pictures. Goals run month to date — the marker on each bar is where the floor should be today.</p></div>'
      + "<div>" + rangeControls() + "</div></div>";

    h += panel("Month-to-date goals", prettyDate(monthStart(todayISO())) + " → today · " + pct(monthPace() * 100, 0) + " through the month",
      '<div class="goals">'
      + goalCard("Calls taken", mtd.callsTaken, num(g.calls), intf)
      + goalCard("Deals closed", mtd.written, num(g.deals), intf)
      + goalCard("Placed premium", mtd.apPaid, num(g.placed), money)
      + goalCard("Net commission", mtd.net, num(g.net), money)
      + "</div>"
      + '<form data-act="save-goals" data-scope="org" style="margin-top:18px">'
      + '<p class="eyebrow" style="margin-bottom:9px">Set the agency’s monthly targets</p>'
      + '<div class="goalform">'
      + '<div class="field"><label for="g-calls">Calls</label><input type="number" id="g-calls" min="0" step="1" value="' + esc(g.calls || "") + '"></div>'
      + '<div class="field"><label for="g-deals">Deals</label><input type="number" id="g-deals" min="0" step="1" value="' + esc(g.deals || "") + '"></div>'
      + '<div class="field"><label for="g-placed">Placed premium</label><input type="number" id="g-placed" min="0" step="100" value="' + esc(g.placed || "") + '"></div>'
      + '<div class="field"><label for="g-net">Net commission</label><input type="number" id="g-net" min="0" step="100" value="' + esc(g.net || "") + '"></div>'
      + '</div><div class="row end" style="margin-top:14px"><button class="btn accent" type="submit">Save goals</button></div></form>');

    /* The pipeline, before the charts. Analytics is where the owner comes to
       ask "what is this book actually worth", and the answer has two halves. */
    h += '<div class="tiles" style="margin-top:18px">'
      + tile("Live premium", money(k.apLive), { tone: "key",
          proj: intf(k.live.length) + " deals",
          foot: "Written and not fallen off" })
      + tile("Gross commission", money(k.houseGrossPaid), { tone: "key",
          proj: money(k.houseGrossProj), foot: "Actual on top, whole book below" })
      + tile("Agent commission", money(k.agentCommPaid), { tone: "warn",
          proj: money(k.agentCommProj), foot: "Owed on what has paid" })
      + tile("Total Thrive commission", money(k.net), { tone: k.net >= 0 ? "good" : "bad", sign: k.net >= 0 ? "pos" : "neg",
          proj: money(k.netProj), foot: "After producers and marketing" })
      + "</div>";

    h += '<div class="panel"><div class="panel-head"><h3>Projected against actual</h3>'
      + '<span class="note">' + pct(k.realized, 0) + ' of the projected commission has landed</span></div>'
      + '<div class="panel-body flush">' + commissionLadder(k) + "</div></div>";

    h += '<div class="charts c2">'
      + panel("Calls per day", intf(k.callsTaken) + " calls · " + money(k.marketingCost) + " spent", svgLine(labels, [
          { name: "Calls", color: "var(--s1)", values: rows.map(function (d) { return d.calls; }), fill: true, fmt: intf }
        ], { alt: "Inbound calls taken per day", integer: true }))
      + panel("Deals closed per day", intf(k.written) + " deals in range", svgLine(labels, [
          { name: "Deals", color: "var(--s1)", values: rows.map(function (d) { return d.deals; }), fill: true, fmt: intf }
        ], { alt: "Deals closed per day", integer: true }))
      + "</div>";

    h += '<div class="charts">'
      + panel("Close rate, running", "Deals \u00f7 calls taken, cumulative \u2014 " + (k.callsTaken ? pct(k.closeRate, 1) + " for the range" : "no calls logged yet"),
          svgLine(labels, [
            { name: "Every deal written", color: "var(--s1)", values: runningCloseRate(rows, false), fmt: function (v) { return pct(v, 1); } },
            { name: "Deals that issued and paid", color: "var(--paid)", values: runningCloseRate(rows, true), fmt: function (v) { return pct(v, 1); } }
          ], { width: 1180, height: 240, axisFmt: pctAxis, alt: "Running close rate across the floor" }))
      + "</div>";

    /* Gross commission vs cost — same unit, one axis, two series. */
    h += '<div class="charts">'
      + panel("Money in, money out", "Running totals on business that issued and paid", svgLine(labels, [
          { name: "Gross commission collected", color: "var(--s1)", values: runningTotal(rows, "gross"), fmt: money },
          { name: "Producer comp + marketing", color: "var(--s2)",
            values: (function () { var t = 0; return rows.map(function (d) { t += d.comp + d.marketing; return t; }); })(), fmt: money }
        ], { width: 1180, height: 260, axisFmt: money, alt: "Cumulative agency commission against cost" }))
      + "</div>";

    var netCum = runningTotal(rows, "net");
    var netGoal = [];
    if (num(g.net) > 0 && rows.length) {
      for (var i = 0; i < rows.length; i++) netGoal.push(num(g.net) * ((i + 1) / rows.length));
    }
    var netSeries = [{ name: "Total Thrive commission", color: "var(--s1)", values: netCum, fill: !netGoal.length, fmt: money }];
    if (netGoal.length) netSeries.push({ name: "Goal pace", color: "var(--axis)", values: netGoal, dash: true, fmt: money });

    h += '<div class="charts">'
      + panel("Total Thrive commission, running total", netGoal.length ? "Against the monthly target" : "Set a net goal to see the pace line",
          svgLine(labels, netSeries, { width: 1180, height: 260, axisFmt: money, alt: "Cumulative net to the program" }))
      + "</div>";

    h += '<div class="charts c2">'
      + panel("Where the book stands", "Every deal written in range", statusDonut(k))
      + panel("Premium by carrier", "Monthly premium written", carrierBars(k.deals))
      + "</div>";

    /* The bars above rank the paper; this is the same book with the figures
       spelled out — placement and spread carrier by carrier. */
    h += carrierPanel(k.deals);

    /* Producer comparison — magnitude, single hue */
    var perAgent = activeAgents().map(function (a) {
      return { a: a, k: metrics([a.id], r.from, r.to) };
    }).filter(function (x) { return x.k.callsTaken > 0 || x.k.written > 0; });

    if (perAgent.length) {
      h += '<div class="charts c2">'
        + panel("Premium written by producer", "Monthly premium", svgBars(
            perAgent.map(function (x) { return { name: x.a.name, value: x.k.mpWritten, sub: x.k.written + " deals" }; })
              .sort(function (a, b) { return b.value - a.value; }),
            { fmt: money, alt: "Monthly premium by producer" }))
        + panel("Calls to close one deal", "Lower is cheaper — " + money(costPerCall()) + " a call", svgBars(
            perAgent.filter(function (x) { return x.k.written > 0; })
              .map(function (x) { return { name: x.a.name, value: x.k.callsPerDeal, sub: money(x.k.costPerDeal) + " of calls per deal" }; })
              .sort(function (a, b) { return a.value - b.value; }),
            { fmt: function (v) { return dec(v, 1); }, color: "var(--s2)", alt: "Calls per deal by producer" }))
        + "</div>";
    }
    return h;
  }

  /* ================================================================ CSV */
  function csvEscape(v) {
    var s = String(v == null ? "" : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(rows) { return rows.map(function (r) { return r.map(csvEscape).join(","); }).join("\n"); }

  /** Build an export as text. The desk cannot hand you a file: a published
      artifact that offers downloads cannot be shared with anyone, and being
      shareable is the whole point of this desk. So the text is put on screen
      to copy into a spreadsheet instead. */
  function buildExport(what) {
    var filename, data;
    if (what === "deals") {
      filename = "thrive-loa-deals-" + todayISO() + ".csv";
      var rows = [["Date", "Producer", "Level", "Client", "Carrier", "Product", "Monthly premium", "Annualized premium", "Advance %", "Advanced premium", "Base amount", "Producer comp %", "Producer commission", "Agency comp %", "Agency commission", "House spread", "Status", "Policy draft date", "Commission paid out", "Paid out on", "Policy number", "Notes"]];
      state.deals.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (d) {
        var a = agentById(d.agentId) || {};
        var adv = advancedAP(d);
        var ac = adv * num(d.agentPct) / 100, hc = adv * num(d.housePct) / 100;
        rows.push([d.date, a.name || "", a.level || "", d.client, (CARRIER_BY_ID[d.carrierId] || {}).name || d.carrierId, d.product,
          num(d.mp).toFixed(2), num(d.ap).toFixed(2), (advanceRate() * 100).toFixed(0), adv.toFixed(2), d.faceAmount, d.agentPct, ac.toFixed(2), d.housePct, hc.toFixed(2), (hc - ac).toFixed(2),
          statusOf(d.status).label, d.draftDate || "", d.paidOut ? "Yes" : "No", d.paidOutOn || "", d.policyNo, d.notes]);
      });
      data = toCSV(rows);
    } else if (what === "calls") {
      filename = "thrive-loa-calls-" + todayISO() + ".csv";
      var r2 = [["Date", "Producer", "Inbound calls", "Cost per call", "Marketing cost", "Notes"]];
      state.calls.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (c) {
        var a = agentById(c.agentId) || {};
        r2.push([c.date, a.name || "", c.calls, costPerCall(), (num(c.calls) * costPerCall()).toFixed(2), c.note]);
      });
      data = toCSV(r2);
    } else {
      filename = "thrive-loa-producer-desk-" + todayISO() + ".json";
      /* A full backup gets mailed around and parked in folders — no reason for
         it to carry credentials, hashed or not. */
      var safe = JSON.parse(JSON.stringify(state));
      safe.agents.forEach(function (a) {
        delete a.password; delete a.pwHash; delete a.pwSalt;
      });
      data = JSON.stringify(safe, null, 2);
    }
    return { name: filename, text: data, what: what };
  }

  /* ============================================================== ACTIONS */
  function saveCalls(form) {
    var agentId = byId("c-agent") ? byId("c-agent").value : form.getAttribute("data-agent");
    var date = val("c-date");
    if (!date) return;
    /* Inbound calls are counted, never fractional. One row per producer per
       day — the table's own unique constraint says so, so an edit and a
       first entry are the same upsert. */
    var row = { date: date, agentId: agentId, calls: wholeCalls(val("c-calls")), note: val("c-note") };
    setUI("callDate", date);
    save(TCDB.write.saveCall(row), function (saved) { upsertLocal(state.calls, saved); });
  }

  function saveDeal(form) {
    var id = form.getAttribute("data-id");
    var agentId = byId("d-agent") ? byId("d-agent").value : session.agentId;
    if (!agentId) { session.notice = { type: "err", text: "Pick the producer who wrote this deal." }; render(); return; }
    var carrierId = val("d-carrier"), product = val("d-product");
    var agent = agentById(agentId) || me();
    var mp = num(val("d-mp"));
    var apct = byId("d-apct") && val("d-apct") !== "" ? num(val("d-apct")) : compPctFor(agent, carrierId, product);
    var hRate = houseRateFor(carrierId, product);
    var hpct = byId("d-hpct") && val("d-hpct") !== "" ? num(val("d-hpct")) : (hRate == null ? 0 : hRate);

    var deal = {
      agentId: agentId, date: val("d-date"), client: val("d-client"),
      carrierId: carrierId, product: product,
      mp: mp, ap: mp * 12, faceAmount: num(val("d-face")),
      status: val("d-status"), draftDate: val("d-draft"),
      policyNo: val("d-policy"), notes: val("d-notes"),
      agentPct: apct, housePct: hpct,
      agentLevelAtWrite: agent.level, houseLevelAtWrite: state.org.houseLevel
    };
    /* Only the owner sets Agent paid. A producer's save omits the key
       entirely, so the stored flag survives their edit untouched. */
    var paidSel = isOwner() ? byId("d-paid") : null;
    if (paidSel) deal.paidOut = paidSel.value === "1";
    setUI("editDeal", "");
    var op = id ? TCDB.write.updateDeal(id, deal) : TCDB.write.addDeal(deal);
    save(op, function (saved) { upsertLocal(state.deals, saved); });
  }

  /** Refill the agency comp % from the grid when carrier/product changes. */
  function syncHousePct() {
    var hEl = byId("d-hpct");
    if (hEl) {
      var hr = houseRateFor(val("d-carrier"), val("d-product"));
      hEl.value = hr == null ? "" : hr;
    }
    var aEl = byId("d-apct");
    if (aEl && byId("d-agent")) {
      var a = agentById(byId("d-agent").value);
      if (a) aEl.value = compPctFor(a, val("d-carrier"), val("d-product"));
    }
    refreshCalc();
  }
  function syncAgentPct() {
    var el = byId("d-apct");
    if (el && byId("d-agent")) {
      var a = agentById(byId("d-agent").value);
      el.value = a ? compPctFor(a, val("d-carrier"), val("d-product")) : "";
    }
    refreshCalc();
  }
  function rebuildProductSelect() {
    var carrierId = val("d-carrier");
    var sel = byId("d-product");
    if (!sel) return;
    var prods = productsOf(carrierId);
    sel.disabled = !prods.length;
    sel.innerHTML = '<option value="">' + (carrierId ? (prods.length ? "Select product…" : "No grid on file for this carrier") : "Pick a carrier first") + "</option>"
      + prods.map(function (p) { return '<option value="' + esc(p.name) + '">' + esc(p.name) + "</option>"; }).join("");
    syncHousePct();
  }

  /* Two-step confirm — sandboxed frames may block window.confirm(). */
  var armed = null, armTimer = null;
  function armConfirm(el, label) {
    if (armed === el) { armed = null; clearTimeout(armTimer); return true; }
    if (armed) armed.textContent = armed.getAttribute("data-label") || armed.textContent;
    armed = el;
    el.setAttribute("data-label", el.textContent);
    el.textContent = label;
    clearTimeout(armTimer);
    armTimer = setTimeout(function () {
      if (armed === el) { el.textContent = el.getAttribute("data-label"); armed = null; }
    }, 4000);
    return false;
  }

  function copyLink(btn, link) {
    var restore = function (msg) {
      btn.textContent = msg;
      setTimeout(function () { btn.textContent = "Copy"; }, 2200);
    };
    var fallback = function () {
      var box = btn.closest("tr") ? btn.closest("tr").querySelector(".codebox") : null;
      if (box && window.getSelection) {
        var rng = document.createRange();
        rng.selectNodeContents(box);
        var sel = window.getSelection();
        sel.removeAllRanges(); sel.addRange(rng);
        restore("Selected — copy it");
      } else restore("Copy manually");
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(function () { restore("Copied"); }, fallback);
    } else fallback();
  }


  /* ---- chart hover ----------------------------------------------------- */
  function chartTip(host, tip, clientX, clientY) {
    var box = host.querySelector(".chart-tip");
    if (!box) return;
    box.innerHTML = tip;
    var r = host.getBoundingClientRect();
    box.style.left = Math.max(8, Math.min(r.width - 8, clientX - r.left)) + "px";
    box.style.top = (clientY - r.top) + "px";
    box.classList.add("on");
  }
  document.addEventListener("pointermove", function (ev) {
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    var tip = t.getAttribute("data-tip");
    var host = t.closest ? t.closest(".chart") : null;
    if (!tip || !host) return;
    chartTip(host, tip, ev.clientX, ev.clientY);
    var cx = t.getAttribute("data-cx"), line = host.querySelector(".crosshair");
    if (line && cx) {
      line.setAttribute("x1", cx); line.setAttribute("x2", cx);
      line.style.opacity = "1";
    }
  }, true);
  document.addEventListener("pointerleave", function (ev) {
    var host = ev.target && ev.target.closest ? ev.target.closest(".chart") : null;
    if (!host) return;
    var box = host.querySelector(".chart-tip");
    if (box) box.classList.remove("on");
    var line = host.querySelector(".crosshair");
    if (line) line.style.opacity = "0";
  }, true);

  /* ============================================================ LISTENERS */
  /* The sign-in and sign-up screens are inputs and buttons rather than a
     form, so Enter did nothing at all — which feels like a broken page when
     you have just typed a password. */
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Enter") return;
    var t = ev.target;
    if (!t || t.tagName !== "INPUT") return;
    var id = t.id || "";
    if (id === "l-email" || id === "l-pw") { ev.preventDefault(); doSignin(); return; }
    if (id === "u-name" || id === "u-email" || id === "u-pw" || id === "u-pw2") {
      ev.preventDefault(); doSignup(); return;
    }
  });

  document.addEventListener("click", function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!el) return;
    var act = el.getAttribute("data-act");

    if (act === "pw-eye") {
      ev.preventDefault();
      var pwIn = byId(el.getAttribute("data-for"));
      if (!pwIn) return;
      var showing = pwIn.type === "text";
      pwIn.type = showing ? "password" : "text";
      el.setAttribute("aria-pressed", showing ? "false" : "true");
      el.setAttribute("aria-label", showing ? "Show password" : "Hide password");
      el.setAttribute("title", showing ? "Show password" : "Hide password");
      el.innerHTML = showing ? EYE_OPEN : EYE_OFF;
      /* Put the caret back where they were typing. Some browsers drop the
         selection when the input type changes. */
      var end = pwIn.value.length;
      pwIn.focus();
      try { pwIn.setSelectionRange(end, end); } catch (e) {}
      return;
    }
    if (act === "set-theme") {
      ev.preventDefault();
      setTheme(el.getAttribute("data-theme"));
      render();
      return;
    }
    if (act === "auth-tab") { setUI("authTab", el.getAttribute("data-tab")); render(); return; }
    if (act === "do-signin") { ev.preventDefault(); doSignin(); return; }
    if (act === "do-signup") { ev.preventDefault(); doSignup(); return; }
    if (act === "signout") {
      TCDB.auth.signOut().then(function () {
        session.agentId = null; session.authUser = null; session.notice = null;
        state.agents = []; state.calls = []; state.deals = [];
        state.goals = { org: {}, byAgent: {} }; state.grid = {};
        setUI("view", ""); setUI("authTab", "signin");
        render();
      });
      return;
    }
    if (act === "nav") {
      setUI("view", el.getAttribute("data-view"));
      setUI("editDeal", ""); setUI("dealSearch", "");
      session.notice = null; render(); return;
    }
    if (act === "edit-deal") {
      setUI("editDeal", el.getAttribute("data-id"));
      setUI("view", isOwner() ? "deals" : "mydeals");
      render(); window.scrollTo(0, 0); return;
    }
    if (act === "cancel-edit") { setUI("editDeal", ""); render(); return; }
    if (act === "del-deal") {
      var did = el.getAttribute("data-id");
      if (!armConfirm(el, "Really delete?")) return;
      setUI("editDeal", "");
      save(TCDB.write.deleteDeal(did), function () { removeLocal(state.deals, did); });
      return;
    }
    if (act === "edit-day") { setUI("callDate", el.getAttribute("data-date")); render(); window.scrollTo(0, 0); return; }
    if (act === "del-day") {
      var cid = el.getAttribute("data-id");
      if (!armConfirm(el, "Really delete?")) return;
      save(TCDB.write.deleteCall(cid), function () { removeLocal(state.calls, cid); });
      return;
    }
    if (act === "toggle-paid") {
      /* The database refuses this for anyone but an owner; the check here
         only spares a producer a pointless round trip and an error. */
      if (!isOwner()) return;
      var tpId = el.getAttribute("data-id"), was = false;
      state.deals.forEach(function (d) { if (d.id === tpId) was = !!d.paidOut; });
      save(TCDB.write.setPaidOut(tpId, !was), function (saved) { upsertLocal(state.deals, saved); });
      return;
    }
    if (act === "dealsearch-clear") {
      setUI("dealSearch", "");
      render();
      var box = byId("f-dsearch");
      if (box) box.focus();
      return;
    }
    if (act === "gridclear") {
      var cc = el.getAttribute("data-carrier"), cp = el.getAttribute("data-product");
      save(TCDB.write.clearGridRate(cc, cp), function () {
        if (!state.grid || !state.grid[cc]) return;
        delete state.grid[cc][cp];
        if (!Object.keys(state.grid[cc]).length) delete state.grid[cc];
      });
      return;
    }
    if (act === "copy-link") { copyLink(el, el.getAttribute("data-link")); return; }
    if (act === "approve-agent") {
      var apId = el.getAttribute("data-id"), apA = agentById(apId) || {};
      save(TCDB.write.approveAgent(apId, apA.level || state.org.defaultLevel || "30",
                                   apA.role || "agent", session.agentId),
           function (saved) { upsertLocal(state.agents, saved); });
      return;
    }
    if (act === "decline-agent") {
      var dcId = el.getAttribute("data-id");
      if (!armConfirm(el, "Really decline?")) return;
      save(TCDB.write.declineAgent(dcId, session.agentId),
           function (saved) { upsertLocal(state.agents, saved); });
      return;
    }
    if (act === "toggle-agent") {
      var aid = el.getAttribute("data-id"), cur = agentById(aid);
      if (!cur) return;
      save(TCDB.write.setAgentStatus(aid, cur.status === "active" ? "inactive" : "active"),
           function (saved) { upsertLocal(state.agents, saved); });
      return;
    }
    if (act === "export") {
      session.exportBox = buildExport(el.getAttribute("data-what"));
      render();
      var ta = byId("export-text");
      if (ta) { ta.focus(); ta.select(); }
      return;
    }
    if (act === "export-close") { session.exportBox = null; render(); return; }
    if (act === "export-copy") {
      var ta2 = byId("export-text");
      if (!ta2) return;
      var done = function (msg) {
        el.textContent = msg;
        setTimeout(function () { el.textContent = "Copy to clipboard"; }, 2200);
      };
      ta2.focus(); ta2.select();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(ta2.value).then(function () { done("Copied"); },
          function () { done("Selected \u2014 press \u2318C"); });
      } else done("Selected \u2014 press \u2318C");
      return;
    }
  });

  document.addEventListener("change", function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!el) return;
    var act = el.getAttribute("data-act");
    if (act === "range")  { setUI("range", el.value); render(); return; }
    if (act === "from")   { setUI("from", el.value); render(); return; }
    if (act === "to")     { setUI("to", el.value); render(); return; }
    if (act === "dealagent")  { setUI("dealAgent", el.value); render(); return; }
    if (act === "dealstatus") { setUI("dealStatus", el.value); render(); return; }
    if (act === "dealcarrier"){ setUI("dealCarrier", el.value); render(); return; }
    if (act === "notif-status") {
      var nsId = el.getAttribute("data-id"), nsV = el.value;
      save(TCDB.write.setDealStatus(nsId, nsV), function (saved) { upsertLocal(state.deals, saved); });
      return;
    }
    if (act === "gridcarrier") { setUI("gridCarrier", el.value); render(); return; }
    if (act === "gridrate") {
      var gc = el.getAttribute("data-carrier"), gp = el.getAttribute("data-product"), gv = el.value.trim();
      if (gv === "") {
        save(TCDB.write.clearGridRate(gc, gp), function () {
          if (state.grid[gc]) {
            delete state.grid[gc][gp];
            if (!Object.keys(state.grid[gc]).length) delete state.grid[gc];
          }
        });
      } else {
        save(TCDB.write.setGridRate(gc, gp, num(gv)), function () {
          gridRoot();
          if (!state.grid[gc]) state.grid[gc] = {};
          state.grid[gc][gp] = num(gv);
        });
      }
      return;
    }
    if (act === "carrier") { rebuildProductSelect(); return; }
    if (act === "product") { syncHousePct(); return; }
    if (act === "dealagentpick") { syncAgentPct(); return; }
    if (act === "callagent") { setUI("callAgent", el.value); render(); return; }

    if (act === "pend-level") {
      var pid = el.getAttribute("data-id"), plv = el.value;
      save(TCDB.write.setAgentLevel(pid, plv), function (saved) { upsertLocal(state.agents, saved); });
      return;
    }
    if (act === "pend-role") {
      var prid = el.getAttribute("data-id"), prl = el.value;
      save(TCDB.write.setAgentRole(prid, prl), function (saved) {
        /* Each role is contracted on its own ladder, so a switch that leaves
           the level off its ladder gets corrected in the same breath. */
        var ladder = levelsFor(prl);
        if (ladder.indexOf(String(saved.level)) < 0) {
          var fixed = prl === "admin" ? String(state.org.houseLevel || "150") : "25";
          return save(TCDB.write.setAgentLevel(prid, fixed), function (s2) { upsertLocal(state.agents, s2); });
        }
        upsertLocal(state.agents, saved);
      });
      return;
    }
    if (act === "set-level") {
      var id = el.getAttribute("data-id"), lv = el.value;
      save(TCDB.write.setAgentLevel(id, lv), function (saved) { upsertLocal(state.agents, saved); });
      return;
    }
    if (act === "set-role") {
      var rid = el.getAttribute("data-id"), rl = el.value;
      var admins = state.agents.filter(function (a) { return a.role === "admin"; });
      if (rl === "agent" && admins.length === 1 && admins[0].id === rid) {
        session.notice = { type: "err", text: "Keep at least one owner. Promote someone else first." };
        render(); return;
      }
      save(TCDB.write.setAgentRole(rid, rl), function (saved) { upsertLocal(state.agents, saved); });
      return;
    }
  });

  document.addEventListener("input", function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!el) return;
    var a = el.getAttribute("data-act");
    if (a === "dealsearch") {
      /* render() rebuilds the DOM, so put the cursor back where it was. */
      var caret = el.selectionStart;
      setUI("dealSearch", el.value);
      render();
      var again = byId("f-dsearch");
      if (again) {
        again.focus();
        try { again.setSelectionRange(caret, caret); } catch (e) {}
      }
      return;
    }
    if (a === "calls-int") {
      /* Drop the fraction rather than the dot — "12.7" is 12 calls, not 127. */
      var cleaned = el.value.replace(/[^0-9.]/g, "").split(".")[0];
      if (cleaned !== el.value) el.value = cleaned;
      refreshCalc();
      return;
    }
    if (a === "goalcalc") {
      var gbox = byId("g-comm");
      if (gbox) gbox.textContent = commissionGoalLine(num(el.value), me());
      return;
    }
    if (a === "recalc") refreshCalc();
  });

  document.addEventListener("submit", function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest("form[data-act]") : null;
    if (!form) return;
    ev.preventDefault();
    var act = form.getAttribute("data-act");
    if (act === "add-product") {
      var apc = form.getAttribute("data-carrier"), apn = val("np-name"), apr = val("np-rate");
      if (!apn) { session.notice = { type: "err", text: "Give the product a name." }; render(); return; }
      var dupe = productsOf(apc).some(function (x) { return x.name.toLowerCase() === apn.toLowerCase(); });
      if (dupe) { session.notice = { type: "err", text: "That carrier already has a product by that name." }; render(); return; }
      return save(TCDB.write.setGridRate(apc, apn, num(apr)), function () {
        gridRoot();
        if (!state.grid[apc]) state.grid[apc] = {};
        state.grid[apc][apn] = num(apr);
      });
    }
    if (act === "save-calls") return saveCalls(form);
    if (act === "save-deal") return saveDeal(form);
    if (act === "save-settings") {
      return save(TCDB.write.saveOrg({
        name: val("o-name") || state.org.name,
        houseLevel: byId("o-house").value,
        costPerCall: num(val("o-cpc")),
        defaultLevel: byId("o-deflvl").value,
        advanceRate: num(val("o-adv"))
      }), function (saved) {
        var g = state.org.goals;
        state.org = saved;
        state.org.goals = g;
      });
    }
    if (act === "save-password") {
      var newPw = val("pw-new"), newPw2 = val("pw-new2");
      var box = byId("pw-msg");
      var say = function (text, kind) {
        if (box) box.innerHTML = '<div class="msg ' + (kind || "err") + '">' + esc(text) + "</div>";
      };
      if (newPw.length < PW_MIN) return say("Choose a password of at least " + PW_MIN + " characters.");
      if (newPw !== newPw2) return say("Those passwords do not match.");
      say("Changing it\u2026", "info");
      TCDB.auth.updatePassword(newPw).then(function (r) {
        if (r.error) return say(dbMessage(r.error));
        session.notice = { type: "ok", text: "Password changed. Use it the next time you sign in." };
        render();
      }).catch(function (e) { say(dbMessage(e)); });
      return;
    }
    if (act === "save-goals") {
      var scope = form.getAttribute("data-scope");
      goalsRoot();
      if (scope === "org") {
        var og = { calls: num(val("g-calls")), deals: num(val("g-deals")),
                   placed: num(val("g-placed")), net: num(val("g-net")) };
        return save(TCDB.write.saveOrgGoals(og), function () { state.goals.org = og; state.org.goals = og; });
      }
      var ag = { calls: num(val("g-calls")), deals: num(val("g-deals")), premium: num(val("g-premium")) };
      ag.commission = commissionGoal(ag.premium, me());
      return save(TCDB.write.saveAgentGoals(session.agentId, ag), function () {
        state.goals.byAgent[session.agentId] = ag;
      });
    }
  });

  /* ================================================================= BOOT */
  var TITLE = "Thrive LOA Producer Desk";

  function splash(msg, kind) {
    var root = byId("root");
    if (!root) return;
    root.innerHTML = '<div class="auth-shell"><div class="auth-card">'
      + '<div class="auth-top"><div class="wordmark">' + logoMark("big") + '<div class="lock">'
      + "<h1>Thrive Companies LOA</h1><p>Producer Desk</p></div></div></div>"
      + '<div class="auth-body"><div class="msg ' + (kind || "info") + '">' + esc(msg) + "</div></div>"
      + "</div></div>";
  }

  /** Pull the whole visible book down, then hand over to the normal render. */
  function loadAndRender() {
    return TCDB.loadAll().then(function (data) {
      state.org = data.org && data.org.name ? data.org : state.org;
      state.agents = data.agents;
      state.calls = data.calls;
      state.deals = data.deals;
      state.goals = data.goals;
      state.grid = data.grid;
      booted = true;
      render();
    }).catch(function (err) {
      /* A signed-in but unapproved person reads nothing, which is not an
         error — it is the approval gate doing its job. */
      booted = true;
      session.notice = { type: "err", text: dbMessage(err) };
      render();
    });
  }

  function onSession(sess) {
    var user = sess && sess.user;
    if (!user) {
      session.authUser = null;
      session.agentId = null;
      render();
      return;
    }
    session.authUser = { id: user.id, email: user.email };
    session.agentId = user.id;
    loadAndRender();
  }

  function boot() {
    applyTheme(themePref());          /* before the first paint, so it never flashes */
    if (!global_config_ok()) return;
    splash("Loading the desk\u2026");
    try {
      TCDB.init(window.TC_CONFIG.supabaseUrl, window.TC_CONFIG.supabaseAnonKey);
    } catch (e) {
      return splash("This desk is not configured yet: " + (e && e.message ? e.message : "no Supabase client"), "err");
    }
    TCDB.auth.onChange(function (_event, sess) { onSession(sess); });
    TCDB.auth.session().then(function (r) {
      onSession(r && r.data ? r.data.session : null);
    }).catch(function () { onSession(null); });
  }

  function global_config_ok() {
    var c = window.TC_CONFIG;
    if (!c || !c.supabaseUrl || !c.supabaseAnonKey) {
      splash("This desk has no database configured. Set TC_CONFIG.supabaseUrl and supabaseAnonKey.", "err");
      return false;
    }
    return true;
  }

  boot();
})();
