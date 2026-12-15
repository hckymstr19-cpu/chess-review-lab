// ---------- Chess Review Lab (phone app) ----------
"use strict";
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const S = {
  games: new Map(),      // id -> meta
  data: new Map(),       // id -> {startFen, moves}
  cur: null,             // {id, meta, data, fens}
  p: 0, flip: false, better: false, hint: false, line: null,
  editing: null,
};
let dbReady = false;
const LS = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } };
function toast(msg, ms = 3200) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- on-device storage (IndexedDB) ----------
const store = (() => {
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      if (!("indexedDB" in window)) { rej(new Error("no-idb")); return; }
      const r = indexedDB.open("chess-review-lab", 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("games")) d.createObjectStore("games");
        if (!d.objectStoreNames.contains("analyses")) d.createObjectStore("analyses");
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error || new Error("idb-open"));
      r.onblocked = () => rej(new Error("idb-blocked"));
    });
    dbp.catch(() => { dbp = null; });
    return dbp;
  }
  async function tx(name, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(name, mode); const os = t.objectStore(name);
      let out; const r = fn(os);
      if (r) r.onsuccess = () => { out = r.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  }
  return {
    get: (s, k) => tx(s, "readonly", os => os.get(k)),
    put: (s, k, v) => tx(s, "readwrite", os => os.put(v, k)),
    del: (s, k) => tx(s, "readwrite", os => os.delete(k)),
    async all(s) {
      const d = await open();
      return new Promise((res, rej) => {
        const out = new Map(); const t = d.transaction(s, "readonly");
        const c = t.objectStore(s).openCursor();
        c.onsuccess = () => { const cur = c.result; if (cur) { out.set(cur.key, cur.value); cur.continue(); } };
        t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
      });
    },
    async putMany(entries) { // [[store, key, value]]
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(["games", "analyses"], "readwrite");
        entries.forEach(([s, k, v]) => t.objectStore(s).put(v, k));
        t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
      });
    },
  };
})();
async function saveGame(id, rec) {
  S.data.set(id, rec.data); S.games.set(id, rec.meta);
  await store.putMany([["analyses", id, rec.data], ["games", id, rec.meta]]);
  if (typeof pzSoon === "function") pzSoon();
}
async function loadData(id) {
  if (S.data.has(id)) return S.data.get(id);
  const d = await store.get("analyses", id);
  if (!d) throw new Error("This game's analysis is missing.");
  S.data.set(id, d); return d;
}
async function patchMeta(id, patch) {
  const m = { ...(S.games.get(id) || {}), ...patch };
  if (patch.notes) m.notes = { ...((S.games.get(id) || {}).notes || {}), ...patch.notes };
  S.games.set(id, m);
  if (S.cur && S.cur.id === id) S.cur.meta = m;
  await store.put("games", id, m);
}


// ---------- engine (Stockfish 19 lite, WASM, in a worker) ----------
class BrowserEngine {
  constructor() { this.q = Promise.resolve(); this.ready = null; this.ls = []; }
  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((res, rej) => {
      try { this.w = new Worker("stockfish-19-lite-single.js"); } catch (e) { rej(e); return; }
      this.w.onmessage = e => { const l = String(e.data); this.ls.slice().forEach(f => f(l)); };
      this.w.onerror = e => rej(new Error("The engine failed to load."));
      const t = setTimeout(() => rej(new Error("The engine took too long to load.")), 30000);
      const on = l => {
        if (l === "uciok") { this.send("setoption name Hash value 32"); this.send("isready"); }
        if (l === "readyok") { clearTimeout(t); this.off(on); res(); }
      };
      this.ls.push(on); this.send("uci");
    });
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }
  off(f) { this.ls = this.ls.filter(x => x !== f); }
  send(c) { this.w.postMessage(c); }
  analyse(fen, depth) {
    const run = async () => {
      await this.start();
      return new Promise(res => {
        let last = { cp: 0, mate: null, pv: [] };
        const f = l => {
          if (l.startsWith("info ") && l.includes(" pv ")) {
            const m = l.match(/score (cp|mate) (-?\d+)/); const pv = l.split(" pv ")[1].trim().split(/\s+/);
            if (m) last = m[1] === "cp" ? { cp: +m[2], mate: null, pv } : { cp: null, mate: +m[2], pv };
          } else if (l.startsWith("bestmove")) {
            this.off(f);
            if (!last.pv.length) { const b = l.split(" ")[1]; if (b && b !== "(none)") last.pv = [b]; }
            res(last);
          }
        };
        this.ls.push(f); this.send("position fen " + fen); this.send("go depth " + depth);
      });
    };
    const p = this.q.then(run, run); this.q = p.catch(() => {}); return p;
  }
}
const engine = new BrowserEngine();


