/* An in-memory stand-in for the parts of supabase-js this desk uses.
   It enforces no rules — the access rules are proven against real Postgres
   in test/rls. This exists to exercise the page: boot, auth, load, render
   and every write path, without a network. */
window.__FAKE = {
  rows: { org: [], profiles: [], calls: [], deals: [], goals: [], grid: [] },
  users: [],
  session: null,
  listeners: [],
  calls: []           // a log of every query, so tests can assert on them
};

(function () {
  var F = window.__FAKE;
  var uid = function () { return "id_" + Math.random().toString(36).slice(2, 10); };
  var clone = function (o) { return JSON.parse(JSON.stringify(o)); };

  function match(row, filters) {
    return filters.every(function (f) { return String(row[f[0]]) === String(f[1]); });
  }

  function table(name) {
    var filters = [], op = null, payload = null, wantSingle = false, conflict = null;
    var api = {
      select: function () { if (!op) op = "select"; return api; },
      eq: function (col, v) { filters.push([col, v]); return api; },
      insert: function (d) { op = "insert"; payload = d; return api; },
      update: function (d) { op = "update"; payload = d; return api; },
      upsert: function (d, o) { op = "upsert"; payload = d; conflict = o && o.onConflict; return api; },
      delete: function () { op = "delete"; return api; },
      maybeSingle: function () { wantSingle = "maybe"; return api.then(); },
      single: function () { wantSingle = true; return api.then(); },
      then: function (res, rej) {
        var out, rows = F.rows[name];
        F.calls.push({ table: name, op: op, filters: clone(filters) });
        try {
          if (op === "select") {
            out = rows.filter(function (r) { return match(r, filters); }).map(clone);
          } else if (op === "insert") {
            var row = Object.assign({ id: uid(), created_at: new Date().toISOString() }, payload);
            rows.push(row); out = [clone(row)];
          } else if (op === "upsert") {
            var keys = (conflict || "id").split(",");
            var hit = rows.find(function (r) {
              return keys.every(function (k) { return String(r[k]) === String(payload[k]); });
            });
            if (hit) { Object.assign(hit, payload); out = [clone(hit)]; }
            else {
              var nr = Object.assign({ id: uid(), created_at: new Date().toISOString() }, payload);
              rows.push(nr); out = [clone(nr)];
            }
          } else if (op === "update") {
            var hits = rows.filter(function (r) { return match(r, filters); });
            hits.forEach(function (r) { Object.assign(r, payload); });
            out = hits.map(clone);
          } else if (op === "delete") {
            var keep = [], gone = [];
            rows.forEach(function (r) { (match(r, filters) ? gone : keep).push(r); });
            F.rows[name] = keep; out = gone.map(clone);
          }
        } catch (e) { return Promise.resolve({ data: null, error: e }).then(res, rej); }
        var payloadOut = wantSingle ? (out[0] || null) : out;
        var err = (wantSingle === true && !out.length) ? { message: "no rows returned" } : null;
        return Promise.resolve({ data: payloadOut, error: err }).then(res, rej);
      },
      catch: function (fn) { return api.then(null, fn); }
    };
    return api;
  }

  function fire() {
    F.listeners.forEach(function (fn) { fn("SIGNED_IN", F.session); });
  }

  window.supabase = {
    createClient: function () {
      return {
        from: table,
        auth: {
          signUp: function (o) {
            if (F.users.some(function (u) { return u.email === o.email; })) {
              return Promise.resolve({ data: null, error: { message: "User already registered" } });
            }
            var u = { id: uid(), email: o.email, password: o.password };
            F.users.push(u);
            /* the database trigger does this for real */
            F.rows.profiles.push({
              id: u.id, name: (o.options && o.options.data && o.options.data.name) || "",
              email: o.email, phone: "", level: "30", role: "producer", status: "pending",
              applied_on: new Date().toISOString().slice(0, 10), created_at: new Date().toISOString()
            });
            F.session = { user: { id: u.id, email: u.email } };
            setTimeout(fire, 0);
            return Promise.resolve({ data: { session: F.session, user: u }, error: null });
          },
          signInWithPassword: function (o) {
            var u = F.users.find(function (x) { return x.email === o.email && x.password === o.password; });
            if (!u) return Promise.resolve({ data: null, error: { message: "Invalid login credentials" } });
            F.session = { user: { id: u.id, email: u.email } };
            setTimeout(fire, 0);
            return Promise.resolve({ data: { session: F.session, user: u }, error: null });
          },
          signOut: function () {
            F.session = null;
            setTimeout(function () { F.listeners.forEach(function (fn) { fn("SIGNED_OUT", null); }); }, 0);
            return Promise.resolve({ error: null });
          },
          updateUser: function (o) {
            var u = F.users.find(function (x) { return F.session && x.id === F.session.user.id; });
            if (u && o.password) u.password = o.password;
            return Promise.resolve({ data: { user: u }, error: null });
          },
          getSession: function () { return Promise.resolve({ data: { session: F.session }, error: null }); },
          onAuthStateChange: function (fn) {
            F.listeners.push(fn);
            return { data: { subscription: { unsubscribe: function () {} } } };
          }
        }
      };
    }
  };
})();
