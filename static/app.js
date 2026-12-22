// MIMIC patient explorer — plain JavaScript, no libraries. Every relationship shown is a FHIR reference in a bundle.
"use strict";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const enc = encodeURIComponent;
const short = (s, n = 30) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const fmt = (n) => Number(n ?? 0).toLocaleString();
const dt = (s) => (s ? String(s).slice(0, 16).replace("T", " ") : "");
const day = (s) => (s ? String(s).slice(0, 10) : "");
const TYPE_ORDER = ["Patient", "Encounter", "Condition", "Procedure", "MedicationRequest", "MedicationAdministration",
  "MedicationDispense", "MedicationStatement", "Medication", "Observation", "Specimen", "DerivedFact", "Location", "Organization"];
const TYPE_NAME = { MedicationRequest: "Medication request", MedicationAdministration: "Medication administration",
  MedicationDispense: "Medication dispense", MedicationStatement: "Medication statement", DerivedFact: "Derived fact (HDS)" };
const tname = (t) => TYPE_NAME[t] || t;
const color = (t) => getComputedStyle(document.documentElement).getPropertyValue("--" + t).trim() || "#7a8597";
const ENC_COLOR = { "Hospital admission": "#c2851a", "ED visit": "#d9485f", "ICU stay": "#8a55d1", Encounter: "#7a8597" };
const flagHtml = (f) => (f ? `<span class="flag ${f}">${f === "H" ? "high" : "low"}</span>` : "");

const state = { meta: null, patients: [], mode: "home", pid: null, patient: null, node: null, groups: [], open: new Map(),
  selected: null, history: [], cohort: null, timeline: null, focusConcept: null, expType: new Set() };

// ---------------------------------------------------------------------------- API
async function api(path) {
  try {
    const r = await fetch(path);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  } catch (e) { toast(e.message || String(e)); throw e; }
}
let toastTimer;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 4000);
}

// ---------------------------------------------------------------------------- search (patients + concepts across the cohort)
let searchTimer, searchSeq = 0, activeIdx = -1;
function setupSearch() {
  const q = $("#q"), box = $("#results");
  const run = async () => {
    const text = q.value.trim(); const seq = ++searchSeq;
    if (text.length < 2) { box.classList.add("hidden"); return; }
    const kind = $("#kind").value;
    const res = await api(`/api/search?q=${enc(text)}&limit=40${kind ? "&type=" + kind : ""}`).catch(() => null);
    if (seq !== searchSeq || !res) return;
    activeIdx = -1;
    let h = "";
    if (res.patients.length) h += `<div class="sec">Patients</div>` + res.patients.map((p) => `<div class="item" data-pat="${esc(p.pid)}">
        <span class="kind"><i style="background:${color("Patient")}"></i></span><b>${esc(p.pid)}</b><span class="id">MRN ${esc(p.mrn)}</span>
        <span class="muted" style="margin-left:auto">${esc(p.gender)} · ${fmt(p.n_res)} records</span></div>`).join("");
    if (res.concepts.length) h += `<div class="sec">Across all patients</div>` + res.concepts.map((c) => `<div class="item" data-ck="${esc(c.ckey)}">
        <span class="kind"><i style="background:${color(c.rtype)}"></i></span><b>${esc(short(c.name, 60))}</b>
        <span class="id">${esc(short(c.code || "", 34))}</span>
        <span class="muted" style="margin-left:auto;white-space:nowrap">${esc(tname(c.rtype))} · ${fmt(c.n_pat)} pt · ${fmt(c.n_res)}</span></div>`).join("");
    box.innerHTML = h || `<div class="item muted">No match</div>`;
    box.classList.remove("hidden");
  };
  q.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(run, 180); });
  $("#kind").addEventListener("change", run);
  q.addEventListener("keydown", (e) => {
    const items = [...box.querySelectorAll(".item[data-pat],.item[data-ck]")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); if (!items.length) return;
      activeIdx = (activeIdx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items.forEach((x, i) => x.classList.toggle("active", i === activeIdx));
      items[activeIdx].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") { const it = items[activeIdx >= 0 ? activeIdx : 0]; if (it) pickSearch(it); }
    else if (e.key === "Escape") box.classList.add("hidden");
  });
  box.addEventListener("click", (e) => { const it = e.target.closest(".item[data-pat],.item[data-ck]"); if (it) pickSearch(it); });
  document.addEventListener("click", (e) => { if (!e.target.closest(".searchwrap")) box.classList.add("hidden"); });
}
function pickSearch(it) {
  $("#results").classList.add("hidden"); $("#q").value = "";
  if (it.dataset.pat) go(`patient/${enc(it.dataset.pat)}`);
  else go(`concept/${enc(it.dataset.ck)}`);
}

// ---------------------------------------------------------------------------- routing
function go(hash) { if (location.hash.slice(1) !== hash) location.hash = hash; else route(); }
async function route() {
  const parts = location.hash.slice(1).split("/").map(decodeURIComponent);
  if (parts[0] === "patient" && parts[1]) {
    const p = state.patients.find((x) => x.pid === parts[1]);
    if (!p) { toast(`No patient ${parts[1]}`); return showHome(); }
    return showNode(p.pid, p.rid, parts[2] === "c" ? parts.slice(3).join("/") : null);
  }
  if (parts[0] === "res" && parts[1] && parts[2]) return showNode(parts[1], parts[2]);
  if (parts[0] === "timeline" && parts[1]) return showTimeline(parts[1]);
  if (parts[0] === "concept" && parts[1]) return showCohort(parts.slice(1).join("/"));
  showHome();
}
function remember(x) {   // x: {kind:'p'|'r'|'c', label, href, color}
  state.history = [x, ...state.history.filter((h) => h.href !== x.href)].slice(0, 9);
  $("#crumbs").innerHTML = `<span class="muted">Recent:</span>` + state.history.map((h) =>
    `<a href="#${esc(h.href)}"><span class="kind"><i style="background:${h.color}"></i></span> ${esc(short(h.label, 36))}</a>`).join("");
}
function tabs(pid) {
  if (!pid) { $("#tabs").innerHTML = ""; return; }
  const on = (m) => (state.mode === m ? "on" : "");
  const p = state.patients.find((x) => x.pid === pid);
  $("#tabs").innerHTML = `<button class="${state.mode === "node" && state.node?.rtype === "Patient" ? "on" : ""}" data-tab="patient">Patient graph</button>
    <button class="${on("timeline")}" data-tab="timeline">Timeline</button>`;
  $("#tabs").onclick = (e) => { const b = e.target.closest("[data-tab]"); if (!b) return;
    if (b.dataset.tab === "patient") go(`patient/${enc(pid)}`); else go(`timeline/${enc(pid)}`); };
  void p;
}