// ---------- library: tabs ----------
S.tab = "Games";
function setTab(t) {
  S.tab = t;
  ["Games", "Puzzles", "Insights", "Settings"].forEach(x => { $("#tab" + x).hidden = x !== t; });
  document.querySelectorAll("#tabbar button").forEach(b => b.classList.toggle("on", b.dataset.tab === t));
  if (t === "Insights") renderInsights();
  if (t === "Puzzles") renderPuzzles();
  if (t === "Settings") { renderCC(); renderCount(); }
  window.scrollTo(0, 0);
}
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function tcLabel(tc) {
  const s = String(tc || "");
  if (/^1\/\d+$/.test(s)) return `${Math.round(+s.split("/")[1] / 86400)} day${+s.split("/")[1] > 86400 ? "s" : ""}`;
  const m = s.match(/^(\d+)(?:\+(\d+))?$/); if (!m) return s;
  const b = +m[1]; return `${b >= 60 ? Math.round(b / 60) : b + "s"}|${m[2] || 0}`;
}
function tcClass(tc) {
  const s = String(tc || ""); if (/^1\//.test(s)) return "Daily";
  const m = s.match(/^(\d+)(?:\+(\d+))?$/); if (!m) return "";
  const t = +m[1] + 40 * +(m[2] || 0);
  return t < 180 ? "Bullet" : t < 600 ? "Blitz" : t < 3600 ? "Rapid" : "Classical";
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_L = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function shortDate(d) { const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${MONTHS[+m[2] - 1]} ${+m[3]}` : (d || ""); }
function monthKey(d) { const m = String(d || "").match(/^(\d{4})-(\d{2})/); return m ? `${MONTHS_L[+m[2] - 1]} ${m[1]}` : "Undated"; }
function shortOpening(o) { return String(o || "").split(/[,:]/)[0].trim(); }
function oppName(m) { return m.side === "w" ? m.black : m.side === "b" ? m.white : null; }
function sortedGames() {
  return [...S.games.entries()].sort((a, b) => (b[1].date || "").localeCompare(a[1].date || "") || (b[1].createdAt || "").localeCompare(a[1].createdAt || ""));
}
function renderCount() { const n = S.games.size; const el = $("#countNote"); if (el) el.textContent = `${n} game${n === 1 ? "" : "s"}`; }
function gameRow(id, m) {
  const me = m.side; const c = me ? m.counts?.[me] : null;
  const resTxt = m.outcome === "win" ? "W" : m.outcome === "loss" ? "L" : m.outcome === "draw" ? "D" : (/^(1-0|0-1|1\/2-1\/2)$/.test(m.result || "") ? esc(m.result === "1/2-1/2" ? "½" : m.result) : "–");
  const opp = me ? oppName(m) : `${m.white} vs ${m.black}`;
  const oppElo = me ? (me === "w" ? m.blackElo : m.whiteElo) : "";
  const sub = [shortOpening(m.opening), tcClass(m.tc), shortDate(m.date)].filter(Boolean).map(esc).join(" · ");
  return `<button class="row" data-open="${esc(id)}">
    <span class="res ${m.outcome || ""}">${resTxt}</span>
    <span class="gt"><b>${esc(opp)}${oppElo ? ` <span class="elo">${esc(oppElo)}</span>` : ""}</b><span>${sub}</span></span>
    <span class="gs">${me ? `<span class="acc">${Math.round(m.acc[me])}%</span>` : ""}<span class="marks">${m.fresh ? '<span class="mk new">New</span>' : ""}${c && c.blunder ? `<span class="mk blunder">${c.blunder}??</span>` : ""}${c && c.mistake ? `<span class="mk mistake">${c.mistake}?</span>` : ""}</span></span>
  </button>`;
}
function renderLibrary() {
  renderCount();
  if (S.tab === "Insights") renderInsights();
  const list = sortedGames(), gl = $("#gameList");
  if (!list.length) {
    gl.innerHTML = `<div class="card empty"><h2>${dbReady ? "No games yet" : "Loading your games…"}</h2>
      <p class="note" style="max-width:40ch">Link your chess.com account in Settings to load games automatically, or paste a game and the engine will go through every move.</p>
      <div class="inrow" style="justify-content:center"><button class="btn primary" data-act="new">Paste a game</button><button class="btn" data-tabgo="Settings">Link chess.com</button></div></div>`;
    return;
  }
  const groups = new Map();
  list.forEach(([id, m]) => { const k = monthKey(m.date); if (!groups.has(k)) groups.set(k, []); groups.get(k).push([id, m]); });
  gl.innerHTML = [...groups.entries()].map(([k, rows]) => `<div class="stack"><div class="sh">${esc(k)}<span>${rows.length} game${rows.length > 1 ? "s" : ""}</span></div>
    <div class="card list">${rows.map(([id, m]) => gameRow(id, m)).join("")}</div></div>`).join("");
}

// ---------- insights ----------
// practice links go to chess.com Puzzles (signed in to your own account); themed practice is under Custom Puzzles there
const CC_PUZZLES = "https://www.chess.com/puzzles/learning";
// theme names exactly as chess.com's Custom Puzzles lists them (checked Dec 2026, after its Sept 2026 theme update)
const CC_THEME = {
  hangingPiece: { pick: ["Hanging Piece"] },
  fork: { pick: ["Fork"] },
  tactics: { pick: ["Fork", "Pin", "Skewer", "Discovery"] },
  punish: { pick: ["Hanging Piece", "Trapped Piece"] },
  threats: { pick: ["Fork", "Pin", "Skewer", "Discovery"], pre: "chess.com has no defense theme, so drill the attacks your opponent uses against you." },
  kingSafety: { pick: ["Back Rank Mate", "Mating Net"] },
  mate: { pick: ["Mate in 1", "Mate in 2"] },
};
const quoteList = xs => { const q = xs.map(x => `“${x}”`); return q.length < 2 ? q[0] : `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`; };
function practiceLink(theme) {
  const t = theme && CC_THEME[theme]; if (!t) return "";
  const how = `${t.pre ? t.pre + " " : ""}In Custom Puzzles, select ${quoteList(t.pick)}.`;
  return `<a href="${CC_PUZZLES}" target="_blank" rel="noopener">Practice on chess.com ↗</a><span class="note">${how}</span>`;
}
const PRACTICE = {
  "ignored the threat": ["Before every move, ask what your opponent's last move threatens.", "threats", "Threats"],
  "failed to punish the opponent's error": ["When your opponent slips, slow down and look for checks, captures and attacks first.", "punish", "Punishing mistakes"],
  "missed a tactic": ["Scan checks, captures and attacks for both sides before settling on a quiet move.", "tactics", "Tactics"],
  "missed a capture": ["Look at every capture on the board before you move.", "hangingPiece", "Hanging pieces"],
  "exposes the king": ["Keep your king sheltered. Count your opponent's possible checks before opening lines near it.", "kingSafety", "King safety"],
  "loses material to the reply": ["Before you let go of a piece, check that it's safe and that nothing else is left hanging.", "hangingPiece", "Hanging pieces"],
  "hangs the piece it moved": ["Before you let go of a piece, check that its new square is defended.", "hangingPiece", "Hanging pieces"],
  "leaves a piece undefended": ["When a piece moves, check what it was protecting.", "hangingPiece", "Hanging pieces"],
  "walks into a fork": ["Watch for knight and queen moves that hit two of your pieces at once.", "fork", "Forks"],
  "missed a fork": ["Look for moves that attack two things at once, especially with knights.", "fork", "Forks"],
  "allows forced mate": ["Look at every check your opponent has before you move.", "kingSafety", "King safety"],
  "missed forced mate": ["Look for checks first. Mating patterns are worth drilling.", "mate", "Checkmates"],
  "time trouble": ["Spend less time early so you have enough for the critical moments.", null, null],
  "moved too fast": ["Take a few seconds on every move, especially right after your opponent's.", null, null],
};
function renderInsights() {
  const el = $("#tabInsights");
  const mine = sortedGames().map(([, m]) => m).filter(m => m.side);
  if (!mine.length) {
    el.innerHTML = `<h1>Insights</h1><div class="card empty"><h2>Nothing to show yet</h2><p class="note">Analyze a few games and your patterns show up here.</p></div>`;
    return;
  }
  const n = mine.length;
  const W = mine.filter(m => m.outcome === "win").length, L = mine.filter(m => m.outcome === "loss").length, D = mine.filter(m => m.outcome === "draw").length;
  const acc = mine.reduce((a, m) => a + (m.acc?.[m.side] || 0), 0) / n;
  const bpg = mine.reduce((a, m) => a + (m.counts?.[m.side]?.blunder || 0), 0) / n;
  const tags = {}, phase = {};
  mine.forEach(m => {
    Object.entries(m.myTags || {}).forEach(([k, v]) => { if (!k.startsWith("no simple")) tags[k] = (tags[k] || 0) + v; });
    Object.entries(m.myPhase || {}).forEach(([k, v]) => phase[k] = (phase[k] || 0) + v);
  });
  const top = Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const mx = top.length ? top[0][1] : 1;
  const ph = ["opening", "middlegame", "endgame"].map(k => [k, phase[k] || 0]);
  const pmx = Math.max(1, ...ph.map(x => x[1]));
  const byColor = c => { const g = mine.filter(m => m.side === c); if (!g.length) return null;
    return { n: g.length, w: g.filter(m => m.outcome === "win").length, d: g.filter(m => m.outcome === "draw").length, l: g.filter(m => m.outcome === "loss").length, acc: g.reduce((a, m) => a + m.acc[c], 0) / g.length }; };
  const cw = byColor("w"), cb = byColor("b");
  const colorCell = (lbl, x) => `<div><span>${lbl}</span>${x ? `<b>${x.w}–${x.d}–${x.l}</b><span>${Math.round(x.acc)}% accuracy · ${x.n} game${x.n > 1 ? "s" : ""}</span>` : `<b>–</b><span>No games yet</span>`}</div>`;
  el.innerHTML = `<h1>Insights</h1>
   <div class="card tiles">
    <div class="tile"><b>${n}</b><span>Games</span></div>
    <div class="tile"><b>${W}–${D}–${L}</b><span>Won–Drawn–Lost</span></div>
    <div class="tile"><b>${Math.round(acc)}%</b><span>Avg accuracy</span></div>
    <div class="tile"><b>${bpg.toFixed(1)}</b><span>Blunders per game</span></div>
   </div>
   ${(() => { const rv = mine.filter(m => m.ccAcc); if (!rv.length) return `<p class="note" style="padding:0 4px">Accuracy follows lichess's method, which counts blunders heavily. chess.com's own number (CAPS2) is calculated differently; it shows here for games you've run Game Review on.</p>`;
      const ccAvg = rv.reduce((a, m) => a + m.ccAcc[m.side], 0) / rv.length, ours = rv.reduce((a, m) => a + m.acc[m.side], 0) / rv.length;
      return `<p class="note" style="padding:0 4px">chess.com's Game Review average: <b>${Math.round(ccAvg)}%</b> across ${rv.length} reviewed game${rv.length > 1 ? "s" : ""} (this app: ${Math.round(ours)}% on the same games). The app follows lichess's method, which counts blunders heavily; chess.com uses its own CAPS2 formula.</p>`; })()}
   <div id="accSec" class="stack"></div>
   <div class="stack"><div class="sh">What to work on</div><div class="card">
    ${top.length ? top.map(([k, v]) => { const pr = PRACTICE[k] || ["Step through these moments in your games to see the pattern.", null, null];
      return `<div class="weak"><div class="wt"><b>${esc(cap(k))}</b><span>${v}×</span></div><div class="track"><i style="width:${(v / mx) * 100}%"></i></div>
        <p>${esc(pr[0])}</p>${practiceLink(pr[1])}</div>`; }).join("")
      : `<div class="weak"><p>No mistakes flagged yet. Nice.</p></div>`}
   </div></div>
   <div class="stack"><div class="sh">Where mistakes happen</div><div class="card bars">
    ${ph.map(([k, v]) => `<div class="brow"><span>${cap(k)}</span><span class="track"><i style="width:${(v / pmx) * 100}%"></i></span><span class="c">${v}</span></div>`).join("")}
   </div></div>
   <div class="stack"><div class="sh">By color</div><div class="card split">${colorCell("As White", cw)}${colorCell("As Black", cb)}</div></div>`;
  renderAccSection();
}
function trendSvg(games) {
  const W = 340, H = 120, P = { l: 38, r: 10, t: 10, b: 20 };
  const v = games.map(m => m.acc[m.side]);
  const lo = Math.max(0, Math.floor((Math.min(...v) - 5) / 10) * 10), hi = Math.min(100, Math.ceil((Math.max(...v) + 5) / 10) * 10);
  const x = i => P.l + (W - P.l - P.r) * (games.length === 1 ? 0.5 : i / (games.length - 1));
  const y = a => P.t + (H - P.t - P.b) * (1 - (a - lo) / Math.max(1, hi - lo));
  const pts = v.map((a, i) => `${x(i).toFixed(1)},${y(a).toFixed(1)}`).join(" ");
  const grid = [lo, Math.round((lo + hi) / 2), hi].map(g => `<line class="g" x1="${P.l}" x2="${W - P.r}" y1="${y(g)}" y2="${y(g)}"/><text class="ax" x="${P.l - 6}" y="${y(g) + 3}" text-anchor="end">${g}%</text>`).join("");
  const xl = `<text class="ax" x="${x(0)}" y="${H - 4}" text-anchor="start">${esc(shortDate(games[0].date))}</text><text class="ax" x="${x(games.length - 1)}" y="${H - 4}" text-anchor="end">${esc(shortDate(games[games.length - 1].date))}</text>`;
  const area = `M${x(0)},${y(lo)} L${pts.replace(/ /g, " L")} L${x(games.length - 1)},${y(lo)} Z`;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Your accuracy in each game, oldest to newest">${grid}<path class="ar" d="${area}"/><polyline class="ln" points="${pts}"/>
    ${v.map((a, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(a).toFixed(1)}" r="${i === v.length - 1 ? 4.5 : 3.5}" class="${i === v.length - 1 ? "last" : ""}"/>`).join("")}${xl}</svg>`;
}

// ---------- Insights: accuracy over time ----------
S.accv = Object.assign({ range: "all", color: "all", tc: "all" }, (() => { try { return JSON.parse(LS("crl-accview") || "null") || {}; } catch (e) { return {}; } })());
S.accPts = [];
function accGames() {
  const rows = sortedGames().filter(([, m]) => m.side && m.acc && isFinite(m.acc[m.side]))
    .map(([id, m]) => ({ id, m, day: Date.parse((m.date || "").slice(0, 10) + "T00:00:00") || Date.parse(m.createdAt || "") || 0 }))
    .sort((a, b) => a.day - b.day || String(a.m.createdAt || "").localeCompare(String(b.m.createdAt || "")));
  // spread games played on the same day across that day so their dots don't sit on top of each other
  const byDay = new Map(); rows.forEach(r => { if (!byDay.has(r.day)) byDay.set(r.day, []); byDay.get(r.day).push(r); });
  byDay.forEach(list => list.forEach((r, k) => { r.t = r.day + (k + 1) / (list.length + 1) * 86400000; }));
  return rows;
}
function accFiltered(all) {
  const v = S.accv, now = Date.now();
  return all.filter(x => (v.color === "all" || x.m.side === v.color)
    && (v.tc === "all" || tcClass(x.m.tc) === v.tc)
    && (v.range === "all" || x.t >= now - (+v.range) * 86400000));
}
const avg = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
function accHeadline(f) {
  if (!f.length) return "No games match these filters.";
  const vals = f.map(x => x.m.acc[x.m.side]);
  const best = f.reduce((b, x) => (x.m.acc[x.m.side] > b.m.acc[b.m.side] ? x : b), f[0]);
  const bestTxt = ` Best: <b>${Math.round(best.m.acc[best.m.side])}%</b> vs ${esc(oppName(best.m))} (${esc(shortDate(best.m.date))}).`;
  if (f.length >= 6) {
    const last = avg(vals.slice(-5)), earlier = vals.slice(-10, -5), prev = avg(earlier);
    const d = Math.round(last - prev);
    const dir = d > 0 ? `up ${d} point${d === 1 ? "" : "s"}` : d < 0 ? `down ${-d} point${d === -1 ? "" : "s"}` : "level";
    const vs = earlier.length === 5 ? "the 5 games before" : `your ${earlier.length} earlier game${earlier.length > 1 ? "s" : ""}`;
    return `Last 5 games: <b>${Math.round(last)}%</b> average, ${dir} ${d === 0 ? "with" : "from"} ${vs}.${bestTxt}`;
  }
  return `Average: <b>${Math.round(avg(vals))}%</b> over ${f.length} game${f.length > 1 ? "s" : ""}.${f.length > 1 ? bestTxt : ""}${f.length < 6 ? " The trend gets clearer after a few more games." : ""}`;
}
function fseg(key, opts) {
  return `<div class="fseg" role="group">${opts.map(([v, l]) => `<button data-accf="${key}" data-v="${v}" class="${S.accv[key] === v ? "on" : ""}" aria-pressed="${S.accv[key] === v}">${l}</button>`).join("")}</div>`;
}
function renderAccSection() {
  const host = $("#accSec"); if (!host) return;
  const all = accGames();
  if (all.length < 2) { host.innerHTML = ""; return; }
  const classes = [...new Set(all.map(x => tcClass(x.m.tc)).filter(Boolean))];
  if (S.accv.tc !== "all" && !classes.includes(S.accv.tc)) S.accv.tc = "all";
  const f = accFiltered(all);
  const hasCC = f.some(x => x.m.ccAcc);
  host.innerHTML = `<div class="sh">Progress over time</div>
   <div class="accfilters">${fseg("range", [["all", "All"], ["90", "90 days"], ["30", "30 days"]])}${fseg("color", [["all", "Both"], ["w", "White"], ["b", "Black"]])}${classes.length > 1 ? fseg("tc", [["all", "All"], ...classes.map(c => [c, c])]) : ""}</div>
   <div class="card accard">
    <h3 class="cht">Accuracy</h3>
    <p class="acchead">${accHeadline(f)}</p>
    ${f.length ? `<div class="acclegend"><span><i class="lg-dot"></i>Each game</span>${f.length >= 3 ? `<span><i class="lg-line"></i>5-game average</span>` : ""}${hasCC ? `<span><i class="lg-dia"></i>chess.com</span>` : ""}</div>
    <div class="accplot" id="accPlot"></div><div id="accTip" class="acctip" hidden></div>
    <details class="acctable"><summary>Show as a list</summary><div class="tblwrap"><table><thead><tr><th>Date</th><th>Opponent</th><th>Result</th><th>Accuracy</th>${hasCC ? "<th>chess.com</th>" : ""}</tr></thead><tbody>
      ${f.slice().reverse().map(x => `<tr><td>${esc(shortDate(x.m.date))}</td><td>${esc(oppName(x.m))}</td><td>${x.m.outcome ? cap(x.m.outcome) : "–"}</td><td>${Math.round(x.m.acc[x.m.side])}%</td>${hasCC ? `<td>${x.m.ccAcc ? Math.round(x.m.ccAcc[x.m.side]) + "%" : "–"}</td>` : ""}</tr>`).join("")}
    </tbody></table></div></details>` : ""}
   </div>
   ${blunderCard(f)}`;
  if (f.length) { drawAccPlot(f); drawBlPlot(f); }
}
// ---------- Insights: blunders per game ----------
const blN = m => m.counts?.[m.side]?.blunder || 0;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const fmt1 = v => (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, "");
function blHeadline(f) {
  if (!f.length) return "No games match these filters.";
  const vals = f.map(x => blN(x.m)), clean = vals.filter(v => v === 0).length;
  const cleanTxt = ` Blunder-free games: <b>${clean}</b> of ${f.length}.`;
  if (f.length >= 6) {
    const last = avg(vals.slice(-5)), earlier = vals.slice(-10, -5), prev = avg(earlier);
    const vs = earlier.length === 5 ? "the 5 games before" : `your ${plural(earlier.length, "earlier game")}`;
    const d = Math.round((last - prev) * 10) / 10;
    const dir = d < 0 ? `down from ${fmt1(prev)} in ${vs} (fewer is better)` : d > 0 ? `up from ${fmt1(prev)} in ${vs}` : `the same as ${vs}`;
    return `Last 5 games: <b>${fmt1(last)}</b> blunder${last === 1 ? "" : "s"} per game, ${dir}.${cleanTxt}`;
  }
  return `Average: <b>${fmt1(avg(vals))}</b> blunder${avg(vals) === 1 ? "" : "s"} per game over ${plural(f.length, "game")}.${cleanTxt}${f.length < 6 ? " The trend gets clearer after a few more games." : ""}`;
}
function blunderCard(f) {
  return `<div class="card accard">
    <h3 class="cht">Blunders per game</h3>
    <p class="acchead">${blHeadline(f)}</p>
    ${f.length ? `<div class="acclegend"><span><i class="lg-bar"></i>Blunders in each game</span>${f.length >= 3 ? `<span><i class="lg-line s3"></i>5-game average</span>` : ""}</div>
    <div class="accplot" id="blPlot"></div><div id="blTip" class="acctip" hidden></div>
    <p class="note">A blunder is a move that drops your winning chances by 30% or more. A short mark on the baseline means a blunder-free game.</p>
    <details class="acctable"><summary>Show as a list</summary><div class="tblwrap"><table><thead><tr><th>Date</th><th>Opponent</th><th>Result</th><th>Blunders</th><th>Mistakes</th></tr></thead><tbody>
      ${f.slice().reverse().map(x => `<tr><td>${esc(shortDate(x.m.date))}</td><td>${esc(oppName(x.m))}</td><td>${x.m.outcome ? cap(x.m.outcome) : "–"}</td><td>${blN(x.m)}</td><td>${x.m.counts?.[x.m.side]?.mistake || 0}</td></tr>`).join("")}
    </tbody></table></div></details>` : ""}
   </div>`;
}
S.blPts = [];
function drawBlPlot(f) {
  const el = $("#blPlot"); if (!el) return;
  const W = Math.max(260, Math.round(el.clientWidth || 340)), H = 170, P = { l: 28, r: 12, t: 10, b: 24 };
  const vals = f.map(x => blN(x.m));
  const mx = Math.max(3, ...vals), step = mx > 6 ? 2 : 1, hi = Math.ceil(mx / step) * step;
  const pw = W - P.l - P.r, slot = pw / f.length;
  const cx = i => P.l + slot * (i + 0.5);
  const y = v => P.t + (H - P.t - P.b) * (1 - v / hi), y0 = y(0);
  let g = "";
  for (let v = 0; v <= hi; v += step) g += `<line class="g" x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${P.l - 6}" y="${y(v) + 3.5}" text-anchor="end">${v}</text>`;
  // date labels: first, last and up to two games in between
  const nLab = Math.min(f.length, 4, Math.max(2, Math.floor(pw / 80)));
  const idx = [...new Set(Array.from({ length: nLab }, (_, k) => Math.round((f.length - 1) * k / Math.max(1, nLab - 1))))];
  const labs = []; idx.forEach(i => { const t = shortDate(f[i].m.date); if (!labs.some(l => l.t === t)) labs.push({ i, t }); });
  labs.forEach((l, k) => { const a = labs.length === 1 ? "middle" : k === 0 ? "start" : k === labs.length - 1 ? "end" : "middle";
    const tx = a === "start" ? Math.max(P.l, cx(l.i) - slot / 2) : a === "end" ? Math.min(W - P.r, cx(l.i) + slot / 2) : cx(l.i);
    g += `<text class="ax" x="${tx.toFixed(1)}" y="${H - 6}" text-anchor="${a}">${esc(l.t)}</text>`; });
  const bw = Math.max(3, Math.min(18, slot - 2)), r = Math.min(4, bw / 2);
  const bars = vals.map((v, i) => {
    const x0 = cx(i) - bw / 2;
    if (!v) return `<rect class="bar0" x="${(cx(i) - Math.min(bw, 8) / 2).toFixed(1)}" y="${(y0 - 2).toFixed(1)}" width="${Math.min(bw, 8).toFixed(1)}" height="2" rx="1"/>`;
    const top = y(v);
    return `<path class="bar${i === vals.length - 1 ? " last" : ""}" d="M${x0.toFixed(1)},${y0.toFixed(1)} V${(top + r).toFixed(1)} Q${x0.toFixed(1)},${top.toFixed(1)} ${(x0 + r).toFixed(1)},${top.toFixed(1)} H${(x0 + bw - r).toFixed(1)} Q${(x0 + bw).toFixed(1)},${top.toFixed(1)} ${(x0 + bw).toFixed(1)},${(top + r).toFixed(1)} V${y0.toFixed(1)} Z"/>`;
  }).join("");
  let roll = "";
  if (f.length >= 3) {
    const d = "M" + vals.map((v, i) => `${cx(i).toFixed(1)},${y(avg(vals.slice(Math.max(0, i - 4), i + 1))).toFixed(1)}`).join(" L");
    roll = `<path class="halo" d="${d}"/><path class="s3-line" d="${d}"/>`;
  }
  const hits = f.map((p, i) => `<rect class="hit" data-bl-i="${i}" tabindex="0" role="button" aria-label="${esc(`${shortDate(p.m.date)}, ${p.m.outcome || "game"} vs ${oppName(p.m)}, ${plural(vals[i], "blunder")}`)}" x="${(cx(i) - slot / 2).toFixed(1)}" y="${P.t}" width="${slot.toFixed(1)}" height="${(y0 - P.t + 6).toFixed(1)}"/>`).join("");
  S.blPts = f.map((p, i) => ({ p, cx: cx(i), cy: vals[i] ? y(vals[i]) : y0 - 2, W }));
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Number of blunders you made in each game, oldest to newest">${g}${bars}${roll}${hits}</svg>`;
}
function showBlTip(i) {
  const tip = $("#blTip"), pt = S.blPts[i]; if (!tip || !pt) return;
  const m = pt.p.m, c = m.counts?.[m.side] || {};
  tip.innerHTML = `<div class="tt-h">${esc(shortDate(m.date))} · ${m.outcome ? cap(m.outcome) : "Game"} vs ${esc(oppName(m))}</div>
    <div class="tt-r"><i class="lg-bar"></i>Blunders <b>${c.blunder || 0}</b></div>
    <div class="tt-r note">Mistakes ${c.mistake || 0} · Inaccuracies ${c.inaccuracy || 0} · Accuracy ${Math.round(m.acc[m.side])}%</div>
    <button class="btn sm primary" data-open="${esc(pt.p.id)}">Open game ›</button>`;
  tip.hidden = false;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let left = pt.cx - tw / 2; left = Math.max(4, Math.min(left, pt.W - tw - 4));
  let top = pt.cy - th - 12; if (top < 0) top = pt.cy + 14;
  const plot = $("#blPlot");
  tip.style.left = (left + plot.offsetLeft) + "px"; tip.style.top = (top + plot.offsetTop) + "px";
}
function drawAccPlot(f) {
  const el = $("#accPlot"); if (!el) return;
  const W = Math.max(260, Math.round(el.clientWidth || 340)), H = 200, P = { l: 36, r: 12, t: 10, b: 24 };
  const vals = f.map(x => x.m.acc[x.m.side]).concat(f.filter(x => x.m.ccAcc).map(x => x.m.ccAcc[x.m.side]));
  const lo = Math.max(0, Math.min(60, Math.floor((Math.min(...vals) - 5) / 10) * 10)), hi = 100;
  let t0 = f[0].t, t1 = f[f.length - 1].t; if (t1 - t0 < 86400000) { t0 -= 43200000; t1 += 43200000; }
  const x = t => P.l + (W - P.l - P.r) * (t - t0) / (t1 - t0);
  const y = v => P.t + (H - P.t - P.b) * (1 - (v - lo) / (hi - lo));
  const step = (hi - lo) > 50 ? 20 : 10;
  let g = "";
  for (let v = lo; v <= hi; v += step) g += `<line class="g" x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${P.l - 6}" y="${y(v) + 3.5}" text-anchor="end">${v}%</text>`;
  // date labels: first, last and up to two in between, never overlapping
  const nLab = Math.min(4, Math.max(2, Math.floor((W - P.l - P.r) / 80)));
  const labT = [...new Set(Array.from({ length: nLab }, (_, i) => t0 + (t1 - t0) * i / (nLab - 1)).map(t => shortDate(new Date(t).toISOString().slice(0, 10))))];
  labT.forEach((lab, i) => { const tx = P.l + (W - P.l - P.r) * i / Math.max(1, labT.length - 1); g += `<text class="ax" x="${tx}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === labT.length - 1 ? "end" : "middle"}">${esc(lab)}</text>`; });
  // 5-game rolling average
  let roll = "";
  if (f.length >= 3) {
    const pts = f.map((p, i) => { const win = f.slice(Math.max(0, i - 4), i + 1).map(q => q.m.acc[q.m.side]); return [x(p.t), y(avg(win))]; });
    roll = `<path class="s1-line" d="M${pts.map(p => p.map(n => n.toFixed(1)).join(",")).join(" L")}"/>`;
  }
  // chess.com series: dashed line + diamonds
  const cc = f.filter(p => p.m.ccAcc);
  const ccLine = cc.length >= 2 ? `<path class="s2-line" d="M${cc.map(p => `${x(p.t).toFixed(1)},${y(p.m.ccAcc[p.m.side]).toFixed(1)}`).join(" L")}"/>` : "";
  const ccDia = cc.map(p => { const cx = x(p.t), cy = y(p.m.ccAcc[p.m.side]); return `<rect class="s2-dot" x="${(cx - 4.5).toFixed(1)}" y="${(cy - 4.5).toFixed(1)}" width="9" height="9" transform="rotate(45 ${cx.toFixed(1)} ${cy.toFixed(1)})"/>`; }).join("");
  const dots = f.map((p, i) => `<circle class="s1-dot${i === f.length - 1 ? " last" : ""}" cx="${x(p.t).toFixed(1)}" cy="${y(p.m.acc[p.m.side]).toFixed(1)}" r="4.5"/>`).join("");
  const hits = f.map((p, i) => `<circle class="hit" data-acc-i="${i}" tabindex="0" role="button" aria-label="${esc(`${shortDate(p.m.date)}, ${p.m.outcome || "game"} vs ${oppName(p.m)}, ${Math.round(p.m.acc[p.m.side])}% accuracy`)}" cx="${x(p.t).toFixed(1)}" cy="${y(p.m.acc[p.m.side]).toFixed(1)}" r="14"/>`).join("");
  S.accPts = f.map(p => ({ p, cx: x(p.t), cy: y(p.m.acc[p.m.side]), W }));
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Your accuracy in each game over time">${g}${ccLine}${roll}${ccDia}${dots}${hits}</svg>`;
}
function showAccTip(i) {
  const tip = $("#accTip"), pt = S.accPts[i]; if (!tip || !pt) return;
  const m = pt.p.m, side = m.side;
  tip.innerHTML = `<div class="tt-h">${esc(shortDate(m.date))} · ${m.outcome ? cap(m.outcome) : "Game"} vs ${esc(oppName(m))}</div>
    <div class="tt-r"><i class="lg-dot"></i>Accuracy <b>${Math.round(m.acc[side])}%</b></div>
    ${m.ccAcc ? `<div class="tt-r"><i class="lg-dia"></i>chess.com <b>${Math.round(m.ccAcc[side])}%</b></div>` : ""}
    <button class="btn sm primary" data-open="${esc(pt.p.id)}">Open game ›</button>`;
  tip.hidden = false;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let left = pt.cx - tw / 2; left = Math.max(4, Math.min(left, pt.W - tw - 4));
  let top = pt.cy - th - 14; if (top < 0) top = pt.cy + 16;
  const plot = $("#accPlot");
  tip.style.left = (left + plot.offsetLeft) + "px"; tip.style.top = (top + plot.offsetTop) + "px";
}
document.addEventListener("click", e => {
  const fb = e.target.closest("[data-accf]");
  if (fb) { S.accv[fb.dataset.accf] = fb.dataset.v; LS("crl-accview", JSON.stringify(S.accv)); renderAccSection(); return; }
  const hit = e.target.closest("[data-acc-i]");
  if (hit) { const bt = $("#blTip"); if (bt) bt.hidden = true; showAccTip(+hit.getAttribute("data-acc-i")); return; }
  const bh = e.target.closest("[data-bl-i]");
  if (bh) { const at = $("#accTip"); if (at) at.hidden = true; showBlTip(+bh.getAttribute("data-bl-i")); return; }
  ["#accTip", "#blTip"].forEach(sel => { const tip = $(sel); if (tip && !tip.hidden && !e.target.closest(sel)) tip.hidden = true; });
});
document.addEventListener("keydown", e => {
  const hit = e.target.closest && e.target.closest("[data-acc-i]");
  if (hit && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showAccTip(+hit.getAttribute("data-acc-i")); }
  const bh = e.target.closest && e.target.closest("[data-bl-i]");
  if (bh && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showBlTip(+bh.getAttribute("data-bl-i")); }
});
let accResizeT = null;
window.addEventListener("resize", () => { clearTimeout(accResizeT); accResizeT = setTimeout(() => { if (S.tab === "Insights" && !$("#tabInsights").hidden) renderAccSection(); }, 150); });

