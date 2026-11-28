// Token Radar dashboard: sort, filter, search and detail view over window.RADAR.
const D = window.RADAR;
const $ = (id) => document.getElementById(id);
const money = (v) => "$" + Math.round(v).toLocaleString("en-US");
const moneyShort = (v) =>
  v >= 1e9 ? "$" + (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(1) + "M" : money(v);
const pct = (g) =>
  g === null || g === undefined ? "—" : (g > 0 ? "+" : "") + g.toFixed(1) + "%";
const pctCls = (g) => (g === null || g === undefined ? "flat" : g > 0.5 ? "grow" : g < -0.5 ? "fall" : "flat");
const ageTxt = (a) => (a >= 365 ? (a / 365).toFixed(1) + "y" : a + "d");

let selected = null;

function fillOptions() {
  const cats = [...new Set(D.rows.map((r) => r.c || "Uncategorised"))].sort();
  const chains = [...new Set(D.rows.flatMap((r) => r.ch))].sort();
  for (const c of cats) $("cat").insertAdjacentHTML("beforeend", `<option>${c}</option>`);
  for (const c of chains) $("chain").insertAdjacentHTML("beforeend", `<option>${c}</option>`);
}

function currentRows() {
  const q = $("q").value.trim().toLowerCase();
  const cat = $("cat").value, chain = $("chain").value, st = $("status").value, sort = $("sort").value;
  let rows = D.rows.filter((r) => {
    if (q && !(r.n.toLowerCase().includes(q) || r.s.includes(q))) return false;
    if (cat && (r.c || "Uncategorised") !== cat) return false;
    if (chain && !r.ch.includes(chain)) return false;
    if (st === "watch" && !r.w) return false;
    if (st === "early" && r.w) return false;
    return true;
  });
  const by = {
    value: (a, b) => b.v - a.v,
    tvl: (a, b) => b.t - a.t,
    growth: (a, b) => (b.g ?? -999) - (a.g ?? -999),
    age: (a, b) => b.a - a.a,
    name: (a, b) => a.n.localeCompare(b.n),
  }[sort];
  return rows.sort(by);
}

function render() {
  const rows = currentRows();
  $("shown").textContent = `${rows.length} of ${D.rows.length} pre-token protocols shown · ranked by implied value · click any row for its farm plan`;
  $("rows").innerHTML = rows.map((r) => `<tr data-slug="${r.s}" class="${selected === r.s ? "sel" : ""}">
    <td>${r.r}</td><td><span class="nm">${r.n}</span><span class="sl">${r.s}</span></td>
    <td>${r.c || "—"}</td><td>${r.ch.slice(0, 3).join(", ")}${r.ch.length > 3 ? " +" + (r.ch.length - 3) : ""}</td>
    <td class="num">${moneyShort(r.t)}</td><td class="num ${pctCls(r.g)}">${pct(r.g)}</td>
    <td class="num">${ageTxt(r.a)}</td><td class="num"><b>${moneyShort(r.v)}</b></td>
    <td>${r.w ? '<span class="badge">WATCHLIST</span>' : '<span class="badge early">EARLY</span>'}</td></tr>`).join("");
  document.querySelectorAll("#rows tr").forEach((tr) =>
    tr.addEventListener("click", () => showDetail(tr.dataset.slug)));
}

function growthFactorOf(r) {
  const g = r.g === null || r.g === undefined ? 0 : Math.max(-50, Math.min(80, r.g));
  return 1 + (0.35 * g) / 100;
}
function ageFactorOf(r) { return 0.85 + (0.3 * Math.min(r.a, 1460)) / 1460; }
function chainFactorOf(r) { return 1 + 0.03 * Math.min(Math.max(r.ch.length - 1, 0), 5); }

function showDetail(slug) {
  const r = D.rows.find((x) => x.s === slug);
  if (!r) return;
  selected = slug;
  document.querySelectorAll("#rows tr").forEach((tr) => tr.classList.toggle("sel", tr.dataset.slug === slug));
  const gf = growthFactorOf(r), af = ageFactorOf(r), cf = chainFactorOf(r);
  $("detail").innerHTML = `<h2>${r.n}</h2>
    <p class="meta">#${r.r} · ${r.s} · ${r.c || "Uncategorised"} · ${r.ch.join(", ")} · ${r.w ? "on the watchlist" : "below-floor discovery"} · snapshot ${D.asOf}</p>
    <div class="kpis">
      <div class="kpi"><b>${money(r.v)}</b><span>Implied value</span></div>
      <div class="kpi"><b>${money(r.t)}</b><span>TVL</span></div>
      <div class="kpi"><b class="${pctCls(r.g)}">${pct(r.g)}</b><span>TVL change, 7 days</span></div>
      <div class="kpi"><b>${ageTxt(r.a)}</b><span>No-token run</span></div>
    </div>
    <h3>Value breakdown</h3>
    <div class="formula">
      ${moneyShort(r.t)} TVL × <b>${r.m.toFixed(3)}</b> peer multiple (${r.pc} trading peers in ${r.c || "its category"})<br>
      × <b>${gf.toFixed(3)}</b> growth factor (${pct(r.g)} over 7 days)<br>
      × <b>${af.toFixed(3)}</b> age factor (${r.a} days with no token recorded)<br>
      × <b>${cf.toFixed(2)}</b> chain factor (${r.ch.length} chain${r.ch.length > 1 ? "s" : ""})<br>
      = <b>${money(r.v)}</b> implied value
    </div>
    <h3>Farm plan — what to do, what it costs, how long it takes</h3>
    <ol>${r.f.map((s) => `<li>${s}</li>`).join("")}</ol>
    <p class="meta">Costs are estimates for the amounts shown; gas varies by chain congestion. The snapshot records no token for this protocol — that is DefiLlama's record, not proof it has none.</p>`;
}

function renderStats() {
  $("asOf").textContent = D.asOf;
  const wl = D.rows.filter((r) => r.w).length;
  const tvl = D.rows.reduce((s, r) => s + r.t, 0);
  const top = D.rows[0];
  $("counts").textContent = `${D.totalProtocols} protocols in snapshot · floor $${D.floor.toLocaleString("en-US")}`;
  $("stats").innerHTML = `
    <div class="stat"><b>${D.rows.length}</b><span>pre-token protocols ranked</span></div>
    <div class="stat"><b>${wl}</b><span>watchlist covered (${D.watchlistCount})</span></div>
    <div class="stat"><b>${moneyShort(tvl)}</b><span>combined TVL on the board</span></div>
    <div class="stat"><b>${D.globalMultiple.toFixed(3)}×</b><span>global peer multiple</span></div>
    <div class="stat"><b>${top ? top.n : "—"}</b><span>top pick · ${top ? moneyShort(top.v) : ""} implied</span></div>`;
  $("peers").innerHTML = D.comparables.map((c) =>
    `<tr><td>${c.cat}</td><td class="num">${c.mult.toFixed(3)}×</td><td class="num">${c.peers}</td></tr>`).join("");
}

["q", "cat", "chain", "status", "sort"].forEach((id) =>
  $(id).addEventListener("input", render));
fillOptions();
renderStats();
render();
showDetail(D.rows[0].s);