// ---------------------------------------------------------------------------- home: the cohort
const homeState = { q: "", sort: "pid", desc: false };
function patientRowVals(p) {
  return { pid: p.pid, gender: p.gender, age: p.age_first ?? -1, adm: p.encounters["Hospital admission"] || 0,
    icu: p.encounters["ICU stay"] || 0, ed: p.encounters["ED visit"] || 0, dx: p.counts.Condition || 0, n: p.n_res };
}
function showHome() {
  state.mode = "home"; state.pid = null; state.selected = null; tabs(null);
  renderHomeLeft();
  const m = state.meta || {};
  const types = Object.entries(m.types || {}).sort((a, b) => TYPE_ORDER.indexOf(a[0]) - TYPE_ORDER.indexOf(b[0]));
  $("#right").innerHTML = `<h2>MIMIC-IV demo · HDS coded</h2>
    <div class="id">${esc(m.source || "")}</div>
    <div class="kv"><span>Patients</span><span>${fmt(m.patients)}</span><span>Records</span><span>${fmt(m.resources)}</span>
      <span>References</span><span>${fmt(m.refs)}</span><span>Index built</span><span>${esc(m.built || "")}</span></div>
    <h3>Records by kind</h3>
    ${types.map(([t, n]) => `<div class="group" data-kindq="${esc(t)}"><span class="kind"><i style="background:${color(t)}"></i>${esc(tname(t))}</span><span class="cnt">${fmt(n)}</span></div>`).join("")}
    <h3>How to read it</h3>
    <p class="hint">• Pick a patient (table on the left, the map in the middle, or the search above). The patient sits in the centre; each <b>box</b> around it is one kind of record that references the patient (diagnoses, lab results, ICU chart events, medication administrations…). Click a box to list it.</p>
    <p class="hint">• Big groups are listed by <b>concept</b> (e.g. <i>Hemoglobin ×43</i>, with the latest value). Click a concept for every value over time; click a record for <b>all its attributes</b>, its codes (the final code and the hospital's original codes the HDS build replaced) and the raw FHIR JSON.</p>
    <p class="hint">• Double-click any record to put it in the centre: its references out (encounter, specimen, request, medication…) and everything that references it.</p>
    <p class="hint">• <b>Timeline</b> shows the patient's hospital admissions, ED visits and ICU stays over time.</p>
    <p class="hint">• Searching a diagnosis, drug or test lists <b>all patients</b> who have it.</p>
    <p class="hint">Names: SNOMED CT names come from the local RF2 release, HPO/ChEMBL/MONDO names from OptimusKG; otherwise the record's own words. Dates are MIMIC's shifted dates.</p>`;
  $("#right").onclick = (e) => { const k = e.target.closest("[data-kindq]"); if (k) { $("#kind").value = k.dataset.kindq; $("#q").focus(); } };
  $("#graphtitle").innerHTML = `<b>${fmt(state.patients.length)} patients</b> <span class="muted">— circle size = number of records · click for a summary · double-click to open</span>`;
  drawCohortMap();
}
function renderHomeLeft() {
  const cols = [["pid", "Patient"], ["gender", "Sex"], ["age", "Age"], ["adm", "Adm"], ["icu", "ICU"], ["ed", "ED"], ["dx", "Dx"], ["n", "Records"]];
  const q = homeState.q.toLowerCase();
  let rows = state.patients.filter((p) => !q || p.pid.toLowerCase().includes(q) || (p.mrn || "").includes(q) || (p.gender || "").startsWith(q));
  rows = rows.map((p) => ({ p, v: patientRowVals(p) }));
  rows.sort((a, b) => { const x = a.v[homeState.sort], y = b.v[homeState.sort]; const c = x < y ? -1 : x > y ? 1 : 0; return homeState.desc ? -c : c; });
  $("#left").innerHTML = `<h2>Patients</h2><div class="hint">${fmt(state.patients.length)} MIMIC-IV demo patients. Age = at first encounter. Adm / ICU / ED = number of stays; Dx = diagnoses.</div>
    <input class="filter" id="pfilter" placeholder="Filter by id, MRN or sex…" value="${esc(homeState.q)}">
    <table class="plist"><tr>${cols.map(([k, l]) => `<th data-sort="${k}" class="${k === "pid" || k === "gender" ? "" : "num"}">${l}${homeState.sort === k ? (homeState.desc ? " ▾" : " ▴") : ""}</th>`).join("")}</tr>
    ${rows.map(({ p, v }) => `<tr class="p" data-pid="${esc(p.pid)}" title="MRN ${esc(p.mrn)}${p.deceased ? " · died " + day(p.deceased) : ""}">
      <td><span class="kind"><i style="background:${p.gender === "female" ? "#c4568d" : "#2f7fd0"}"></i></span> ${esc(p.pid)}${p.deceased ? " †" : ""}</td>
      <td>${esc((p.gender || "")[0] || "")}</td><td class="num">${v.age >= 0 ? v.age : ""}</td><td class="num">${v.adm}</td><td class="num">${v.icu}</td>
      <td class="num">${v.ed}</td><td class="num">${v.dx}</td><td class="num">${fmt(v.n)}</td></tr>`).join("")}</table>`;
  const f = $("#pfilter");
  f.oninput = () => { homeState.q = f.value; renderHomeLeft(); const g = $("#pfilter"); g.focus(); g.setSelectionRange(g.value.length, g.value.length); drawCohortMap(); };
  $("#left").onclick = (e) => {
    const th = e.target.closest("[data-sort]");
    if (th) { const k = th.dataset.sort; homeState.desc = homeState.sort === k ? !homeState.desc : k !== "pid" && k !== "gender"; homeState.sort = k; return renderHomeLeft(); }
    const tr = e.target.closest("[data-pid]"); if (tr) go(`patient/${enc(tr.dataset.pid)}`);
  };
}
function patientCard(p) {
  return `<span class="kind"><i style="background:${color("Patient")}"></i>Patient</span><h2>${esc(p.pid)}</h2>
    <div class="kv"><span>MRN</span><span>${esc(p.mrn)}</span><span>Sex</span><span>${esc(p.gender)}</span>
    <span>Born</span><span>${esc(p.birth)}</span>${p.deceased ? `<span>Died</span><span>${esc(dt(p.deceased))}</span>` : ""}
    <span>Race</span><span>${esc(p.race || "—")}</span><span>Ethnicity</span><span>${esc(p.ethnicity || "—")}</span>
    <span>Marital</span><span>${esc(p.marital || "—")}</span><span>Language</span><span>${esc(p.language || "—")}</span>
    <span>Age at first stay</span><span>${p.age_first ?? "—"}</span><span>Encounters</span><span>${esc(day(p.first))} → ${esc(day(p.last))}</span></div>`;
}

