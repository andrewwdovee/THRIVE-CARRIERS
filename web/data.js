/* =========================================================================
   Data layer — Supabase in, desk-shaped objects out.
   -------------------------------------------------------------------------
   The desk's views were written against a particular object shape, and they
   are the part of this project that has been most carefully worked over. So
   the database speaks its own snake_case and this module translates, rather
   than the other way round.

   Every write here is a targeted statement. Nothing republishes a page any
   more, so two people saving at the same moment no longer collide.
   ========================================================================= */
(function (global) {
  "use strict";

  var sb = null;

  function init(url, key) {
    if (!global.supabase || !global.supabase.createClient) {
      throw new Error("The Supabase client did not load.");
    }
    sb = global.supabase.createClient(url, key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
    });
    return sb;
  }
  function client() { return sb; }

  /* ------------------------------------------------------------ mapping */
  /* The desk says admin/agent; the database says owner/producer. Neither
     name is wrong, and translating in one place beats renaming either. */
  function roleIn(dbRole)  { return dbRole === "owner" ? "admin" : "agent"; }
  function roleOut(appRole) { return appRole === "admin" ? "owner" : "producer"; }

  function agentIn(r) {
    return {
      id: r.id, name: r.name || "", email: r.email || "", phone: r.phone || "",
      level: String(r.level == null ? "30" : r.level),
      role: roleIn(r.role), status: r.status,
      appliedOn: r.applied_on || null, startedOn: r.started_on || null,
      approvedOn: r.approved_on || null, approvedBy: r.approved_by || null,
      createdAt: r.created_at
    };
  }
  function callIn(r) {
    return { id: r.id, agentId: r.agent_id, date: r.date, calls: Number(r.calls) || 0,
             note: r.note || "", createdAt: r.created_at };
  }
  function callOut(c) {
    return { agent_id: c.agentId, date: c.date, calls: Math.max(0, Math.floor(Number(c.calls) || 0)),
             note: c.note || "" };
  }
  function dealIn(r) {
    return {
      id: r.id, agentId: r.agent_id, date: r.date, client: r.client || "",
      carrierId: r.carrier_id || "", product: r.product || "",
      mp: Number(r.mp) || 0, ap: Number(r.ap) || 0, faceAmount: Number(r.face_amount) || 0,
      status: r.status, policyNo: r.policy_no || "", notes: r.notes || "",
      agentPct: Number(r.agent_pct) || 0, housePct: Number(r.house_pct) || 0,
      agentLevelAtWrite: r.agent_level_at_write || "", houseLevelAtWrite: r.house_level_at_write || "",
      draftDate: r.draft_date || "", paidOut: !!r.paid_out, paidOutOn: r.paid_out_on || null,
      createdAt: r.created_at, updatedAt: r.updated_at
    };
  }
  function dealOut(d) {
    var out = {
      agent_id: d.agentId, date: d.date, client: d.client || "",
      carrier_id: d.carrierId || "", product: d.product || "",
      mp: Number(d.mp) || 0, ap: Number(d.ap) || 0, face_amount: Number(d.faceAmount) || 0,
      status: d.status, policy_no: d.policyNo || "", notes: d.notes || "",
      agent_pct: Number(d.agentPct) || 0, house_pct: Number(d.housePct) || 0,
      agent_level_at_write: String(d.agentLevelAtWrite || ""),
      house_level_at_write: String(d.houseLevelAtWrite || ""),
      draft_date: d.draftDate || null
    };
    /* paid_out is owner-only and guarded by a trigger; only send it when the
       caller is deliberately setting it, so a producer's save never trips it. */
    if (d.hasOwnProperty("paidOut")) {
      out.paid_out = !!d.paidOut;
      out.paid_out_on = d.paidOut ? (d.paidOutOn || todayISO()) : null;
    }
    return out;
  }
  function orgIn(r) {
    return { name: r.name, houseLevel: String(r.house_level), costPerCall: Number(r.cost_per_call),
             defaultLevel: String(r.default_level), advanceRate: Number(r.advance_rate),
             goals: r.goals || {} };
  }
  function todayISO() {
    var d = new Date(), z = d.getTimezoneOffset() * 60000;
    return new Date(d - z).toISOString().slice(0, 10);
  }

  /* --------------------------------------------------------------- auth */
  var auth = {
    signUp: function (email, password, name) {
      return sb.auth.signUp({
        email: email, password: password,
        options: { data: { name: name } }
      });
    },
    signIn: function (email, password) {
      return sb.auth.signInWithPassword({ email: email, password: password });
    },
    signOut: function () { return sb.auth.signOut(); },
    updatePassword: function (password) { return sb.auth.updateUser({ password: password }); },
    session: function () { return sb.auth.getSession(); },
    onChange: function (fn) { return sb.auth.onAuthStateChange(fn); }
  };

  /* --------------------------------------------------------------- read */
  /* One round of queries on boot. Row-level security decides what comes
     back, so a producer's "everything" is simply their own book. */
  function loadAll() {
    return Promise.all([
      sb.from("org").select("*").eq("id", 1).maybeSingle(),
      sb.from("profiles").select("*"),
      sb.from("calls").select("*"),
      sb.from("deals").select("*"),
      sb.from("goals").select("*"),
      sb.from("grid").select("*")
    ]).then(function (res) {
      var err = res.find(function (r) { return r.error; });
      if (err) throw err.error;
      var org = res[0].data ? orgIn(res[0].data) : null;
      var goals = { org: (org && org.goals) || {}, byAgent: {} };
      (res[4].data || []).forEach(function (g) {
        goals.byAgent[g.agent_id] = {
          calls: Number(g.calls) || 0, deals: Number(g.deals) || 0,
          premium: Number(g.premium) || 0, commission: Number(g.commission) || 0
        };
      });
      var grid = {};
      (res[5].data || []).forEach(function (r) {
        if (!grid[r.carrier_id]) grid[r.carrier_id] = {};
        grid[r.carrier_id][r.product] = Number(r.rate);
      });
      return {
        org: org || {},
        agents: (res[1].data || []).map(agentIn),
        calls: (res[2].data || []).map(callIn),
        deals: (res[3].data || []).map(dealIn),
        goals: goals,
        grid: grid
      };
    });
  }

  /* -------------------------------------------------------------- write */
  function unwrap(p) {
    return p.then(function (r) {
      if (r.error) throw r.error;
      return r.data;
    });
  }

  var write = {
    saveCall: function (c) {
      return unwrap(sb.from("calls").upsert(callOut(c), { onConflict: "agent_id,date" })
        .select().single()).then(callIn);
    },
    deleteCall: function (id) { return unwrap(sb.from("calls").delete().eq("id", id)); },

    addDeal: function (d) {
      return unwrap(sb.from("deals").insert(dealOut(d)).select().single()).then(dealIn);
    },
    updateDeal: function (id, d) {
      return unwrap(sb.from("deals").update(dealOut(d)).eq("id", id).select().single()).then(dealIn);
    },
    deleteDeal: function (id) { return unwrap(sb.from("deals").delete().eq("id", id)); },
    setPaidOut: function (id, paid) {
      return unwrap(sb.from("deals").update({
        paid_out: paid, paid_out_on: paid ? todayISO() : null
      }).eq("id", id).select().single()).then(dealIn);
    },
    setDealStatus: function (id, status) {
      return unwrap(sb.from("deals").update({ status: status }).eq("id", id).select().single()).then(dealIn);
    },

    saveOrg: function (o) {
      return unwrap(sb.from("org").update({
        name: o.name, house_level: String(o.houseLevel), cost_per_call: Number(o.costPerCall),
        default_level: String(o.defaultLevel), advance_rate: Number(o.advanceRate),
        updated_at: new Date().toISOString()
      }).eq("id", 1).select().single()).then(orgIn);
    },
    saveOrgGoals: function (goals) {
      return unwrap(sb.from("org").update({ goals: goals }).eq("id", 1).select().single());
    },
    saveAgentGoals: function (agentId, g) {
      return unwrap(sb.from("goals").upsert({
        agent_id: agentId, calls: Number(g.calls) || 0, deals: Number(g.deals) || 0,
        premium: Number(g.premium) || 0, commission: Number(g.commission) || 0,
        updated_at: new Date().toISOString()
      }, { onConflict: "agent_id" }).select().single());
    },

    setGridRate: function (carrierId, product, rate) {
      return unwrap(sb.from("grid").upsert({
        carrier_id: carrierId, product: product, rate: Number(rate),
        updated_at: new Date().toISOString()
      }, { onConflict: "carrier_id,product" }).select().single());
    },
    clearGridRate: function (carrierId, product) {
      return unwrap(sb.from("grid").delete().eq("carrier_id", carrierId).eq("product", product));
    },

    /* roster — every one of these is refused by the database unless the
       caller is an active owner, whatever the page believes */
    approveAgent: function (id, level, appRole, byId) {
      return unwrap(sb.from("profiles").update({
        status: "active", role: roleOut(appRole), level: String(level),
        started_on: todayISO(), approved_on: todayISO(), approved_by: byId
      }).eq("id", id).select().single()).then(agentIn);
    },
    declineAgent: function (id, byId) {
      return unwrap(sb.from("profiles").update({ status: "declined", approved_by: byId })
        .eq("id", id).select().single()).then(agentIn);
    },
    setAgentLevel: function (id, level) {
      return unwrap(sb.from("profiles").update({ level: String(level) })
        .eq("id", id).select().single()).then(agentIn);
    },
    setAgentRole: function (id, appRole) {
      return unwrap(sb.from("profiles").update({ role: roleOut(appRole) })
        .eq("id", id).select().single()).then(agentIn);
    },
    setAgentStatus: function (id, status) {
      return unwrap(sb.from("profiles").update({ status: status })
        .eq("id", id).select().single()).then(agentIn);
    },
    saveOwnProfile: function (id, patch) {
      return unwrap(sb.from("profiles").update(patch).eq("id", id).select().single()).then(agentIn);
    }
  };

  global.TCDB = {
    init: init, client: client, auth: auth, loadAll: loadAll, write: write,
    map: { agentIn: agentIn, callIn: callIn, dealIn: dealIn, orgIn: orgIn,
           roleIn: roleIn, roleOut: roleOut }
  };
})(window);
