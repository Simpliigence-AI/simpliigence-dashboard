// ../../../tmp/t/sb.mjs
var q = (t) => {
  let f = [], patch = null, single = false;
  const o = {
    select() {
      return o;
    },
    eq(k, v) {
      f.push((r) => r[k] === v);
      return o;
    },
    or() {
      return o;
    },
    order() {
      return o;
    },
    update(p2) {
      patch = p2;
      return o;
    },
    in(k, v) {
      f.push((r) => v.includes(r[k]));
      return o;
    },
    maybeSingle() {
      single = true;
      return o;
    },
    upsert() {
      return o;
    },
    delete() {
      return o;
    },
    not() {
      return o;
    },
    then(res) {
      const rows = (globalThis.DB[t] ?? []).filter((r) => f.every((x) => x(r)));
      if (patch) {
        globalThis.WRITES.push([t, patch]);
        rows.forEach((r) => Object.assign(r, patch));
      }
      res({ data: single ? rows[0] ?? null : rows, error: null });
    }
  };
  return o;
};
var createClient = () => ({ from: q, rpc: async (n) => ({ data: n === "is_partner" ? false : globalThis.EDIT !== false || !/x/.test("x") }), auth: { getUser: async () => ({ data: { user: { email: "t@example.com" } } }) } });

// supabase/functions/ado-sync/match.ts
var STOP = new Set("a an and are as at be by for from i in into is it its my of on or so that the their them this to via want when with".split(" "));
var SIMILAR = 0.6;
var text = (html) => String(html ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
var stripKey = (title) => title.replace(/^\s*(?:\[[^\]]*\]\s*)+/, "").replace(/^\s*[a-z]{1,8}\d*(?:-\d+)+\b\s*[-–—:.]*\s*/i, "");
var wantOf = (s) => /\bi want\s+(.+?)(?:,?\s+so that\b|\.\s|\.?$)/i.exec(s)?.[1] ?? "";
function words(s) {
  const w = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter((x) => x && !STOP.has(x));
  return new Set(w.map((x) => x.length > 3 && x.endsWith("s") && !x.endsWith("ss") ? x.slice(0, -1) : x));
}
function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  if (n < 2 && !(a.size === 1 && b.size === 1)) return 0;
  return 2 * n / (a.size + b.size);
}
function indexBoard(board) {
  const items = board.map((story) => {
    const title = text(story.title);
    const phrases = [wantOf(title) || stripKey(title), wantOf(text(story.description))].map(words).filter((s) => s.size);
    return { story, phrases };
  });
  return { items: items.filter((i) => i.phrases.length), unreadable: items.filter((i) => !i.phrases.length).length };
}
function findMatches(story, board) {
  const mine = [stripKey(text(story.title)), text(story.want)].map(words).filter((s) => s.size);
  return board.items.map((i) => ({ story: i.story, score: Math.max(0, ...mine.flatMap((a) => i.phrases.map((b) => overlap(a, b)))) })).filter((x) => x.score >= SIMILAR).sort((a, b) => b.score - a.score).slice(0, 3).map((x) => x.story);
}