// ---------------------------------------------------------------------------- node view (a patient or any resource in the centre)
const gTitle = (g) => (g.dir === "out" ? `${g.path} → ${tname(g.rtype)}` : g.dir === "bundle" ? "Medication catalogue" : tname(g.rtype) + (g.sub ? ` · ${g.sub}` : ""));
const gDir = (g) => (g.dir === "out" ? "this record refers to it" : g.dir === "bundle" ? "in this patient's bundle (used by requests)" : `refers to this via ${g.path}`);
const conceptMode = (g) => g.dir !== "out" && g.rtype !== "Encounter" && g.n > 25;
function sortGroups(gs) {
  return gs.sort((a, b) => (a.dir === "out") - (b.dir === "out") || TYPE_ORDER.indexOf(a.rtype) - TYPE_ORDER.indexOf(b.rtype) || b.n - a.n);
}
async function showNode(pid, rid, focusCkey = null) {
  const same = state.mode === "node" && state.pid === pid && state.node?.rid === rid;
  state.mode = "node"; state.pid = pid;
  if (!same) { state.open = new Map(); state.selected = null; state.expType = new Set(); }
  $("#left").innerHTML = `<div class="loading">Loading…</div>`;
  let d; try { d = await api(`/api/node?pid=${enc(pid)}&rid=${enc(rid)}`); } catch { return showHome(); }
  state.node = d.node; state.patient = d.patient; state.groups = sortGroups(d.groups);
  tabs(pid);
  const isP = d.node.rtype === "Patient";
  remember(isP ? { href: `patient/${pid}`, label: pid, color: color("Patient") }
    : { href: `res/${pid}/${rid}`, label: `${pid} · ${d.node.name}`, color: color(d.node.rtype) });
  if (!same) {
    const first = isP ? state.groups.find((g) => g.rtype === "Condition") : state.groups.find((g) => g.n <= 40 && g.dir === "in") || state.groups.find((g) => g.n <= 40);
    if (first) await openGroup(first, false);
  }
  renderNode();
  if (focusCkey) selectConcept(focusCkey);
  else if (!same) { if (isP) showPatientDetail(); else selectResource(rid, false); }
}
const nodeTotal = () => state.groups.reduce((s, g) => s + g.n, 0);
async function openGroup(g, rerender = true) {
  if (state.open.has(g.key)) { state.open.delete(g.key); if (rerender) renderNode(); return; }
  state.expType.add(`${g.dir}|${g.rtype}`);
  const o = { g, mode: conceptMode(g) ? "concepts" : "items", concepts: [], items: [], total: 0, q: "", loading: true, copen: new Map(), cshow: 60 };
  state.open.set(g.key, o);
  if (rerender) renderNode();
  await loadGroup(o, 0);
  if (rerender) renderNode();
}
async function loadGroup(o, offset) {
  const base = `pid=${enc(state.pid)}&rid=${enc(state.node.rid)}&g=${enc(o.g.key)}${o.q ? "&q=" + enc(o.q) : ""}`;
  if (o.mode === "concepts") {
    const r = await api(`/api/concepts?${base}`).catch(() => null);
    if (r) { o.concepts = r; o.total = r.length; }
  } else {
    const r = await api(`/api/items?${base}&offset=${offset}&limit=60`).catch(() => null);
    if (r) { o.items = offset ? o.items.concat(r.items) : r.items; o.total = r.total; }
  }
  o.loading = false;
}
async function toggleConcept(o, ckey) {
  if (o.copen.has(ckey)) { o.copen.delete(ckey); return renderNode(); }
  const c = { items: [], total: 0, loading: true }; o.copen.set(ckey, c); renderNode();
  const r = await api(`/api/items?pid=${enc(state.pid)}&rid=${enc(state.node.rid)}&g=${enc(o.g.key)}&ckey=${enc(ckey)}&limit=50`).catch(() => null);
  if (r) { c.items = r.items; c.total = r.total; } c.loading = false; renderNode();
}
async function moreConcept(o, ckey) {
  const c = o.copen.get(ckey); if (!c) return;
  const r = await api(`/api/items?pid=${enc(state.pid)}&rid=${enc(state.node.rid)}&g=${enc(o.g.key)}&ckey=${enc(ckey)}&limit=100&offset=${c.items.length}`).catch(() => null);
  if (r) c.items = c.items.concat(r.items); renderNode();
}
function itemLabel(x, withName = true) {
  if (x.rtype === "Condition") return withName ? esc(short(x.name, 44)) : `<span class="muted">${esc(dt(x.date))}</span>`;
  const v = x.value ? ` <span class="val">${esc(short(x.value, 40))}</span>` : "";
  return `${withName ? esc(short(x.name, 44)) : `<span class="muted">${esc(dt(x.date))}</span>`}${v} ${flagHtml(x.flag)}`;
}
function renderNode() {
  const n = state.node, isP = n.rtype === "Patient", p = state.patient;
  $("#left").innerHTML = `
    <span class="kind"><i style="background:${color(n.rtype)}"></i>${esc(tname(n.rtype))}${n.sub ? " · " + esc(n.sub) : ""}</span>
    <h2>${esc(isP ? state.pid : n.name)}</h2>
    <div class="id">${isP ? `MRN ${esc(p?.mrn)} · ${esc(p?.gender)} · born ${esc(p?.birth)}${p?.deceased ? " · died " + esc(day(p.deceased)) : ""}` : `${esc(state.pid)} · ${esc(n.rtype)}/${esc(n.rid)}`}</div>
    ${!isP && n.date ? `<div class="hint">${esc(dt(n.date))}${n.end ? " → " + esc(dt(n.end)) : ""}</div>` : ""}
    <div class="actions">${isP ? `<button data-act="details">Patient summary</button><button data-act="raw">Patient resource</button>`
      : `<button data-act="details">Record details</button><button data-act="patient">Back to ${esc(state.pid)}</button>`}
      <button data-act="timeline">Timeline</button></div>
    <input class="filter" id="find" placeholder="Find in ${esc(state.pid)}: diagnosis, drug, test…" autocomplete="off">
    <div id="findres"></div>
    <h3>Relationships (${fmt(nodeTotal())} references)</h3>
    ${state.groups.length ? "" : `<div class="hint">Nothing references this record and it references nothing.</div>`}
    ${state.groups.map((g) => { const o = state.open.get(g.key); return `
      <div class="group ${o ? "open" : ""}" data-g="${esc(g.key)}" title="${esc(gDir(g))}">
        <span class="kind"><i style="background:${color(g.rtype)}"></i></span>
        <span><span class="rel">${esc(gTitle(g))}</span><br><span class="dir">${g.dir === "out" ? "→" : "←"} ${esc(gDir(g))}</span></span>
        <span class="cnt">${fmt(g.n)}</span></div>
      ${o ? groupList(o) : ""}`; }).join("")}`;
  $("#left").onclick = onLeftClick; $("#left").oninput = onLeftInput;
  $("#graphtitle").innerHTML = `<b>${esc(short(isP ? state.pid : n.name, 50))}</b> <span class="muted">— click a box to show it · click a node for details · double-click to centre on it</span>`;
  drawNode();
}
function groupList(o) {
  if (o.loading) return `<div class="list"><div class="loading">Loading…</div></div>`;
  const k = esc(o.g.key);
  if (o.mode === "concepts") {
    const shown = o.concepts.slice(0, o.cshow);
    return `<div class="list" data-list="${k}">
      <input data-filter="${k}" placeholder="Filter these ${fmt(o.g.n)} records…" value="${esc(o.q)}">
      <div class="hint">${fmt(o.total)} distinct concept${o.total === 1 ? "" : "s"} · number = records · value = latest</div>
      ${shown.map((c) => { const co = o.copen.get(c.ckey); return `
        <div class="row ${co ? "copen" : ""} ${state.selected?.ckey === c.ckey ? "sel" : ""}" data-concept="${esc(c.ckey)}" data-k="${k}" title="${esc(c.code || "")}${c.orig ? " · record: " + esc(c.orig) : ""}">
          <span>${co ? "▾" : "▸"} ${esc(short(c.name, 38))}${c.last_value && o.g.rtype !== "Condition" ? ` <span class="val">${esc(short(c.last_value, 18))}</span>` : ""} ${flagHtml(c.last_flag)}</span><span class="deg">×${fmt(c.n)}</span></div>
        ${co ? `<div class="sublist">${co.loading ? `<div class="loading">Loading…</div>` : co.items.map((x) => `
          <div class="row ${state.selected?.rid === x.rid ? "sel" : ""}" data-pick="${esc(x.rid)}">${itemLabel(x, false)}</div>`).join("")}
          ${!co.loading && co.items.length < co.total ? `<div class="more" data-cmore="${esc(c.ckey)}" data-k="${k}">Show more (${fmt(co.items.length)} of ${fmt(co.total)})</div>` : ""}</div>` : ""}`; }).join("") || `<div class="hint">No match.</div>`}
      ${o.concepts.length > o.cshow ? `<div class="more" data-cshow="${k}">Show more concepts (${fmt(o.cshow)} of ${fmt(o.concepts.length)})</div>` : ""}</div>`;
  }
  return `<div class="list" data-list="${k}">
    ${o.total > 15 || o.q ? `<input data-filter="${k}" placeholder="Filter these ${fmt(o.g.n)}…" value="${esc(o.q)}">` : ""}
    ${o.items.map((x) => `<div class="row ${state.selected?.rid === x.rid ? "sel" : ""} " data-pick="${esc(x.rid)}" data-k="${k}" title="${esc(x.missing ? "not in this bundle" : dt(x.date))}">
      <span>${x.missing ? `<span class="muted">${esc(x.name)} (not in bundle)</span>` : itemLabel(x)}</span><span class="deg">${esc(day(x.date))}</span></div>`).join("") || `<div class="hint">No match.</div>`}
    ${o.items.length < o.total ? `<div class="more" data-more="${k}">Show more (${fmt(o.items.length)} of ${fmt(o.total)})</div>` : ""}</div>`;
}
let filterTimer, findTimer;
function onLeftInput(e) {
  if (e.target.id === "find") {
    clearTimeout(findTimer);
    const q = e.target.value.trim();
    findTimer = setTimeout(async () => {
      const box = $("#findres"); if (!box) return;
      if (q.length < 2) { box.innerHTML = ""; return; }
      const r = await api(`/api/find?pid=${enc(state.pid)}&q=${enc(q)}&limit=40`).catch(() => []);
      box.innerHTML = `<div class="list">${r.map((c) => `<div class="row" data-fck="${esc(c.ckey)}"><span class="kind"><i style="background:${color(c.rtype)}"></i></span>
        <span>${esc(short(c.name, 36))} <span class="muted">${esc(tname(c.rtype))}${c.sub ? " · " + esc(c.sub) : ""}</span></span><span class="deg">×${fmt(c.n)}</span></div>`).join("") || `<div class="hint">Nothing in this patient matches.</div>`}</div>`;
    }, 220);
    return;
  }
  const f = e.target.closest("[data-filter]"); if (!f) return;
  const o = state.open.get(f.dataset.filter); if (!o) return;
  o.q = f.value; clearTimeout(filterTimer);
  filterTimer = setTimeout(async () => {
    o.copen = new Map(); await loadGroup(o, 0); renderNode();
    const el = document.querySelector(`[data-filter="${CSS.escape(f.dataset.filter)}"]`); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }, 250);
}
async function onLeftClick(e) {
  const a = e.target.closest("[data-act]");
  if (a) {
    const act = a.dataset.act;
    if (act === "details") return state.node.rtype === "Patient" ? showPatientDetail() : selectResource(state.node.rid, false);
    if (act === "raw") return selectResource(state.node.rid, false);
    if (act === "patient") return go(`patient/${enc(state.pid)}`);
    if (act === "timeline") return go(`timeline/${enc(state.pid)}`);
  }
  const fck = e.target.closest("[data-fck]"); if (fck) return selectConcept(fck.dataset.fck);
  const cs = e.target.closest("[data-cshow]"); if (cs) { const o = state.open.get(cs.dataset.cshow); o.cshow += 100; return renderNode(); }
  const more = e.target.closest("[data-more]");
  if (more) { const o = state.open.get(more.dataset.more); await loadGroup(o, o.items.length); return renderNode(); }
  const cm = e.target.closest("[data-cmore]"); if (cm) return moreConcept(state.open.get(cm.dataset.k), cm.dataset.cmore);
  const pk = e.target.closest("[data-pick]");
  if (pk) { const it = findItem(pk.dataset.pick); if (it?.missing) return toast("That record is referenced but not included in the bundle"); return selectResource(pk.dataset.pick); }
  const c = e.target.closest("[data-concept]");
  if (c) { const o = state.open.get(c.dataset.k); toggleConcept(o, c.dataset.concept); return selectConcept(c.dataset.concept, false); }
  if (e.target.closest("input")) return;
  const g = e.target.closest("[data-g]");
  if (g) { const grp = state.groups.find((s) => s.key === g.dataset.g); if (grp) openGroup(grp); }
}
function findItem(rid) {
  for (const o of state.open.values()) {
    const x = o.items.find((i) => i.rid === rid); if (x) return x;
    for (const c of o.copen.values()) { const y = c.items.find((i) => i.rid === rid); if (y) return y; }
  }
  return null;
}
async function dblItem(rid) { const it = findItem(rid); if (it?.missing) return toast("Not in this bundle"); go(`res/${enc(state.pid)}/${enc(rid)}`); }