// ---------- game view ----------
async function openGame(id, push = true) {
  const meta = S.games.get(id); if (!meta) return;
  if (push) { try { history.pushState({ g: id }, "", "#" + encodeURIComponent(id)); } catch (e) {} }
  stopLine(); S.editing = null;
  if (meta.fresh) { meta.fresh = false; store.put("games", id, meta).catch(() => {}); }
  showView("game");
  $("#mPanel").innerHTML = '<p class="note">Loading game…</p>';
  try {
    const data = await loadData(id);
    const fens = [data.startFen, ...data.moves.slice(1).map(m => m.fen)];
    const last = data.moves[data.moves.length - 1];
    const ch = new Chess(last.fen); uciMove(ch, last.uci); fens.push(ch.fen());
    S.cur = { id, meta, data, fens };
    S.flip = meta.side === "b"; S.line = null; S.better = false; S.hint = false;
    const first = data.moves.findIndex(m => m.cls && m.cls !== "inaccuracy" && (!meta.side || m.color === meta.side));
    S.p = 0;
    renderGame();
    // games open on the report; "Review your mistakes" / Next mistake step into the moves
  } catch (e) { $("#mPanel").innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
function showView(v) {
  const g = v === "game";
  $("#libView").hidden = g; $("#gameView").hidden = !g;
  $("#tabbar").hidden = g; $("#ctrls").hidden = !g;
  $("#libBar").hidden = g; $("#libBarActs").hidden = g;
  $("#backBtn").hidden = !g; $("#gameBar").hidden = !g; $("#gameBarActs").hidden = !g;
  document.documentElement.style.setProperty("--tabbar-h", g ? "64px" : "58px");
  window.scrollTo(0, 0);
}
function renderGame() {
  const { meta } = S.cur;
  const me = meta.side;
  $("#gTitle").textContent = me ? (meta.outcome ? `${cap(meta.outcome)} vs ${oppName(meta)}` : `vs ${oppName(meta)}`) : `${meta.white} vs ${meta.black}`;
  $("#gSub").textContent = [shortDate(meta.date), [tcClass(meta.tc), tcLabel(meta.tc)].filter(Boolean).join(" "), shortOpening(meta.opening)].filter(Boolean).join(" · ");
  renderMoveStrip(); renderGraph(); renderSummary(); renderPosition();
}
function setP(p) {
  if (!S.cur) return;
  S.p = Math.max(0, Math.min(S.cur.data.moves.length, p));
  S.better = false; S.line = null; S.editing = null;
  renderPosition();
}
function curMove() { return S.p > 0 ? S.cur.data.moves[S.p - 1] : null; }
function renderPosition() {
  renderBoard(); renderPlayers(); renderPanel(); renderCoach(); markStrip(); markGraph(); renderLineBar();
  $("#hintBtn").classList.toggle("on", S.hint);
}

// player bars with clocks
function clockAt(color, p) {
  const ms = S.cur.data.moves; let c = null;
  for (let i = 0; i < p && i < ms.length; i++) if (ms[i].color === color && ms[i].clk != null) c = ms[i].clk;
  if (c == null) { const m = String(S.cur.meta.tc || "").match(/^(\d+)/); if (m && ms.some(x => x.clk != null)) c = +m[1]; }
  return c;
}
function renderPlayers() {
  const m = S.cur.meta;
  const bar = color => {
    const name = color === "w" ? m.white : m.black, elo = color === "w" ? m.whiteElo : m.blackElo;
    const p = S.line ? S.p : S.p; const clk = clockAt(color, p);
    const base = +(String(m.tc || "").match(/^(\d+)/) || [0, 0])[1];
    const low = clk != null && base && clk < Math.min(60, base * 0.1);
    return `<span class="pc-dot ${color}" aria-hidden="true"></span><span class="nm">${esc(name)}${elo ? ` <span class="elo">${esc(elo)}</span>` : ""}</span>${m.side === color ? '<span class="you">You</span>' : ""}${clk != null ? `<span class="clk${low ? " low" : ""}">${fmtClock(clk)}</span>` : ""}`;
  };
  const topColor = S.flip ? "w" : "b";
  $("#pTop").innerHTML = bar(topColor); $("#pBot").innerHTML = bar(topColor === "w" ? "b" : "w");
}

// board
function sqXY(sq) { const f = sq.charCodeAt(0) - 97, r = +sq[1] - 1; return S.flip ? [7 - f, r] : [f, 7 - r]; }
function renderBoard() {
  const g = S.cur; const mv = curMove();
  let fen, last = null, arrows = [], mark = null;
  if (S.line) {
    fen = S.line.fens[S.line.k]; if (S.line.k > 0) last = S.line.ucis[S.line.k - 1];
  } else if (S.better && mv) {
    fen = mv.fen; arrows.push([mv.uci, "bad"]); if (mv.bestUci && mv.bestUci !== mv.uci) arrows.push([mv.bestUci, "best"]);
  } else {
    fen = g.fens[S.p]; if (mv) { last = mv.uci; mark = [mv.uci.slice(2, 4), verdict(mv)[0]]; }
    if (mv && mv.cls && mv.refutUci && mv.refutUci[0]) arrows.push([mv.refutUci[0], "bad"]);
    if (S.hint) { const nx = g.data.moves[S.p]; if (nx && nx.bestUci) arrows.push([nx.bestUci, "hint"]); }
  }
  const ch = new Chess(fen); const bd = ch.board();
  const hl = last ? [last.slice(0, 2), last.slice(2, 4)] : [];
  let h = '<div class="sqs">';
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const f = S.flip ? 7 - col : col, r = S.flip ? row : 7 - row;
    const name = "abcdefgh"[f] + (r + 1);
    const pc = bd[7 - r][f];
    h += `<div class="sq ${(f + r) % 2 === 1 ? "l" : "d"}${hl.includes(name) ? " hl" : ""}">`;
    if (col === 0) h += `<span class="co r">${r + 1}</span>`;
    if (row === 7) h += `<span class="co f">${"abcdefgh"[f]}</span>`;
    if (pc) h += `<span class="pc ${pc.color}${pc.type}"></span>`;
    if (mark && mark[0] === name && mark[1] !== "good") h += `<span class="glyph glyph-on ${mark[1]}" aria-hidden="true">${GLYPH[mark[1]]}</span>`;
    h += "</div>";
  }
  h += "</div>";
  h += '<svg class="arrows" viewBox="0 0 800 800" aria-hidden="true">' + arrows.map(([u, cls]) => arrowSvg(u, cls)).join("") + "</svg>";
  const b = $("#board"); b.innerHTML = h;
  b.setAttribute("aria-label", "Position: " + fen);
  let wW = 50, txt = "";
  if (!S.line) {
    if (S.better && mv) { wW = mv.color === "w" ? mv.wb : 100 - mv.wb; txt = mv.evB; }
    else if (mv) { wW = mv.wW; txt = mv.ev; } else { wW = g.meta.startW ?? 50; }
  } else { wW = S.line.wW ?? 50; }
  const eb = $("#evalBar"); eb.classList.toggle("flip", S.flip);
  eb.querySelector(".fill").style.height = wW + "%";
  const whiteAhead = wW >= 50;
  const lo = eb.querySelector(".lo"), hi = eb.querySelector(".hi");
  const shown = evShort(txt);
  const leaderAtBottom = whiteAhead !== S.flip;
  lo.textContent = leaderAtBottom ? shown : ""; hi.textContent = leaderAtBottom ? "" : shown;
  lo.style.color = whiteAhead ? "var(--bar-b)" : "var(--bar-w)"; hi.style.color = whiteAhead ? "var(--bar-b)" : "var(--bar-w)";
}
function evShort(t) {
  const raw = String(t || ""); const num = parseFloat(raw);
  if (/^#/.test(raw)) return "M" + raw.replace(/^#-?/, "");
  if (isNaN(num)) return raw.replace(/^\+/, "");
  const a = Math.abs(num); return a >= 10 ? String(Math.round(a)) : a.toFixed(1);
}
function evSigned(t) {
  const raw = String(t || ""); const num = parseFloat(raw);
  if (/^#/.test(raw)) return raw.startsWith("#-") ? "−M" + raw.slice(2) : "M" + raw.slice(1);
  if (isNaN(num)) return raw;
  return (num > 0 ? "+" : num < 0 ? "−" : "") + Math.abs(num).toFixed(Math.abs(num) >= 10 ? 0 : 1);
}
function arrowSvg(u, cls) {
  if (!u || u.length < 4) return "";
  const [c1, r1] = sqXY(u.slice(0, 2)), [c2, r2] = sqXY(u.slice(2, 4));
  const x1 = c1 * 100 + 50, y1 = r1 * 100 + 50, x2 = c2 * 100 + 50, y2 = r2 * 100 + 50;
  const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy) || 1, ux = dx / L, uy = dy / L;
  const hx = x2 - ux * 30, hy = y2 - uy * 30, sx = x1 + ux * 18, sy = y1 + uy * 18, px = -uy * 24, py = ux * 24;
  return `<g class="${cls}"><line x1="${sx}" y1="${sy}" x2="${hx}" y2="${hy}"/><polygon points="${x2 - ux * 4},${y2 - uy * 4} ${hx + px},${hy + py} ${hx - px},${hy - py}"/></g>`;
}

// move card
const CLS = { blunder: ["Blunder", "??"], mistake: ["Mistake", "?"], inaccuracy: ["Inaccuracy", "?!"] };
const GLYPH = { blunder: "??", mistake: "?", inaccuracy: "?!", best: "★", good: "✓" };
function verdict(m) {
  if (m.cls) return [m.cls, CLS[m.cls][0]];
  if (m.isBest) return ["best", "Best move"];
  return ["good", m.drop < 3 ? "Good move" : "OK move"];
}
function moveLabel(m) { return `${m.no}${m.color === "w" ? "." : "…"} ${m.san}`; }
function fmtClock(s) { s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60); return `${m}:${String(s % 60).padStart(2, "0")}`; }
function renderPanel() {
  const g = S.cur, m = curMove(), el = $("#mPanel");
  if (!m) {
    try { renderReport(el, g); }
    catch (e) { el.innerHTML = `<p class="note">Step through with the arrows below, swipe the board, or tap a move.</p>`; }
    return;
  }
  const [vc, vt] = verdict(m);
  const mine = !g.meta.side || m.color === g.meta.side;
  const who = g.meta.side ? (mine ? "Your move" : "Opponent's move") : (m.color === "w" ? "White's move" : "Black's move");
  const whose = g.meta.side ? (mine ? "Your" : "Their") : (m.color === "w" ? "White's" : "Black's");
  const wb = Math.round(m.wb), wa = Math.round(m.wa);
  const impact = m.cls ? `${whose} winning chances dropped from <b>${wb}%</b> to <b>${wa}%</b>.`
    : vc === "best" ? `The engine's top choice. ${whose} winning chances: <b>${wa}%</b>.`
    : `${whose} winning chances: <b>${wa}%</b>${wb - wa >= 1 ? ` (from ${wb}%)` : ""}.`;
  let h = `<div class="mhead"><span class="glyph lg ${vc}" aria-hidden="true">${GLYPH[vc]}</span><div class="h"><h2>${esc(moveLabel(m))}</h2><span>${vt} · ${who}</span></div><span class="evchip" title="Engine evaluation (White's view)">${esc(evSigned(m.ev))}</span></div>
   <p class="impact ${vc}">${impact}</p>`;
  // plain-language reasons, worked out on the device from the engine's lines
  let x = { good: [], bad: [] };
  try { x = explainMove(m, g.meta, g.data.moves[m.ply - 2]); } catch (e) {}
  const goodList = m.isBest || m.cls ? x.good : x.good.slice(0, 2);
  if (goodList.length && !(m.isBest && goodList.every(r => r.k === "plan"))) {
    const head = m.isBest ? "Why it works" : `Why ${esc(m.best)} is ${m.cls ? "better" : "the engine's pick"}`;
    h += `<div class="why"><div class="whyh">${head}</div><ul class="whyl good">${goodList.map(r => `<li>${esc(r.t)}</li>`).join("")}</ul>
      ${x.bad.length ? `<div class="whyh">What goes wrong with ${esc(m.san)}</div><ul class="whyl bad">${x.bad.map(t => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}</div>`;
  } else if (x.bad.length) {
    h += `<div class="why"><div class="whyh">What goes wrong with ${esc(m.san)}</div><ul class="whyl bad">${x.bad.map(t => `<li>${esc(t)}</li>`).join("")}</ul></div>`;
  }
  h += `<div class="facts">`;
  if (!m.isBest && m.best) {
    h += `<div class="fact"><span class="k">${m.cls ? "Best was" : "Engine preferred"}</span><span class="v"><b>${esc(m.best)}</b>&nbsp; ${esc(m.line.slice(1, 6).join(" "))}</span>
      <span class="acts2"><button class="btn sm soft" data-act="better">${S.better ? "Hide" : "Show"}</button><button class="btn sm soft" data-act="playbest">Play</button></span></div>`;
  }
  if (m.cls && m.refut && m.refut.length) {
    h += `<div class="fact"><span class="k">How it gets punished</span><span class="v">${esc(m.refut.slice(0, 6).join(" "))}</span>
      <span class="acts2"><button class="btn sm soft" data-act="playrefut">Play</button></span></div>`;
  }
  if (m.cls && m.threat && realThreat(m.fen, m.threatUci)) {
    const ignored = (m.refutUci || [])[0] === m.threatUci;
    h += `<div class="fact"><span class="k">Threat before the move</span><span class="v">${esc(m.threat)}${ignored ? ' <span class="note" style="font-family:var(--body)">· not addressed</span>' : ""}</span></div>`;
  }
  if (m.spent != null) h += `<div class="fact"><span class="k">Time</span><span class="v">${m.spent}s on this move${m.clk != null ? ` · ${fmtClock(m.clk)} left` : ""}</span></div>`;
  h += "</div>";
  if (m.cls && !S.better && !S.line) h += `<p class="note">Red arrow: the reply that punishes ${esc(m.san)}.</p>`;
  if (S.better) h += `<p class="note">Red: your move. Blue: the engine's best.</p>`;
  el.innerHTML = h;
}

// engine lines
function startLine(fen, ucis, label, wW) {
  const ch = new Chess(fen); const fens = [fen], sans = [], ok = [];
  for (const u of ucis) { const r = uciMove(ch, u); if (!r) break; ok.push(u); sans.push(r.san); fens.push(ch.fen()); }
  if (!ok.length) return;
  stopLine();
  S.line = { fens, ucis: ok, sans, k: 0, label, wW };
  playLine();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
let lineTimer = null;
function stopLine() { if (lineTimer) { clearInterval(lineTimer); lineTimer = null; } }
function playLine() {
  if (!S.line) return;
  stopLine();
  if (S.line.k >= S.line.ucis.length) S.line.k = 0;
  const reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  lineTimer = setInterval(() => {
    if (!S.line) { stopLine(); return; }
    S.line.k++;
    if (S.line.k >= S.line.ucis.length) stopLine();
    renderBoard(); renderLineBar();
  }, reduce ? 1600 : 1100);
  renderBoard(); renderLineBar();
}
function lineStep(k) {
  if (!S.line) return;
  stopLine();
  S.line.k = Math.max(0, Math.min(S.line.ucis.length, k));
  renderBoard(); renderLineBar();
}
function renderLineBar() {
  const lb = $("#lineBar");
  if (!S.line) { stopLine(); lb.hidden = true; lb.innerHTML = ""; return; }
  lb.hidden = false;
  const L = S.line;
  const fen0 = L.fens[0]; const white0 = fen0.split(" ")[1] === "w"; const no = +fen0.split(" ")[5];
  const chips = L.sans.map((s, i) => {
    const isW = white0 ? i % 2 === 0 : i % 2 === 1; const n = no + Math.floor((i + (white0 ? 0 : 1)) / 2);
    const pre = isW ? `${n}.` : (i === 0 ? `${n}…` : "");
    return `<button class="chip${i + 1 === L.k ? " on" : ""}" data-lk="${i + 1}">${pre}${esc(s)}</button>`;
  }).join("");
  const playLbl = lineTimer ? "Pause" : L.k >= L.ucis.length ? "Replay" : "Play";
  const playIco = lineTimer ? '<path d="M8 5v14M16 5v14"/>' : L.k >= L.ucis.length ? '<path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4"/>' : '<path d="M7 5l12 7-12 7z"/>';
  lb.innerHTML = `<div class="top"><b>${esc(L.label)}</b><span class="lc">
    <button class="ib" data-act="lprev" aria-label="Back one move"><svg class="i" viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
    <button class="ib" data-act="lplay" aria-label="${playLbl}"><svg class="i" viewBox="0 0 24 24">${playIco}</svg></button>
    <button class="ib" data-act="lnext" aria-label="Forward one move"><svg class="i" viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button>
    <button class="btn sm primary" data-act="lexit">Done</button></span></div><div class="chips">${chips}</div>`;
}

// move strip
function renderMoveStrip() {
  const ms = S.cur.data.moves; let h = "";
  ms.forEach((m, i) => {
    if (m.color === "w" || i === 0) h += `<span class="n">${m.no}.${m.color === "b" ? ".." : ""}</span>`;
    h += `<button class="mv" role="listitem" data-ply="${m.ply}">${esc(m.san)}${m.cls ? `<i class="${m.cls}">${CLS[m.cls][1]}</i>` : ""}</button>`;
  });
  $("#mStrip").innerHTML = h;
}
function markStrip() {
  const st = $("#mStrip");
  st.querySelectorAll(".mv.on").forEach(b => b.classList.remove("on"));
  const b = st.querySelector(`.mv[data-ply="${S.p}"]`);
  let left = 0;
  if (b) {
    b.classList.add("on");
    const br = b.getBoundingClientRect(), sr = st.getBoundingClientRect();
    left = st.scrollLeft + (br.left - sr.left) - sr.width / 2 + br.width / 2;
  }
  left = Math.max(0, Math.min(left, st.scrollWidth - st.clientWidth));
  const near = Math.abs(left - st.scrollLeft) < 240 && !(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  st.scrollTo({ left, behavior: near ? "smooth" : "auto" });
}

// graph
const GW = 640, GH = 150, GP = { l: 26, r: 8, t: 6, b: 18 };
function gx(i, n) { return GP.l + (GW - GP.l - GP.r) * i / Math.max(1, n); }
function gy(v) { return GP.t + (GH - GP.t - GP.b) * (1 - v / 100); }
function renderGraph() {
  const g = S.cur, ms = g.data.moves, n = ms.length;
  const pts = [g.meta.startW ?? 50, ...ms.map(m => m.wW)];
  const line = pts.map((v, i) => `${gx(i, n).toFixed(1)},${gy(v).toFixed(1)}`).join(" ");
  const area = `M${gx(0, n)},${gy(0)} L${line.replace(/ /g, " L")} L${gx(n, n)},${gy(0)} Z`;
  let ax = "";
  [[100, "W"], [50, "="], [0, "B"]].forEach(([v, l]) => { ax += `<text class="ax" x="${GP.l - 6}" y="${gy(v) + 3}" text-anchor="end">${l}</text>`; });
  ax += `<line class="g" x1="${GP.l}" x2="${GW - GP.r}" y1="${gy(50)}" y2="${gy(50)}" stroke-dasharray="3 4"/>`;
  for (let mv = 10; mv * 2 <= n; mv += 10) ax += `<text class="ax" x="${gx(mv * 2, n)}" y="${GH - 4}" text-anchor="middle">${mv}</text>`;
  const dots = ms.filter(m => m.cls && m.cls !== "inaccuracy").map(m => {
    const mine = !g.meta.side || m.color === g.meta.side;
    return `<circle class="d-${m.cls}" cx="${gx(m.ply, n).toFixed(1)}" cy="${gy(m.wW).toFixed(1)}" r="${mine ? 5.5 : 3.5}" opacity="${mine ? 1 : .5}"/>`;
  }).join("");
  $("#graph").innerHTML = `<svg viewBox="0 0 ${GW} ${GH}" role="img" aria-label="White's winning chances over the game">
   <rect class="abk" x="${GP.l}" y="${GP.t}" width="${GW - GP.l - GP.r}" height="${GH - GP.t - GP.b}" rx="4"/>
   <path class="aw" d="${area}"/>${ax}<polyline class="ln" points="${line}"/>
   <line id="gCur" class="cur" x1="0" x2="0" y1="${GP.t}" y2="${GH - GP.b}"/>${dots}</svg>`;
  $("#graph svg").addEventListener("click", e => {
    const r = e.currentTarget.getBoundingClientRect(); const x = (e.clientX - r.left) / r.width * GW;
    setP(Math.round((x - GP.l) / (GW - GP.l - GP.r) * n));
  });
}
function markGraph() {
  const c = $("#gCur"); if (!c) return; const x = gx(S.p, S.cur.data.moves.length).toFixed(1);
  c.setAttribute("x1", x); c.setAttribute("x2", x);
}

// summary
function renderSummary() {
  const g = S.cur, m = g.meta, me = m.side;
  const opp = me === "w" ? "b" : "w";
  const cols = me ? [me, opp] : ["w", "b"];
  const head = me ? ["You", "Opponent"] : ["White", "Black"];
  const row = (lbl, f) => `<span>${lbl}</span><span class="num">${f(cols[0])}</span><span class="num">${f(cols[1])}</span>`;
  const keys = g.data.moves.filter(x => x.cls && x.cls !== "inaccuracy" && (!me || x.color === me));
  const link = /^https:\/\/(www\.)?chess\.com\//.test(m.link || "") ? m.link : "";
  $("#sumBox").innerHTML = `<h3 style="font-size:15px">Game summary</h3>
   <div class="vs"><span></span><span class="h">${head[0]}</span><span class="h">${head[1]}</span>
    ${row("Accuracy", c => Math.round(m.acc[c]) + "%")}${m.ccAcc ? row("chess.com accuracy", c => Math.round(m.ccAcc[c]) + "%") : ""}${row("Blunders", c => m.counts[c].blunder)}${row("Mistakes", c => m.counts[c].mistake)}${row("Inaccuracies", c => m.counts[c].inaccuracy)}</div>
   <p class="note">Accuracy here follows lichess's method, where blunders count heavily.${m.ccAcc ? " chess.com uses its own CAPS2 formula, so its number is usually different." : " Run Game Review on chess.com and its accuracy shows here after the next sync."}</p>
   <div class="stack"><span class="sh" style="padding:0">${me ? "Your" : "Key"} mistakes</span>
    <div class="keys">${keys.map(x => `<button class="chip" data-ply-jump="${x.ply}"><span class="glyph ${x.cls}" style="min-width:18px;height:18px;font-size:10px">${GLYPH[x.cls]}</span>${esc(moveLabel(x))}</button>`).join("") || '<span class="note">None. Clean game.</span>'}</div></div>
   <div class="inrow" style="justify-content:space-between;align-items:center">${link ? `<a href="${esc(link)}" target="_blank" rel="noopener" style="font-size:14px;font-weight:600">View on chess.com ↗</a>` : "<span></span>"}<button id="delBtn" class="btn sm ghost danger">Delete game</button></div>`;
  $("#delBtn").onclick = deleteGame;
}
let delArm = null;
async function deleteGame() {
  const b = $("#delBtn");
  if (!delArm) { b.textContent = "Tap again to delete"; delArm = setTimeout(() => { delArm = null; if ($("#delBtn")) $("#delBtn").textContent = "Delete game"; }, 4000); return; }
  clearTimeout(delArm); delArm = null;
  const id = S.cur.id;
  try { await store.del("games", id); await store.del("analyses", id); } catch (e) {}
  S.games.delete(id); S.data.delete(id); S.cur = null;
  goHome(); toast("Game deleted");
}

// ---------- move explainer: plain-language reasons, computed on the device from the engine's lines ----------
// Every reason is checked against the position or the engine line it refers to; nothing is guessed.
const XV = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
const XN = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const sqName = (f, r) => "abcdefgh"[f] + (r + 1);
const sqFR = s => [s.charCodeAt(0) - 97, +s[1] - 1];
function grid(ch) { // g[f][r] = {type,color} | null
  const b = ch.board(), g = [];
  for (let f = 0; f < 8; f++) { g[f] = []; for (let r = 0; r < 8; r++) g[f][r] = b[7 - r][f]; }
  return g;
}
const inB = (f, r) => f >= 0 && f < 8 && r >= 0 && r < 8;
const DIRS = { b: [[1, 1], [1, -1], [-1, 1], [-1, -1]], r: [[1, 0], [-1, 0], [0, 1], [0, -1]] };
DIRS.q = DIRS.b.concat(DIRS.r);
function attacksFrom(g, f, r) {
  const p = g[f][r]; if (!p) return [];
  const out = [];
  if (p.type === "p") { const d = p.color === "w" ? 1 : -1; [[-1, d], [1, d]].forEach(([a, b]) => { if (inB(f + a, r + b)) out.push([f + a, r + b]); }); }
  else if (p.type === "n") [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]].forEach(([a, b]) => { if (inB(f + a, r + b)) out.push([f + a, r + b]); });
  else if (p.type === "k") { for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if ((a || b) && inB(f + a, r + b)) out.push([f + a, r + b]); }
  else DIRS[p.type].forEach(([a, b]) => { let x = f + a, y = r + b; while (inB(x, y)) { out.push([x, y]); if (g[x][y]) break; x += a; y += b; } });
  return out;
}
function attackers(g, f, r, color) {
  const out = [];
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
    const p = g[x][y]; if (!p || p.color !== color) continue;
    if (attacksFrom(g, x, y).some(([a, b]) => a === f && b === r)) out.push({ f: x, r: y, type: p.type });
  }
  return out;
}
// in danger = attacked by something cheaper, or attacked more often than defended
function danger(g, f, r) {
  const p = g[f][r]; if (!p || p.type === "k") return null;
  const enemy = p.color === "w" ? "b" : "w";
  const att = attackers(g, f, r, enemy); if (!att.length) return null;
  const def = attackers(g, f, r, p.color);
  const cheapest = att.reduce((a, b) => XV[a.type] <= XV[b.type] ? a : b);
  if (XV[cheapest.type] < XV[p.type] || !def.length || att.length > def.length) return cheapest;
  return null;
}
function afterMove(fen, uci) { const ch = new Chess(fen); const m = uciMove(ch, uci); return m ? { ch, m } : null; }
function amount(n) {
  if (n >= 8) return "a queen's worth of material"; if (n >= 5) return "a rook's worth of material";
  if (n >= 3) return "a piece"; if (n === 2) return "two pawns' worth of material"; return "a pawn";
}
function sanList(fen, ucis, n) { return ucisToSans(fen, ucis, n).join(" "); }
// material for `color` at the end of a line. A line cut mid-exchange is read cautiously:
// for a gain take the lower of the last two plies, for a loss take the higher.
function settled(fen, ucis, plies, color, mode = "gain") {
  const n = Math.min(plies, ucis.length);
  if (n === 0) return balAfter(fen, [], 0, color);
  const a = balAfter(fen, ucis, n, color);
  if (n === 1) return a;
  const b = balAfter(fen, ucis, n - 1, color);
  return mode === "gain" ? Math.min(a, b) : Math.max(a, b);
}
// material when the first burst of captures is over (the next move in the line is not a capture)
function quietPoint(fen, ucis, max = 8) {
  const ch = new Chess(fen); let k = 0;
  for (; k < Math.min(max, ucis.length); k++) {
    const mv = uciMove(ch, ucis[k]); if (!mv) break;
    const nxt = ucis[k + 1]; if (!nxt) { k++; break; }
    const probe = new Chess(ch.fen()); const nm = uciMove(probe, nxt);
    if (!nm || (!nm.captured && !ch.in_check())) { k++; break; }
  }
  return k;
}
// a real threat is a check, or a capture that wins material (the target is undefended or worth more than the capturer)
function realThreat(fen, uci) {
  if (!uci) return null;
  const r = afterMove(nullMoveFen(fen), uci); if (!r) return null;
  if (/[+#]/.test(r.m.san)) return r.m;
  if (!r.m.captured) return null;
  const g = grid(r.ch); const [x, y] = sqFR(r.m.to);
  const victim = r.m.color === "w" ? "b" : "w";
  return !attackers(g, x, y, victim).length || XV[r.m.captured] > XV[r.m.piece] ? r.m : null;
}
// words that depend on whose move it is
function voice(color, meta) {
  const user = !meta || !meta.side || meta.side === color;
  return {
    my: user ? "your" : "their", My: user ? "Your" : "Their",
    opp: user ? (meta && meta.side ? "your opponent" : "the opponent") : "you",
    Opp: user ? (meta && meta.side ? "Your opponent" : "The opponent") : "You",
    s: user ? "s" : "",  // verb ending for the opponent as subject: "Your opponent wins" / "You win"
  };
}

// reasons a move is good, from the position before it (fen), for the side to move
function goodReasons(fen, uci, lineUci, meta, ctx = {}) {
  const out = [];
  const pre = new Chess(fen); const me = pre.turn(), opp = me === "w" ? "b" : "w";
  const V = voice(me, meta);
  const g0 = grid(pre);
  const res = afterMove(fen, uci); if (!res) return out;
  const { ch, m } = res; const g1 = grid(ch);
  const [tf, tr] = sqFR(m.to), [ff, fr] = sqFR(m.from);
  const pt = m.promotion || m.piece;   // the piece standing on m.to after the move
  const piece = XN[pt];
  const line = lineUci && lineUci[0] === uci ? lineUci : [uci];
  if (ch.in_checkmate()) { out.push({ k: "mate", t: "It's checkmate." }); return out; }
  if (ctx.mateIn) out.push({ k: "mate", t: `It starts a forced checkmate in ${ctx.mateIn}: ${sanList(fen, line, Math.min(line.length, ctx.mateIn * 2 - 1))}.` });
  // material, measured from before the opponent's last capture so a recapture isn't counted as a win
  const recapture = ctx.prev && ctx.prev.captureOn === m.to && m.captured;
  const base = recapture ? ctx.prev.balBefore(me) : balAfter(fen, [], 0, me);
  const q = quietPoint(fen, line);
  const quietGain = balAfter(fen, line, q, me) - base;
  const longGain = settled(fen, line, 7, me) - base;
  const gain = Math.max(quietGain, longGain);
  if (!ctx.mateIn) {
    if (gain >= 1) {
      if (m.captured && !recapture && !attackers(g1, tf, tr, opp).length && XV[m.captured] >= gain) out.push({ k: "win", n: gain, t: `It wins ${amount(gain)}: the ${XN[m.captured]} on ${m.to} is free to take.` });
      else out.push({ k: "win", n: gain, t: `It wins ${amount(gain)}: ${sanList(fen, line, quietGain >= longGain ? Math.max(q, 1) : 6)}.` });
    } else if (recapture && gain >= 0) out.push({ k: "recap", t: `It takes back the ${XN[m.captured]}, so material stays even.` });
    else if (m.captured && gain === 0 && XV[m.captured] === XV[pt]) out.push({ k: "trade", t: `It trades ${pt === m.captured ? `${piece}s` : `${V.my} ${piece} for the ${XN[m.captured]}`} and keeps material even.` });
  }
  // pin made by a bishop, rook or queen (pawns don't count)
  if (["b", "r", "q"].includes(pt) && !m.san.includes("+")) {
    for (const [a, b] of DIRS[pt]) {
      let x = tf + a, y = tr + b, first = null;
      while (inB(x, y)) {
        const p = g1[x][y];
        if (p) {
          if (!first) { if (p.color !== opp || p.type === "p") break; first = { x, y, p }; }
          else { if (p.color === opp && (p.type === "k" || XV[p.type] > XV[first.p.type])) out.push({ k: "pin", t: `It pins the ${XN[first.p.type]} on ${sqName(first.x, first.y)} to the ${XN[p.type]} behind it, so the ${XN[first.p.type]} can't move${p.type !== "k" ? ` without losing the ${XN[p.type]}` : ""}.` }); break; }
        }
        x += a; y += b;
      }
    }
  }
  // fork, check, or attack on a valuable / undefended piece
  const hits = attacksFrom(g1, tf, tr).map(([x, y]) => ({ x, y, p: g1[x][y] }))
    .filter(o => o.p && o.p.color === opp && o.p.type !== "p" && (o.p.type === "k" || XV[o.p.type] > XV[pt] || !attackers(g1, o.x, o.y, opp).length));
  if (hits.length >= 2) out.push({ k: "fork", t: `It's a fork: ${V.my} ${piece} attacks the ${hits.map(h => `${XN[h.p.type]}${h.p.type === "k" ? "" : ` on ${sqName(h.x, h.y)}`}`).join(" and the ")} at once.` });
  else if (m.san.includes("+")) out.push({ k: "check", t: `It gives check, so ${V.opp} ${V.s ? "has" : "have"} to respond to it right away.` });
  else if (hits.length === 1 && !out.some(o => o.k === "pin")) {
    const h = hits[0];
    out.push({ k: "attack", t: `It attacks the ${XN[h.p.type]} on ${sqName(h.x, h.y)}${!attackers(g1, h.x, h.y, opp).length ? ", which has no defender" : ""}, gaining time.` });
  }
  // rescues the piece that moves
  const was = danger(g0, ff, fr);
  if (was && !m.captured && !danger(g1, tf, tr)) out.push({ k: "save", t: `It moves ${V.my} ${piece} out of danger: it was attacked by the ${XN[was.type]} on ${sqName(was.f, was.r)}.` });
  // protects another piece (not by capturing its attacker, which the capture reason already covers)
  defend: for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
    const p = g0[x][y]; if (!p || p.color !== me || (x === ff && y === fr) || p.type === "p" || p.type === "k") continue;
    const d0 = danger(g0, x, y);
    if (d0 && !(m.captured && sqName(d0.f, d0.r) === m.to) && g1[x][y] && g1[x][y].color === me && !danger(g1, x, y)) {
      out.push({ k: "defend", t: `It protects ${V.my} ${XN[p.type]} on ${sqName(x, y)}, which was in danger.` }); break defend;
    }
  }
  // handles the opponent's threat (only real threats: a capture or a check)
  const thr = realThreat(fen, ctx.threatUci);
  if (thr && !out.some(o => ["save", "defend", "mate", "check"].includes(o.k))) {
    const t = afterMove(ch.fen(), ctx.threatUci);
    const stillWorks = t && (t.m.captured ? (() => { const gt = grid(t.ch); const [x, y] = sqFR(t.m.to); return !attackers(gt, x, y, me).length || XV[t.m.captured] > XV[t.m.piece]; })() : /[+#]/.test(t.m.san));
    if (!stillWorks) out.push({ k: "threat", t: `It stops the threat ${thr.san}.` });
  }
  // quieter ideas, only when nothing concrete applies
  if (!out.length) {
    if (m.flags.includes("k") || m.flags.includes("q")) out.push({ k: "plan", t: `It castles, getting ${V.my} king to safety and connecting the rooks.` });
    else if (m.promotion) out.push({ k: "plan", t: `It promotes the pawn to a ${XN[m.promotion]}.` });
    else if ((m.piece === "n" || m.piece === "b") && fr === (me === "w" ? 0 : 7)) out.push({ k: "plan", t: `It develops ${V.my} ${piece} toward the center.` });
    else if (m.piece === "p" && ["d", "e"].includes(m.to[0]) && !m.captured && Number(fen.split(" ")[5]) <= 12) out.push({ k: "plan", t: "It claims space in the center with a pawn." });
    else if (m.piece === "p" && isPassed(g1, tf, tr, me)) out.push({ k: "plan", t: `It pushes ${V.my} passed pawn closer to promoting.` });
  }
  return out;
}
function isPassed(g, f, r, color) {
  const d = color === "w" ? 1 : -1;
  for (let x = f - 1; x <= f + 1; x++) { if (x < 0 || x > 7) continue; for (let y = r + d; y >= 0 && y < 8; y += d) { const p = g[x][y]; if (p && p.type === "p" && p.color !== color) return false; } }
  return true;
}
// what goes wrong with the move that was played
function badReasons(m, meta) {
  const out = [];
  const res = afterMove(m.fen, m.uci); if (!res) return out;
  const { ch } = res; const me = m.color;
  const V = voice(me, meta);
  const refut = m.refutUci || [];
  const evA = String(m.ev || "");
  if (evA.startsWith("#")) {
    const n = parseInt(evA.slice(1), 10);
    if (n && ((me === "w" && n < 0) || (me === "b" && n > 0))) { out.push(`It allows a forced checkmate in ${Math.abs(n)}: ${sanList(ch.fen(), refut, Math.abs(n) * 2 - 1)}.`); return out; }
  }
  // measured from before the move if it was a capture, so a fair trade isn't counted as a loss
  const lost = Math.min(balance(new Chess(m.fen), me), balance(ch, me)) - settled(ch.fen(), refut, 6, me, "loss");
  const r1 = refut[0] && afterMove(ch.fen(), refut[0]);
  if (r1 && lost >= 2) {
    const g = grid(r1.ch); const [x, y] = sqFR(r1.m.to);
    const hits = attacksFrom(g, x, y).map(([a, b]) => g[a][b]).filter(p => p && p.color === me && p.type !== "p" && (p.type === "k" || XV[p.type] > XV[r1.m.piece]));
    if (hits.length >= 2) out.push(`${V.Opp} repl${V.s ? "ies" : "y"} ${r1.m.san}, forking ${V.my} ${hits.map(p => XN[p.type]).join(" and ")}.`);
  }
  if (lost >= 1 && !out.length) {
    const cap = r1 && r1.m.captured ? `, starting with ${r1.m.san}` : "";
    out.push(`${V.Opp} win${V.s} ${amount(lost)}${cap}: ${sanList(ch.fen(), refut, 5)}.`);
  }
  const thr = realThreat(m.fen, m.threatUci);
  if (thr && refut[0] === m.threatUci) out.push(`It doesn't deal with the threat ${thr.san} that was already on the board.`);
  if ((m.tags || []).some(t => t.startsWith("exposes the king")) && out.length < 2) out.push(`It leaves ${V.my} king exposed: the punishing line comes with several checks.`);
  if (!out.length && m.drop >= 10) out.push(`Nothing is lost right away, but it hands ${V.opp} the better position: ${V.my} winning chances fall from ${Math.round(m.wb)}% to ${Math.round(m.wa)}%.`);
  return out;
}
function moverMate(m) { // mate in N for the side that moves, from the stored eval (White's view)
  const s = String(m.evB || ""); if (!s.startsWith("#")) return null;
  const n = parseInt(s.slice(1), 10); if (!n) return null;
  return (n > 0) === (m.color === "w") ? Math.abs(n) : null;
}
function evNum(s) { s = String(s || ""); if (s.startsWith("#")) return s.startsWith("#-") ? -20 : 20; const n = parseFloat(s); return isNaN(n) ? 0 : n; }
// prev = the opponent's move just before m (to recognise recaptures)
function explainMove(m, meta, prev) {
  let pctx = null;
  if (prev) {
    const r = afterMove(prev.fen, prev.uci);
    if (r && r.m.captured) pctx = { captureOn: r.m.to, balBefore: c => balAfter(prev.fen, [], 0, c) };
  }
  const ctx = { threatUci: m.threatUci, prev: pctx, mateIn: moverMate(m) };
  if (m.isBest) return { good: goodReasons(m.fen, m.uci, m.lineUci, meta, ctx).slice(0, 3), bad: [] };
  let good = m.bestUci ? goodReasons(m.fen, m.bestUci, m.lineUci, meta, ctx) : [];
  // if the move played grabs the same material, winning it is not what makes the engine's move better
  const playedWin = goodReasons(m.fen, m.uci, [m.uci, ...(m.refutUci || [])], meta, ctx).find(r => r.k === "win");
  const bestWin = good.find(r => r.k === "win");
  if (bestWin && playedWin && playedWin.n >= bestWin.n) good = good.filter(r => r !== bestWin);
  good = good.slice(0, 3);
  if (m.bestUci && !good.length) {
    const diff = Math.abs(evNum(m.evB) - evNum(m.ev));
    good.push({ k: "eval", t: `There's no quick tactic here. The engine prefers ${m.best} for longer-term reasons${diff >= 0.3 ? ` (about ${diff.toFixed(1)} pawns better)` : ""}. Play the line to see the plan, or ask Claude for the idea behind it.` });
  }
  let bad = m.cls ? badReasons(m, meta) : [];
  // when the engine's move wins something concrete, say plainly that the chance was missed
  const top = good.find(r => ["mate", "win", "fork", "pin"].includes(r.k));
  if (m.cls && top) {
    const what = top.k === "mate" ? "forces checkmate" : top.k === "win" ? `wins ${amount(top.n)}` : top.k === "fork" ? "is a winning fork" : "sets up a strong pin";
    bad = bad.filter(t => !t.startsWith("Nothing is lost"));
    bad.unshift(`It misses ${m.best}, which ${what}.`);
  }
  return { good, bad: bad.slice(0, 2) };
}
if (typeof module !== "undefined") module.exports = { explainMove };

// ---------- game report: summary, key mistakes, where to focus, what went well ----------
// Built on the device from the stored engine analysis and the move explainer; every statement comes from that data.
const FOCUS = {
  missed: { title: "Spotting tactics", tip: "Before every move, scan checks, captures and attacks for both sides. The winning move is often a capture or an attack on something undefended.", theme: "tactics", label: "Tactics" },
  hung: { title: "Keeping your pieces safe", tip: "Before you let go of a piece, ask: can it be taken, and is anything else now left undefended?", theme: "hangingPiece", label: "Hanging pieces" },
  threat: { title: "Seeing your opponent's threats", tip: "After every opponent move, ask what it attacks and what they want to do next, before thinking about your own plan.", theme: "threats", label: "Threats" },
  king: { title: "King safety", tip: "Keep pawns in front of your king and count your opponent's possible checks before opening lines near it.", theme: "kingSafety", label: "King safety" },
  punish: { title: "Punishing your opponent's mistakes", tip: "When your opponent slips, slow down. Look for checks, captures and attacks first; that's when the winning moves are there.", theme: "punish", label: "Punishing mistakes" },
  positional: { title: "Plans when there's no tactic", tip: "In quiet positions, find your worst-placed piece and improve it, and avoid pawn moves that create holes near your king.", theme: null, label: null },
  time: { title: "Using your clock", tip: "Several mistakes came on moves you played very fast. Take a few seconds on every move, especially right after your opponent's.", theme: null, label: null },
};
function userPct(m, side) { return side === "w" ? m.wW : 100 - m.wW; }
function sanStart(text, san) { return text.replace(/^It /, `${san} `).replace(/^It's /, `${san} is `); }
function classifyMistake(m, g, x) {
  const kinds = new Set();
  if (x.good.some(r => ["win", "fork", "pin", "mate"].includes(r.k)) || x.bad.some(t => t.startsWith("It misses"))) kinds.add("missed");
  if (x.bad.some(t => /wins (a|two|the)|forking/.test(t) && !t.startsWith("It misses"))) kinds.add("hung");
  if (x.bad.some(t => t.startsWith("It doesn't deal with the threat"))) kinds.add("threat");
  if (x.bad.some(t => /king exposed|checkmate/.test(t))) kinds.add("king");
  const prev = g.data.moves[m.ply - 2];
  if (prev && prev.cls && prev.cls !== "inaccuracy" && prev.color !== m.color) kinds.add("punish");
  if (m.spent != null && m.spent <= 3) kinds.add("time");
  if (!kinds.size || (kinds.size === 1 && kinds.has("time"))) kinds.add("positional");
  return kinds;
}
// the gist of a mistake as a short past-tense phrase ("missed Ra1, which wins a piece"), plus whether it names the better move
function mistakeGist(m, x) {
  const top = x.good.find(r => ["mate", "win", "fork", "pin"].includes(r.k));
  if (top) {
    const what = top.k === "mate" ? "forces checkmate" : top.k === "win" ? `wins ${amount(top.n)}` : top.k === "fork" ? "wins material with a fork" : "sets up a strong pin";
    return { t: `missed ${m.best}, which ${what}`, named: true };
  }
  const bad = x.bad.join(" ");
  if (/checkmate/.test(bad)) return { t: "allowed a forced checkmate", named: false };
  if (/forking/.test(bad)) return { t: "walked into a fork", named: false };
  const lost = bad.match(/(?:Your opponent|You|The opponent) wins? (a queen's worth of material|a rook's worth of material|a piece|two pawns' worth of material|a pawn)/);
  if (lost) return { t: `gave up ${lost[1]}`, named: false };
  const thr = bad.match(/deal with the threat (\S+)/);
  if (thr) return { t: `didn't deal with the threat ${thr[1]}`, named: false };
  if (/king exposed/.test(bad)) return { t: "left the king exposed", named: false };
  const save = x.good.find(r => ["save", "defend", "threat"].includes(r.k));
  if (save) return { t: save.k === "threat" ? "didn't stop the opponent's threat" : "left a piece in danger", named: false };
  return { t: "let the position slip, with no quick tactic involved", named: false };
}
function keyLine(m, x) {
  const g = mistakeGist(m, x);
  const s = g.t.charAt(0).toUpperCase() + g.t.slice(1) + ".";
  return g.named || !m.best ? s : `${s} Better was ${m.best}.`;
}
function buildReport(g) {
  const meta = g.meta, side = meta.side, ms = g.data.moves;
  if (!side) return null;
  const opp = side === "w" ? "b" : "w";
  const colorName = side === "w" ? "White" : "Black";
  const series = ms.map(m => userPct(m, side));
  const startPct = side === "w" ? (meta.startW ?? 50) : 100 - (meta.startW ?? 50);
  const mine = ms.filter(m => m.color === side);
  const errs = mine.filter(m => m.cls && m.cls !== "inaccuracy");
  const explained = new Map();
  const ex = m => { if (!explained.has(m.ply)) { let x = { good: [], bad: [] }; try { x = explainMove(m, meta, ms[m.ply - 2]); } catch (e) {} explained.set(m.ply, x); } return explained.get(m.ply); };
  const sum = [];
  // opening
  const openEndIdx = Math.min(ms.length, Math.max(1, (() => { const i = ms.findIndex(m => m.phase !== "opening"); return i < 0 ? Math.min(24, ms.length) : i; })())) - 1;
  const openPct = Math.round(series[openEndIdx]);
  const openMove = ms[openEndIdx].no;
  const openWord = openPct >= 60 ? "came out of the opening better" : openPct <= 40 ? "came out of the opening worse" : "came out of the opening about level";
  sum.push(`You played ${meta.opening ? `the ${shortOpening(meta.opening)} ` : ""}as ${colorName} and ${openWord} (${openPct}% winning chances after move ${openMove}).`);
  // peak before the biggest swing
  const turn = errs.slice().sort((a, b) => b.drop - a.drop)[0];
  const peakIdx = series.reduce((bi, v, i) => (v > series[bi] ? i : bi), 0);
  const peak = Math.round(series[peakIdx]);
  if (peak >= 70 && peakIdx > openEndIdx && (!turn || peakIdx < turn.ply)) sum.push(`You were clearly better by move ${ms[peakIdx].no} (${peak}%).`);
  // turning point
  if (turn) {
    const gist = mistakeGist(turn, ex(turn));
    sum.push(`The biggest swing came on ${moveLabel(turn)}: you ${gist.t}${gist.named || !turn.best ? "" : ` (${turn.best} was better)`}. Your winning chances went from ${Math.round(turn.wb)}% to ${Math.round(turn.wa)}%.`);
  }
  // how it finished
  const lastThird = series.slice(Math.floor(series.length * 2 / 3));
  const behindLate = lastThird.filter(v => v < 35).length >= lastThird.length / 2;
  const aheadLate = lastThird.filter(v => v > 65).length >= lastThird.length / 2;
  const res = meta.outcome;
  if (res === "win") sum.push(behindLate ? "You were behind for much of the late game but still won, because your opponent didn't take their chances." : "You converted it into a win.");
  else if (res === "loss") sum.push(peak >= 70 ? `You had the advantage at one point (up to ${peak}%) but couldn't hold on.` : aheadLate ? "You were ahead late in the game but it slipped away." : "Your opponent kept the upper hand to the end.");
  else if (res === "draw") sum.push(peak >= 70 ? `It ended in a draw, though you had real winning chances (up to ${peak}%).` : "It ended in a draw.");
  const myAcc = Math.round(meta.acc[side]), opAcc = Math.round(meta.acc[opp]);
  const nB = errs.filter(m => m.cls === "blunder").length, nM = errs.length - nB;
  const errTxt = !errs.length ? "no blunders or mistakes" : [nB ? `${nB} blunder${nB > 1 ? "s" : ""}` : "no blunders", nM ? `${nM} mistake${nM > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ");
  sum.push(`Your accuracy was ${myAcc}% (opponent ${opAcc}%), with ${errTxt}.${meta.ccAcc ? ` chess.com's Game Review scored you ${Math.round(meta.ccAcc[side])}%.` : ""}`);
  // time
  const fastErrs = errs.filter(m => m.spent != null && m.spent <= 3).length;
  const lowClock = errs.filter(m => (m.tags || []).some(t => t.startsWith("played in time trouble"))).length;
  if (fastErrs >= 2) sum.push(`${fastErrs} of those mistakes were played in 3 seconds or less.`);
  else if (lowClock) sum.push("Some mistakes came when you were short on time.");
  // key mistakes
  const keys = errs.slice().sort((a, b) => b.drop - a.drop).slice(0, 3).sort((a, b) => a.ply - b.ply)
    .map(m => ({ ply: m.ply, cls: m.cls, label: moveLabel(m), text: keyLine(m, ex(m)) }));
  // focus areas: count kinds across serious mistakes (inaccuracies too if that's all there is)
  const pool = errs.length ? errs : mine.filter(m => m.cls);
  const counts = {}, weight = {};
  pool.forEach(m => classifyMistake(m, g, ex(m)).forEach(k => { counts[k] = (counts[k] || 0) + 1; weight[k] = (weight[k] || 0) + m.drop; }));
  if (counts.time && counts.time < 2) { delete counts.time; }
  const missedPunish = ms.filter(m => m.color !== side && m.cls && m.cls !== "inaccuracy" && ms[m.ply] && ms[m.ply].drop >= 5).length;
  if (missedPunish > (counts.punish || 0)) { counts.punish = missedPunish; weight.punish = (weight.punish || 0) + missedPunish * 10; }
  const order = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || weight[b] - weight[a]);
  const focus = order.filter(k => !(k === "positional" && order.length > 1)).slice(0, 2).map(k => ({ k, n: counts[k], ...FOCUS[k] }));
  const phases = {}; errs.forEach(m => phases[m.phase] = (phases[m.phase] || 0) + 1);
  const topPhase = Object.entries(phases).sort((a, b) => b[1] - a[1])[0];
  const phaseNote = topPhase && errs.length >= 2 && topPhase[1] / errs.length >= 0.6 ? `Most of your mistakes came in the ${topPhase[0]}.` : "";
  // what went well
  const W = [];
  const best = mine.filter(m => m.isBest).length;
  W.push(`You found the engine's top move ${best} time${best === 1 ? "" : "s"} out of ${mine.length}.`);
  const oppErrs = ms.filter(m => m.color === opp && m.cls && m.cls !== "inaccuracy");
  const punished = oppErrs.filter(m => { const r = ms[m.ply]; return r && r.drop < 5; }).length;
  if (punished) W.push(`You took advantage of ${punished === oppErrs.length ? (punished === 1 ? "your opponent's serious mistake" : `all ${punished} of your opponent's serious mistakes`) : `${punished} of your opponent's ${oppErrs.length} serious mistakes`}.`);
  const cleanOpen = !errs.some(m => m.phase === "opening");
  if (cleanOpen && ms.length > 20) W.push("You got through the opening without a serious mistake.");
  return { summary: sum, keys, focus, phaseNote, well: W, myAcc, opAcc };
}
function renderReport(el, g) {
  const meta = g.meta, rep = buildReport(g);
  const resTxt = meta.outcome === "win" ? "W" : meta.outcome === "loss" ? "L" : meta.outcome === "draw" ? "D" : "–";
  const head = `<div class="mhead"><span class="res ${meta.outcome || ""}" style="width:40px;height:40px">${resTxt}</span><div class="h"><h2 style="font-family:var(--body)">Game report</h2><span>${[meta.outcome ? cap(meta.outcome) : "", meta.side ? `${Math.round(meta.acc[meta.side])}% accuracy${meta.ccAcc ? ` (chess.com ${Math.round(meta.ccAcc[meta.side])}%)` : ""}` : "", meta.side && meta.counts ? (meta.counts[meta.side].blunder ? `${meta.counts[meta.side].blunder} blunder${meta.counts[meta.side].blunder > 1 ? "s" : ""}` : "no blunders") : "", `${Math.ceil(g.data.moves.length / 2)} moves`].filter(Boolean).join(" · ")}</span></div></div>`;
  if (!rep) {
    el.innerHTML = head + `<p class="note">Reports are written for games where you played one of the sides. Step through the moves with the arrows below.</p>`;
    return;
  }
  el.innerHTML = head + `
    <div class="rep-sum">${rep.summary.map(s => `<p>${esc(s)}</p>`).join("")}</div>
    ${rep.keys.length ? `<div class="rsec"><div class="whyh">Key mistakes</div><div class="rkeys">${rep.keys.map(k => `<button class="rkey" data-ply-jump="${k.ply}"><span class="glyph ${k.cls}">${GLYPH[k.cls]}</span><span class="rk"><b>${esc(k.label)}</b><span>${esc(k.text)}</span></span><svg class="i" viewBox="0 0 24 24" style="width:18px;height:18px;color:var(--faint)"><path d="M9 5l7 7-7 7"/></svg></button>`).join("")}</div></div>` : ""}
    ${rep.focus.length ? `<div class="rsec"><div class="whyh">Where to focus</div>${rep.focus.map(f => `<div class="rfocus"><b>${esc(f.title)}${f.n > 1 ? ` <span class="note">· ${f.n} times this game</span>` : ""}</b><p>${esc(f.tip)}</p>${practiceLink(f.theme)}</div>`).join("")}${rep.phaseNote ? `<p class="note">${esc(rep.phaseNote)}</p>` : ""}</div>` : ""}
    <div class="rsec"><div class="whyh">What went well</div><ul class="whyl good">${rep.well.map(t => `<li>${esc(t)}</li>`).join("")}</ul></div>
    ${rep.keys.length ? `<button class="btn primary" data-act="startreview">Review your mistakes</button>` : ""}`;
}
if (typeof module !== "undefined") module.exports = { buildReport };

// ---------- coach: hand off to Claude, keep notes ----------
function movesText(ms, upTo) {
  let s = "";
  ms.slice(0, upTo).forEach(m => { s += (m.color === "w" ? `${m.no}. ` : (s ? "" : `${m.no}... `)) + m.san + " "; });
  return s.trim();
}
function coachRules(meta) {
  const me = meta.side ? (meta.side === "w" ? meta.white : meta.black) : "the student";
  const elo = meta.side ? (meta.side === "w" ? meta.whiteElo : meta.blackElo) : "";
  return `Act as my grandmaster-level chess coach. I'm ${me}${elo ? `, rated about ${elo}` : ""}; explain at my level, in plain language.
Use the Stockfish analysis below as the ground truth. Don't invent evaluations or lines that aren't in it; if you want to discuss a different move, say it would need an engine check (or check it with your tools if you have them).
Focus on the thinking error behind a bad move (missed threat, didn't check captures, rushed, wrong plan) and the idea behind the better move, not just the move.`;
}
function gameLine(meta) {
  return `Game: ${meta.white}${meta.whiteElo ? ` (${meta.whiteElo})` : ""} vs ${meta.black}${meta.blackElo ? ` (${meta.blackElo})` : ""}, ${meta.result}${meta.opening ? `, ${meta.opening}` : ""}, time control ${meta.tc || "unknown"}.${meta.side ? ` I played ${meta.side === "w" ? "White" : "Black"}.` : ""}`;
}
function coachMovePrompt(g, m) {
  const meta = g.meta;
  const who = meta.side ? (m.color === meta.side ? "my move" : "my opponent's move") : (m.color === "w" ? "White's move" : "Black's move");
  return `${coachRules(meta)}

${gameLine(meta)}
Moves so far: ${movesText(g.data.moves, m.ply)}

Please review ${moveLabel(m)} (${who}).
Position before the move (FEN): ${m.fen}
Stockfish verdict: ${m.cls ? CLS[m.cls][0] : m.isBest ? "best move" : "fine"}. Winning chances for the side that moved: ${Math.round(m.wb)}% before, ${Math.round(m.wa)}% after.
Evaluation (White's view, pawns): before ${m.evB}, after ${m.ev}.
Best move: ${m.best}. Best line: ${m.line.join(" ")}
Opponent's best reply after the move played: ${m.refut.join(" ") || "none"}
${m.threat && realThreat(m.fen, m.threatUci) ? `What the opponent was threatening before the move: ${m.threat}\n` : ""}${(() => { try { const x = explainMove(m, meta, g.data.moves[m.ply - 2]); return (x.good.length ? `Reasons the app found for the best move: ${x.good.map(r => r.t).join(" ")}\n` : "") + (x.bad.length ? `What goes wrong with the move played: ${x.bad.join(" ")}\n` : ""); } catch (e) { return ""; } })()}${m.spent != null ? `Time spent: ${m.spent}s, clock after: ${fmtClock(m.clk)}\n` : ""}
Explain what this move does, ${m.cls ? "why it's a mistake and how it gets punished" : "whether it was good"}, what was better and why, and the habit to take away. Keep it under 200 words.`;
}
function coachSummaryPrompt(g, short) {
  const meta = g.meta, ms = g.data.moves;
  const flagged = ms.filter(m => m.cls && m.cls !== "inaccuracy").map(m =>
    `${moveLabel(m)} (${m.color === meta.side ? "me" : "opponent"}) ${CLS[m.cls][0]}: chances ${Math.round(m.wb)}%→${Math.round(m.wa)}%, best ${m.best} (${m.line.slice(0, 5).join(" ")}), punished by ${m.refut.slice(0, 5).join(" ")}${short ? "" : `; hints: ${m.tags.join("; ")}`}`).join("\n");
  return `${coachRules(meta)}

${gameLine(meta)}${meta.side ? ` Accuracy: me ${meta.acc[meta.side]}%, opponent ${meta.acc[meta.side === "w" ? "b" : "w"]}%.` : ""}
Moves: ${movesText(ms, ms.length)}

Mistakes and blunders Stockfish found:
${flagged || "none"}

Write my post-game summary: where the game was decided, how my opening and middlegame went, and my three most important lessons as three short numbered sentences at the end. Keep it under 250 words.`;
}
function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).catch(() => fallbackCopy(text)); return; }
  } catch (e) {}
  fallbackCopy(text);
}
function fallbackCopy(text) {
  const ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", "");
  ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select();
  try { document.execCommand("copy"); } catch (e) {} ta.remove();
}
function askClaude(prompt, shortPrompt) {
  copyText(prompt);
  let q = prompt;
  if (encodeURIComponent(q).length > 7000 && shortPrompt) q = shortPrompt;
  if (encodeURIComponent(q).length > 7000) q = q.slice(0, 2400);
  const url = "https://claude.ai/new?q=" + encodeURIComponent(q);
  const w = window.open(url, "_blank", "noopener");
  if (w === undefined) location.href = url;
  toast("Question copied. If it isn't filled in, paste it into Claude. Paste the answer back here as a note.", 5200);
}
function renderCoach() {
  const box = $("#coachBox"); const g = S.cur; const m = curMove();
  const key = m ? String(m.ply) : "summary";
  const text = m ? (g.meta.notes || {})[m.ply] : g.meta.summary;
  const editing = S.editing === key;
  const title = m ? "Coach notes" : "Claude's take on this game";
  const empty = m
    ? `Ask Claude to explain ${esc(moveLabel(m))}. Claude opens with the engine analysis filled in; paste the answer back here to keep it.`
    : "Want a second opinion? Ask Claude for a write-up of this game, then paste it here to keep it.";
  box.innerHTML = `<h3><svg class="i" viewBox="0 0 24 24" style="color:var(--accent)"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>${title}</h3>
   ${editing ? `<div class="stack"><label for="noteIn" class="note" style="font-weight:600">Paste Claude's answer or write your own note</label><textarea id="noteIn">${esc(text || "")}</textarea>
      <div class="coachacts"><button class="btn primary" data-act="savenote">Save note</button><button class="btn ghost" data-act="cancelnote">Cancel</button></div></div>`
     : `${text ? `<p class="coachtext">${esc(text)}</p>` : `<p class="note">${empty}</p>`}
       <div class="coachacts"><button class="btn primary" data-act="ask">${m ? "Ask Claude about this move" : "Ask Claude for a summary"}</button><button class="btn soft" data-act="editnote">${text ? "Edit note" : "Add note"}</button></div>`}`;
  if (editing) setTimeout(() => { const t = $("#noteIn"); if (t) t.focus(); }, 30);
}
async function saveNote() {
  const g = S.cur; const m = curMove(); const v = ($("#noteIn")?.value || "").trim();
  try {
    if (m) await patchMeta(g.id, { notes: { [m.ply]: v } });
    else await patchMeta(g.id, { summary: v });
    toast("Note saved");
  } catch (e) { toast("Couldn't save the note on this device."); }
  S.editing = null; renderCoach();
}


// ---------- analyze sheet ----------
let cancelTok = null, wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { wakeLock = null; }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && cancelTok) keepAwake(true); });
function openSheet(prefill) {
  $("#sheet").hidden = false; $("#sheetErr").hidden = true; $("#progWrap").hidden = true; $("#pasteNote").textContent = "";
  const u = LS("crl-user"); if (u) $("#userIn").value = u;
  const d = LS("crl-depth"); if (d) $("#depthIn").value = d;
  if (prefill) $("#pgnIn").value = prefill;
  $("#pasteBtn").hidden = !(navigator.clipboard && navigator.clipboard.readText);
}
function closeSheet() { if (cancelTok) cancelTok.v = true; $("#sheet").hidden = true; keepAwake(false); }
async function pasteClipboard() {
  try {
    const t = await navigator.clipboard.readText();
    if (!t || !t.trim()) { $("#pasteNote").textContent = "Your clipboard is empty. Copy the PGN in chess.com first."; return; }
    $("#pgnIn").value = t.trim();
    const n = splitGames(t).length;
    $("#pasteNote").textContent = n ? `Pasted ${n} game${n > 1 ? "s" : ""}.` : "That doesn't look like a PGN. In chess.com choose Share → PGN.";
  } catch (e) { $("#pasteNote").textContent = "Paste was blocked. Long-press the box below and choose Paste."; }
}
async function runAnalysis() {
  const err = $("#sheetErr"); err.hidden = true;
  const text = $("#pgnIn").value;
  let games;
  try {
    if (/^\s*https?:\/\/\S+\s*$/.test(text)) throw new Error("That's a link, not the moves. In chess.com choose Share → PGN → Copy instead.");
    games = splitGames(text).map(parseGame);
    if (!games.length) throw new Error("Paste a game first. It should look like 1. e4 e5 2. Nf3 …");
  } catch (e) { err.textContent = e.message; err.hidden = false; return; }
  const user = $("#userIn").value.trim(); LS("crl-user", user);
  const depth = +$("#depthIn").value; LS("crl-depth", String(depth));
  const forced = $("#sideIn").value || null;
  $("#goBtn").disabled = true; $("#progWrap").hidden = false;
  const bar = $("#progBar"), txt = $("#progTxt");
  bar.style.width = "0%";
  cancelTok = { v: false };
  keepAwake(true);
  let firstId = null;
  try {
    txt.textContent = "Loading the engine…";
    await engine.start();
    for (let gi = 0; gi < games.length; gi++) {
      const game = games[gi];
      const id = gameId(game);
      const label = games.length > 1 ? `Game ${gi + 1} of ${games.length}: ` : "";
      const t0 = Date.now();
      const rec = await analyzeGame(game, {
        player: forced ? "" : user, side: forced, depth, cancel: cancelTok,
        onProgress: (d, t) => {
          bar.style.width = (100 * d / t).toFixed(1) + "%";
          const el = (Date.now() - t0) / 1000, eta = d > 3 ? Math.max(0, el / d * (t - d)) : null;
          txt.textContent = `${label}analyzing move ${Math.min(Math.ceil(game.moves.length / 2), Math.ceil(d / 2))} of ${Math.ceil(game.moves.length / 2)}${eta != null ? ` · about ${Math.ceil(eta)}s left` : ""}`;
        },
      }, engine);
      const prev = S.games.get(id);
      if (prev) { rec.meta.notes = prev.notes || {}; rec.meta.summary = prev.summary || ""; }
      rec.meta.mkey = matchKey(game.headers.White, game.headers.Black, game.headers.Date, game.moves.map(m => m.uci));
      CC.recent = CC.recent.filter(x => x.mkey !== rec.meta.mkey);
      try { await saveGame(id, rec); }
      catch (e) { S.data.set(id, rec.data); S.games.set(id, rec.meta); toast("Analyzed, but this device wouldn't save it."); }
      if (!firstId) firstId = id;
    }
    $("#pgnIn").value = "";
    $("#sheet").hidden = true;
    renderLibrary();
    if (firstId) openGame(firstId);
  } catch (e) {
    if (e.message !== "cancelled") { err.textContent = e.message || "Something went wrong analyzing that game."; err.hidden = false; }
  } finally {
    $("#goBtn").disabled = false; cancelTok = null; if (!CC.running) keepAwake(false);
    if (!err.hidden) $("#progWrap").hidden = true;
  }
}

// ---------- backup / restore ----------
async function exportGames() {
  try {
    const [metas, datas] = await Promise.all([store.all("games"), store.all("analyses")]);
    const games = [...metas.entries()].filter(([id]) => datas.has(id)).map(([id, meta]) => ({ id, meta, data: datas.get(id) }));
    if (!games.length) { toast("No games to back up yet."); return; }
    let puzzles = null; try { await pzLoad(); puzzles = S.pz.prog; } catch (e) {}
    const body = JSON.stringify({ app: "chess-review-lab", version: 1, exportedAt: new Date().toISOString(), games, puzzles });
    const name = `chess-review-lab-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const file = new File([body], name, { type: "application/json" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: "Chess Review Lab backup" }); return; }
      catch (e) { if (e && e.name === "AbortError") return; }
    }
    const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    toast(`Saved ${games.length} game${games.length > 1 ? "s" : ""} to ${name}`);
  } catch (e) { toast("Couldn't create the backup."); }
}
function upgradeAccuracy(meta, data) {
  if (!meta || !data || !Array.isArray(data.moves) || meta.accMethod === ACC_METHOD) return false;
  meta.acc = gameAccuracy(data.moves, data.startFen); meta.accMethod = ACC_METHOD;
  return true;
}
async function upgradeAllAccuracy() {
  const stale = [...S.games.entries()].filter(([, m]) => m.accMethod !== ACC_METHOD);
  if (!stale.length) return 0;
  let datas; try { datas = await store.all("analyses"); } catch (e) { return 0; }
  const entries = [];
  for (const [id, m] of stale) { const d = S.data.get(id) || datas.get(id); if (upgradeAccuracy(m, d)) entries.push(["games", id, m], ["analyses", id, d]); }
  if (entries.length) { try { await store.putMany(entries); } catch (e) {} }
  return entries.length / 2;
}
async function importBundle(obj, { overwrite = true } = {}) {
  if (!obj || !Array.isArray(obj.games)) throw new Error("That file isn't a Chess Review Lab backup.");
  const entries = []; let n = 0;
  for (const g of obj.games) {
    if (!g || typeof g.id !== "string" || !g.meta || !g.data || !Array.isArray(g.data.moves)) continue;
    if (!overwrite && S.games.has(g.id)) continue;
    upgradeAccuracy(g.meta, g.data);
    entries.push(["games", g.id, g.meta], ["analyses", g.id, g.data]);
    S.games.set(g.id, g.meta); S.data.set(g.id, g.data); n++;
  }
  if (entries.length) await store.putMany(entries);
  if (obj.puzzles && obj.puzzles.items && typeof pzLoad === "function") {
    await pzLoad();
    Object.entries(obj.puzzles.items).forEach(([k, v]) => { if (v && !S.pz.prog.items[k]) S.pz.prog.items[k] = v; });
    await pzSaveProg();
  }
  if (n && typeof pzSoon === "function") pzSoon();
  return n;
}
async function importFile(file) {
  try {
    const obj = JSON.parse(await file.text());
    const n = await importBundle(obj);
    renderLibrary(); toast(n ? `Restored ${n} game${n > 1 ? "s" : ""}` : "No games found in that file.");
  } catch (e) { toast(e.message && !/JSON/.test(e.message) ? e.message : "That file isn't a Chess Review Lab backup."); }
}


// ---------- chess.com account sync ----------
// Uses chess.com's public API (https://www.chess.com/news/view/published-data-api): no login needed.
const CC_API = "https://api.chess.com/pub/player/";
const CC = {
  cfg: null,          // {user, since, auto, depth, lastSync}
  recent: [],         // [{url, end, pgn, game, mkey, outcome, opp, oppElo, tclass, tc, date}]
  status: "",         // text shown in the card
  syncing: false,
  showAll: false,
  queue: [], running: null, cancel: null, done: 0, total: 0,
};
function ccLoad() { try { const v = JSON.parse(LS("crl-cc") || "null"); return v && v.user ? v : null; } catch (e) { return null; } }
function ccSave() { LS("crl-cc", JSON.stringify(CC.cfg)); }
const ccNorm = s => String(s || "").trim().toLowerCase();

// a key that matches the same game whether it was pasted or synced
function matchKey(white, black, date, ucis) {
  return [ccNorm(white), ccNorm(black), String(date || "").replace(/\./g, "-"), ucis.join("")].join("|");
}
// chess.com adds an accuracy to a game in its feed once Game Review has been run on it
function readCcAcc(g) {
  const a = g && (g.accuracies || g.accuracy);
  if (!a || typeof a !== "object") return null;
  const w = Number(a.white), b = Number(a.black);
  return isFinite(w) && isFinite(b) && (w > 0 || b > 0) ? { w: Math.round(w * 10) / 10, b: Math.round(b * 10) / 10 } : null;
}
async function libraryKeys() {
  const keys = new Set();
  let datas = null;
  for (const [id, m] of S.games) {
    if (m.mkey) { keys.add(m.mkey); continue; }
    if (!datas) { try { datas = await store.all("analyses"); } catch (e) { datas = new Map(); } }
    const d = S.data.get(id) || datas.get(id);
    if (!d) continue;
    m.mkey = matchKey(m.white, m.black, m.date, d.moves.map(x => x.uci));
    keys.add(m.mkey);
    store.put("games", id, m).catch(() => {});
  }
  return keys;
}
async function ccFetch(url) {
  let r;
  try { r = await fetch(url, { cache: "no-cache" }); }
  catch (e) { throw new Error(navigator.onLine === false ? "You're offline. Your saved games are still here." : "Couldn't reach chess.com. Check your connection and try again."); }
  if (r.status === 404) { const e = new Error("not_found"); e.code = 404; throw e; }
  if (r.status === 429) throw new Error("chess.com is busy right now. Try again in a minute.");
  if (!r.ok) throw new Error(`chess.com didn't answer (error ${r.status}). Try again later.`);
  return r.json();
}
const TCLASS = { bullet: "Bullet", blitz: "Blitz", rapid: "Rapid", daily: "Daily" };
async function ccSync({ quiet = false } = {}) {
  if (!CC.cfg || CC.syncing) return;
  CC.syncing = true; CC.status = "Checking chess.com…"; renderCC();
  try {
    const user = ccNorm(CC.cfg.user);
    const { archives = [] } = await ccFetch(CC_API + encodeURIComponent(user) + "/games/archives");
    const months = archives.slice(-2).reverse();
    const raw = [];
    for (const u of months) { const j = await ccFetch(u); (j.games || []).forEach(g => raw.push(g)); }
    const keys = await libraryKeys();
    const skip = new Set(CC.cfg.skip || []);
    const list = [];
    const idByKey = new Map([...S.games.entries()].filter(([, m]) => m.mkey).map(([id, m]) => [m.mkey, id]));
    const ccPatches = [];
    for (const g of raw) {
      if (!g || !g.pgn || (g.rules && g.rules !== "chess") || skip.has(g.url)) continue;
      let game;
      try { game = parseGame(splitGames(g.pgn)[0]); } catch (e) { continue; }
      const h = game.headers;
      const mkey = matchKey(h.White, h.Black, h.Date, game.moves.map(m => m.uci));
      const ccAcc = readCcAcc(g);
      if (keys.has(mkey)) {
        // already in the app: pick up chess.com's accuracy once Game Review has been run on it
        const id = idByKey.get(mkey), meta = id && S.games.get(id);
        if (meta && ccAcc && (!meta.ccAcc || meta.ccAcc.w !== ccAcc.w || meta.ccAcc.b !== ccAcc.b)) { meta.ccAcc = ccAcc; if (!meta.link && g.url) meta.link = g.url; ccPatches.push(["games", id, meta]); }
        continue;
      }
      const meW = ccNorm(g.white && g.white.username) === user;
      const me = meW ? g.white : g.black, opp = meW ? g.black : g.white;
      const res = (me && me.result) || "";
      const outcome = res === "win" ? "win" : ["checkmated", "resigned", "timeout", "abandoned", "lose"].includes(res) ? "loss" : res ? "draw" : "";
      list.push({
        url: g.url, end: g.end_time || 0, pgn: g.pgn, game, mkey, outcome, ccAcc,
        opp: (opp && opp.username) || "?", oppElo: (opp && opp.rating) || "",
        tclass: TCLASS[g.time_class] || "", tc: g.time_control || "", date: (h.Date || "").replace(/\./g, "-"),
      });
    }
    list.sort((a, b) => b.end - a.end);
    CC.recent = list;
    if (ccPatches.length) { try { for (const [s, id, v] of ccPatches) await store.put(s, id, v); } catch (e) {} renderLibrary(); if (S.cur && S.games.get(S.cur.id)) { S.cur.meta = S.games.get(S.cur.id); renderSummary(); if (S.p === 0) renderPanel(); } }
    CC.cfg.lastSync = Date.now();
    if (CC.cfg.since == null) {
      // first sync after linking: analyze the 3 most recent games, list the rest
      CC.cfg.since = list.length > 3 ? list[3].end : 0;
    }
    ccSave();
    CC.status = "";
    if (CC.cfg.auto) {
      const fresh = list.filter(x => x.end > CC.cfg.since);
      if (fresh.length) ccEnqueue(fresh.slice().reverse());
    }
  } catch (e) {
    CC.status = e.code === 404 ? `chess.com has no player named “${CC.cfg.user}”.` : e.message;
    if (!quiet) toast(CC.status, 4000);
  } finally {
    CC.syncing = false; renderCC();
  }
}
async function ccLink(name) {
  const err = $("#ccErr"); if (err) err.hidden = true;
  const user = ccNorm(name);
  if (!/^[a-z0-9_-]{3,25}$/.test(user)) { if (err) { err.textContent = "Enter your chess.com username (3–25 letters, numbers, - or _)."; err.hidden = false; } return; }
  const btn = $("#ccLinkBtn"); if (btn) { btn.disabled = true; btn.textContent = "Checking…"; }
  try {
    const p = await ccFetch(CC_API + encodeURIComponent(user));
    CC.cfg = { user: p.username || user, since: null, auto: true, depth: 14, lastSync: 0, skip: [] };
    ccSave(); LS("crl-user", CC.cfg.user); setTab("Games");
    renderCC(); toast(`Linked ${CC.cfg.user}. Loading your games…`);
    ccSync();
  } catch (e) {
    if (err) { err.textContent = e.code === 404 ? `chess.com has no player named “${name}”. Check the spelling.` : e.message; err.hidden = false; }
    if (btn) { btn.disabled = false; btn.textContent = "Link account"; }
  }
}
function ccUnlink() {
  ccCancel(); CC.cfg = null; CC.recent = []; CC.status = "";
  try { localStorage.removeItem("crl-cc"); } catch (e) {}
  renderCC(); toast("chess.com account unlinked. Your analyzed games stay in the app.");
}

// ---------- analysis queue (runs in the background of the library) ----------
function ccEnqueue(items) {
  const have = new Set([...CC.queue.map(x => x.url), CC.running && CC.running.url]);
  items.forEach(x => { if (!have.has(x.url)) { CC.queue.push(x); have.add(x.url); CC.total++; } });
  renderCC();
  if (!CC.running) ccRun();
}
function ccCancel() {
  if (CC.cancel) CC.cancel.v = true;
  CC.queue = []; CC.total = 0; CC.done = 0;
}
async function ccRun() {
  keepAwake(true);
  while (CC.queue.length) {
    const item = CC.queue.shift();
    CC.running = item; CC.cancel = { v: false }; CC.pct = 0; renderCC();
    try {
      await engine.start();
      const rec = await analyzeGame(item.game, {
        player: CC.cfg ? CC.cfg.user : "", depth: (CC.cfg && CC.cfg.depth) || 14, cancel: CC.cancel,
        onProgress: (d, t) => { CC.pct = Math.round(100 * d / t); const b = $("#ccProg"); if (b) b.style.width = CC.pct + "%"; },
      }, engine);
      rec.meta.mkey = item.mkey; rec.meta.fresh = true; rec.meta.source = "chess.com";
      if (item.url) rec.meta.link = item.url;
      const id = gameId(item.game);
      const prev = S.games.get(id); if (prev) { rec.meta.notes = prev.notes || {}; rec.meta.summary = prev.summary || ""; }
      if (item.ccAcc) rec.meta.ccAcc = item.ccAcc;
      await saveGame(id, rec);
      CC.recent = CC.recent.filter(x => x.url !== item.url);
      CC.done++;
    } catch (e) {
      if (e.message === "cancelled") break;
      if (CC.cfg) { CC.cfg.skip = [...(CC.cfg.skip || []), item.url].slice(-200); ccSave(); }
      CC.recent = CC.recent.filter(x => x.url !== item.url);
    }
    CC.running = null;
    renderLibrary(); renderCC();
  }
  const n = CC.done;
  CC.running = null; CC.queue = []; CC.total = 0; CC.done = 0; CC.cancel = null;
  if (!cancelTok) keepAwake(false);
  renderCC();
  if (n) toast(`${n} new game${n > 1 ? "s" : ""} analyzed`);
}


// ---------- chess.com: Games-tab strip + Settings section ----------
function ago(ts) {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now"; if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`; return `${Math.round(s / 86400)} d ago`;
}
const RES_TXT = { win: "W", loss: "L", draw: "D" };
function renderCC() { renderCCStrip(); renderCCSettings(); }
function renderCCStrip() {
  const el = $("#ccStrip"); if (!el) return;
  if (!CC.cfg) {
    el.innerHTML = S.games.size ? `<div class="card sync"><span class="dot" style="background:var(--faint)"></span><div class="t"><b>Load games automatically</b><span>Link your chess.com account</span></div><button class="btn sm soft" data-tabgo="Settings">Link</button></div>` : "";
    return;
  }
  const c = CC.cfg;
  const busy = CC.running || CC.queue.length;
  const err = !CC.syncing && CC.status;
  const queued = new Set(CC.queue.map(x => x.url));
  const pend = CC.recent.filter(x => !queued.has(x.url) && !(CC.running && CC.running.url === x.url));
  const shown = CC.showAll ? pend : pend.slice(0, 3);
  const row = x => `<div class="row">
     <span class="res ${x.outcome}">${RES_TXT[x.outcome] || "?"}</span>
     <span class="gt"><b>${esc(x.opp)}${x.oppElo ? ` <span class="elo">${esc(x.oppElo)}</span>` : ""}</b><span>${[x.tclass, shortDate(x.date)].filter(Boolean).map(esc).join(" · ")}</span></span>
     <button class="btn sm soft" data-cc-analyze="${esc(x.url)}">Analyze</button></div>`;
  el.innerHTML = `<div class="card sync"><span class="dot ${CC.syncing || busy ? "busy" : err ? "err" : ""}"></span>
     <div class="t"><b>chess.com · ${esc(c.user)}</b><span>${CC.syncing ? "Checking for new games…" : err ? esc(CC.status) : `Synced ${ago(c.lastSync)}`}</span></div>
     <button class="barbtn icon" style="color:var(--fg)" data-act="ccsync" aria-label="Sync now" ${CC.syncing ? "disabled" : ""}><svg class="i" viewBox="0 0 24 24"><path d="M20 12a8 8 0 0 1-14.3 4.9M4 12a8 8 0 0 1 14.3-4.9M18 3v4h-4M6 21v-4h4"/></svg></button></div>
   ${busy ? `<div class="card queue"><div class="top"><div><b>Analyzing ${CC.done + 1} of ${CC.total}${CC.running ? ` · vs ${esc(CC.running.opp)}` : ""}</b><span>Keep the app open. You can look around meanwhile.</span></div>
       <button class="btn sm ghost" data-act="ccstop">Stop</button></div><div class="prog"><i id="ccProg" style="width:${CC.pct || 0}%"></i></div></div>` : ""}
   ${pend.length ? `<div class="stack"><div class="sh">Not analyzed yet<span>${pend.length > 1 ? `<button class="btn sm ghost" style="min-height:28px;padding:0 6px;color:var(--accent)" data-act="ccall">Analyze all ${pend.length}</button>` : ""}</span></div>
       <div class="card list">${shown.map(row).join("")}${pend.length > 3 ? `<button class="row" style="min-height:44px;justify-content:center;display:flex;color:var(--accent);font-weight:600" data-act="ccmore">${CC.showAll ? "Show fewer" : `Show ${pend.length - 3} more`}</button>` : ""}</div></div>` : ""}`;
}
function renderCCSettings() {
  const el = $("#ccSettings"); if (!el) return;
  if (!CC.cfg) {
    el.innerHTML = `<div class="set"><p class="note">Link your account and your recent games load automatically. New ones get analyzed whenever you open the app.</p>
     <form id="ccForm" class="inrow"><input class="tx" id="ccUser" aria-label="chess.com username" placeholder="chess.com username" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(LS("crl-user") || "hckymstr19")}"><button id="ccLinkBtn" class="btn primary">Link account</button></form>
     <p id="ccErr" class="err" hidden></p></div>`;
    $("#ccForm").addEventListener("submit", e => { e.preventDefault(); ccLink($("#ccUser").value); });
    return;
  }
  const c = CC.cfg;
  el.innerHTML = `<div class="set"><div class="kv"><span>Linked account</span><b>${esc(c.user)}</b></div><div class="kv"><span>Last synced</span><span>${ago(c.lastSync)}</span></div>
     <button class="btn" data-act="ccsync" ${CC.syncing ? "disabled" : ""}>${CC.syncing ? "Syncing…" : "Sync now"}</button></div>
   <div class="set"><label class="toggle" for="ccAuto">Analyze new games automatically<input type="checkbox" id="ccAuto" ${c.auto ? "checked" : ""}></label>
     <label class="field" for="ccDepth">Depth for synced games<select class="tx" id="ccDepth" style="flex:none;max-width:260px"><option value="12">Quick (12)</option><option value="14">Standard (14)</option><option value="16">Thorough (16)</option></select></label></div>
   <div class="set"><button class="btn ghost danger" style="justify-self:start;padding-left:0" data-act="ccunlink">Unlink chess.com account</button></div>`;
  $("#ccDepth").value = String(c.depth || 14);
  $("#ccAuto").onchange = e => { c.auto = e.target.checked; ccSave(); if (c.auto) ccSync({ quiet: true }); };
  $("#ccDepth").onchange = e => { c.depth = +e.target.value; ccSave(); };
}
document.addEventListener("click", e => {
  const t = e.target.closest("button"); if (!t) return;
  if (t.dataset.ccAnalyze) { const x = CC.recent.find(r => r.url === t.dataset.ccAnalyze); if (x) ccEnqueue([x]); return; }
  const a = t.dataset.act;
  if (a === "ccsync") ccSync();
  if (a === "ccstop") { ccCancel(); renderCC(); toast("Stopped. Unanalyzed games stay in the list."); }
  if (a === "ccall") { const queued = new Set(CC.queue.map(x => x.url)); ccEnqueue(CC.recent.filter(x => !queued.has(x.url)).slice().reverse()); }
  if (a === "ccmore") { CC.showAll = !CC.showAll; renderCC(); }
  if (a === "ccunlink") ccUnlink();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && CC.cfg && !CC.syncing && Date.now() - (CC.cfg.lastSync || 0) > 120000) ccSync({ quiet: true });
});
function ccInit() {
  CC.cfg = ccLoad();
  renderCC();
  if (CC.cfg) ccSync({ quiet: true });
}

// ---------- events ----------
document.addEventListener("click", e => {
  const t = e.target.closest("button"); if (!t) return;
  if (t.dataset.tab) return setTab(t.dataset.tab);
  if (t.dataset.tabgo) { if (!$("#gameView").hidden) goHome(); return setTab(t.dataset.tabgo); }
  if (t.dataset.open) return openGame(t.dataset.open);
  if (t.dataset.ply) return setP(+t.dataset.ply);
  if (t.dataset.plyJump) { setP(+t.dataset.plyJump); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
  if (t.dataset.lk && S.line) return lineStep(+t.dataset.lk);
  const a = t.dataset.act; const m = S.cur && curMove();
  if (a === "new") return openSheet();
  if (a === "better" && m) { S.better = !S.better; S.line = null; renderBoard(); renderPanel(); renderLineBar(); return; }
  if (a === "playbest" && m) { S.better = false; startLine(m.fen, m.lineUci || [], `Best line instead of ${m.san}`, m.color === "w" ? m.wb : 100 - m.wb); renderPanel(); return; }
  if (a === "playrefut" && m) { S.better = false; startLine(S.cur.fens[S.p], m.refutUci || [], `How ${m.san} gets punished`, m.wW); renderPanel(); return; }
  if (a === "lprev" && S.line) return lineStep(S.line.k - 1);
  if (a === "lnext" && S.line) return lineStep(S.line.k + 1);
  if (a === "lplay" && S.line) { if (lineTimer) { stopLine(); renderLineBar(); } else playLine(); return; }
  if (a === "lexit") { S.line = null; renderBoard(); renderLineBar(); renderPanel(); return; }
  if (a === "ask" && S.cur) { return m ? askClaude(coachMovePrompt(S.cur, m)) : askClaude(coachSummaryPrompt(S.cur, false), coachSummaryPrompt(S.cur, true)); }
  if (a === "editnote") { S.editing = m ? String(m.ply) : "summary"; renderCoach(); return; }
  if (a === "cancelnote") { S.editing = null; renderCoach(); return; }
  if (a === "savenote") return saveNote();
  if (a === "startreview") return jumpErr(1);
});
function goHome() {
  stopLine();
  if (history.state && history.state.g) history.back();
  else { S.cur = null; showView("lib"); renderLibrary(); renderCC(); }
}
$("#newBtn").onclick = () => openSheet();
$("#backBtn").onclick = goHome;
$("#cancelBtn").onclick = closeSheet;
$("#goBtn").onclick = runAnalysis;
$("#pasteBtn").onclick = pasteClipboard;
$("#sheet").addEventListener("click", e => { if (e.target.id === "sheet" && !cancelTok) closeSheet(); });
$("#firstBtn").onclick = () => S.line ? lineStep(0) : setP(0);
$("#prevBtn").onclick = () => S.line ? lineStep(S.line.k - 1) : setP(S.p - 1);
$("#nextBtn").onclick = () => S.line ? lineStep(S.line.k + 1) : setP(S.p + 1);
$("#lastBtn").onclick = () => S.line ? lineStep(1e9) : setP(1e9);
function jumpErr(dir) {
  const g = S.cur; if (!g) return;
  const me = g.meta.side;
  const plies = g.data.moves.filter(m => m.cls && m.cls !== "inaccuracy" && (!me || m.color === me)).map(m => m.ply);
  let t = dir > 0 ? plies.find(p => p > S.p) : plies.reverse().find(p => p < S.p);
  if (t == null && dir > 0 && plies.length) { t = plies[0]; toast("Back to your first mistake", 1600); }
  if (t != null) { setP(t); window.scrollTo({ top: 0, behavior: "smooth" }); } else toast("No mistakes in this game.", 1800);
}
$("#nextErrBtn").onclick = () => jumpErr(1);
$("#flipBtn").onclick = () => { S.flip = !S.flip; renderBoard(); renderPlayers(); };
$("#hintBtn").onclick = () => { S.hint = !S.hint; renderPosition(); toast(S.hint ? "Green arrow: the engine's best move here" : "Engine hint off", 1600); };
$("#exportBtn").onclick = exportGames;
$("#importIn").onchange = e => { const f = e.target.files && e.target.files[0]; if (f) importFile(f); e.target.value = ""; };
document.addEventListener("keydown", e => {
  if (!$("#sheet").hidden) { if (e.key === "Escape" && !cancelTok) closeSheet(); return; }
  if ($("#gameView").hidden || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  if (S.line && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { lineStep(S.line.k + (e.key === "ArrowRight" ? 1 : -1)); e.preventDefault(); return; }
  if (e.key === "ArrowLeft") { setP(S.p - 1); e.preventDefault(); }
  if (e.key === "ArrowRight") { setP(S.p + 1); e.preventDefault(); }
  if (e.key === "Home") setP(0);
  if (e.key === "End") setP(1e9);
});
(() => { // swipe on the board
  let x0 = null, y0 = null;
  const b = $("#board");
  b.addEventListener("touchstart", e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  b.addEventListener("touchend", e => {
    if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
    const step = dx < 0 ? 1 : -1;
    if (S.line) lineStep(S.line.k + step); else setP(S.p + step);
  });
})();
window.addEventListener("popstate", ev => {
  if (!$("#sheet").hidden && !cancelTok) closeSheet();
  const st = ev.state;
  if (st && st.g && S.games.has(st.g)) openGame(st.g, false);
  else { S.cur = null; stopLine(); showView("lib"); renderLibrary(); renderCC(); }
});


// ---------- install + updates ----------
const APP_VERSION = 12;
let swReg = null;
async function checkForUpdate(manual) {
  try {
    const r = await fetch("version.json?t=" + Date.now(), { cache: "no-store" });
    const v = r.ok ? (await r.json()).version : null;
    if (swReg) await swReg.update().catch(() => {});
    if (v && v > APP_VERSION) {
      if (swReg && (swReg.waiting || swReg.installing)) { if (manual) toast("Downloading the update…"); }
      else if (manual) toast("Update found. It will be ready in a few seconds.");
    } else if (manual) toast("You have the latest version.");
  } catch (e) { if (manual) toast("Couldn't check for updates. Are you online?"); }
}
let deferredInstall = null;
const standalone = () => (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); deferredInstall = e; $("#installBtn").hidden = false; });
window.addEventListener("appinstalled", () => { $("#installBtn").hidden = true; deferredInstall = null; toast("Installed. Open Chess Lab from your home screen."); });
$("#installBtn").onclick = async () => { if (!deferredInstall) return; deferredInstall.prompt(); try { await deferredInstall.userChoice; } catch (e) {} deferredInstall = null; $("#installBtn").hidden = true; };
if (!standalone() && /iPhone|iPad|iPod/.test(navigator.userAgent) && !LS("crl-ios-ok")) $("#iosNote").hidden = false;
$("#iosClose").onclick = () => { LS("crl-ios-ok", "1"); $("#iosNote").hidden = true; };
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  let reloading = false, wantUpdate = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (!wantUpdate || reloading) return; reloading = true; location.reload(); });
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
    swReg = reg;
    reg.update().catch(() => {});
    const offer = w => {
      if (!w || !navigator.serviceWorker.controller) return;
      $("#updateNote").hidden = false;
      $("#updateBtn").onclick = () => { if (cancelTok) { toast("Finish the current analysis first."); return; } wantUpdate = true; w.postMessage("skipWaiting"); };
    };
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener("updatefound", () => { const w = reg.installing; if (w) w.addEventListener("statechange", () => { if (w.state === "installed") offer(w); }); });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
  }).catch(() => {});
}



// ---------- puzzles from your own games, with spaced review ----------
// Every mistake or blunder you made becomes a "find the best move" puzzle ("punish the mistake" when your opponent had just
// slipped). Every blunder of yours with a forcing reply (a capture or check) also becomes a "spot the danger" puzzle, where you
// play your opponent's punishing move. A second engine re-checks each position with MultiPV 2 and keeps it only when one move is
// clearly best: at least PZ_GAP win-percentage points ahead of the next best, so there's exactly one right answer.
const PZ_V = 2, PZ_DEPTH = 14, PZ_GAP = 10, PZ_NEW_PER_DAY = 10, DAY = 86400000;
const PZ_INT = [0, 3, 7, 16, 35]; // days to the next review after a first-try solve, by box; solving at box 4 = mastered
const pzEngine = new BrowserEngine();
BrowserEngine.prototype.multi = function (fen, depth, n) {
  const run = async () => {
    await this.start();
    return new Promise(res => {
      const lines = [];
      const f = l => {
        if (l.startsWith("info ") && l.includes(" pv ") && / multipv \d+/.test(l) && !/ (lower|upper)bound/.test(l)) {
          const k = +l.match(/ multipv (\d+)/)[1] - 1, m = l.match(/score (cp|mate) (-?\d+)/), pv = l.split(" pv ")[1].trim().split(/\s+/);
          if (m) lines[k] = m[1] === "cp" ? { cp: +m[2], mate: null, pv } : { cp: null, mate: +m[2], pv };
        } else if (l.startsWith("bestmove")) { this.off(f); this.send("setoption name MultiPV value 1"); res(lines.filter(Boolean)); }
      };
      this.ls.push(f); this.send("setoption name MultiPV value " + n); this.send("position fen " + fen); this.send("go depth " + depth);
    });
  };
  const p = this.q.then(run, run); this.q = p.catch(() => {}); return p;
};
S.pz = { idx: null, prog: null, busy: false, again: false, left: 0, run: null };
const pzSleep = ms => new Promise(r => setTimeout(r, ms));
const dayStart = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const localDay = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
async function pzLoad() {
  if (S.pz.idx) return;
  let idx = null, prog = null;
  try { [idx, prog] = await Promise.all([store.get("kv", "pzIndex"), store.get("kv", "pzProgress")]); } catch (e) {}
  if (S.pz.idx) return;
  S.pz.idx = idx && idx.v === PZ_V ? idx : { v: PZ_V, games: {} };
  S.pz.prog = prog && prog.items ? prog : { items: {}, newDay: "", newCount: 0 };
}
const pzSaveIdx = () => store.put("kv", "pzIndex", S.pz.idx).catch(() => {});
const pzSaveProg = () => store.put("kv", "pzProgress", S.pz.prog).catch(() => {});
function fenAfterUci(fen, uci) { const ch = new Chess(fen); return uciMove(ch, uci) ? ch.fen() : null; }
function pzCandidates(gid, meta, data) {
  const side = meta.side, ms = data.moves, out = [];
  if (!side) return out;
  ms.forEach((m, i) => {
    if (m.color !== side || !m.cls || m.cls === "inaccuracy" || !m.bestUci || m.isBest) return;
    const prev = ms[i - 1];
    const punish = !!(prev && prev.color !== side && prev.cls && prev.cls !== "inaccuracy");
    out.push({ id: `${gid}:${m.ply}:find`, gid, ply: m.ply, kind: punish ? "punish" : "find", fen: m.fen, ans: m.bestUci });
    if (m.cls === "blunder" && m.refutUci && m.refutUci[0]) {
      const fen = ms[i + 1] ? ms[i + 1].fen : fenAfterUci(m.fen, m.uci);
      if (fen) out.push({ id: `${gid}:${m.ply}:danger`, gid, ply: m.ply, kind: "danger", fen, ans: m.refutUci[0] });
    }
  });
  return out;
}
// Keep a position only when there's a clear answer: the engine's top one or two moves (within PZ_SAME points of each other)
// must be at least PZ_GAP win-percentage points better than everything else, and the stored best move must be one of them.
const PZ_SAME = 3;
async function pzVet(c) {
  const ch = new Chess(c.fen);
  if (ch.game_over() || ch.moves().length < 3) return null;
  const lines = (await pzEngine.multi(c.fen, PZ_DEPTH, 3)).filter(l => l.pv && l.pv[0]);
  if (lines.length < 2) return null;
  const w = lines.map(l => winPct(scoreCp(l))), top = w[0];
  const good = lines.filter((l, i) => w[i] >= top - PZ_SAME);
  if (good.length > 2) return null; // three or more moves are about equally good: no single answer
  const rest = w.slice(good.length);
  if (!rest.length || top - rest[0] < PZ_GAP) return null;
  if (top < (c.kind === "find" ? 40 : 65)) return null;
  const mine = good.find(l => l.pv[0] === c.ans); if (!mine) return null; // engine disagrees with the stored best move
  if (c.kind === "danger") {
    const mv = new Chess(c.fen).move({ from: c.ans.slice(0, 2), to: c.ans.slice(2, 4), promotion: c.ans[4] || "q" });
    if (!mv || !(mv.captured || /[+#]/.test(mv.san))) return null;
  }
  const alts = good.filter(l => l !== mine).map(l => ({ u: l.pv[0], line: l.pv.slice(0, 6) }));
  return { ...c, line: mine.pv.slice(0, 6), alts, win: Math.round(top), gap: Math.round(top - rest[0]) };
}
let pzT = null;
function pzSoon() { clearTimeout(pzT); pzT = setTimeout(() => pzRefresh(), 1500); }
async function pzRefresh() {
  if (S.pz.busy) { S.pz.again = true; return; }
  S.pz.busy = true;
  try {
    await pzLoad();
    try { await pzEngine.start(); } catch (e) { return; } // no engine (yet): try again next time, don't mark games as done
    do {
      S.pz.again = false;
      const todo = [...S.games.entries()].filter(([id, m]) => m.side && !S.pz.idx.games[id])
        .sort((a, b) => String(b[1].date || "").localeCompare(String(a[1].date || "")));
      S.pz.left = todo.length; pzUpdateBadges();
      for (const [id, meta] of todo) {
        let data; try { data = await loadData(id); } catch (e) { S.pz.idx.games[id] = []; S.pz.left--; continue; }
        const out = [];
        for (const c of pzCandidates(id, meta, data)) { const v = await pzVet(c); if (v) out.push(v); }
        S.pz.idx.games[id] = out; S.pz.left--; await pzSaveIdx(); pzUpdateBadges();
      }
    } while (S.pz.again);
  } catch (e) { /* engine trouble: unfinished games are retried on the next refresh */ }
  finally { S.pz.busy = false; S.pz.left = 0; pzUpdateBadges(); }
}
function pzAll() {
  const out = [];
  Object.entries(S.pz.idx ? S.pz.idx.games : {}).forEach(([gid, list]) => { if (S.games.has(gid)) list.forEach(p => out.push(p)); });
  return out;
}
const pzByNewest = (a, b) => { const ga = S.games.get(a.gid), gb = S.games.get(b.gid);
  return String(gb.date || "").localeCompare(String(ga.date || "")) || String(gb.createdAt || "").localeCompare(String(ga.createdAt || "")) || a.ply - b.ply; };
function pzReady() {
  if (!S.pz.idx) return [];
  const P = S.pz.prog, now = Date.now(), all = pzAll();
  const reviews = all.filter(p => { const s = P.items[p.id]; return s && !s.mastered && s.due <= now; }).sort((a, b) => P.items[a.id].due - P.items[b.id].due);
  const usedNew = P.newDay === localDay() ? P.newCount : 0;
  const fresh = all.filter(p => !P.items[p.id]).sort(pzByNewest).slice(0, Math.max(0, PZ_NEW_PER_DAY - usedNew));
  return [...reviews, ...fresh];
}
function pzStats() {
  const P = S.pz.prog, all = pzAll();
  let learning = 0, mastered = 0, seen = 0, right = 0, unseen = 0, nextDue = null;
  all.forEach(p => { const s = P.items[p.id];
    if (!s) { unseen++; return; }
    seen += s.seen; right += s.right;
    if (s.mastered) mastered++; else { learning++; if (nextDue == null || s.due < nextDue) nextDue = s.due; } });
  return { total: all.length, learning, mastered, unseen, seen, right, nextDue };
}
function pzRecord(p, result) { // "right" (first try, no help), "hint" (solved after a hint) or "wrong"
  const P = S.pz.prog; let s = P.items[p.id];
  if (!s) { s = P.items[p.id] = { box: 0, seen: 0, right: 0 }; const t = localDay(); if (P.newDay !== t) { P.newDay = t; P.newCount = 0; } P.newCount++; }
  s.seen++; s.last = Date.now(); s.lastResult = result;
  if (result === "right") {
    s.right++; s.box++;
    if (s.box >= PZ_INT.length) { s.mastered = true; s.due = null; } else s.due = dayStart() + PZ_INT[s.box] * DAY;
  } else { if (result === "wrong") s.box = 0; s.due = dayStart() + DAY; }
  pzSaveProg();
  return s;
}
function whenTxt(t) {
  const d = Math.round((dayStart(t) - dayStart()) / DAY);
  return d <= 0 ? "later today" : d === 1 ? "tomorrow" : d < 7 ? `in ${d} days` : `on ${shortDate(new Date(t).toISOString().slice(0, 10))}`;
}
function pzUpdateBadges() {
  const n = S.pz.idx ? pzReady().length : 0;
  const b = $("#pzBadge"); if (b) { b.textContent = n > 99 ? "99+" : String(n); b.hidden = !n; }
  const st = $("#pzStrip");
  if (st) st.innerHTML = n ? `<div class="card sync"><span class="dot" style="background:var(--accent)"></span><div class="t"><b>${n} puzzle${n > 1 ? "s" : ""} ready</b><span>From mistakes in your own games</span></div><button class="btn sm primary" data-pz="go">Solve</button></div>` : "";
  if (S.tab === "Puzzles" && !S.pz.run && $("#tabPuzzles") && !$("#tabPuzzles").hidden) renderPuzzles();
}

// ----- Puzzles tab: home -----
function renderPuzzles() {
  const el = $("#tabPuzzles"); if (!el) return;
  if (S.pz.run) return renderPzRun();
  if (!S.pz.idx) { el.innerHTML = `<h1>Puzzles</h1><p class="note">Loading…</p>`; pzLoad().then(() => { renderPuzzles(); pzRefresh(); }); return; }
  const ready = pzReady(), st = pzStats();
  const rate = st.seen ? Math.round(st.right / st.seen * 100) + "%" : "–";
  const nextNew = st.unseen > 0 ? dayStart() + DAY : null;
  const next = [st.nextDue, nextNew].filter(x => x != null).sort((a, b) => a - b)[0];
  let hero;
  if (ready.length) hero = `<div class="pzbig"><b>${ready.length}</b><span>puzzle${ready.length > 1 ? "s" : ""} ready</span></div>
     <button class="btn primary" data-pz="start">Start</button>`;
  else if (st.total) hero = `<div class="pzbig"><b class="sm">All caught up</b></div><p class="note">${next ? `More puzzles ${whenTxt(next)}.` : "You've mastered every puzzle so far. New games add more."}</p>
     ${st.learning ? `<button class="btn" data-pz="extra">Extra practice</button>` : ""}`;
  else hero = `<div class="pzbig"><b class="sm">${S.pz.busy ? "Finding puzzles…" : "No puzzles yet"}</b></div>
     <p class="note">${S.pz.busy ? "Checking your games with the engine. This takes a few seconds per game." : "Puzzles come from mistakes and blunders in your analyzed games. Each new game you play adds more."}</p>`;
  el.innerHTML = `<h1>Puzzles</h1>
   <div class="card pzhero">${hero}
    <p class="note">Every puzzle is a position from one of your games. Miss one and it comes back tomorrow; solve it and it comes back after 3, 7, 16 and 35 days. Solve it each time and it's mastered.</p>
   </div>
   ${st.total ? `<div class="card tiles">
    <div class="tile"><b>${ready.length}</b><span>Ready now</span></div>
    <div class="tile"><b>${st.learning}</b><span>Learning</span></div>
    <div class="tile"><b>${st.mastered}</b><span>Mastered</span></div>
    <div class="tile"><b>${rate}</b><span>Solved first try</span></div>
   </div>` : ""}
   ${S.pz.left ? `<p class="note" style="padding:0 4px">Finding puzzles in ${S.pz.left} more game${S.pz.left > 1 ? "s" : ""}…</p>` : ""}
   <div class="stack"><div class="sh">Three kinds of puzzle</div><div class="card pzkinds">
    <div><b>Find the best move</b><span>A position where you went wrong. Find what you should have played.</span></div>
    <div><b>Punish the mistake</b><span>Your opponent just slipped and you didn't take advantage. Find the move that does.</span></div>
    <div><b>Spot the danger</b><span>You just blundered. Play your opponent's strongest reply, so you learn to see it coming.</span></div>
   </div></div>
   <p class="note" style="padding:0 4px">Only positions with a clear answer become puzzles: one best move (occasionally two equally good ones), with every other move clearly worse. Up to ${PZ_NEW_PER_DAY} new puzzles a day, plus any reviews that are due.</p>`;
}

// ----- solving -----
function pzStart(extra) {
  let q;
  if (extra) {
    const P = S.pz.prog;
    q = pzAll().filter(p => { const s = P.items[p.id]; return s && !s.mastered; }).sort(() => Math.random() - 0.5).slice(0, 5);
  } else q = pzReady();
  if (!q.length) { renderPuzzles(); return; }
  S.pz.run = { q, i: 0, extra: !!extra, done: [] };
  pzOpen();
}
async function pzOpen() {
  const R = S.pz.run, p = R.q[R.i];
  const meta = S.games.get(p.gid);
  let data = null; try { data = await loadData(p.gid); } catch (e) {}
  Object.assign(R, { p, meta, data, alt: null, fen: p.fen, shown: p.fen, last: null, sel: null, hinted: false, result: null, state: "solve", tries: 0, fb: "", lock: false, mark: null, tok: {} });
  // in "find"/"punish" the previous move was your opponent's; in "danger" it was your blunder
  const m = data && data.moves[p.ply - 1];
  R.last = R.prevLast = p.kind === "danger" ? (m && m.uci) : (data && data.moves[p.ply - 2] ? data.moves[p.ply - 2].uci : null);
  renderPzRun(); window.scrollTo(0, 0);
}
function pzPrompt(R) {
  const p = R.p, meta = R.meta, data = R.data;
  const turn = new Chess(p.fen).turn() === "w" ? "White" : "Black";
  const m = data && data.moves[p.ply - 1], prev = data && data.moves[p.ply - 2];
  const from = `${meta.outcome ? cap(meta.outcome) : "Game"} vs ${esc(oppName(meta))} · ${esc(shortDate(meta.date))} · move ${m ? m.no : "?"}`;
  if (p.kind === "danger") return { t: "Spot the danger", s: `You just played ${esc(m ? m.san : "")}. Play your opponent's strongest reply (${turn} to move).`, from };
  if (p.kind === "punish") return { t: "Punish the mistake", s: `Your opponent just played ${esc(prev ? prev.san : "")}, a mistake. Find the move that takes advantage (${turn} to move).`, from };
  return { t: "Find the best move", s: `${turn} to move. You went wrong in this position in your game.`, from };
}
function pzBoardHtml(R) {
  const flip = R.meta.side === "b";
  const ch = new Chess(R.shown), bd = ch.board();
  let targets = [];
  if (R.sel) targets = new Chess(R.fen).moves({ square: R.sel, verbose: true }).map(m => [m.to, !!m.captured]);
  const lastSq = R.last ? [R.last.slice(0, 2), R.last.slice(2, 4)] : [];
  let h = '<div class="sqs">';
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const f = flip ? 7 - col : col, r = flip ? row : 7 - row;
    const name = "abcdefgh"[f] + (r + 1), pc = bd[7 - r][f];
    const cls = [(f + r) % 2 === 1 ? "l" : "d"];
    if (lastSq.includes(name)) cls.push(R.mark || "hl");
    if (R.sel === name) cls.push("sel");
    if (R.hinted && R.state === "solve" && name === R.p.ans.slice(0, 2)) cls.push("hintsq");
    h += `<div class="sq ${cls.join(" ")}" data-sq="${name}">`;
    if (col === 0) h += `<span class="co r">${r + 1}</span>`;
    if (row === 7) h += `<span class="co f">${"abcdefgh"[f]}</span>`;
    if (pc) h += `<span class="pc ${pc.color}${pc.type}"></span>`;
    const t = targets.find(x => x[0] === name); if (t) h += `<span class="dot${t[1] ? " cap" : ""}"></span>`;
    h += "</div>";
  }
  return h + "</div>";
}
function pzDraw() { const b = $("#pzBoard"); if (b && S.pz.run) { b.innerHTML = pzBoardHtml(S.pz.run); b.setAttribute("aria-label", "Puzzle position: " + S.pz.run.shown); } }
function renderPzRun() {
  const el = $("#tabPuzzles"), R = S.pz.run; if (!el || !R) return;
  if (R.i >= R.q.length) return renderPzDone();
  const pr = pzPrompt(R);
  el.innerHTML = `<div class="pzwrap">
    <div class="pzbar"><span class="note">${R.extra ? "Extra practice · " : ""}Puzzle ${R.i + 1} of ${R.q.length}</span><button class="btn sm ghost" data-pz="quit">Stop</button></div>
    <div id="pzTop" class="card pzprompt" aria-live="polite"></div>
    <div id="pzBoard" class="board pzboard" role="grid" aria-label="Puzzle board"></div>
    <div id="pzFb" class="card pzfb" aria-live="polite"></div>
   </div>`;
  pzDraw(); pzRenderFb();
}
function pzTap(sq) {
  const R = S.pz.run; if (!R || R.lock || R.state === "solved" || R.state === "shown") return;
  if (R.state === "wrong") { R.state = "solve"; R.shown = R.fen; R.mark = null; R.last = R.prevLast; pzRenderFb(); }
  const ch = new Chess(R.fen), pc = ch.get(sq);
  if (R.sel) {
    const mv = ch.moves({ square: R.sel, verbose: true }).find(m => m.to === sq);
    if (mv) { pzTry(R.sel + sq + (mv.promotion ? "q" : "")); return; }
  }
  R.sel = pc && pc.color === ch.turn() && R.sel !== sq ? sq : null;
  pzDraw();
}
async function pzTry(uci) {
  const R = S.pz.run, p = R.p; R.sel = null;
  const ch = new Chess(R.fen), mv = uciMove(ch, uci); if (!mv) return;
  const alt = (p.alts || []).find(a => a.u.slice(0, 4) === uci.slice(0, 4));
  if (uci.slice(0, 4) === p.ans.slice(0, 4) || alt) {
    if (!R.result) { R.result = R.hinted ? "hint" : "right"; if (!R.extra) R.sched = pzRecord(p, R.result); }
    R.state = "solved"; R.alt = alt || null; await pzPlayLine(R, "goodhl", alt ? alt.line : null);
    return;
  }
  R.tries++;
  if (!R.result) { R.result = "wrong"; if (!R.extra) R.sched = pzRecord(p, "wrong"); }
  R.state = "wrong"; R.shown = ch.fen(); R.last = uci; R.mark = "badhl"; R.fb = ""; R.wrongSan = mv.san;
  pzDraw(); pzRenderFb();
  if (p.kind !== "danger") {
    const tok = R.tok = {};
    try {
      const res = await pzEngine.analyse(ch.fen(), 11);
      if (R.tok !== tok || S.pz.run !== R || !res.pv[0]) return;
      const reply = ucisToSans(ch.fen(), [res.pv[0]], 1)[0];
      if (reply) { R.fb = `After ${esc(mv.san)}, your opponent has ${esc(reply)}.`; pzRenderFb(); }
    } catch (e) {}
  }
}
// play the answer and the next few moves of the engine's line
async function pzPlayLine(R, mark, useLine) {
  R.lock = true; R.tok = {};
  const tok = R.tok;
  let fen = R.fen; const line = useLine || (R.p.line && R.p.line.length ? R.p.line : [R.p.ans]);
  for (let k = 0; k < Math.min(line.length, 3); k++) {
    if (k) { await pzSleep(700); if (S.pz.run !== R || R.tok !== tok) return; }
    const nf = fenAfterUci(fen, line[k]); if (!nf) break;
    fen = nf; R.shown = fen; R.last = line[k]; R.mark = k === 0 ? mark : null;
    pzDraw(); if (k === 0) pzRenderFb();
  }
  R.lock = false; pzRenderFb();
}
function pzWhy(R) {
  const p = R.p, data = R.data, meta = R.meta; if (!data) return "";
  const m = data.moves[p.ply - 1]; if (!m) return "";
  let x = { good: [], bad: [] }; try { x = explainMove(m, meta, data.moves[p.ply - 2]); } catch (e) {}
  const glyph = m.cls === "blunder" ? "??" : m.cls === "mistake" ? "?" : "";
  const bad = x.bad.filter(t => !t.startsWith("It misses")).slice(0, 1).map(t => esc(sanStart(t, m.san)));
  const line = ((R.alt && R.alt.line) || R.p.line || []).slice(0, 3);
  const lineTxt = line.length > 1 ? `<p class="pzline">${esc(ucisToSans(p.fen, line, 3).join(" "))}</p>` : "";
  const altTxt = R.alt ? `<p>${esc(ucisToSans(p.fen, [R.alt.u], 1)[0])} works just as well. The engine's top choice was ${esc(ucisToSans(p.fen, [p.ans], 1)[0])}${p.kind === "danger" ? "" : ", explained below"}.</p>` : "";
  if (p.kind === "danger") {
    return `${lineTxt}${altTxt}<p>Your ${esc(m.san)}${glyph} allowed this.${bad.length ? " " + bad[0] : ""}${m.best ? ` Better was ${esc(m.best)}.` : ""}</p>`;
  }
  let good = x.good.filter(r => r.k !== "eval").slice(0, 2).map(r => esc(sanStart(r.t, m.best)));
  if (!good.length && m.best) good = [`There's no quick tactic: ${esc(m.best)} is simply the move that ${p.win >= 55 ? "keeps your advantage" : "holds the position together"}. With it your winning chances are about ${p.win}%; every other move does clearly worse.`];
  return `${lineTxt}${altTxt}${good.length ? `<p>${good.join(" ")}</p>` : ""}<p class="note">In the game you played ${esc(m.san)}${glyph}.${bad.length ? " " + bad[0] : ""}</p>`;
}
function pzSchedTxt(R) {
  if (R.extra) return "Extra practice doesn't change your schedule.";
  const s = R.sched; if (!s) return "";
  if (s.mastered) return "Mastered. You've solved this one on every review.";
  return `This one comes back ${whenTxt(s.due)}.`;
}
function pzRenderFb() {
  const top = $("#pzTop"), el = $("#pzFb"), R = S.pz.run; if (!el || !top || !R) return;
  const last = R.i === R.q.length - 1;
  const nextBtn = `<button class="btn primary" data-pz="next">${last ? "Finish" : "Next puzzle"}</button>`;
  const openBtn = `<button class="btn" data-pz="open">See it in the game</button>`;
  const was = top.dataset.state; top.dataset.state = R.state;
  if (R.state === "solve") {
    const pr = pzPrompt(R);
    top.innerHTML = `<b>${pr.t}</b><span>${pr.s}</span><span class="from">${pr.from}</span>`;
    el.innerHTML = `<p class="note">Tap a piece, then tap where it should go.${R.p.kind === "danger" ? " You're moving your opponent's pieces here." : ""}</p>
      <div class="inrow">${R.hinted ? "" : `<button class="btn" data-pz="hint">Hint</button>`}<button class="btn ghost" data-pz="show">Show answer</button></div>`;
  } else if (R.state === "wrong") {
    top.innerHTML = `<div class="pzres"><span class="glyph blunder lg">✗</span><b>Not quite</b></div>
      <span>${R.fb || (R.p.kind === "danger" ? "That's not the strongest reply. Look at captures and checks first." : `${esc(R.wrongSan)} isn't it. Checking why…`)}</span>
      <div class="inrow"><button class="btn primary" data-pz="retry">Try again</button><button class="btn ghost" data-pz="show">Show answer</button></div>`;
    el.innerHTML = `<p class="note">The red squares show your move. Try again, or show the answer.</p>`;
  } else {
    const solved = R.state === "solved";
    const head = solved ? (R.result === "right" ? "Solved" : R.result === "hint" ? "Solved with a hint" : "Solved on a later try") : "Here's the answer";
    top.innerHTML = `<div class="pzres"><span class="glyph ${solved ? "best" : "mistake"} lg">${solved ? "✓" : "!"}</span><b>${head}</b></div>
      ${R.lock ? `<span class="note">Playing the line…</span>` : `<span class="note">${pzSchedTxt(R)} Why it works is below the board.</span><div class="inrow">${nextBtn}</div>`}`;
    el.innerHTML = R.lock ? "" : `<div class="whyh">Why</div>${pzWhy(R)}<div class="inrow">${nextBtn}${openBtn}</div>`;
  }
  if (was && was !== R.state && R.state !== "solve") { try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (e) { window.scrollTo(0, 0); } }
}
function pzNext() {
  const R = S.pz.run; if (!R) return;
  R.done.push({ id: R.p.id, result: R.result });
  R.i++;
  if (R.i >= R.q.length) { renderPzDone(); pzUpdateBadges(); return; }
  pzOpen();
}
function renderPzDone() {
  const el = $("#tabPuzzles"), R = S.pz.run; if (!el || !R) return;
  const n = R.done.length, right = R.done.filter(d => d.result === "right").length;
  el.innerHTML = `<div class="pzwrap"><div class="card pzhero">
    <div class="pzbig"><b class="sm">${R.extra ? "Practice done" : "Done for now"}</b></div>
    <p>${n} puzzle${n === 1 ? "" : "s"}, ${right} solved on the first try.</p>
    <p class="note">${R.extra ? "Extra practice doesn't change when puzzles come back." : "The ones you missed come back tomorrow."}</p>
    <button class="btn primary" data-pz="home">Back to puzzles</button></div></div>`;
  window.scrollTo(0, 0);
}
document.addEventListener("click", e => {
  const sqEl = e.target.closest("#pzBoard [data-sq]");
  if (sqEl) { pzTap(sqEl.dataset.sq); return; }
  const b = e.target.closest("[data-pz]"); if (!b) return;
  const a = b.dataset.pz, R = S.pz.run;
  if (a === "go") { setTab("Puzzles"); if (pzReady().length) pzStart(false); return; }
  if (a === "start") return pzStart(false);
  if (a === "extra") return pzStart(true);
  if (a === "quit" || a === "home") { S.pz.run = null; renderPuzzles(); pzUpdateBadges(); window.scrollTo(0, 0); return; }
  if (!R) return;
  if (a === "hint") { R.hinted = true; pzDraw(); pzRenderFb(); return; }
  if (a === "retry") { R.state = "solve"; R.shown = R.fen; R.mark = null; R.last = R.prevLast; R.tok = {}; pzDraw(); pzRenderFb(); return; }
  if (a === "show") {
    if (!R.result) { R.result = "wrong"; if (!R.extra) R.sched = pzRecord(R.p, "wrong"); }
    R.state = "shown"; R.shown = R.fen; R.mark = null; R.last = R.prevLast; pzPlayLine(R, "goodhl"); return;
  }
  if (a === "next") return pzNext();
  if (a === "open") { const p = R.p; openGame(p.gid).then(() => { if (S.cur && S.cur.id === p.gid) setP(p.kind === "danger" ? p.ply : p.ply - 1); }); return; }
});


// ---------- boot ----------
(async () => {
  setTab("Games");
  try {
    const [metas, seeded] = await Promise.all([store.all("games"), store.get("kv", "seeded")]);
    S.games = metas;
    if (!seeded) {
      try {
        const r = await fetch("starter-games.json", { cache: "no-cache" });
        if (r.ok) await importBundle(await r.json(), { overwrite: false });
      } catch (e) {}
      await store.put("kv", "seeded", true);
    }
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
  } catch (e) {
    $("#storeNote").hidden = false;
  }
  $("#checkUpd").onclick = () => checkForUpdate(true);
  checkForUpdate(false);
  dbReady = true;
  renderLibrary();
  pzLoad().then(() => { pzUpdateBadges(); pzRefresh(); }).catch(() => {});
  upgradeAllAccuracy().then(n => { if (n) { renderLibrary(); if (S.cur) { renderSummary(); renderPanel(); } } }).catch(() => {});
  ccInit();
  // shared from another app (Android share sheet)
  const qs = new URLSearchParams(location.search);
  const shared = [qs.get("text"), qs.get("title"), qs.get("url")].filter(Boolean).join("\n").trim();
  if (shared) { history.replaceState(null, "", location.pathname); openSheet(shared); return; }
  const h = decodeURIComponent(location.hash.slice(1));
  if (h && S.games.has(h)) { history.replaceState(null, "", location.pathname); openGame(h); }
})();