// supabase/functions/ado-sync/index.ts
var env = (name) => Deno.env.get(name);
var SUPABASE_URL = env("SUPABASE_URL");
var SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
var ANON_KEY = env("SUPABASE_ANON_KEY");
var ORG = env("ADO_ORG") || "simpliigence";
var ADO = `https://dev.azure.com/${ORG}`;
var APP_URL = "https://deliverycockpit.simpliigence.com";
var DEFAULT_PROJECT = "Salesforce Delivery";
var BACKLINK_PREFIX = "Delivery Cockpit plan:";
var MAX_PUSH = 150;
var FIELDS = [
  "System.Id",
  "System.WorkItemType",
  "System.Title",
  "System.State",
  "System.BoardColumn",
  "System.AreaPath",
  "System.IterationPath",
  "System.AssignedTo",
  "System.Parent",
  "System.Tags",
  "System.CreatedDate",
  "System.ChangedDate",
  "Microsoft.VSTS.Common.ClosedDate",
  "Microsoft.VSTS.Scheduling.StoryPoints",
  "Microsoft.VSTS.Common.Priority"
];
var cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Content-Type": "application/json"
};
var reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
var UserError = class extends Error {
  status;
  constructor(m, status = 400) {
    super(m);
    this.status = status;
  }
};
var svc = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
var NO_PAT = "Azure DevOps isn\u2019t connected yet. In Azure DevOps create a personal access token (Work Items: Read & write, Wiki: Read, Project and Team: Read & write), then in Supabase \u2192 Edge Functions \u2192 Secrets add it as ADO_PAT.";
var NO_WRITE = "The Azure DevOps token can read work items but not write them. In Azure DevOps \u2192 Personal access tokens, edit the Delivery Cockpit token and set Work Items to Read & write.";
async function ado(url, init = {}) {
  const pat = env("ADO_PAT");
  if (!pat) throw new UserError(NO_PAT, 412);
  const r = await fetch(url, {
    ...init,
    headers: { Authorization: `Basic ${btoa(":" + pat)}`, "Content-Type": "application/json", Accept: "application/json", ...init.headers ?? {} }
  });
  const text2 = await r.text();
  if (r.status === 401 || r.status === 203) throw new UserError("Azure DevOps rejected the token (expired, revoked, missing a permission, or not for this organization). Check the ADO_PAT secret.", 401);
  if (r.status === 403) throw new UserError(`The Azure DevOps token lacks a permission for this: ${text2.slice(0, 200)}`, 403);
  if (!r.ok) {
    let msg = text2.slice(0, 300);
    try {
      msg = JSON.parse(text2).message ?? msg;
    } catch {
    }
    throw new UserError(`Azure DevOps error (${r.status}): ${msg}`, r.status === 404 ? 404 : 502);
  }
  return text2 ? JSON.parse(text2) : {};
}
var p = (s) => encodeURIComponent(s);
var wiqlQuote = (s) => s.replace(/'/g, "''");
var itemUrl = (project, id) => `${ADO}/${p(project)}/_workitems/edit/${id}`;
var sprintOf = (iteration, project) => {
  const path = String(iteration ?? "");
  return !path || path === project ? null : path.split("\\").pop() ?? null;
};
var underArea = (area, root) => {
  const a = String(area ?? "").toLowerCase();
  const r = root.toLowerCase();
  return a === r || a.startsWith(`${r}\\`);
};
async function listTeams(project) {
  const j = await ado(`${ADO}/_apis/projects/${p(project)}/teams?$top=500&api-version=7.1`);
  return (j.value ?? []).map((t) => ({ name: t.name, description: t.description ?? "" }));
}
async function listAreas(project) {
  const j = await ado(`${ADO}/${p(project)}/_apis/wit/classificationnodes/areas?$depth=10&api-version=7.1`);
  const out = [];
  const walk = (n, path) => {
    out.push(path);
    for (const c of n.children ?? []) walk(c, `${path}\\${c.name}`);
  };
  walk(j, j.name ?? project);
  return out;
}
async function batch(project, ids, fields) {
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const b = await ado(`${ADO}/${p(project)}/_apis/wit/workitemsbatch?api-version=7.1`, {
      method: "POST",
      body: JSON.stringify({ ids: ids.slice(i, i + 200), fields, errorPolicy: "omit" })
    });
    for (const it of b.value ?? []) if (it?.fields) out.push(it);
  }
  return out;
}
async function syncPlan(plan) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  try {
    if (!plan.ado_area_path) {
      await svc.from("ado_work_items").delete().eq("plan_id", plan.id);
      await svc.from("delivery_projects").update({ ado_synced_at: now, ado_last_error: "No area path set \u2014 pick the team\u2019s area on the Azure DevOps tab." }).eq("id", plan.id);
      return { planId: plan.id, items: 0, note: "no area path" };
    }
    const q2 = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${wiqlQuote(project)}' AND [System.AreaPath] UNDER '${wiqlQuote(plan.ado_area_path)}' ORDER BY [System.Id]`;
    const w = await ado(`${ADO}/${p(project)}/_apis/wit/wiql?api-version=7.1`, { method: "POST", body: JSON.stringify({ query: q2 }) });
    const ids = (w.workItems ?? []).map((x) => x.id);
    const rows = (await batch(project, ids, FIELDS)).map((it) => {
      const f = it.fields;
      return {
        id: it.id,
        plan_id: plan.id,
        ado_project: project,
        area_path: f["System.AreaPath"] ?? null,
        iteration_path: f["System.IterationPath"] ?? null,
        work_item_type: f["System.WorkItemType"] ?? null,
        title: f["System.Title"] ?? null,
        state: f["System.State"] ?? null,
        board_column: f["System.BoardColumn"] ?? null,
        assigned_to: f["System.AssignedTo"]?.displayName ?? null,
        parent_id: f["System.Parent"] ?? null,
        tags: f["System.Tags"] ?? null,
        story_points: f["Microsoft.VSTS.Scheduling.StoryPoints"] ?? null,
        priority: f["Microsoft.VSTS.Common.Priority"] ?? null,
        created_at: f["System.CreatedDate"] ?? null,
        changed_at: f["System.ChangedDate"] ?? null,
        closed_at: f["Microsoft.VSTS.Common.ClosedDate"] ?? null,
        web_url: itemUrl(project, it.id),
        synced_at: now
      };
    });
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await svc.from("ado_work_items").upsert(rows.slice(i, i + 500));
      if (error) throw new Error(error.message);
    }
    const keep = rows.map((r) => r.id);
    let del = svc.from("ado_work_items").delete().eq("plan_id", plan.id);
    if (keep.length) del = del.not("id", "in", `(${keep.join(",")})`);
    await del;
    let sprint = null;
    if (plan.ado_team) {
      try {
        const it = await ado(`${ADO}/${p(project)}/${p(plan.ado_team)}/_apis/work/teamsettings/iterations?$timeframe=current&api-version=7.1`);
        const c = (it.value ?? [])[0];
        if (c) sprint = { name: c.name, path: c.path, start: c.attributes?.startDate ?? null, end: c.attributes?.finishDate ?? null };
      } catch {
      }
    }
    await refreshStories(plan);
    await svc.from("delivery_projects").update({ ado_synced_at: now, ado_last_error: null, ado_sprint: sprint }).eq("id", plan.id);
    return { planId: plan.id, items: rows.length };
  } catch (e) {
    const msg = e.message;
    await svc.from("delivery_projects").update({ ado_last_error: msg.slice(0, 500) }).eq("id", plan.id);
    if (e instanceof UserError && (e.status === 412 || e.status === 401)) throw e;
    return { planId: plan.id, error: msg };
  }
}
async function currentStories(planId) {
  const { data: set, error } = await svc.from("delivery_story_sets").select("id").eq("project_id", planId).eq("state", "current").maybeSingle();
  if (error) throw new Error(error.message);
  if (!set) return [];
  const { data, error: e2 } = await svc.from("delivery_user_stories").select("*").eq("set_id", set.id).order("order_index");
  if (e2) throw new Error(e2.message);
  return data ?? [];
}
var storyPatch = (f, project) => ({
  ado_state: f["System.State"] ?? null,
  ado_sprint: sprintOf(f["System.IterationPath"], project),
  ado_assigned_to: f["System.AssignedTo"]?.displayName ?? null,
  ado_checked_at: (/* @__PURE__ */ new Date()).toISOString()
});
async function refreshStories(plan) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  const linked = (await currentStories(plan.id)).filter((s) => s.ado_id);
  if (!linked.length) return 0;
  const items = new Map((await batch(project, linked.map((s) => s.ado_id), ["System.Id", "System.State", "System.IterationPath", "System.AssignedTo"])).map((i) => [i.id, i.fields]));
  const res = await Promise.all(linked.map((s) => {
    const f = items.get(s.ado_id);
    const patch = f ? storyPatch(f, project) : { ado_state: "Not found", ado_sprint: null, ado_assigned_to: null, ado_checked_at: (/* @__PURE__ */ new Date()).toISOString() };
    return svc.from("delivery_user_stories").update(patch).eq("id", s.id);
  }));
  const bad = res.find((r) => r.error);
  if (bad) throw new Error(bad.error.message);
  return linked.length;
}
var esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\n/g, "<br>");
var PRIORITY = { must: 1, should: 2, could: 3, wont: 4 };
function storyFields(s, plan) {
  const url = `${APP_URL}/project-plans/${plan.id}?tab=stories`;
  const block = (label, v) => v ? `<p><b>${label}</b><br>${esc(v)}</p>` : "";
  const description = [
    `<p><b>As a</b> ${esc(s.role || "user")}, <b>I want</b> ${esc(s.want)} <b>so that</b> ${esc(s.so_that)}.</p>`,
    s.description ? `<p>${esc(s.description)}</p>` : "",
    block("Salesforce notes", s.sf_notes),
    block("Dependencies", s.dependencies),
    block("SOW scope item", s.sow_ref),
    `<p><a href="${esc(url)}">${esc(s.story_key)} in Delivery Cockpit</a></p>`
  ].join("");
  const ac = Array.isArray(s.acceptance_criteria) ? s.acceptance_criteria : [];
  const out = {
    "System.Title": `${s.story_key} ${s.title}`.slice(0, 255),
    "System.Description": description,
    "Microsoft.VSTS.Common.AcceptanceCriteria": ac.length ? `<ul>${ac.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""
  };
  if (s.story_points != null) out["Microsoft.VSTS.Scheduling.StoryPoints"] = s.story_points;
  if (s.priority && PRIORITY[s.priority]) out["Microsoft.VSTS.Common.Priority"] = PRIORITY[s.priority];
  return out;
}
async function writeItem(url, method, ops) {
  try {
    return await ado(url, { method, body: JSON.stringify(ops), headers: { "Content-Type": "application/json-patch+json" } });
  } catch (e) {
    if (e instanceof UserError && (e.status === 401 || e.status === 403)) throw new UserError(NO_WRITE, 403);
    throw e;
  }
}
async function epicIds(plan, project) {
  const q2 = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${wiqlQuote(project)}' AND [System.WorkItemType] = 'Epic' AND [System.State] <> 'Removed' AND [System.AreaPath] UNDER '${wiqlQuote(plan.ado_area_path)}'`;
  const w = await ado(`${ADO}/${p(project)}/_apis/wit/wiql?api-version=7.1`, { method: "POST", body: JSON.stringify({ query: q2 }) });
  const items = await batch(project, (w.workItems ?? []).map((x) => x.id), ["System.Id", "System.Title"]);
  return new Map(items.map((i) => [String(i.fields["System.Title"] ?? "").trim().toLowerCase(), i.id]));
}
async function pushOne(s, plan, project, epics, actor, dryRun) {
  const base = { storyId: s.id, key: s.story_key };
  if (!dryRun) {
    const stale = new Date(Date.now() - 5 * 6e4).toISOString();
    const { data: claimed, error } = await svc.from("delivery_user_stories").update({ ado_push_started_at: (/* @__PURE__ */ new Date()).toISOString(), ado_push_error: null }).eq("id", s.id).eq("status", "ready").or(`ado_push_started_at.is.null,ado_push_started_at.lt.${stale}`).select("id");
    if (error) return { ...base, error: error.message };
    if (!claimed?.length) return { ...base, error: "Already being pushed. Reload in a moment." };
  }
  const q2 = `${dryRun ? "validateOnly=true&" : ""}api-version=7.1`;
  let created = null;
  try {
    const ops = Object.entries(storyFields(s, plan)).map(([k, value]) => ({ op: "add", path: `/fields/${k}`, value }));
    let item;
    if (s.ado_id) {
      item = await writeItem(`${ADO}/${p(project)}/_apis/wit/workitems/${s.ado_id}?${q2}`, "PATCH", ops);
    } else {
      const tags = ["Delivery Cockpit", s.epic ? String(s.epic).replace(/[;,]/g, " ").trim() : ""].filter(Boolean).join("; ");
      ops.push({ op: "add", path: "/fields/System.AreaPath", value: plan.ado_area_path }, { op: "add", path: "/fields/System.Tags", value: tags });
      const parent = epics.get(String(s.epic ?? "").trim().toLowerCase());
      if (parent) ops.push({ op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Hierarchy-Reverse", url: `${ADO}/_apis/wit/workItems/${parent}` } });
      item = await writeItem(`${ADO}/${p(project)}/_apis/wit/workitems/$${p("User Story")}?${q2}`, "POST", ops);
      if (!dryRun) created = item.id;
    }
    if (dryRun) return { ...base, ok: true, mode: s.ado_id ? "update" : "create" };
    const id = s.ado_id ?? item.id;
    const { error } = await svc.from("delivery_user_stories").update({
      ado_id: id,
      ado_url: itemUrl(project, id),
      status: "pushed",
      ado_pushed_at: (/* @__PURE__ */ new Date()).toISOString(),
      ado_pushed_by: actor,
      ado_push_error: null,
      ado_push_started_at: null,
      ...storyPatch(item.fields ?? {}, project)
    }).eq("id", s.id);
    if (error) throw new Error(error.message);
    return { ...base, ok: true, id, mode: s.ado_id ? "update" : "create" };
  } catch (e) {
    let msg = e.message;
    if (dryRun) return { ...base, error: msg };
    const patch = { ado_push_started_at: null };
    if (created) {
      patch.ado_id = created;
      patch.ado_url = itemUrl(project, created);
    } else if (s.ado_id && e instanceof UserError && e.status === 404) {
      msg = `ADO item ${s.ado_id} was deleted. Push again to create a new one.`;
      patch.ado_id = null;
      patch.ado_url = null;
      patch.ado_state = null;
      patch.ado_sprint = null;
      patch.ado_assigned_to = null;
    }
    patch.ado_push_error = msg.slice(0, 500);
    await svc.from("delivery_user_stories").update(patch).eq("id", s.id);
    return { ...base, error: msg };
  }
}
async function readyStories(plan, storyIds) {
  if (!plan.ado_area_path) throw new UserError("This project isn\u2019t mapped to Azure DevOps yet. Pick its team and area path on the Azure DevOps tab first.");
  const stories = await currentStories(plan.id);
  const ready = stories.filter((s) => s.status === "ready" && (!storyIds || storyIds.includes(s.id)));
  if (!ready.length) throw new UserError("No stories are marked Ready.");
  return { stories, ready };
}
async function pushPreview(plan, storyIds) {
  const { stories, ready } = await readyStories(plan, storyIds);
  const project = plan.ado_project || DEFAULT_PROJECT;
  const q2 = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${wiqlQuote(project)}' AND [System.WorkItemType] = 'User Story' AND [System.State] <> 'Removed' AND [System.AreaPath] UNDER '${wiqlQuote(plan.ado_area_path)}' ORDER BY [System.Id]`;
  const [epics, w] = await Promise.all([
    epicIds(plan, project),
    ado(`${ADO}/${p(project)}/_apis/wit/wiql?api-version=7.1`, { method: "POST", body: JSON.stringify({ query: q2 }) })
  ]);
  const linked = new Set(stories.map((s) => s.ado_id).filter(Boolean));
  const ids = (w.workItems ?? []).map((x) => x.id).filter((id) => !linked.has(id));
  const items = await batch(project, ids, ["System.Id", "System.Title", "System.Description", "System.State"]);
  const board = indexBoard(items.map((i) => ({ id: i.id, title: i.fields["System.Title"] ?? "", description: i.fields["System.Description"], state: i.fields["System.State"] ?? "" })));
  return {
    boardStories: items.length,
    unreadable: board.unreadable,
    stories: ready.map((s) => ({
      id: s.id,
      key: s.story_key,
      title: s.title,
      epic: s.epic ?? null,
      adoId: s.ado_id ?? null,
      epicFound: epics.has(String(s.epic ?? "").trim().toLowerCase()),
      matches: s.ado_id ? [] : findMatches({ title: s.title, want: s.want }, board).map((m) => ({ id: m.id, title: m.title, state: m.state, url: itemUrl(project, m.id) }))
    }))
  };
}
async function push(plan, storyIds, actor, dryRun) {
  const { ready: all } = await readyStories(plan, storyIds);
  const project = plan.ado_project || DEFAULT_PROJECT;
  const todo = all.slice(0, MAX_PUSH);
  const epics = await epicIds(plan, project);
  const results = new Array(todo.length);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const k = next++;
      results[k] = await pushOne(todo[k], plan, project, epics, actor, dryRun);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker));
  if (!dryRun && results.some((r) => r.ok)) {
    try {
      await syncPlan(plan);
    } catch {
    }
  }
  return {
    dryRun,
    pushed: results.filter((r) => r.ok).length,
    created: results.filter((r) => r.ok && r.mode === "create").length,
    updated: results.filter((r) => r.ok && r.mode === "update").length,
    failed: results.filter((r) => r.error).length,
    left: all.length - todo.length,
    results
  };
}
async function readItem(plan, b) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  if (!plan.ado_area_path) throw new UserError("This project isn\u2019t mapped to Azure DevOps.");
  let id = Number(b.id);
  let story = null;
  if (b.storyId) {
    const { data } = await svc.from("delivery_user_stories").select("id, ado_id").eq("id", b.storyId).eq("project_id", plan.id).maybeSingle();
    if (!data?.ado_id) throw new UserError("This story hasn\u2019t been pushed to ADO.", 404);
    story = data;
    id = data.ado_id;
  }
  if (!Number.isInteger(id) || id <= 0) throw new UserError("Work item id required");
  let it;
  try {
    it = await ado(`${ADO}/${p(project)}/_apis/wit/workitems/${id}?$expand=all&api-version=7.1`);
  } catch (e) {
    if (e instanceof UserError && e.status === 404) throw new UserError(`ADO item ${id} no longer exists.`, 404);
    throw e;
  }
  const f = it.fields;
  if (!underArea(f["System.AreaPath"], plan.ado_area_path)) throw new UserError(`ADO item ${id} is not under this project\u2019s area path (it may have been moved).`, 403);
  if (story) await svc.from("delivery_user_stories").update(storyPatch(f, project)).eq("id", story.id);
  const relIds = (rel) => (it.relations ?? []).filter((r) => r.rel === rel).map((r) => Number(String(r.url).split("/").pop())).filter(Boolean);
  const parentId = relIds("System.LinkTypes.Hierarchy-Reverse")[0] ?? null;
  const childIds = relIds("System.LinkTypes.Hierarchy-Forward").slice(0, 100);
  const relatedIds = relIds("System.LinkTypes.Related").slice(0, 100);
  const familyIds = [.../* @__PURE__ */ new Set([...parentId ? [parentId] : [], ...childIds, ...relatedIds])];
  const [family, comments] = await Promise.all([
    familyIds.length ? batch(project, familyIds, ["System.Id", "System.Title", "System.State", "System.WorkItemType", "System.AssignedTo", "System.AreaPath"]).catch(() => []) : Promise.resolve([]),
    ado(`${ADO}/${p(project)}/_apis/wit/workItems/${id}/comments?$top=10&order=desc&api-version=7.1-preview.4`).catch(() => ({ comments: [] }))
  ]);
  const brief = (x) => ({ id: x.id, title: x.fields["System.Title"], state: x.fields["System.State"], type: x.fields["System.WorkItemType"], assignedTo: x.fields["System.AssignedTo"]?.displayName ?? null, url: itemUrl(project, x.id) });
  const near = family.filter((x) => underArea(x.fields["System.AreaPath"], plan.ado_area_path));
  const parent = near.find((x) => x.id === parentId);
  const isBug = (x) => x.fields["System.WorkItemType"] === "Bug";
  const isDone = (x) => ["closed", "done", "completed", "resolved"].includes(String(x.fields["System.State"]).toLowerCase());
  const live = near.filter((x) => x.id !== parentId && String(x.fields["System.State"]).toLowerCase() !== "removed");
  const tasks = live.filter((x) => childIds.includes(x.id) && !isBug(x));
  const bugs = live.filter(isBug);
  return {
    item: {
      id,
      url: itemUrl(project, id),
      type: f["System.WorkItemType"],
      title: f["System.Title"],
      state: f["System.State"],
      reason: f["System.Reason"] ?? null,
      boardColumn: f["System.BoardColumn"] ?? null,
      sprint: sprintOf(f["System.IterationPath"], project),
      areaPath: f["System.AreaPath"],
      assignedTo: f["System.AssignedTo"]?.displayName ?? null,
      storyPoints: f["Microsoft.VSTS.Scheduling.StoryPoints"] ?? null,
      priority: f["Microsoft.VSTS.Common.Priority"] ?? null,
      tags: String(f["System.Tags"] ?? "").split(";").map((t) => t.trim()).filter(Boolean),
      description: f["System.Description"] ?? f["Microsoft.VSTS.TCM.ReproSteps"] ?? "",
      acceptanceCriteria: f["Microsoft.VSTS.Common.AcceptanceCriteria"] ?? "",
      createdAt: f["System.CreatedDate"] ?? null,
      changedAt: f["System.ChangedDate"] ?? null,
      changedBy: f["System.ChangedBy"]?.displayName ?? null,
      parent: parent ? brief(parent) : null,
      tasks: tasks.map(brief),
      tasksDone: tasks.filter(isDone).length,
      bugs: bugs.map(brief),
      bugsOpen: bugs.filter((x) => !isDone(x)).length,
      comments: (comments.comments ?? []).map((c) => ({ id: c.id, text: c.text ?? "", by: c.createdBy?.displayName ?? null, at: c.createdDate ?? null }))
    }
  };
}
async function loadPlan(planId) {
  const { data, error } = await svc.from("delivery_projects").select("id, name, ado_project, ado_team, ado_area_path").eq("id", planId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new UserError("Plan not found", 404);
  return data;
}
async function wiki(plan, path) {
  const project = plan.ado_project || DEFAULT_PROJECT;
  const w = await ado(`${ADO}/${p(project)}/_apis/wiki/wikis?api-version=7.1`);
  const wikis = w.value ?? [];
  if (!wikis.length) return { wikis: [], pages: [], page: null };
  const wk = wikis[0];
  if (path) {
    const pg = await ado(`${ADO}/${p(project)}/_apis/wiki/wikis/${p(wk.id)}/pages?path=${p(path)}&includeContent=true&api-version=7.1`);
    return { wikis: wikis.map((x) => x.name), page: { path: pg.path, content: pg.content ?? "", url: pg.remoteUrl ?? null } };
  }
  const tree = await ado(`${ADO}/${p(project)}/_apis/wiki/wikis/${p(wk.id)}/pages?path=/&recursionLevel=full&api-version=7.1`);
  const pages = [];
  const walk = (n) => {
    if (n.path && n.path !== "/") pages.push({ path: n.path, url: n.remoteUrl ?? null });
    for (const c of n.subPages ?? []) walk(c);
  };
  walk(tree);
  return { wikis: wikis.map((x) => x.name), wikiUrl: wk.remoteUrl ?? null, pages, page: null };
}
async function backlink(plan) {
  if (!plan.ado_team) throw new UserError("Link an ADO team first.");
  const project = plan.ado_project || DEFAULT_PROJECT;
  const url = `${ADO}/_apis/projects/${p(project)}/teams/${p(plan.ado_team)}?api-version=7.1`;
  const t = await ado(url);
  const link = `${BACKLINK_PREFIX} ${APP_URL}/project-plans/${plan.id}`;
  const kept = String(t.description ?? "").split("\n").filter((l) => !l.trim().startsWith(BACKLINK_PREFIX)).join("\n").trim();
  const description = kept ? `${kept}
${link}` : link;
  await ado(url, { method: "PATCH", body: JSON.stringify({ description }) });
  await svc.from("delivery_projects").update({ ado_backlink_at: (/* @__PURE__ */ new Date()).toISOString() }).eq("id", plan.id);
  return { team: plan.ado_team, description };
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);
  try {
    const b = await req.json().catch(() => ({}));
    const secret = req.headers.get("x-cron-secret");
    let cron = false;
    let canEdit = false;
    let partner = false;
    let email = null;
    let user = null;
    if (secret) {
      const { data } = await svc.rpc("delivery_cron_secret_ok", { p_secret: secret });
      if (data !== true) return reply({ error: "Bad cron secret" }, 401);
      cron = true;
      canEdit = true;
    } else {
      const auth = req.headers.get("Authorization");
      if (!auth) return reply({ error: "Sign in required" }, 401);
      user = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
      const [{ data: u }, { data: canView }, { data: edit }, { data: isPartner }] = await Promise.all([
        user.auth.getUser(),
        user.rpc("has_tab", { p_tab_key: "project-plans", p_verb: "view" }),
        user.rpc("has_tab", { p_tab_key: "project-plans", p_verb: "edit" }),
        user.rpc("is_partner")
      ]);
      if (!u?.user) return reply({ error: "Sign in required" }, 401);
      if (canView !== true) return reply({ error: "You need access to Project Plans for this." }, 403);
      canEdit = edit === true;
      partner = isPartner !== false;
      email = u.user.email ?? null;
    }
    const planFor = async () => {
      if (!b.planId) throw new UserError("planId required");
      if (user) {
        const { data } = await user.from("delivery_projects").select("id").eq("id", b.planId).maybeSingle();
        if (!data) throw new UserError("Plan not found", 404);
      }
      return loadPlan(b.planId);
    };
    const needEdit = () => {
      if (!canEdit) throw new UserError("You need edit access to Project Plans for this.", 403);
    };
    switch (b.action) {
      case "probe": {
        if (!env("ADO_PAT")) return reply({ ok: false, connected: false, help: NO_PAT });
        const teams = await listTeams(DEFAULT_PROJECT);
        return reply({ ok: true, connected: true, org: ORG, teams: teams.length });
      }
      case "options": {
        if (partner) throw new UserError("Not available for partner accounts.", 403);
        const project = b.project || DEFAULT_PROJECT;
        const [teams, areas] = await Promise.all([listTeams(project), listAreas(project)]);
        return reply({ ok: true, project, teams: teams.map((t) => t.name), areas });
      }
      case "sync": {
        const r = await syncPlan(await planFor());
        if (r.error) throw new UserError(r.error, 502);
        return reply({ ok: true, plans: 1, items: r.items ?? 0, results: [r] });
      }
      case "cron": {
        if (!cron) throw new UserError("Not allowed", 403);
        const { data, error } = await svc.from("delivery_projects").select("id, name, ado_project, ado_team, ado_area_path").not("ado_team", "is", null);
        if (error) throw new Error(error.message);
        const results = [];
        for (const plan of data ?? []) results.push(await syncPlan(plan));
        return reply({ ok: true, plans: results.length, items: results.reduce((s, r) => s + (r.items ?? 0), 0), results });
      }
      case "push": {
        needEdit();
        const plan = await planFor();
        const ids = Array.isArray(b.storyIds) ? b.storyIds.map(String) : null;
        return reply({ ok: true, ...await push(plan, ids, email, b.dryRun === true) });
      }
      case "push-preview": {
        needEdit();
        const ids = Array.isArray(b.storyIds) ? b.storyIds.map(String) : null;
        return reply({ ok: true, ...await pushPreview(await planFor(), ids) });
      }
      case "story-status": {
        const plan = await planFor();
        return reply({ ok: true, stories: await refreshStories(plan) });
      }
      case "item":
        return reply({ ok: true, ...await readItem(await planFor(), b) });
      case "wiki":
        return reply({ ok: true, ...await wiki(await planFor(), b.path || void 0) });
      case "backlink":
        needEdit();
        return reply({ ok: true, ...await backlink(await planFor()) });
      default:
        throw new UserError(`Unknown action "${b.action}".`);
    }
  } catch (e) {
    const status = e instanceof UserError ? e.status : 500;
    const msg = e.message || String(e);
    console.error("[ado-sync]", msg);
    return reply({ error: msg }, status);
  }
});