// ---------------------------------------------------------------------------- right panel: patient summary
async function showPatientDetail() {
  const p = state.patients.find((x) => x.pid === state.pid); if (!p) return;
  state.selected = null;
  const types = Object.entries(p.counts).sort((a, b) => TYPE_ORDER.indexOf(a[0]) - TYPE_ORDER.indexOf(b[0]));
  $("#right").innerHTML = `${patientCard(p)}
    <div class="actions"><button class="primary" data-tl>Timeline</button><button data-raw="${esc(p.rid)}">Patient resource (all attributes)</button></div>
    <h3>Records</h3>${types.map(([t, n]) => `<div class="group" data-tg="${esc(t)}"><span class="kind"><i style="background:${color(t)}"></i>${esc(tname(t))}</span><span class="cnt">${fmt(n)}</span></div>`).join("")}
    <h3>Stays</h3>${Object.entries(p.encounters).map(([s, n]) => `<div class="group" data-tl><i class="dot" style="background:${ENC_COLOR[s] || "#999"}"></i><span>${esc(s)}</span><span class="cnt">${fmt(n)}</span></div>`).join("") || `<div class="hint">None</div>`}
    <h3>Most frequent diagnoses</h3><div id="topdx" class="loading">Loading…</div>`;
  $("#right").onclick = (e) => {
    if (e.target.closest("[data-tl]")) return go(`timeline/${enc(p.pid)}`);
    const r = e.target.closest("[data-raw]"); if (r) return selectResource(r.dataset.raw, false);
    const t = e.target.closest("[data-tg]"); if (t) { const g = state.groups.find((x) => x.rtype === t.dataset.tg && x.dir !== "out"); if (g && !state.open.has(g.key)) openGroup(g); return; }
    const c = e.target.closest("[data-ck]"); if (c) return selectConcept(c.dataset.ck);
  };
  const dx = state.groups.find((g) => g.rtype === "Condition" && g.dir === "in");
  const box = () => $("#topdx");
  if (!dx) { if (box()) box().outerHTML = `<div class="hint">No diagnoses recorded.</div>`; return; }
  const cs = await api(`/api/concepts?pid=${enc(p.pid)}&rid=${enc(p.rid)}&g=${enc(dx.key)}`).catch(() => []);
  if (box()) box().outerHTML = `<div class="list">${cs.slice(0, 15).map((c) => `<div class="row" data-ck="${esc(c.ckey)}"><span>${esc(short(c.name, 46))}</span><span class="deg">×${c.n}</span></div>`).join("")}</div>`;
}

// ---------------------------------------------------------------------------- right panel: one record, every attribute
async function selectResource(rid, redraw = true) {
  state.selected = { rid };
  if (redraw && state.mode === "node") renderNode();
  $("#right").innerHTML = `<div class="loading">Loading record…</div>`;
  let d; try { d = await api(`/api/resource?pid=${enc(state.pid)}&rid=${enc(rid)}`); } catch { return; }
  if (state.selected?.rid !== rid) return;
  const n = d.node;
  const facts = [["Value", n.value ? esc(n.value) + " " + flagHtml(n.flag) : ""], ["Reference range", esc(n.range || "")],
    ["Finding (HDS)", esc(n.finding || "")], ["Status", esc(n.status || "")], ["Code", esc(n.code || "")],
    ["Record wrote", esc(n.orig || "")], ["Rule (HDS)", esc(n.rule || "")]].filter(([, v]) => v);
  const ins = d.groups.filter((g) => g.dir === "in");
  $("#right").innerHTML = `
    <span class="kind"><i style="background:${color(n.rtype)}"></i>${esc(tname(n.rtype))}${n.sub ? " · " + esc(n.sub) : ""}</span>
    <h2>${esc(n.rtype === "Patient" ? d.pid : n.name)}</h2>
    <div class="hint">${esc(dt(n.date))}${n.end ? " → " + esc(dt(n.end)) : ""}${n.date_from === "encounter" ? " (date of its encounter)" : ""}</div>
    <div class="actions">${state.node?.rid !== rid ? `<button class="primary" data-open="${esc(rid)}">Centre on this record</button>` : ""}
      ${n.key && n.rtype !== "Patient" && !n.key.startsWith("enc:") ? `<button data-ckey="${esc(n.key)}">All values for this patient</button><button data-cohort="${esc(n.key)}">Patients with this</button>` : ""}</div>
    ${facts.length ? `<div class="kv">${facts.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join("")}</div>` : ""}
    ${d.codes.length ? `<h3>Codes</h3>${d.codes.map(codeBlock).join("")}` : ""}
    <h3>References from this record (${d.out.length})</h3>
    ${d.out.length ? d.out.map((r) => refLink(r.path, r.node)).join("") : `<div class="hint">None.</div>`}
    <h3>Referenced by (${fmt(ins.reduce((s, g) => s + g.n, 0))})</h3>
    ${ins.length ? ins.map((g) => `<div class="group" data-open="${esc(rid)}"><span class="kind"><i style="background:${color(g.rtype)}"></i></span><span>${esc(gTitle(g))} <span class="dir">via ${esc(g.path)}</span></span><span class="cnt">${fmt(g.n)}</span></div>`).join("") : `<div class="hint">Nothing in the bundle references it.</div>`}
    <h3>All attributes</h3>${flatTable(d.raw)}
    <details><summary>Raw FHIR JSON</summary><pre class="json">${esc(JSON.stringify(d.raw, null, 2))}</pre></details>`;
  $("#right").onclick = rightClick;
}
function codeBlock(c) {
  const rows = c.final.map((x) => `<tr><td>${esc(x.sys)}</td><td class="id">${esc(x.code)}</td><td>${esc(x.name || x.display || "")}
      ${x.added ? `<div><span class="pill green">added by HDS</span> <span class="hint">${esc(x.rule || "")}${x.stage1 ? " · from " + esc(x.stage1) : ""}</span></div>` : ""}</td></tr>`);
  const rep = c.replaced.map((x) => `<tr class="replaced"><td>${esc(x.sys)}</td><td class="id">${esc(x.code)}</td><td>${esc(x.display || "")} <span class="pill amber">original, replaced</span></td></tr>`);
  return `<h4>${esc(c.field)}${c.text ? ` <span class="muted">· text: “${esc(c.text)}”</span>` : ""}</h4>
    <table class="codes"><tr><th>System</th><th>Code</th><th>Name</th></tr>${rows.join("")}${rep.join("")}</table>`;
}
function refLink(path, node) {
  if (node.missing) return `<div class="reflink missing"><span class="path">${esc(path)}</span><span class="kind"><i style="background:${color(node.rtype)}"></i></span><span>${esc(node.rtype)} <span class="id">${esc(node.rid)}</span> — not in the bundle</span></div>`;
  return `<div class="reflink" data-sel="${esc(node.rid)}" title="click to open this record"><span class="path">${esc(path)}</span><span class="kind"><i style="background:${color(node.rtype)}"></i></span>
    <span>${esc(short(node.rtype === "Patient" ? "Patient " + state.pid : node.name, 48))} <span class="muted">${esc(tname(node.rtype))}${node.date ? " · " + esc(day(node.date)) : ""}</span></span></div>`;
}
function flatten(o, p, out) {
  if (Array.isArray(o)) { if (!o.length) out.push([p, "[]"]); o.forEach((v, i) => flatten(v, `${p}[${i}]`, out)); }
  else if (o && typeof o === "object") { const ks = Object.keys(o); if (!ks.length) out.push([p, "{}"]); ks.forEach((k) => flatten(o[k], p ? `${p}.${k}` : k, out)); }
  else out.push([p, o]);
  return out;
}
function flatTable(raw) {
  const rows = flatten(raw, "", []);
  return `<table class="props">${rows.map(([k, v]) => `<tr><td class="path" title="${esc(k)}">${esc(k)}</td><td>${valueHtml(v)}</td></tr>`).join("")}</table>`;
}
function valueHtml(v) {
  const s = String(v);
  return s.length > 220 ? `<div class="long">${esc(s)}</div><span class="expand">show all</span>` : esc(s);
}
function rightClick(e) {
  const o = e.target.closest("[data-open]"); if (o) return go(`res/${enc(state.pid)}/${enc(o.dataset.open)}`);
  const s = e.target.closest("[data-sel]"); if (s) { const pr = state.patients.find((x) => x.rid === s.dataset.sel); return go(pr ? `patient/${enc(pr.pid)}` : `res/${enc(state.pid)}/${enc(s.dataset.sel)}`); }
  const ck = e.target.closest("[data-ckey]"); if (ck) return selectConcept(ck.dataset.ckey);
  const co = e.target.closest("[data-cohort]"); if (co) return go(`concept/${enc(co.dataset.cohort)}`);
  const r = e.target.closest("[data-rid]"); if (r) return selectResource(r.dataset.rid, state.mode === "node");
  const x = e.target.closest(".expand"); if (x) { const l = x.previousElementSibling; l.classList.toggle("open"); x.textContent = l.classList.contains("open") ? "show less" : "show all"; }
}

// ---------------------------------------------------------------------------- right panel: one concept over time, for this patient
async function selectConcept(ckey, redraw = true) {
  state.selected = { ckey };
  if (redraw && state.mode === "node") renderNode();
  $("#right").innerHTML = `<div class="loading">Loading…</div>`;
  const r = await api(`/api/byconcept?pid=${enc(state.pid)}&ckey=${enc(ckey)}&limit=1000`).catch(() => null);
  if (!r || state.selected?.ckey !== ckey) return;
  const xs = r.items; if (!xs.length) { $("#right").innerHTML = `<div class="hint">No records.</div>`; return; }
  const f = xs[xs.length - 1];
  const nums = xs.map((x) => ({ x, v: parseFloat(String(x.value ?? "").replace(/^[<>]=?/, "")) })).filter((p) => isFinite(p.v) && p.x.date && !/^\d{4}-\d\d-\d\d/.test(p.x.value || ""));
  const sameUnit = nums.length >= 2;
  $("#right").innerHTML = `
    <span class="kind"><i style="background:${color(f.rtype)}"></i>${esc(tname(f.rtype))}${f.sub ? " · " + esc(f.sub) : ""}</span>
    <h2>${esc(f.name)}</h2>
    <div class="id">${esc(f.code || ckey)}</div>${f.orig ? `<div class="hint">Record wrote: ${esc(f.orig)}</div>` : ""}
    <div class="hint">${fmt(r.total)} record${r.total === 1 ? "" : "s"} in ${esc(state.pid)} · ${esc(day(xs[0].date))} → ${esc(day(f.date))}</div>
    <div class="actions"><button data-cohort="${esc(ckey)}">Patients with this (${esc(tname(f.rtype))})</button></div>
    ${sameUnit ? chart(nums) : ""}
    <h3>Records (latest first)</h3>
    <table class="inst">${xs.slice().reverse().map((x) => `<tr data-rid="${esc(x.rid)}"><td class="id" style="white-space:nowrap">${esc(dt(x.date))}</td><td>${x.rtype === "Condition" ? "" : esc(x.value || "")} ${flagHtml(x.flag)}${x.range ? ` <span class="muted">(${esc(x.range)})</span>` : ""}${x.finding ? `<div class="hint">${esc(x.finding)}</div>` : ""}</td></tr>`).join("")}</table>
    ${r.total > xs.length ? `<div class="hint">Showing the first ${fmt(xs.length)}.</div>` : ""}`;
  $("#right").onclick = rightClick;
}
function chart(pts) {
  const W = 390, H = 170, L = 40, R = 10, T = 12, B = 24;
  const ts = pts.map((p) => Date.parse(p.x.date)), vs = pts.map((p) => p.v);
  let t0 = Math.min(...ts), t1 = Math.max(...ts); if (t1 === t0) { t0 -= 864e5; t1 += 864e5; }
  const rr = (pts[pts.length - 1].x.range || "").split("–").map(parseFloat);
  let v0 = Math.min(...vs, ...(rr.filter(isFinite))), v1 = Math.max(...vs, ...(rr.filter(isFinite)));
  if (v1 === v0) { v0 -= 1; v1 += 1; } const pad = (v1 - v0) * 0.08; v0 -= pad; v1 += pad;
  const X = (t) => L + (t - t0) / (t1 - t0) * (W - L - R), Y = (v) => T + (1 - (v - v0) / (v1 - v0)) * (H - T - B);
  let band = "";
  if (isFinite(rr[0]) && isFinite(rr[1])) band = `<rect x="${L}" y="${Y(rr[1])}" width="${W - L - R}" height="${Math.max(0, Y(rr[0]) - Y(rr[1]))}" fill="#e3f5ed"/>`;
  const path = pts.map((p, i) => `${i ? "L" : "M"}${X(ts[i]).toFixed(1)},${Y(p.v).toFixed(1)}`).join(" ");
  const dots = pts.map((p, i) => `<circle cx="${X(ts[i]).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="3" fill="${p.x.flag === "H" ? "#d9485f" : p.x.flag === "L" ? "#2f5fd0" : "#15946b"}"><title>${esc(dt(p.x.date))}: ${esc(p.x.value)}</title></circle>`).join("");
  const yt = [v0 + pad, (v0 + v1) / 2, v1 - pad].map((v) => `<text x="${L - 4}" y="${Y(v) + 3}" text-anchor="end" class="tick">${+v.toPrecision(3)}</text>`).join("");
  return `<svg width="100%" viewBox="0 0 ${W} ${H}" style="background:#fbfcfd;border:1px solid var(--line);border-radius:8px;margin-top:8px">
    ${band}<line x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}" class="axis"/>${yt}
    <text x="${L}" y="${H - 8}" class="tick">${esc(day(pts[0].x.date))}</text><text x="${W - R}" y="${H - 8}" text-anchor="end" class="tick">${esc(day(pts[pts.length - 1].x.date))}</text>
    <path d="${path}" fill="none" stroke="#9fb3cf" stroke-width="1.4"/>${dots}</svg>
    <div class="hint">${pts.length} numeric values${band ? " · green band = reference range of the latest result" : ""}</div>`;
}

// ---------------------------------------------------------------------------- cohort: one concept across all patients
async function showCohort(ckey) {
  state.mode = "cohort"; state.pid = null; state.selected = null; tabs(null);
  $("#left").innerHTML = `<div class="loading">Loading…</div>`;
  let d; try { d = await api(`/api/concept?key=${enc(ckey)}`); } catch { return showHome(); }
  state.cohort = d;
  const c = d.concept;
  remember({ href: `concept/${ckey}`, label: c.name, color: color(c.rtype) });
  $("#left").innerHTML = `<span class="kind"><i style="background:${color(c.rtype)}"></i>${esc(tname(c.rtype))}</span>
    <h2>${esc(c.name)}</h2><div class="id">${esc(c.code || c.ckey)}</div>
    <div class="hint">${fmt(c.n_res)} records in ${fmt(c.n_pat)} of ${fmt(state.patients.length)} patients</div>
    <h3>Patients</h3>
    <table class="plist"><tr><th>Patient</th><th>Sex</th><th class="num">Age</th><th class="num">Records</th><th>First → last</th></tr>
    ${d.patients.map((p) => `<tr class="p" data-cp="${esc(p.pid)}"><td>${esc(p.pid)}</td><td>${esc((p.gender || "")[0] || "")}</td><td class="num">${p.age_first ?? ""}</td>
      <td class="num">${fmt(p.n)}</td><td class="id">${esc(day(p.first))} → ${esc(day(p.last))}</td></tr>`).join("")}</table>`;
  $("#left").onclick = (e) => { const r = e.target.closest("[data-cp]"); if (r) go(`patient/${enc(r.dataset.cp)}/c/${ckey}`); };
  $("#right").innerHTML = `<h3>About this view</h3><p class="hint">Every patient with at least one record of this concept. Click a patient (list or graph) to see their records of it over time; double-click in the graph or click in the list to open the patient.</p>`;
  $("#right").onclick = rightClick;
  $("#graphtitle").innerHTML = `<b>${esc(short(c.name, 50))}</b> <span class="muted">— ${fmt(c.n_pat)} patients · size = number of records</span>`;
  drawCohort();
}
async function cohortPick(p) {
  state.selected = { pid: p.pid }; drawCohort();
  state.pid = p.pid;
  await selectConcept(state.cohort.concept.ckey, false);
  const h = $("#right h2"); if (h) h.insertAdjacentHTML("beforebegin", `<div class="actions"><button class="primary" data-openp="${esc(p.pid)}">Open ${esc(p.pid)}</button></div>`);
  $("#right").addEventListener("click", (e) => { const b = e.target.closest("[data-openp]"); if (b) go(`patient/${enc(b.dataset.openp)}/c/${state.cohort.concept.ckey}`); }, { once: true });
}

// ---------------------------------------------------------------------------- timeline
const tl = { t0: 0, t1: 1, full: [0, 1], sel: null };
async function showTimeline(pid) {
  state.mode = "timeline"; state.pid = pid; tabs(pid);
  remember({ href: `timeline/${pid}`, label: `${pid} · timeline`, color: ENC_COLOR["Hospital admission"] });
  $("#left").innerHTML = `<div class="loading">Loading…</div>`;
  let d; try { d = await api(`/api/timeline?pid=${enc(pid)}`); } catch { return showHome(); }
  state.timeline = d;
  const encs = d.encounters, byId = Object.fromEntries(encs.map((e) => [e.rid, e]));
  const kids = {}; encs.forEach((e) => { if (e.parent && byId[e.parent]) (kids[e.parent] ||= []).push(e); });
  const tops = encs.filter((e) => !e.parent || !byId[e.parent]);
  const dur = (e) => { if (!e.date || !e.end) return ""; const h = (Date.parse(e.end) - Date.parse(e.date)) / 36e5; return h < 48 ? `${Math.round(h)} h` : `${(h / 24).toFixed(1)} d`; };
  const cnt = (e) => { const c = e.counts; const bits = [["Condition", "dx"], ["Procedure", "proc"], ["Observation", "obs"], ["MedicationAdministration", "admin"], ["MedicationRequest", "orders"]]
    .filter(([k]) => c[k]).map(([k, l]) => `${fmt(c[k])} ${l}`); return bits.join(" · "); };
  const row = (e, depth) => `<div class="group ${tl.sel === e.rid ? "open" : ""}" data-enc="${esc(e.rid)}" style="margin-left:${depth * 16}px" title="double-click: centre the graph on this stay">
      <i class="dot" style="background:${ENC_COLOR[e.sub] || "#999"}"></i>
      <span><span class="rel">${esc(e.sub)}</span> <span class="muted">${esc(e.name.split(" · ")[1] || "")}</span><br>
      <span class="dir">${esc(dt(e.date))} · ${esc(dur(e))}${e.value ? " · " + esc(short(e.value, 40)) : ""}</span><br><span class="dir">${esc(cnt(e))}</span></span></div>
      ${(kids[e.rid] || []).map((k) => row(k, depth + 1)).join("")}`;
  $("#left").innerHTML = `<span class="kind"><i style="background:${color("Patient")}"></i>Patient</span><h2>${esc(pid)}</h2>
    <div class="actions"><button data-back>Patient graph</button></div>
    <h3>Stays (${encs.length})</h3><div class="hint">Chronological. ED visits and ICU stays sit under the hospital admission they are part of.</div>
    ${tops.map((e) => row(e, 0)).join("") || `<div class="hint">No encounters.</div>`}`;
  $("#left").onclick = (e) => {
    if (e.target.closest("[data-back]")) return go(`patient/${enc(pid)}`);
    const r = e.target.closest("[data-enc]"); if (!r) return;
    if (e.detail >= 2) return go(`res/${enc(pid)}/${enc(r.dataset.enc)}`);
    pickEncounter(r.dataset.enc, true);
  };
  const p = state.patients.find((x) => x.pid === pid);
  $("#right").innerHTML = p ? patientCard(p) + `<p class="hint">Click a bar or a stay for its details and diagnoses; double-click to centre the graph on it. Scroll to zoom the time axis, drag to pan, Fit to reset.</p>` : "";
  $("#right").onclick = rightClick;
  const ts = encs.flatMap((e) => [Date.parse(e.date), Date.parse(e.end || e.date)]).filter(isFinite);
  if (p?.deceased) ts.push(Date.parse(p.deceased));
  const a = Math.min(...ts), b = Math.max(...ts), pad = Math.max((b - a) * 0.04, 3 * 864e5);
  tl.full = ts.length ? [a - pad, b + pad] : [0, 1]; [tl.t0, tl.t1] = tl.full;
  $("#graphtitle").innerHTML = `<b>${esc(pid)}</b> <span class="muted">— stays over time · scroll to zoom · drag to pan</span>`;
  drawTimeline();
}
async function pickEncounter(rid, scroll) {
  tl.sel = rid; drawTimeline();
  document.querySelectorAll("#left [data-enc]").forEach((x) => x.classList.toggle("open", x.dataset.enc === rid));
  if (scroll) { const el = document.querySelector(`#left [data-enc="${CSS.escape(rid)}"]`); if (el) el.scrollIntoView({ block: "nearest" }); }
  await selectResource(rid, false);
  const e = state.timeline.encounters.find((x) => x.rid === rid);
  if (e?.conditions?.length) {
    const h = [...document.querySelectorAll("#right h3")].find((x) => x.textContent.startsWith("References from"));
    if (h) h.insertAdjacentHTML("beforebegin", `<h3>Diagnoses of this stay (${e.conditions.length})</h3><div class="list">${e.conditions.map((c) => `<div class="row"><span>${esc(c)}</span></div>`).join("")}</div>`);
  }
}

// ---------------------------------------------------------------------------- SVG drawing
const svg = $("#graph");
let view = { x: -600, y: -420, w: 1200, h: 840 }, fitBox = null;
const NS = "http://www.w3.org/2000/svg";
function el(tag, attrs, parent) { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); (parent || svg).appendChild(e); return e; }
function setView(v) { view = v; svg.setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`); }
function fit() {
  if (state.mode === "timeline") { [tl.t0, tl.t1] = tl.full; return drawTimeline(); }
  if (!fitBox) return; const r = svg.getBoundingClientRect(); const ar = (r.width || 1) / (r.height || 1);
  let { x, y, w, h } = fitBox; if (w / h < ar) { const nw = h * ar; x -= (nw - w) / 2; w = nw; } else { const nh = w / ar; y -= (nh - h) / 2; h = nh; } setView({ x, y, w, h });
}
function zoom(f, cx, cy) {
  if (state.mode === "timeline") { const r = svg.getBoundingClientRect(); const fx = cx == null ? 0.5 : (cx - 150) / Math.max(1, r.width - 170); tlZoom(f, Math.min(1, Math.max(0, fx))); return; }
  const v = view; cx ??= v.x + v.w / 2; cy ??= v.y + v.h / 2; setView({ x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f, w: v.w * f, h: v.h * f });
}
function tlZoom(f, fx) { const span = tl.t1 - tl.t0, c = tl.t0 + span * fx, ns = Math.max(36e5 * 6, span * f); tl.t0 = c - ns * fx; tl.t1 = c + ns * (1 - fx); drawTimeline(); }
function setupPanZoom() {
  let drag = null;
  svg.addEventListener("wheel", (e) => {
    e.preventDefault(); const r = svg.getBoundingClientRect(); const f = e.deltaY > 0 ? 1.12 : 1 / 1.12;
    if (state.mode === "timeline") return tlZoom(f, Math.min(1, Math.max(0, (e.clientX - r.left - 150) / Math.max(1, r.width - 170))));
    zoom(f, view.x + (e.clientX - r.left) / r.width * view.w, view.y + (e.clientY - r.top) / r.height * view.h);
  }, { passive: false });
  svg.addEventListener("mousedown", (e) => { if (e.target.closest(".node,.cluster,.bar")) return; drag = { x: e.clientX, y: e.clientY, v: { ...view }, t: [tl.t0, tl.t1] }; svg.classList.add("dragging"); });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return; const r = svg.getBoundingClientRect();
    if (state.mode === "timeline") { const dt2 = (e.clientX - drag.x) / Math.max(1, r.width - 170) * (drag.t[1] - drag.t[0]); tl.t0 = drag.t[0] - dt2; tl.t1 = drag.t[1] - dt2; return drawTimeline(); }
    setView({ ...drag.v, x: drag.v.x - (e.clientX - drag.x) / r.width * drag.v.w, y: drag.v.y - (e.clientY - drag.y) / r.height * drag.v.h });
  });
  window.addEventListener("mouseup", () => { drag = null; svg.classList.remove("dragging"); });
  $("#zin").onclick = () => zoom(1 / 1.25); $("#zout").onclick = () => zoom(1.25); $("#zfit").onclick = fit;
  window.addEventListener("resize", () => (state.mode === "timeline" ? drawTimeline() : fit()));
}
function clear() {
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  const defs = el("defs", {}); const m = el("marker", { id: "arrow", viewBox: "0 0 10 10", refX: 10, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, defs);
  el("path", { d: "M0,0 L10,5 L0,10 z", fill: "#8f9bb0" }, m);
}
function legend(items) { $("#legend").innerHTML = items.map(([c, l]) => `<span><i style="background:${c}"></i>${esc(l)}</span>`).join(""); }
function legendTypes(types) { legend([...new Set(types)].sort((a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b)).map((t) => [color(t), tname(t)])); }
function circle(x, y, r, fill, cls, title, onClick, onDbl) {
  const c = el("circle", { cx: x, cy: y, r, class: "node" + (cls ? " " + cls : ""), fill });
  el("title", {}, c).textContent = title;
  if (onClick) c.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
  if (onDbl) c.addEventListener("dblclick", (e) => { e.stopPropagation(); onDbl(); });
  return c;
}
function label(x, y, text, anchor = "middle", cls = "") { const t = el("text", { x, y, "text-anchor": anchor, class: cls }); t.textContent = text; return t; }
function line(x1, y1, x2, y2, dir, cls = "edge") {
  const a = { x1, y1, x2, y2, class: cls };
  if (dir === 1) a["marker-end"] = "url(#arrow)"; if (dir === 2) a["marker-start"] = "url(#arrow)";
  return el("line", a);
}
function shorten(x1, y1, x2, y2, r1, r2) { const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy) || 1; return [x1 + dx / L * r1, y1 + dy / L * r1, x2 - dx / L * r2, y2 - dy / L * r2]; }

function hubsOf(groups) {   // many groups (a patient): one hub per kind of record, its sub-kinds fan out on demand
  if (groups.length <= 14) return groups.map((g) => ({ id: g.key, rtype: g.rtype, groups: [g] }));
  const m = new Map();
  groups.forEach((g) => { const id = g.dir === "out" ? g.key : `${g.dir}|${g.rtype}`; if (!m.has(id)) m.set(id, { id, rtype: g.rtype, groups: [] }); m.get(id).groups.push(g); });
  return [...m.values()];
}
function drawItems(g, o, cx, cy, ang, R, spanMax) {   // the open group's concepts or records on an arc beyond its box
  if (!o || o.loading) return R;
  const col = color(g.rtype), isC = o.mode === "concepts";
  const items = isC ? o.concepts.slice(0, 26) : o.items.slice(0, 28);
  const total = isC ? o.concepts.length : o.total;
  const span = Math.min(Math.max(items.length * 0.075, 0.35), spanMax);
  const maxN = isC ? Math.max(...items.map((c) => c.n), 1) : 1;
  let maxR = R;
  items.forEach((x, j) => {
    const t = items.length === 1 ? 0 : j / (items.length - 1) - 0.5;
    const rr = R + (j % 3) * 62, a = ang + t * span;
    const nx = Math.cos(a) * rr, ny = Math.sin(a) * rr;
    const [p1, q1, p2, q2] = shorten(cx, cy, nx, ny, 22, 9);
    line(p1, q1, p2, q2, 0).style.stroke = col + "66";
    const anchor = Math.cos(a) > 0.25 ? "start" : Math.cos(a) < -0.25 ? "end" : "middle";
    if (isC) {
      const r = 5 + 9 * Math.sqrt(x.n / maxN);
      circle(nx, ny, r, col, state.selected?.ckey === x.ckey ? "sel" : "", `${x.name}\n${x.n} records${x.last_value ? " · latest " + x.last_value : ""}\n${x.code || ""}`,
        () => { if (!o.copen.has(x.ckey)) toggleConcept(o, x.ckey); selectConcept(x.ckey, false); });
      label(nx + (anchor === "start" ? r + 4 : anchor === "end" ? -r - 4 : 0), ny + (anchor === "middle" ? r + 13 : 4), `${short(x.name, 22)} ×${x.n}`, anchor);
    } else {
      circle(nx, ny, 8, x.missing ? "#c3c9d4" : color(x.rtype), (state.selected?.rid === x.rid ? "sel" : "") + (x.missing ? " ghost" : ""), `${x.name}\n${dt(x.date)}${x.value ? "\n" + x.value : ""}`,
        () => (x.missing ? toast("Not in this bundle") : selectResource(x.rid)), () => dblItem(x.rid));
      const txt = x.rtype === "Patient" ? state.pid : g.rtype === "Encounter" ? `${x.sub || x.name} ${day(x.date)}` : x.name;
      label(nx + (anchor === "start" ? 12 : anchor === "end" ? -12 : 0), ny + (anchor === "middle" ? 21 : 4), short(txt, 24), anchor);
    }
    maxR = Math.max(maxR, rr + 170);
  });
  if (items.length < total) label(Math.cos(ang) * (R + 175), Math.sin(ang) * (R + 175), `+${fmt(total - items.length)} more (list on the left)`, "middle", "elabel");
  return maxR;
}
function groupBox(cx, cy, col, text1, text2, open, tip, onClick, small = false) {
  const box = el("g", { class: "cluster", transform: `translate(${cx},${cy})` });
  const w = Math.max(text1.length, text2.length + 2) * (small ? 6.1 : 6.6) + 22, h = small ? 34 : 40;
  el("rect", { x: -w / 2, y: -h / 2, width: w, height: h, stroke: col }, box);
  const t1 = el("text", { x: 0, y: small ? -2 : -4, "text-anchor": "middle", class: "ctext" }, box); t1.textContent = text1; t1.style.fill = col;
  el("text", { x: 0, y: small ? 11 : 12, "text-anchor": "middle" }, box).textContent = (open ? "▾ " : "▸ ") + text2;
  el("title", {}, box).textContent = tip;
  box.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
}
function drawNode() {
  clear();
  const n = state.node, hubs = hubsOf(state.groups), types = [n.rtype];
  const R1 = Math.max(220, hubs.length * 200 / (2 * Math.PI));
  const sector = (2 * Math.PI) / Math.max(hubs.length, 1);
  let maxR = R1 + 130;
  hubs.forEach((h, i) => {
    const ang = -Math.PI / 2 + i * sector, col = color(h.rtype);
    const cx = Math.cos(ang) * R1, cy = Math.sin(ang) * R1;
    types.push(h.rtype);
    const g0 = h.groups[0], dir = g0.dir === "out" ? 1 : g0.dir === "in" ? 2 : 0;
    const [a1, b1, a2, b2] = shorten(0, 0, cx, cy, 28, 34);
    line(a1, b1, a2, b2, dir, "edge strong").style.stroke = col + "99";
    if (h.groups.length === 1) {   // a single group: the box opens it directly
      const g = g0, o = state.open.get(g.key);
      groupBox(cx, cy, col, short(gTitle(g), 34), `${fmt(g.n)} record${g.n === 1 ? "" : "s"}${o && o.mode === "concepts" ? ` · ${fmt(o.total)} concepts` : ""}`, !!o,
        `${gTitle(g)}\n${gDir(g)}\nclick to ${o ? "hide" : "show"}`, () => openGroup(g));
      maxR = Math.max(maxR, drawItems(g, o, cx, cy, ang, R1 + 200, Math.min(Math.PI * 0.85, sector * 0.95 + 0.25)));
      return;
    }
    const total = h.groups.reduce((s, g) => s + g.n, 0), ex = state.expType.has(h.id);
    groupBox(cx, cy, col, tname(h.rtype), `${fmt(total)} records · ${h.groups.length} kinds`, ex,
      `${tname(h.rtype)}: ${h.groups.map((g) => g.sub || g.path).join(", ")}\nclick to ${ex ? "hide" : "show"} its kinds`,
      () => { if (ex) state.expType.delete(h.id); else state.expType.add(h.id); drawNode(); });
    if (!ex) return;
    const k = h.groups.length, R2 = R1 + 190;
    const span = Math.min(Math.PI * 0.9, Math.max(sector * 0.9, k * 0.16));
    h.groups.forEach((g, j) => {
      const a = ang + (k === 1 ? 0 : (j / (k - 1) - 0.5) * span), rr = R2 + (j % 2) * 56;
      const sx = Math.cos(a) * rr, sy = Math.sin(a) * rr, o = state.open.get(g.key);
      line(...shorten(cx, cy, sx, sy, 22, 20), 0).style.stroke = col + "88";
      groupBox(sx, sy, col, short(g.sub || g.path, 28), `${fmt(g.n)}${o && o.mode === "concepts" ? ` · ${fmt(o.total)} concepts` : ""}`, !!o,
        `${gTitle(g)}\n${gDir(g)}\nclick to ${o ? "hide" : "show"}`, () => openGroup(g), true);
      maxR = Math.max(maxR, rr + 120, drawItems(g, o, sx, sy, a, rr + 190, 1.0));
    });
  });
  const isP = n.rtype === "Patient";
  circle(0, 0, 26, color(n.rtype), "", `${isP ? state.pid : n.name}\n${n.rtype}`, () => (isP ? showPatientDetail() : selectResource(n.rid, false)));
  const ct = label(0, 46, short(isP ? state.pid : n.name, 40)); ct.style.fontWeight = "700"; ct.style.fontSize = "13px";
  fitBox = { x: -maxR, y: -maxR, w: 2 * maxR, h: 2 * maxR }; fit(); legendTypes(types);
}

function drawCohortMap() {
  clear();
  const q = homeState.q.toLowerCase();
  const ps = state.patients;
  const cols = 10, gap = 96, maxN = Math.max(...ps.map((p) => p.n_res), 1);
  ps.forEach((p, i) => {
    const x = (i % cols) * gap, y = Math.floor(i / cols) * gap;
    const dim = q && !(p.pid.toLowerCase().includes(q) || (p.mrn || "").includes(q) || (p.gender || "").startsWith(q));
    const r = 6 + 26 * Math.sqrt(p.n_res / maxN);
    const c = circle(x, y, r, p.gender === "female" ? "#c4568d" : "#2f7fd0", (dim ? "ghost" : "") + (state.selected?.pid === p.pid ? " sel" : ""),
      `${p.pid} · ${p.gender}${p.age_first != null ? ", " + p.age_first + " y" : ""}${p.deceased ? " · died" : ""}\n${fmt(p.n_res)} records · ${fmt(p.counts.Condition || 0)} diagnoses`,
      () => { state.selected = { pid: p.pid }; drawCohortMap(); $("#right").innerHTML = patientCard(p) + `<div class="actions"><button class="primary" data-openp="${esc(p.pid)}">Open patient</button><button data-tlp="${esc(p.pid)}">Timeline</button></div>`;
        $("#right").onclick = (e) => { const b = e.target.closest("[data-openp]"); if (b) go(`patient/${enc(b.dataset.openp)}`); const t = e.target.closest("[data-tlp]"); if (t) go(`timeline/${enc(t.dataset.tlp)}`); }; },
      () => go(`patient/${enc(p.pid)}`));
    if (p.deceased) { c.style.stroke = "#253041"; c.style.strokeWidth = "2.5"; }
    const t = label(x, y + r + 13, p.pid.replace("MIMIC-", "")); if (dim) t.style.opacity = ".35";
  });
  const W = (cols - 1) * gap, H = (Math.ceil(ps.length / cols) - 1) * gap;
  fitBox = { x: -60, y: -60, w: W + 120, h: H + 130 }; fit();
  legend([["#2f7fd0", "male"], ["#c4568d", "female"], ["#fff", "dark ring = died"]]);
}

function drawCohort() {
  clear();
  const d = state.cohort, c = d.concept, ps = d.patients;
  const maxN = Math.max(...ps.map((p) => p.n), 1);
  const R = Math.max(220, ps.length * 9);
  ps.forEach((p, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(ps.length, 1);
    const x = Math.cos(a) * R, y = Math.sin(a) * R, r = 6 + 14 * Math.sqrt(p.n / maxN);
    line(...shorten(0, 0, x, y, 30, r + 2), 0).style.stroke = color(c.rtype) + "55";
    circle(x, y, r, p.gender === "female" ? "#c4568d" : "#2f7fd0", state.selected?.pid === p.pid ? "sel" : "", `${p.pid} · ${p.n} records\n${day(p.first)} → ${day(p.last)}`,
      () => cohortPick(p), () => go(`patient/${enc(p.pid)}/c/${c.ckey}`));
    const anchor = Math.cos(a) > 0.25 ? "start" : Math.cos(a) < -0.25 ? "end" : "middle";
    label(x + (anchor === "start" ? r + 4 : anchor === "end" ? -r - 4 : 0), y + (anchor === "middle" ? r + 13 : 4), `${p.pid.replace("MIMIC-", "")} ×${p.n}`, anchor);
  });
  circle(0, 0, 28, color(c.rtype), "", c.name, null);
  const t = label(0, 48, short(c.name, 44)); t.style.fontWeight = "700";
  const M = R + 90; fitBox = { x: -M, y: -M, w: 2 * M, h: 2 * M }; fit();
  legend([[color(c.rtype), tname(c.rtype)], ["#2f7fd0", "male"], ["#c4568d", "female"]]);
}

function drawTimeline() {
  clear();
  const d = state.timeline; if (!d) return;
  const r = svg.getBoundingClientRect(), W = Math.max(400, r.width), H = Math.max(300, r.height);
  setView({ x: 0, y: 0, w: W, h: H });
  const L = 150, Rm = 20, top = 34;
  const lanes = ["ED visit", "Hospital admission", "ICU stay"];
  const extra = [...new Set(d.encounters.map((e) => e.sub))].filter((s) => !lanes.includes(s));
  const all = lanes.concat(extra), LH = 46;
  const X = (t) => L + (t - tl.t0) / (tl.t1 - tl.t0) * (W - L - Rm);
  all.forEach((s, i) => {
    const y = top + 26 + i * (LH + 10);
    el("rect", { x: L, y, width: W - L - Rm, height: LH, class: "lane" });
    label(L - 10, y + LH / 2 + 4, s, "end", "lanelabel");
  });
  // axis ticks: years, months or days depending on span
  const span = tl.t1 - tl.t0, D = 864e5;
  const ticks = [];
  const d0 = new Date(tl.t0);
  if (span > 3 * 365 * D) { for (let y = d0.getUTCFullYear(); Date.UTC(y, 0, 1) <= tl.t1; y++) ticks.push([Date.UTC(y, 0, 1), String(y)]); }
  else if (span > 75 * D) { for (let y = d0.getUTCFullYear(), m = d0.getUTCMonth(); Date.UTC(y, m, 1) <= tl.t1; m++) { if (m > 11) { m = 0; y++; } ticks.push([Date.UTC(y, m, 1), `${y}-${String(m + 1).padStart(2, "0")}`]); } }
  else { const step = span > 20 * D ? 7 : span > 4 * D ? 1 : 0.25; for (let t = Math.ceil(tl.t0 / (step * D)) * step * D; t <= tl.t1; t += step * D) ticks.push([t, step < 1 ? new Date(t).toISOString().slice(5, 16).replace("T", " ") : new Date(t).toISOString().slice(0, 10)]); }
  const every = Math.max(1, Math.ceil(ticks.length / Math.max(1, (W - L) / 80)));
  const bottom = top + 26 + all.length * (LH + 10);
  ticks.forEach(([t, s], i) => {
    const x = X(t); if (x < L || x > W - Rm) return;
    el("line", { x1: x, y1: top + 20, x2: x, y2: bottom, class: "axis" }).style.strokeDasharray = "2 4";
    if (i % every === 0) label(x, top + 12, s, "middle", "tick");
  });
  const p = state.patients.find((x) => x.pid === state.pid);
  if (p?.deceased) { const x = X(Date.parse(p.deceased)); if (x >= L && x <= W - Rm) { const ln = el("line", { x1: x, y1: top + 20, x2: x, y2: bottom, class: "axis" }); ln.style.stroke = "#253041"; ln.style.strokeWidth = "2"; label(x + 4, bottom + 14, "died " + day(p.deceased), "start", "tick"); } }
  const types = new Set();
  d.encounters.forEach((e) => {
    const t0 = Date.parse(e.date), t1 = Date.parse(e.end || e.date); if (!isFinite(t0)) return;
    const i = all.indexOf(e.sub); const y = top + 26 + i * (LH + 10) + 8;
    let x0 = X(t0), x1 = X(isFinite(t1) ? t1 : t0); if (x1 < L || x0 > W - Rm) return;
    x0 = Math.max(L, x0); x1 = Math.min(W - Rm, x1);
    const w = Math.max(6, x1 - x0); types.add(e.sub);
    const b = el("rect", { x: x0, y, width: w, height: LH - 16, class: "bar" + (tl.sel === e.rid ? " sel" : ""), fill: ENC_COLOR[e.sub] || "#999" });
    el("title", {}, b).textContent = `${e.name}\n${dt(e.date)} → ${dt(e.end)}\n${e.value || ""}\n${e.conditions.length} diagnoses`;
    b.addEventListener("click", (ev) => { ev.stopPropagation(); pickEncounter(e.rid, true); });
    b.addEventListener("dblclick", (ev) => { ev.stopPropagation(); go(`res/${enc(state.pid)}/${enc(e.rid)}`); });
    if (w > 70) { const t = label(x0 + 5, y + (LH - 16) / 2 + 4, short(e.value || e.name, Math.floor(w / 6.5)), "start"); t.style.fill = "#fff"; t.style.fontSize = "10.5px"; }
  });
  legend(all.map((s) => [ENC_COLOR[s] || "#999", s]));
}

// ---------------------------------------------------------------------------- start
(async function start() {
  setupSearch(); setupPanZoom();
  try {
    [state.meta, state.patients] = await Promise.all([api("/api/meta"), api("/api/patients")]);
    $("#meta").textContent = `· ${fmt(state.meta.patients)} patients · ${fmt(state.meta.resources)} records · ${fmt(state.meta.refs)} references · read-only`;
    const ts = Object.keys(state.meta.types).filter((t) => t !== "Patient").sort((a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b));
    $("#kind").innerHTML = `<option value="">All kinds</option>` + ts.map((t) => `<option value="${esc(t)}">${esc(tname(t))}</option>`).join("");
  } catch { /* toast already shown */ }
  window.addEventListener("hashchange", route);
  route();
})();
