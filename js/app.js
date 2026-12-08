// ============================================================
//  PEICK PULLS – APP
//  All the logic lives here. Each section has its own
//  render function further down (search for "VIEW:").
// ============================================================
(function () {
  "use strict";

  const CFG = window.PACK_PULSE_CONFIG || {};
  // accept a Supabase URL with extra bits pasted on (e.g. ".../rest/v1/") – only the base address is needed
  if (CFG.supabaseUrl) { try { CFG.supabaseUrl = new URL(CFG.supabaseUrl.trim()).origin; } catch (e) {} }
  const SHOPS = window.PACK_PULSE_SHOPS || [];
  const API = "https://api.tcgdex.net/v2";
  const STORE_KEY = "pp_state_v1";
  const CACHE_PREFIX = "pp_cache_";
  const $view = document.getElementById("view");

  // ---------------- helpers ----------------
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const kr = (n) => (n == null || isNaN(n) ? "–" : Math.round(n).toLocaleString("da-DK") + " kr");
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const langName = (code) => (CFG.languages.find((l) => l.code === code) || { name: code }).name;
  const cardImg = (img, q) => (img ? img + "/" + (q || "low") + ".webp" : "");
  const keyOf = (lang, id) => lang + "|" + id;
  const setIdFromCardId = (id) => String(id).replace(/-[^-]+$/, "");

  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add("hidden"), 1800);
  }

  // ---------------- state (saved locally + synced) ----------------
  function blankState() {
    const l = CFG.defaultLanguage || "en";
    return { v: 1, updatedAt: 0, lang: l, langs: [l], cardLangs: [l], watched: {}, owned: {}, activeBinder: null, wants: {}, sealed: [] };
  }
  // state.langs = all selected languages, state.lang = the one being viewed right now
  const BINDER_COLORS = ["#e0b85c", "#7bd88f", "#6fa8ff", "#ef6f6c", "#b48cff", "#ff9f5a", "#4fd1c5", "#c9c9c9"];
  function newBinder(name, cols, rows) {
    return { id: uid(), name: name || "My binder", color: BINDER_COLORS[0], cols: cols || 3, rows: rows || 3, pages: 4, slots: [], cards: {} };
  }
  function fixBinders(s) {
    if (!Array.isArray(s.binders)) {
      const b = newBinder("My binder", 3, 3);
      (s.binder || []).forEach((k, i) => { if (s.owned && s.owned[k]) { b.slots[i] = k; b.cards[k] = s.owned[k]; } });
      b.pages = Math.max(4, Math.ceil(b.slots.length / 9) + 1);
      s.binders = [b];
    }
    delete s.binder;
    if (!s.binders.length) s.binders.push(newBinder());
    if (!s.binders.find((b) => b.id === s.activeBinder)) s.activeBinder = s.binders[0].id;
    return s;
  }
  function fixLangs(s) {
    fixBinders(s);
    if (!Array.isArray(s.langs) || !s.langs.length) s.langs = [s.lang || CFG.defaultLanguage || "en"];
    if (!s.langs.includes(s.lang)) s.lang = s.langs[0];
    return s;
  }
  let state = fixLangs(blankState());
  try { const s = JSON.parse(localStorage.getItem(STORE_KEY)); if (s && s.v === 1) state = fixLangs(Object.assign(blankState(), s)); } catch (e) {}
  function setActiveLang(code) {
    if (!state.langs.includes(code)) state.langs.push(code);
    state.lang = code;
    save(); updatePills();
  }
  const SHORT = { ja: "JP", ko: "KR", "zh-cn": "CN", "zh-tw": "TW" };
  const langShort = (code) => SHORT[code] || String(code).toUpperCase();
  // Row of buttons to switch between your selected languages (hidden if only one)
  function langSwitch() {
    if (state.langs.length < 2) return "";
    return `<div class="chips lang-switch">${state.langs.map((c) => `<button class="chip ${state.lang === c ? "on" : ""}" data-switch-lang="${c}">${esc(langName(c))}</button>`).join("")}</div>`;
  }

  function save(skipPush) {
    state.updatedAt = Date.now();
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { console.warn("save failed", e); }
    if (!skipPush) Sync.schedulePush();
  }
  function replaceState(newState) {
    state = fixLangs(Object.assign(blankState(), newState));
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {}
    render();
  }

  // ---------------- cache for card data ----------------
  const mem = {};
  function cacheGet(k, maxAgeMs) {
    if (mem[k]) return mem[k];
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + k);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (Date.now() - o.t > maxAgeMs) return null;
      mem[k] = o.d;
      return o.d;
    } catch (e) { return null; }
  }
  function cacheSet(k, d) {
    mem[k] = d;
    try { localStorage.setItem(CACHE_PREFIX + k, JSON.stringify({ t: Date.now(), d })); }
    catch (e) { // storage full: clear old card cache and move on
      Object.keys(localStorage).filter((x) => x.startsWith(CACHE_PREFIX)).forEach((x) => localStorage.removeItem(x));
    }
  }
  async function api(path, maxAgeMs) {
    const k = path;
    const hit = cacheGet(k, maxAgeMs || 864e5);
    if (hit) return hit;
    const r = await fetch(API + path);
    if (!r.ok) throw new Error("Card data error " + r.status);
    const d = await r.json();
    cacheSet(k, d);
    return d;
  }

  // Sets grouped by series for a language
  async function loadSets(lang) {
    const k = "groups2_" + lang;
    const hit = cacheGet(k, 864e5);
    if (hit) return hit;
    const [sets, series] = await Promise.all([api("/" + lang + "/sets"), api("/" + lang + "/series").catch(() => [])]);
    const seriesOf = {};
    const details = await Promise.all((series || []).map((s) => api("/" + lang + "/series/" + encodeURIComponent(s.id)).catch(() => null)));
    const groups = [];
    details.forEach((sd) => {
      if (!sd || !sd.sets) return;
      sd.sets.forEach((st) => (seriesOf[st.id] = { name: sd.name, id: sd.id }));
    });
    const byName = {};
    (sets || []).forEach((st) => {
      const sr = seriesOf[st.id] || { name: "Other", id: "" };
      const g = sr.name;
      if (!byName[g]) { byName[g] = { name: g, id: sr.id, sets: [] }; groups.push(byName[g]); }
      byName[g].sets.push({ id: st.id, name: st.name, logo: st.logo || "", total: (st.cardCount && (st.cardCount.total || st.cardCount.official)) || 0, date: st.releaseDate || "", code: (st.abbreviation && st.abbreviation.official) || "" });
    });
    // newest first
    groups.reverse();
    groups.forEach((g) => g.sets.reverse());
    const result = { groups, index: {} };
    groups.forEach((g) => g.sets.forEach((s) => (result.index[s.id] = Object.assign({ series: g.name }, s))));
    cacheSet(k, result);
    return result;
  }

  // ---------------- counts ----------------
  function ownedInSet(lang, setId) {
    let n = 0;
    for (const k in state.owned) { const c = state.owned[k]; if (c.lang === lang && c.setId === setId) n++; }
    return n;
  }
  const watchedList = (lang) => state.watched[lang] || [];

  // ---------------- SYNC (Supabase) ----------------
  const Sync = {
    client: null, user: null, status: "local", lastSync: null, _timer: null,
    configured() { return !!(CFG.supabaseUrl && CFG.supabaseAnonKey && window.supabase); },
    async init() {
      if (!this.configured()) { this.setStatus("local"); return; }
      this.client = this.client || window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { flowType: "pkce" } });
      const { data } = await this.client.auth.getSession();
      this.user = data.session ? data.session.user : null;
      this.client.auth.onAuthStateChange((_e, session) => {
        const was = this.user && this.user.id;
        this.user = session ? session.user : null;
        if (this.user && this.user.id !== was) this.pull();
        this.setStatus(this.user ? "synced" : "signedout");
        if (current === "profile" || current === "sealed") render();
      });
      this.setStatus(this.user ? "syncing" : "signedout");
      let back = null;
      try { back = sessionStorage.getItem("pp_after_login"); } catch (e) {}
      if (this.user && back) {
        try { sessionStorage.removeItem("pp_after_login"); } catch (e) {}
        if (location.search) history.replaceState(null, "", location.pathname + back);
        if (location.hash !== back) location.hash = back; else render();
      } else if (current === "profile" || current === "sealed") render();
      const q = new URLSearchParams(location.search);
      if (q.get("error_description")) { toast("Sign-in failed: " + q.get("error_description")); history.replaceState(null, "", location.pathname + location.hash); }
      if (this.user) await this.pull();
      document.addEventListener("visibilitychange", () => { if (!document.hidden && this.user) this.pull(); });
    },
    setStatus(s) {
      this.status = s;
      const p = document.getElementById("sync-pill");
      const map = { local: ["Saved on this device", "off"], signedout: ["Not signed in", "off"], syncing: ["Syncing…", ""], synced: ["Synced ✓", "ok"], error: ["Sync error", "off"] };
      const [txt, cls] = map[s] || [s, ""];
      p.textContent = txt; p.className = "pill " + cls;
    },
    async pull() {
      if (!this.user) return;
      this.setStatus("syncing");
      const { data, error } = await this.client.from("collections").select("data").eq("user_id", this.user.id).maybeSingle();
      if (error) { console.error(error); this.setStatus("error"); return; }
      const remote = data && data.data;
      if (remote && remote.v === 1 && (remote.updatedAt || 0) > (state.updatedAt || 0)) {
        replaceState(remote);
      } else if (!remote || (state.updatedAt || 0) > (remote.updatedAt || 0)) {
        await this.push();
        return;
      }
      this.lastSync = new Date();
      this.setStatus("synced");
    },
    schedulePush() {
      if (!this.user) return;
      clearTimeout(this._timer);
      this.setStatus("syncing");
      this._timer = setTimeout(() => this.push(), 1200);
    },
    async push() {
      if (!this.user) return;
      const { error } = await this.client.from("collections").upsert({ user_id: this.user.id, data: state, updated_at: new Date().toISOString() });
      if (error) { console.error(error); this.setStatus("error"); return; }
      this.lastSync = new Date();
      this.setStatus("synced");
      if (state.share && state.share.on) pushShare().catch(() => {});
    },
    // Google: leaves the site, comes back signed in to the same section
    async signInGoogle() {
      try { sessionStorage.setItem("pp_after_login", location.hash || "#profile"); } catch (e) {}
      const { error } = await this.client.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + location.pathname } });
      return error;
    },
    async signIn(email) {
      try { sessionStorage.setItem("pp_after_login", location.hash || "#profile"); } catch (e) {}
      const { error } = await this.client.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
      return error;
    },
    async signOut() { await this.client.auth.signOut(); this.user = null; this.setStatus("signedout"); }
  };

  const GOOGLE_BTN = `<button type="button" class="btn google-btn" data-google>
      <svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.5l6.7-6.7C35.6 2.4 30.2 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.8 6C12.3 13.5 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.5 5.8c4.4-4.1 7.1-10.1 7.1-17.5z"/><path fill="#FBBC05" d="M10.4 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.3.8-4.7l-7.8-6C.9 16.6 0 20.2 0 24s.9 7.4 2.6 10.7l7.8-6z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.5-5.8c-2.1 1.4-4.8 2.3-8.4 2.3-6.3 0-11.7-4-13.6-9.8l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg>
      Sign in with Google</button>`;
  document.addEventListener("click", async (e) => {
    const g = e.target.closest && e.target.closest("[data-google]");
    if (!g || !Sync.client) return;
    g.disabled = true;
    const err = await Sync.signInGoogle();
    if (err) { g.disabled = false; toast("Google sign-in isn't ready: " + err.message); }
  });

  // ---------------- card images with backups ----------------
  // Order: TCGdex image → English image of the same card (European languages)
  // → pokemontcg.io (sets listed in js/data-set-names.js) → a placeholder tile.
  // TCGdex always wins as soon as it has a working image.
  const BLANK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const IMG_BACKUPS = window.PACK_PULSE_IMAGE_BACKUPS || {};
  const SPRITE_URL = (n) => "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/" + n + ".png";
  function cardPic(c, lang, q, extra) {
    const src = cardImg(c.image || c.img, q);
    return `<img ${extra || ""} src="${esc(src || BLANK)}" alt="${esc(c.name)}" data-fl="${esc(lang)}" data-fi="${esc(c.id)}" data-fn="${esc(c.name)}" data-fs="${esc(c.setName || "")}" data-fu="${esc(c.localId || c.num || "")}" data-fq="${q || "low"}"${src ? "" : ' data-need="1"'}>`;
  }
  const ptcgSets = {};
  async function ptcgSet(setId) {
    if (ptcgSets[setId]) return ptcgSets[setId];
    const k = "ptcg3_" + setId, hit = cacheGet(k, 7 * 864e5);
    if (hit) return (ptcgSets[setId] = hit);
    ptcgSets[setId] = (async () => {
      for (let tries = 0; tries < 2; tries++) {
        try {
          const r = await fetch("https://api.pokemontcg.io/v2/cards?q=" + encodeURIComponent("set.id:" + setId) + "&pageSize=250&select=id,number,name,images,nationalPokedexNumbers");
          if (!r.ok) throw new Error(r.status);
          const list = ((await r.json()).data || []).map((x) => ({ id: x.id, n: String(x.number), name: x.name, s: x.images && x.images.small, l: x.images && x.images.large, dex: (x.nationalPokedexNumbers || [])[0] || null }));
          cacheSet(k, list); ptcgSets[setId] = list; return list;
        } catch (e) { await new Promise((res) => setTimeout(res, 800)); }
      }
      ptcgSets[setId] = []; return [];
    })();
    return ptcgSets[setId];
  }
  const normNo = (n) => String(n || "").toUpperCase().replace(/^[A-Z]{0,3}0*(?=\d)/, "").replace(/^0+(?=\d)/, "");
  const normName = (n) => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const IMG_TWINS = window.PACK_PULSE_IMAGE_TWINS || {};
  // Words in front of / after a Pokémon's name that make it a different card
  const TWIN_PREFIX = [["メガ", "mega"], ["アローラ", "alolan"], ["ガラル", "galarian"], ["ヒスイ", "hisuian"], ["パルデア", "paldean"], ["ロケット団の", "team rocket's"], ["메가", "mega"], ["超级", "mega"]];
  const twinSuffix = (n) => { const m = String(n).match(/(VMAX|VSTAR|V-UNION|V|GX|EX|ex|BREAK|LV\.X|LEGEND)\s*$/); return m ? m[1].toLowerCase() : ""; };
  const twinKey = (dex, name, isJa) => {
    const low = String(name).toLowerCase();
    const pre = TWIN_PREFIX.filter(([ja, en]) => (isJa ? String(name).includes(ja) : low.includes(en))).map((x) => x[1]).sort().join("+");
    return dex + "|" + pre + "|" + twinSuffix(name);
  };
  async function twinMatch(lang, setId, own, twin) {
    const list = [].concat(...(await Promise.all([].concat(twin).map(ptcgSet))));
    if (!list.length) return null;
    const manual = (window.PACK_PULSE_IMAGE_MATCH || {})[own.id];
    if (manual) return list.find((x) => x.id === String(manual)) || null;
    const no = String(own.localId || "");
    if (/^[A-Z]$/.test(no)) return list.find((x) => x.n === no) || null; // e.g. the R/G/B Mews
    const dex = Array.isArray(own.dexId) && own.dexId.length === 1 ? own.dexId[0] : null;
    if (!dex) return null; // trainers & energy can't be matched safely
    // position among cards with the same printed name in this set (normal → special art → …)
    let set = null;
    try { set = await api("/" + lang + "/sets/" + encodeURIComponent(setId), 864e5); } catch (e) {}
    const same = ((set && set.cards) || []).filter((c) => c.name === own.name).map((c) => String(c.localId)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const idx = Math.max(0, same.indexOf(no));
    const key = twinKey(dex, own.name, true);
    // per English set in the order listed, numbers low → high
    const cands = [].concat(twin).flatMap((ps) => list.filter((x) => x.id.startsWith(ps + "-") && x.dex && twinKey(x.dex, x.name, false) === key && /^\d+$/.test(x.n)).sort((a, b) => +a.n - +b.n));
    return cands[idx] || null;
  }
  const candCache = {};
  async function imageCandidates(lang, id, q, name) {
    const ck = lang + "|" + id + "|" + q;
    if (candCache[ck]) return candCache[ck];
    candCache[ck] = (async () => {
      const out = [];
      let own = null, en = null;
      try { own = await api("/" + lang + "/cards/" + encodeURIComponent(id), 864e5); } catch (e) {}
      if (own && own.image) out.push({ url: cardImg(own.image, q), label: "" });
      if (lang !== "en" && EURO.includes(lang)) {
        try { en = await api("/en/cards/" + encodeURIComponent(id), 864e5); } catch (e) {}
        if (en && en.image) out.push({ url: cardImg(en.image, q), label: "English image" });
      }
      if (lang === "en") en = own;
      // Japanese/Korean/Chinese set with an English twin → borrow the English card's picture
      const twin = !EURO.includes(lang) && IMG_TWINS[setIdFromCardId(id)];
      if (twin && own) {
        const hit = await twinMatch(lang, setIdFromCardId(id), own, twin);
        if (hit) out.push({ url: q === "high" ? hit.l || hit.s : hit.s || hit.l, label: "English card", en: true });
      }
      const backupSet = IMG_BACKUPS[setIdFromCardId(id)];
      if (backupSet) {
        const list = await ptcgSet(backupSet);
        const wantName = normName((en && en.name) || name), wantNo = normNo((own && own.localId) || id.split("-").pop());
        const byNo = list.filter((x) => normNo(x.n) === wantNo);
        const byName = list.filter((x) => normName(x.name) === wantName);
        const manual = (window.PACK_PULSE_IMAGE_MATCH || {})[id];
        const hit = (manual && list.find((x) => x.id === String(manual))) || byNo.find((x) => normName(x.name) === wantName) || (byName.length === 1 ? byName[0] : null) || (byNo.length === 1 && !wantName ? byNo[0] : null);
        if (hit && (hit.s || hit.l)) out.push({ url: q === "high" ? hit.l || hit.s : hit.s || hit.l, label: "Image from pokemontcg.io" });
      }
      return { list: out, card: own || en };
    })();
    return candCache[ck];
  }
  const loadsOk = (u) => new Promise((res) => { const t = new Image(); t.onload = () => res(t.naturalWidth > 1); t.onerror = () => res(false); t.src = u; });
  async function nextImage(img) {
    if (img.dataset.busy === "1" || !img.isConnected) return;
    img.dataset.busy = "1"; delete img.dataset.need;
    const tried = new Set((img.dataset.tried || "").split("|").filter(Boolean));
    if (img.src && img.src !== BLANK) tried.add(img.src);
    const { list, card } = await imageCandidates(img.dataset.fl, img.dataset.fi, img.dataset.fq || "low", img.dataset.fn);
    for (const c of list) {
      if (tried.has(c.url)) continue;
      tried.add(c.url);
      if (await loadsOk(c.url)) {
        img.dataset.tried = [...tried].join("|"); img.src = c.url; if (c.label) img.title = c.label; img.dataset.busy = "";
        const borrowed = c.en || c.label === "English image";
        if (borrowed && img.parentElement && !img.parentElement.querySelector(".img-en") && img.dataset.fq !== "high") img.insertAdjacentHTML("afterend", `<span class="img-en" title="${esc(c.label)}">EN</span>`);
        return;
      }
    }
    placeholderFor(img, card);
  }
  function placeholderFor(img, card) {
    if (!img.isConnected) return;
    const dex = card && Array.isArray(card.dexId) && card.dexId[0];
    const d = document.createElement("div");
    d.className = "ph-card " + (img.className || "") + (img.dataset.fq === "high" ? " big" : "");
    ["card", "lang"].forEach((a) => { if (img.dataset[a]) d.dataset[a] = img.dataset[a]; });
    if (img.style.cssText) d.style.cssText = img.style.cssText;
    d.title = "No picture of this card yet";
    d.innerHTML = `<span class="ph-no">#${esc(img.dataset.fu || "")}</span>
      ${dex ? `<img class="ph-art" src="${SPRITE_URL(dex)}" alt="" draggable="false" onerror="this.remove()">` : `<span class="ph-icon">🃏</span>`}
      <span class="ph-name">${esc(img.dataset.fn || "")}</span>
      <span class="ph-set">${esc((card && card.rarity) || img.dataset.fs || "")}</span>`;
    img.replaceWith(d);
  }
  // images that fail to load try the next source
  document.addEventListener("error", (e) => { const t = e.target; if (t && t.tagName === "IMG" && t.dataset && t.dataset.fi) nextImage(t); }, true);
  // cards without an image get looked up when they scroll into view
  const imgObserver = "IntersectionObserver" in window ? new IntersectionObserver((entries) => entries.forEach((en) => {
    if (en.isIntersecting) { imgObserver.unobserve(en.target); nextImage(en.target); }
  }), { rootMargin: "400px" }) : null;
  new MutationObserver(() => {
    document.querySelectorAll("img[data-need]:not([data-watch-img])").forEach((im) => {
      im.dataset.watchImg = "1";
      if (imgObserver) imgObserver.observe(im); else nextImage(im);
    });
  }).observe(document.body, { childList: true, subtree: true });

  // ---------------- card actions ----------------
  function snapshot(lang, c, extra) {
    return Object.assign({ id: c.id, lang, name: c.name, img: c.image || c.img || "", num: c.localId || c.num || "", setId: c.setId || (c.set && c.set.id) || setIdFromCardId(c.id), setName: c.setName || (c.set && c.set.name) || "" }, extra || {});
  }
  function addOwned(snap, delta) {
    const k = keyOf(snap.lang, snap.id);
    const cur = state.owned[k];
    const qty = (cur ? cur.qty : 0) + delta;
    if (qty <= 0) delete state.owned[k]; // binder copies stay, shown faded
    else {
      const fresh = {};
      Object.keys(snap).forEach((f) => { if (snap[f] != null && snap[f] !== "") fresh[f] = snap[f]; });
      state.owned[k] = Object.assign({}, cur || {}, fresh, { qty, added: (cur && cur.added) || Date.now() });
    }
    save();
  }

  // ---------------- card detail modal ----------------
  const modal = document.getElementById("modal");
  const modalBody = document.getElementById("modal-body");
  function openModal(html) { modalBody.innerHTML = html; modal.classList.remove("hidden"); }
  function closeModal() { modal.classList.add("hidden"); modalBody.innerHTML = ""; if (current) render(); }
  modal.addEventListener("click", (e) => { if (e.target.hasAttribute("data-close")) closeModal(); });

  function pricesFrom(card) {
    const out = [];
    const p = card.pricing || {};
    const cm = p.cardmarket;
    if (cm) {
      const v = cm.trend != null ? cm.trend : cm.avg;
      if (v != null) out.push(["Cardmarket trend", v * CFG.eurToDkk, "€" + Number(v).toFixed(2)]);
      if (cm.low != null) out.push(["Cardmarket low", cm.low * CFG.eurToDkk, "€" + Number(cm.low).toFixed(2)]);
    }
    const tp = p.tcgplayer;
    if (tp) {
      Object.keys(tp).forEach((variant) => {
        const o = tp[variant];
        if (o && typeof o === "object" && o.marketPrice != null) out.push(["TCGplayer " + variant, o.marketPrice * CFG.usdToDkk, "$" + Number(o.marketPrice).toFixed(2)]);
      });
    }
    return out;
  }

  async function showCard(lang, id, hint) {
    const k = keyOf(lang, id);
    openModal('<div class="spinner">Loading card…</div>');
    let card = null;
    try { card = await api("/" + lang + "/cards/" + encodeURIComponent(id), 864e5); } catch (e) { card = null; }
    const base = card || hint || { id, name: id };
    const prices = card ? pricesFrom(card) : [];
    const priceKr = prices.length ? prices[0][1] : null;
    const snap = snapshot(lang, base, card ? { priceKr, dexId: card.dexId || [], rarity: card.rarity || "" } : { priceKr });
    const own = state.owned[k];
    const binderCount = (b) => b.slots.filter((x) => x === k).length;
    const want = state.wants[k];
    const img = cardImg(base.image || base.img, "high");
    modalBody.innerHTML = `
      <div class="card-detail">
        ${cardPic({ id: base.id || id, name: base.name, image: base.image || base.img, localId: base.localId || base.num, setName: (card && card.set && card.set.name) || base.setName }, lang, "high", "")}
        <div class="grow">
          <h2 style="margin-top:0">${esc(base.name)}</h2>
          <div class="muted small">${esc((card && card.set && card.set.name) || snap.setName)} · #${esc(snap.num)} · ${esc(langName(lang))}</div>
          ${card && card.rarity ? `<div class="small">Rarity: ${esc(card.rarity)}</div>` : ""}
          ${card && card.illustrator ? `<div class="small muted">Illustrator: ${esc(card.illustrator)}</div>` : ""}
          <div style="margin-top:10px">
            ${prices.length ? prices.map((p) => `<div class="price-row"><span>${esc(p[0])}</span><span>${kr(p[1])} <span class="muted small">${esc(p[2])}</span></span></div>`).join("") : `<div class="muted small">No price data for this card.</div>`}
          </div>
        </div>
      </div>
      <h2>In your collection</h2>
      <div class="row" style="margin-bottom:10px">
        <button class="btn" data-act="minus">−</button>
        <b style="min-width:70px;text-align:center">${own ? own.qty : 0} owned</b>
        <button class="btn primary" data-act="plus">+ Owned</button>
      </div>
      <div class="row"><button class="btn ${want ? "on" : ""}" data-act="want">${want ? "✓ On wants" : "Add to wants"}</button></div>
      <h2>Add to a binder</h2>
      <div class="row">${state.binders.map((b) => `<button class="btn" data-act="binder" data-binder="${esc(b.id)}"><span class="dot" style="background:${esc(b.color)}"></span>${esc(b.name)}${binderCount(b) ? ` <span class="muted small">· ${binderCount(b)} in it</span>` : ""}</button>`).join("")}</div>
      ${own ? "" : `<p class="muted small">You don't own this card yet – it will show faded in the binder until you do.</p>`}`;
    modalBody.onclick = (e) => {
      const btn = e.target.closest("[data-act]");
      const act = btn && btn.getAttribute("data-act");
      if (!act) return;
      if (act === "plus") { addOwned(snap, 1); if (state.wants[k]) { delete state.wants[k]; save(); } toast("Added"); }
      if (act === "minus") addOwned(snap, -1);
      if (act === "binder") {
        const b = state.binders.find((x) => x.id === e.target.closest("[data-binder]").dataset.binder);
        if (b) { binderPlace(b, snap, -1); save(); toast("Added to " + b.name); }
      }
      if (act === "want") {
        if (state.wants[k]) delete state.wants[k];
        else state.wants[k] = Object.assign(snap, { prio: "Medium", note: "", maxKr: null, added: Date.now() });
        save();
      }
      showCard(lang, id, hint);
    };
  }

  function tile(lang, c, opts) {
    const k = keyOf(lang, c.id);
    const own = state.owned[k];
    const want = state.wants[k];
    const img = cardImg(c.image || c.img);
    return `<div class="card-tile ${opts && opts.dimMissing && !own ? "missing" : ""}" data-card="${esc(c.id)}" data-lang="${esc(lang)}">
      ${cardPic(c, lang, "low", 'loading="lazy"')}
      ${own ? `<span class="badge">×${own.qty}</span>` : ""}
      ${want ? `<span class="badge want">★</span>` : ""}
      ${opts && opts.showLang ? `<span class="badge lang">${esc(langShort(lang))}</span>` : ""}
      <div class="cap">${esc(c.name)} <span class="muted">#${esc(c.localId || c.num || "")}</span></div>
    </div>`;
  }
  // one click handler for every card tile on the page
  const hintCache = {};
  $view.addEventListener("click", (e) => {
    const sw = e.target.closest("[data-switch-lang]");
    if (sw) { setActiveLang(sw.dataset.switchLang); render(); return; }
    const t = e.target.closest("[data-card]");
    if (!t) return;
    const lang = t.getAttribute("data-lang"), id = t.getAttribute("data-card");
    showCard(lang, id, hintCache[keyOf(lang, id)] || state.owned[keyOf(lang, id)] || state.wants[keyOf(lang, id)]);
  });
  function remember(lang, cards, setName) { cards.forEach((c) => (hintCache[keyOf(lang, c.id)] = Object.assign({ setName }, c))); }

  // ============================================================
  //  VIEW: Languages
  // ============================================================
  function viewLanguages() {
    const selected = state.langs.length;
    $view.innerHTML = `
      <div class="head-row">
        <h1>Card language</h1>
        <span class="muted small">${selected} selected</span>
      </div>
      <p class="sub">Pokémon TCG isn't printed in Danish. English and the other European languages share one set list.<br>
        Japanese, Korean, simplified Chinese and traditional Chinese each have their own.</p>
      <div class="lang-grid">
        ${CFG.languages.map((l) => `<button class="lang-tile ${state.langs.includes(l.code) ? "selected" : ""}" data-lang-pick="${l.code}">${esc(l.name)}</button>`).join("")}
      </div>`;
    $view.querySelectorAll("[data-lang-pick]").forEach((b) => b.addEventListener("click", () => {
      const code = b.dataset.langPick;
      if (state.langs.includes(code)) {
        if (state.langs.length === 1) { toast("Keep at least one language"); return; }
        state.langs = state.langs.filter((c) => c !== code);
      } else {
        // keep the same order as the tiles
        state.langs = CFG.languages.map((l) => l.code).filter((c) => c === code || state.langs.includes(c));
      }
      fixLangs(state); save(); updatePills(); viewLanguages();
    }));
  }

  // ============================================================
  //  VIEW: Sets (tiles grouped by era, tap to tick, progress)
  // ============================================================
  let setsFilter = { q: "", watchedOnly: false };
  const EURO = ["en", "de", "fr", "it", "es", "pt"];
  const EN_NAMES = {};
  Object.entries(window.PACK_PULSE_SET_NAMES || {}).forEach(([k, v]) => (EN_NAMES[k.toLowerCase()] = v));
  // English set names: European languages borrow them from the English set list,
  // other languages use the name file (js/data-set-names.js).
  let enIndex = {};
  function englishNameFor(s, code) {
    const lang = state.lang;
    const byPrinted = (window.PACK_PULSE_SET_NAMES_BY_PRINTED || {})[String(s.name || "").trim()];
    if (byPrinted) return byPrinted;
    if (lang === "en") return "";
    if (EURO.includes(lang)) return (enIndex[s.id] && enIndex[s.id].name) || "";
    return EN_NAMES[String(s.id).toLowerCase()] || (code ? EN_NAMES[String(code).toLowerCase()] : "") || "";
  }
  // English era names: European languages borrow them from the English list,
  // other languages are matched with the words in js/data-set-names.js.
  let enSeries = {};
  const ERA_WORDS = window.PACK_PULSE_ERA_NAMES || [];
  function eraTitle(g) {
    const lang = state.lang;
    if (lang === "en") return g.name;
    if (EURO.includes(lang)) return enSeries[g.id] || g.name;
    const byId = window.PACK_PULSE_ERA_BY_ID || {};
    if (g.id && byId[g.id]) return byId[g.id];
    const hay = (g.id + " " + g.name).toLowerCase();
    for (const [words, en] of ERA_WORDS) if (words.some((w) => hay.includes(String(w).toLowerCase()))) return en;
    return g.name;
  }
  const STARTER_WORDS = (window.PACK_PULSE_STARTER_WORDS || []).map((w) => w.toLowerCase());
  function isStarter(s) {
    const hay = (s.name + " " + (englishNameFor(s) || "")).toLowerCase();
    return STARTER_WORDS.some((w) => hay.includes(w));
  }
  const hideStarters = () => state.hideStarters !== false; // on unless switched off
  // Newest first: by release date when known, keeping the database order otherwise
  function sortedGroups(groups, store) {
    const dateOf = (s) => (store[s.id] && store[s.id].date) || s.date || "";
    const gs = groups.map((g) => Object.assign({}, g, { sets: g.sets.slice().sort((a, b) => dateOf(b).localeCompare(dateOf(a))) }));
    const newest = (g) => g.sets.reduce((m, s) => (dateOf(s) > m ? dateOf(s) : m), "");
    return gs.sort((a, b) => newest(b).localeCompare(newest(a)));
  }

  // Title = English name when known, otherwise the printed name
  function setTitle(s, m) {
    const en = englishNameFor(s, m && m.code);
    return en || s.name;
  }

  // Set code + release date are only in each set's own data, so fetch them
  // in the background once and keep them on the device for good.
  const metaMem = {};
  function metaStore(lang) {
    if (!metaMem[lang]) { try { metaMem[lang] = JSON.parse(localStorage.getItem(CACHE_PREFIX + "meta_" + lang)) || {}; } catch (e) { metaMem[lang] = {}; } }
    return metaMem[lang];
  }
  function metaSave(lang) { try { localStorage.setItem(CACHE_PREFIX + "meta_" + lang, JSON.stringify(metaMem[lang])); } catch (e) {} }
  const metaRunning = {};
  let metaListener = null; // set by the Sets page that's currently open
  async function fillMeta(lang, ids) {
    const onEach = (id, m) => { if (metaListener) metaListener(lang, id, m); };
    if (metaRunning[lang]) return 0;
    const store = metaStore(lang);
    const todo = ids.filter((id) => !store[id]);
    if (!todo.length) return 0;
    metaRunning[lang] = true;
    let i = 0, sinceSave = 0;
    const worker = async () => {
      while (i < todo.length) {
        const id = todo[i++];
        try {
          const r = await fetch(API + "/" + lang + "/sets/" + encodeURIComponent(id));
          if (!r.ok) continue;
          const d = await r.json();
          store[id] = { code: (d.abbreviation && (d.abbreviation.official || d.abbreviation.normal)) || "", date: d.releaseDate || "" };
          if (++sinceSave >= 10) { metaSave(lang); sinceSave = 0; }
          onEach(id, store[id]);
        } catch (e) {}
      }
    };
    await Promise.all([1, 2, 3, 4, 5, 6].map(worker));
    metaSave(lang);
    metaRunning[lang] = false;
    return todo.length;
  }
  function metaLine(s, m) {
    const today = new Date().toISOString().slice(0, 10);
    const date = (m && m.date) || s.date || "";
    const bits = [];
    const en = englishNameFor(s, m && m.code);
    if (en && en.toLowerCase() !== s.name.toLowerCase()) bits.push(esc(s.name)); // printed name under the English title
    if (date) bits.push(esc(date.slice(0, 4)) + (date > today ? " · upcoming" : ""));
    return bits.join(" · ");
  }
  function setCode(s, m) { return (m && m.code) || s.code || s.id; }

  function langHeading(lang, count) {
    if (EURO.includes(lang)) {
      return { title: "English & European languages", text: `Same expansions from Base Set to the newest sets. German, French, Italian, Spanish and Portuguese use this list.${lang !== "en" ? " English name on top, " + esc(langName(lang)) + " name underneath." : ""} ${count} sets.` };
    }
    if (lang === "ja") return { title: "Japanese", text: `English name on top where known, Japanese print name underneath. ${count} sets.` };
    return { title: esc(langName(lang)), text: `These sets are separate from the English list. English name on top where known, ${esc(langName(lang))} print name underneath. ${count} sets.` };
  }

  async function viewSets() {
    const lang = state.lang;
    $view.innerHTML = `<div id="sets-head"><h1>Sets</h1><p class="sub">Loading…</p></div>
      ${langSwitch()}
      <div class="row" style="margin-bottom:6px">
        <input type="search" id="set-q" class="grow" placeholder="Search sets, codes or English names…" value="${esc(setsFilter.q)}" style="flex:1">
        <button class="chip ${setsFilter.watchedOnly ? "on gold" : ""}" id="set-watched">Ticked only</button>
        <button class="chip ${hideStarters() ? "on gold" : ""}" id="set-starters">Hide starter decks</button>
      </div>
      <p class="muted small" style="margin:0 0 4px">Tap a set to tick it. Tap <b class="gold-text">Cards</b> to open it.</p>
      <div id="set-list"><div class="spinner">Loading sets…</div></div>`;
    document.getElementById("set-watched").onclick = () => { setsFilter.watchedOnly = !setsFilter.watchedOnly; viewSets(); };
    document.getElementById("set-starters").onclick = () => { state.hideStarters = !hideStarters(); save(); viewSets(); };
    const seq = renderSeq;
    let data;
    try { data = await loadSets(lang); } catch (e) { if (seq === renderSeq) document.getElementById("set-list").innerHTML = errBox(e); return; }
    if (seq !== renderSeq || !document.getElementById("set-list")) return;
    if (EURO.includes(lang) && lang !== "en") {
      try {
        const enData = await loadSets("en");
        enIndex = enData.index;
        enSeries = {}; enData.groups.forEach((g) => { if (g.id) enSeries[g.id] = g.name; });
      } catch (e) { enIndex = {}; enSeries = {}; }
      if (seq !== renderSeq || !document.getElementById("set-list")) return;
    }
    const allIds = [].concat(...data.groups.map((g) => g.sets.map((s) => s.id)));
    const shownCount = allIds.filter((id) => !(hideStarters() && isStarter(data.index[id] || { name: "" }))).length;
    const h = langHeading(lang, shownCount);
    document.getElementById("sets-head").innerHTML = `<h1>${h.title}</h1><p class="sub">${h.text}</p>`;
    const store = metaStore(lang);

    const tileHtml = (s, w) => {
      const m = store[s.id];
      const have = ownedInSet(lang, s.id);
      const pct = s.total ? Math.min(100, Math.round((have / s.total) * 100)) : 0;
      const done = s.total && have >= s.total;
      return `<div class="set-tile ${w.includes(s.id) ? "selected" : ""}" data-set-tile="${esc(s.id)}">
        <button class="set-main" data-watch="${esc(s.id)}">
          <span class="set-code">${esc(setCode(s, m))}</span>
          <span class="set-name">${esc(setTitle(s, m))}</span>
          <span class="set-sub" data-meta="${esc(s.id)}">${metaLine(s, m)}</span>
          <span class="set-prog">
            <span class="set-bar"><span style="width:${pct}%"></span></span>
            <span class="set-count">${done ? "Complete ✓" : `${have}<span class="muted">/${s.total || "?"}</span>`}</span>
          </span>
        </button>
        <a class="set-cards" href="#cards?set=${encodeURIComponent(s.id)}">Cards</a>
      </div>`;
    };
    const draw = () => {
      const q = setsFilter.q.toLowerCase().trim();
      const w = watchedList(lang);
      const html = sortedGroups(data.groups, store).map((g) => {
        const sets = g.sets.filter((s) => {
          if (setsFilter.watchedOnly && !w.includes(s.id)) return false;
          if (hideStarters() && isStarter(s)) return false;
          if (!q) return true;
          const hay = (s.name + " " + setCode(s, store[s.id]) + " " + s.id + " " + englishNameFor(s, (store[s.id] || {}).code)).toLowerCase();
          return hay.includes(q);
        });
        if (!sets.length) return "";
        return `<h3 class="era">${esc(eraTitle(g))}</h3><div class="set-grid">${sets.map((s) => tileHtml(s, w)).join("")}</div>`;
      }).join("");
      document.getElementById("set-list").innerHTML = html || `<div class="panel muted">No sets match.</div>`;
    };
    draw();
    document.getElementById("set-q").oninput = (e) => { setsFilter.q = e.target.value; draw(); };
    document.getElementById("set-list").onclick = (e) => {
      const b = e.target.closest("[data-watch]");
      if (!b) return;
      const id = b.dataset.watch;
      const ws = new Set(watchedList(lang));
      ws.has(id) ? ws.delete(id) : ws.add(id);
      state.watched[lang] = [...ws];
      save();
      if (setsFilter.watchedOnly) draw();
      else b.closest(".set-tile").classList.toggle("selected", ws.has(id));
    };
    // fill in codes + years as they arrive, without redrawing the page
    metaListener = (l, id, m) => {
      if (l !== lang || seq !== renderSeq) return;
      const tileEl = document.querySelector(`[data-set-tile="${CSS.escape(id)}"]`);
      if (!tileEl) return;
      const s = data.index[id] || { id, name: "" };
      tileEl.querySelector(".set-code").textContent = setCode(s, m);
      tileEl.querySelector(".set-name").textContent = setTitle(s, m);
      tileEl.querySelector(".set-sub").innerHTML = metaLine(s, m);
    };
    // once all release dates are in, redraw so the order is newest first
    fillMeta(lang, allIds).then((n) => { if (n && seq === renderSeq && document.getElementById("set-list")) draw(); });
  }

  // ============================================================
  //  VIEW: Cards (search or browse a set)
  // ============================================================
  let cardsState = { q: "", missingOnly: false, pokemon: null };

  // ---------- Pokémon name list (PokéAPI), saved on the device ----------
  const POKEAPI = "https://pokeapi.co/api/v2";
  const SPRITE = (id) => "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/" + id + ".png";
  const NAME_FIX = { "mr-mime": "Mr. Mime", "mime-jr": "Mime Jr.", "mr-rime": "Mr. Rime", "nidoran-f": "Nidoran♀", "nidoran-m": "Nidoran♂",
    "farfetchd": "Farfetch'd", "sirfetchd": "Sirfetch'd", "ho-oh": "Ho-Oh", "porygon-z": "Porygon-Z", "type-null": "Type: Null",
    "jangmo-o": "Jangmo-o", "hakamo-o": "Hakamo-o", "kommo-o": "Kommo-o", "flabebe": "Flabébé", "chi-yu": "Chi-Yu", "ting-lu": "Ting-Lu",
    "chien-pao": "Chien-Pao", "wo-chien": "Wo-Chien" };
  const prettyName = (n) => NAME_FIX[n] || n.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  let pokedex = null;
  async function loadPokedex() {
    if (pokedex) return pokedex;
    const hit = cacheGet("pokedex", 30 * 864e5);
    if (hit) return (pokedex = hit);
    const r = await fetch(POKEAPI + "/pokemon-species?limit=2000");
    if (!r.ok) throw new Error("Pokémon list error " + r.status);
    const d = await r.json();
    pokedex = d.results.map((p) => ({ id: +p.url.replace(/\/$/, "").split("/").pop(), name: prettyName(p.name) })).sort((a, b) => a.id - b.id);
    cacheSet("pokedex", pokedex);
    return pokedex;
  }
  // Translated names for one Pokémon, per card language
  const POKEAPI_LANG = { en: ["en"], de: ["de"], fr: ["fr"], it: ["it"], es: ["es"], pt: ["en"], ja: ["ja-Hrkt", "ja"], ko: ["ko"], "zh-cn": ["zh-Hans"], "zh-tw": ["zh-Hant"] };
  async function localNames(dexNo) {
    const k = "species_" + dexNo;
    const hit = cacheGet(k, 90 * 864e5);
    if (hit) return hit;
    const r = await fetch(POKEAPI + "/pokemon-species/" + dexNo);
    if (!r.ok) throw new Error("Pokémon name error " + r.status);
    const d = await r.json();
    const out = {};
    Object.keys(POKEAPI_LANG).forEach((code) => {
      for (const pl of POKEAPI_LANG[code]) {
        const n = (d.names || []).find((x) => x.language && x.language.name === pl);
        if (n) { out[code] = n.name; break; }
      }
    });
    cacheSet(k, out);
    return out;
  }
  // Does a card name contain this Pokémon (and not e.g. Mewtwo for Mew)?
  const CJK = /[぀-ヿ㐀-鿿가-힯]/;
  function nameHasPokemon(cardName, pkName) {
    const c = cardName.toLowerCase(), p = pkName.toLowerCase();
    let i = c.indexOf(p);
    const cjk = CJK.test(pkName);
    while (i !== -1) {
      const before = c[i - 1], after = c[i + p.length];
      const okBefore = cjk || i === 0 || /[\s'’(\-]/.test(before);
      const okAfter = after === undefined || /[\s\-’'.:)&]/.test(after) || (cjk && /[a-z0-9]/i.test(after));
      if (okBefore && okAfter) return true;
      i = c.indexOf(p, i + 1);
    }
    return false;
  }

  function cardLangs() {
    if (!Array.isArray(state.cardLangs) || !state.cardLangs.length) state.cardLangs = [state.lang || "en"];
    return state.cardLangs;
  }

  async function viewCards(params) {
    const setId = params.get("set");
    if (setId) return viewSetCards(state.lang, setId);
    const langs = cardLangs();
    $view.innerHTML = `<h1>Cards</h1>
      <p class="sub">Open a set from <a href="#sets">Sets</a> for its card list, or search a Pokémon in the languages you choose below.</p>
      <p class="muted small" style="margin:0 0 6px">Pick the languages to search. The English name is translated for you. Only the chips marked on are included.</p>
      <div class="chip-scroller">
        <button class="arrow" data-scroll="-1" aria-label="Scroll left">‹</button>
        <div class="chip-row" id="card-langs">
          ${CFG.languages.map((l) => `<button class="lchip ${langs.includes(l.code) ? "on" : ""}" data-cl="${l.code}">${langs.includes(l.code) ? "✓ " : ""}${esc(l.name)}</button>`).join("")}
        </div>
        <button class="arrow" data-scroll="1" aria-label="Scroll right">›</button>
      </div>
      <p class="chosen">Chosen: ${langs.map((c) => esc(langName(c))).join(", ")}</p>
      <div class="search-wrap">
        <form id="card-form" autocomplete="off">
          <span class="search-icon">🔍</span>
          <input type="search" id="card-q" placeholder="Search a Pokémon, e.g. Charizard" value="${esc(cardsState.q)}">
        </form>
        <div id="suggest" class="suggest hidden"></div>
      </div>
      <div id="card-results"></div>`;

    // language chips
    document.getElementById("card-langs").onclick = (e) => {
      const b = e.target.closest("[data-cl]"); if (!b) return;
      const code = b.dataset.cl;
      let ls = cardLangs().slice();
      if (ls.includes(code)) { if (ls.length === 1) { toast("Keep at least one language"); return; } ls = ls.filter((c) => c !== code); }
      else ls = CFG.languages.map((l) => l.code).filter((c) => c === code || ls.includes(c));
      state.cardLangs = ls; save();
      const scroll = document.getElementById("card-langs").scrollLeft;
      viewCards(params);
      document.getElementById("card-langs").scrollLeft = scroll;
    };
    $view.querySelectorAll("[data-scroll]").forEach((b) => b.onclick = () => document.getElementById("card-langs").scrollBy({ left: 240 * +b.dataset.scroll, behavior: "smooth" }));

    const input = document.getElementById("card-q");
    const sug = document.getElementById("suggest");
    let hits = [], active = -1;
    const hl = (name, q) => {
      const i = name.toLowerCase().indexOf(q.toLowerCase());
      if (i < 0) return esc(name);
      return esc(name.slice(0, i)) + "<mark>" + esc(name.slice(i, i + q.length)) + "</mark>" + esc(name.slice(i + q.length));
    };
    const drawSuggest = async () => {
      const q = input.value.trim();
      if (!q) { sug.classList.add("hidden"); return; }
      let dex;
      try { dex = await loadPokedex(); } catch (e) { sug.classList.add("hidden"); return; }
      if (input.value.trim() !== q) return;
      const ql = q.toLowerCase().replace(/^#/, "");
      const num = /^\d+$/.test(ql) ? +ql : null;
      const starts = [], contains = [];
      dex.forEach((p) => {
        const n = p.name.toLowerCase();
        if (num !== null ? p.id === num : n.startsWith(ql)) starts.push(p);
        else if (num === null && n.includes(ql)) contains.push(p);
      });
      starts.sort((a, b) => (b.name.toLowerCase() === ql) - (a.name.toLowerCase() === ql)); // exact name first
      hits = starts.concat(contains);
      active = -1;
      sug.innerHTML = `<div class="sug-head">${hits.length} result${hits.length === 1 ? "" : "s"} for "<span class="gold-text">${esc(q)}</span>"</div>
        ${hits.length ? `<div class="sug-group">Pokémon</div>` + hits.slice(0, 60).map((p, i) => `<button type="button" class="sug-item" data-pick="${i}">
          <span class="sug-img"><img loading="lazy" src="${SPRITE(p.id)}" alt="" onerror="this.style.visibility='hidden'"></span>
          <span><span class="sug-name">${hl(p.name, num !== null ? "" : q)}</span><span class="sug-no">#${String(p.id).padStart(3, "0")}</span></span>
        </button>`).join("") : `<div class="sug-empty">No Pokémon match. Press Enter to search card names instead.</div>`}`;
      sug.classList.remove("hidden");
    };
    const pick = (p) => {
      clearTimeout(tmr); sug.classList.add("hidden"); input.blur();
      cardsState.pokemon = p; cardsState.q = p.name; input.value = p.name;
      runPokemon(p);
    };
    let tmr;
    input.oninput = () => { cardsState.q = input.value; cardsState.pokemon = null; clearTimeout(tmr); tmr = setTimeout(drawSuggest, 120); };
    input.onfocus = () => { if (input.value.trim() && !cardsState.pokemon) drawSuggest(); };
    input.onkeydown = (e) => {
      const items = sug.querySelectorAll(".sug-item");
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!items.length) return;
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items.forEach((el, i) => el.classList.toggle("active", i === active));
        items[active].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Escape") sug.classList.add("hidden");
    };
    sug.onclick = (e) => { const b = e.target.closest("[data-pick]"); if (b) pick(hits[+b.dataset.pick]); };
    document.addEventListener("click", function closeSug(e) {
      if (!document.body.contains(sug)) { document.removeEventListener("click", closeSug); return; }
      if (!e.target.closest(".search-wrap")) sug.classList.add("hidden");
    });
    document.getElementById("card-form").onsubmit = (e) => {
      e.preventDefault();
      if (active >= 0 && hits[active]) return pick(hits[active]);
      const q = input.value.trim(); if (!q) return;
      const exact = (pokedex || []).find((p) => p.name.toLowerCase() === q.toLowerCase());
      if (exact) return pick(exact);
      sug.classList.add("hidden");
      cardsState.pokemon = null; cardsState.q = q;
      runText(q);
    };

    const box = document.getElementById("card-results");
    const seq = renderSeq;
    const showResults = (groups, title) => {
      if (seq !== renderSeq || !document.body.contains(box)) return;
      const total = groups.reduce((s, g) => s + g.cards.length, 0);
      const multi = langs.length > 1;
      box.innerHTML = `<div class="results-head"><b>${esc(title)}</b> <span class="muted small">${total} card${total === 1 ? "" : "s"}</span></div>` +
        groups.map((g) => g.error
          ? `<h3 class="era">${esc(langName(g.lang))}</h3><div class="panel muted small">Couldn't load ${esc(langName(g.lang))} cards.</div>`
          : `<h3 class="era">${esc(langName(g.lang))}${g.name ? " · " + esc(g.name) : ""} <span class="muted">· ${g.cards.length}</span></h3>` +
            (g.cards.length ? `<div class="grid">${g.cards.map((c) => tile(g.lang, c, { showLang: multi })).join("")}</div>` : `<div class="muted small">None found.</div>`)
        ).join("");
    };
    async function fetchLang(l, name, filterPk) {
      const [cards, sets] = await Promise.all([api("/" + l + "/cards?name=" + encodeURIComponent(name), 36e5), loadSets(l).catch(() => ({ index: {} }))]);
      let list = (cards || []);
      if (filterPk) list = list.filter((c) => nameHasPokemon(c.name || "", name));
      list = list.map((c) => Object.assign({}, c, { lang: l, setId: setIdFromCardId(c.id), setName: (sets.index[setIdFromCardId(c.id)] || {}).name || "" })).reverse();
      remember(l, list);
      return list;
    }
    async function runPokemon(p) {
      box.innerHTML = `<div class="spinner">Finding every ${esc(p.name)} card…</div>`;
      let names = {};
      try { names = await localNames(p.id); } catch (e) {}
      const groups = await Promise.all(langs.map(async (l) => {
        const name = names[l] || p.name;
        try { return { lang: l, name: name !== p.name ? name : "", cards: await fetchLang(l, name, true) }; }
        catch (e) { return { lang: l, error: true, cards: [] }; }
      }));
      showResults(groups, `${p.name} #${String(p.id).padStart(3, "0")}`);
    }
    async function runText(q) {
      box.innerHTML = `<div class="spinner">Searching…</div>`;
      const groups = await Promise.all(langs.map(async (l) => {
        try { return { lang: l, cards: await fetchLang(l, q, false) }; } catch (e) { return { lang: l, error: true, cards: [] }; }
      }));
      showResults(groups, `“${q}”`);
    }

    // show last search again, or quick links to ticked sets
    if (cardsState.pokemon) runPokemon(cardsState.pokemon);
    else if (cardsState.q.trim()) runText(cardsState.q.trim());
    else box.innerHTML = watchedQuickLinks(state.lang);
    loadPokedex().catch(() => {}); // warm up the name list
  }
  function watchedQuickLinks(lang) {
    const w = watchedList(lang);
    if (!w.length) return `<div class="panel muted">Tip: tick sets in <a href="#sets">Sets</a> and they'll show up here for quick access.</div>`;
    return `<h2>Your ticked sets</h2><div class="panel">${w.map((id) => `<div class="list-item"><a class="grow" href="#cards?set=${encodeURIComponent(id)}">${esc(id)}</a><span class="muted small">${ownedInSet(lang, id)} owned</span></div>`).join("")}</div>`;
  }
  async function viewSetCards(lang, setId) {
    $view.innerHTML = `<div class="spinner">Loading set…</div>`;
    const seq = renderSeq;
    let set;
    try { set = await api("/" + lang + "/sets/" + encodeURIComponent(setId), 864e5); }
    catch (e) {
      if (seq !== renderSeq) return;
      $view.innerHTML = `<a href="#sets" class="small">← All sets</a>${langSwitch()}
        <div class="panel"><b>This set isn't available in ${esc(langName(lang))}.</b>
        <div class="muted small">Japanese, Korean and Chinese have their own sets. Pick another language above, or go back to <a href="#sets">Sets</a>.</div></div>`;
      return;
    }
    if (seq !== renderSeq) return;
    const cards = (set.cards || []).map((c) => Object.assign({}, c, { setId, setName: set.name }));
    remember(lang, cards, set.name);
    const total = (set.cardCount && set.cardCount.total) || cards.length;
    const draw = () => {
      const have = ownedInSet(lang, setId);
      const shown = cardsState.missingOnly ? cards.filter((c) => !state.owned[keyOf(lang, c.id)]) : cards;
      const watched = watchedList(lang).includes(setId);
      $view.innerHTML = `<a href="#sets" class="small">← All sets</a>
        <h1>${esc(set.name)}</h1>
        ${langSwitch()}
        <p class="sub">${esc((set.serie && set.serie.name) || "")} ${set.releaseDate ? "· " + esc(set.releaseDate) : ""} · ${have}/${total} owned</p>
        <div class="progress" style="margin-bottom:12px"><span style="width:${total ? Math.round((have / total) * 100) : 0}%"></span></div>
        <div class="chips">
          <button class="chip ${cardsState.missingOnly ? "on" : ""}" id="miss">Missing only</button>
          <button class="chip ${watched ? "on" : ""}" id="watch">${watched ? "✓ Watching" : "Watch set"}</button>
        </div>
        <div class="grid">${shown.map((c) => tile(lang, c, { dimMissing: true })).join("")}</div>`;
      document.getElementById("miss").onclick = () => { cardsState.missingOnly = !cardsState.missingOnly; draw(); };
      document.getElementById("watch").onclick = () => {
        const w = new Set(watchedList(lang)); watched ? w.delete(setId) : w.add(setId);
        state.watched[lang] = [...w]; save(); draw();
      };
    };
    draw();
  }

  // ============================================================
  //  VIEW: Owned (+ master sets)
  //  Search works across languages using the Pokédex number,
  //  so "Charizard" also finds Glurak, Dracaufeu and リザードン.
  // ============================================================
  let ownedFilter = "";
  const dexLookupCache = {};
  // Find Pokédex numbers for a search word by asking the card database
  async function dexIdsFor(q) {
    const key = q.toLowerCase();
    if (dexLookupCache[key]) return dexLookupCache[key];
    const langs = ["en"].concat(state.langs.filter((l) => l !== "en"));
    const found = new Set();
    for (const l of langs) {
      let brief = [];
      try { brief = await api("/" + l + "/cards?name=" + encodeURIComponent(q), 864e5); } catch (e) { continue; }
      // look at a few matches; skip tag-team cards that have two Pokémon
      for (const c of (brief || []).slice(0, 4)) {
        try {
          const d = await api("/" + l + "/cards/" + encodeURIComponent(c.id), 6048e5);
          if (Array.isArray(d.dexId) && d.dexId.length === 1) found.add(d.dexId[0]);
        } catch (e) {}
      }
      if (found.size) break;
    }
    return (dexLookupCache[key] = [...found]);
  }
  // Fill in Pokédex numbers for owned cards saved before this feature
  let backfillRunning = false;
  async function backfillDex(onDone) {
    if (backfillRunning) return;
    const todo = Object.values(state.owned).filter((c) => c.dexId === undefined);
    if (!todo.length) return;
    backfillRunning = true;
    let i = 0, changed = 0;
    const worker = async () => {
      while (i < todo.length) {
        const c = todo[i++];
        try {
          const d = await api("/" + c.lang + "/cards/" + encodeURIComponent(c.id), 6048e5);
          const o = state.owned[keyOf(c.lang, c.id)];
          if (o) { o.dexId = d.dexId || []; if (d.rarity && !o.rarity) o.rarity = d.rarity; changed++; }
        } catch (e) {}
      }
    };
    await Promise.all([1, 2, 3, 4].map(worker));
    backfillRunning = false;
    if (changed) { save(); onDone && onDone(); }
  }

  async function viewOwned() {
    const all = () => Object.values(state.owned).sort((a, b) => (b.added || 0) - (a.added || 0));
    const list0 = all();
    const totalQty = list0.reduce((s, c) => s + c.qty, 0);
    const value = list0.reduce((s, c) => s + (c.priceKr || 0) * c.qty, 0);
    $view.innerHTML = `<h1>Owned</h1>
      <div class="stats">
        <div class="stat"><b>${list0.length}</b><span>different cards</span></div>
        <div class="stat"><b>${totalQty}</b><span>cards in total</span></div>
        <div class="stat"><b>${kr(value)}</b><span>estimated value</span></div>
      </div>
      <h2>Master sets</h2><div id="masters" class="panel"><div class="muted small">Loading…</div></div>
      <h2>All owned cards</h2>
      <input type="search" id="own-q" placeholder="Search any language, e.g. Charizard…" value="${esc(ownedFilter)}" style="margin-bottom:8px">
      <p id="own-info" class="muted small" style="margin:0 0 10px"></p>
      <div id="own-grid"></div>`;
    const seq = renderSeq;
    let dexSet = new Set();
    const drawGrid = () => {
      if (seq !== renderSeq || !document.getElementById("own-grid")) return;
      const q = ownedFilter.toLowerCase().trim();
      const cards = all();
      // name matches also tell us which Pokédex numbers to include
      const nameHits = cards.filter((c) => q && (c.name + " " + c.setName).toLowerCase().includes(q));
      const dex = new Set(dexSet);
      nameHits.forEach((c) => { if (Array.isArray(c.dexId) && c.dexId.length === 1) dex.add(c.dexId[0]); });
      const list = !q ? cards : cards.filter((c) => nameHits.includes(c) || (Array.isArray(c.dexId) && c.dexId.some((n) => dex.has(n))));
      const langsIn = new Set(list.map((c) => c.lang));
      const multi = new Set(cards.map((c) => c.lang)).size > 1;
      document.getElementById("own-info").textContent = q ? `${list.length} card${list.length === 1 ? "" : "s"} found${langsIn.size ? " in " + [...langsIn].map(langName).join(", ") : ""}` : "";
      document.getElementById("own-grid").innerHTML = list.length
        ? `<div class="grid">${list.map((c) => tile(c.lang, c, { showLang: multi })).join("")}</div>`
        : cards.length ? `<div class="panel muted">No owned cards match “${esc(ownedFilter)}”.</div>`
        : `<div class="panel muted">No owned cards yet. Find cards in <a href="#cards">Cards</a> and tap “+ Owned”.</div>`;
    };
    let searchToken = 0;
    const runSearch = () => {
      dexSet = new Set();
      drawGrid(); // quick name matches straight away
      const q = ownedFilter.trim();
      const token = ++searchToken;
      if (q.length < 3) return;
      clearTimeout(runSearch._t);
      runSearch._t = setTimeout(async () => {
        const ids = await dexIdsFor(q);
        if (token !== searchToken) return;
        dexSet = new Set(ids);
        drawGrid();
      }, 350);
    };
    runSearch();
    document.getElementById("own-q").oninput = (e) => { ownedFilter = e.target.value; runSearch(); };
    backfillDex(drawGrid);
    // master-set progress for every ticked set in every language
    const rows = [];
    for (const lang of Object.keys(state.watched)) {
      const ids = state.watched[lang] || [];
      if (!ids.length) continue;
      let idx = {};
      try { idx = (await loadSets(lang)).index; } catch (e) {}
      ids.forEach((id) => {
        const s = idx[id] || { name: id, total: 0 };
        const have = ownedInSet(lang, id);
        const pct = s.total ? Math.round((have / s.total) * 100) : 0;
        rows.push({ html: `<div class="list-item"><div class="grow"><a href="#cards?set=${encodeURIComponent(id)}" data-setlang="${lang}">${esc(s.name)}</a> <span class="muted small">${esc(langName(lang))}</span>
          <div class="progress"><span style="width:${pct}%"></span></div></div><span class="small">${have}/${s.total || "?"}</span></div>`, pct });
      });
    }
    const m = document.getElementById("masters");
    if (seq !== renderSeq || !m) return;
    m.innerHTML = rows.length ? rows.sort((a, b) => b.pct - a.pct).map((r) => r.html).join("") : `<div class="muted small">Tick sets in <a href="#sets">Sets</a> to track master-set progress.</div>`;
    m.onclick = (e) => { const a = e.target.closest("[data-setlang]"); if (a && a.dataset.setlang !== state.lang) setActiveLang(a.dataset.setlang); };
  }

  // ============================================================
  //  VIEW: Binder – several binders, any size, drag & drop
  // ============================================================
  const BINDER_SIZES = [[2, 2], [2, 3], [3, 3], [3, 4], [4, 3], [4, 4], [5, 4]]; // columns × rows
  const snapFields = (c) => ({ id: c.id, lang: c.lang, name: c.name, img: c.img || c.image || "", num: c.num || c.localId || "", setId: c.setId || setIdFromCardId(c.id), setName: c.setName || "", dexId: c.dexId });
  function binderPlace(b, card, index) {
    const key = keyOf(card.lang, card.id);
    b.cards[key] = snapFields(Object.assign({}, b.cards[key] || {}, card));
    const per = b.cols * b.rows;
    if (index < 0) { index = 0; while (b.slots[index]) index++; }
    while (index >= b.pages * per) b.pages++;
    b.slots[index] = key;
    return index;
  }
  function binderCleanup(b) {
    const used = new Set(b.slots.filter(Boolean));
    Object.keys(b.cards).forEach((k) => { if (!used.has(k)) delete b.cards[k]; });
    while (b.slots.length && !b.slots[b.slots.length - 1]) b.slots.pop();
  }
  const lastUsed = (b) => { for (let i = b.slots.length - 1; i >= 0; i--) if (b.slots[i]) return i; return -1; };
  const activeBinder = () => state.binders.find((b) => b.id === state.activeBinder) || state.binders[0];

  // ---------- drag & drop (mouse + touch, installed once) ----------
  let dragCtx = null, drag = null;
  const dragPoint = (e) => { const t = e.changedTouches ? e.changedTouches[0] : e; return { x: t.clientX, y: t.clientY }; };
  function dragBegin(e, touch) {
    if (!dragCtx || drag || !e.target.closest) return;
    const el = e.target.closest("[data-drag]");
    if (!el || e.target.closest("[data-remove]")) return;
    if (!touch && e.button !== 0) return;
    const p = dragPoint(e);
    drag = { el, touch, x0: p.x, y0: p.y, x: p.x, y: p.y, started: false,
      from: { type: el.dataset.drag, key: el.dataset.key, idx: el.dataset.idx !== undefined ? +el.dataset.idx : null } };
    if (touch) drag.timer = setTimeout(() => { if (drag && !drag.started) dragStart(); }, 260); // hold to drag on phones
  }
  function dragStart() {
    drag.started = true;
    const r = drag.el.getBoundingClientRect();
    const g = drag.el.cloneNode(true);
    g.classList.add("drag-ghost");
    g.style.width = r.width + "px"; g.style.height = r.height + "px";
    document.body.appendChild(g);
    Object.assign(drag, { ghost: g, dx: drag.x0 - r.left, dy: drag.y0 - r.top });
    drag.el.classList.add("drag-src");
    document.body.classList.add("dragging");
    try { navigator.vibrate && navigator.vibrate(10); } catch (e) {}
    dragUpdate(); dragLoop();
  }
  function dragUpdate() {
    if (!drag || !drag.started) return;
    drag.ghost.style.transform = `translate(${drag.x - drag.dx}px, ${drag.y - drag.dy}px) rotate(3deg)`;
    const under = document.elementFromPoint(drag.x, drag.y);
    const pocket = under && under.closest("[data-pocket]");
    document.querySelectorAll(".pocket.over").forEach((p) => p !== pocket && p.classList.remove("over"));
    if (pocket) pocket.classList.add("over");
    drag.pocket = pocket ? +pocket.dataset.pocket : null;
    drag.inSpread = !!(under && under.closest("[data-spread]"));
    const flip = under && under.closest("[data-flip]");
    if (flip && !drag.flipT) drag.flipT = setTimeout(() => { if (drag) drag.flipT = null; dragCtx && dragCtx.onFlip(+flip.dataset.flip); }, 650);
    if (!flip && drag.flipT) { clearTimeout(drag.flipT); drag.flipT = null; }
  }
  function dragLoop() {
    if (!drag || !drag.started) return;
    if (drag.y < 70) window.scrollBy(0, -14); else if (drag.y > window.innerHeight - 70) window.scrollBy(0, 14);
    dragUpdate();
    requestAnimationFrame(dragLoop);
  }
  function dragMove(e) {
    if (!drag) return;
    const p = dragPoint(e); drag.x = p.x; drag.y = p.y;
    if (!drag.started) {
      const dist = Math.hypot(p.x - drag.x0, p.y - drag.y0);
      if (drag.touch) { if (dist > 10) { clearTimeout(drag.timer); drag = null; } } // it's a scroll
      else if (dist > 6) dragStart();
      return;
    }
    if (e.cancelable) e.preventDefault();
    dragUpdate();
  }
  function dragEnd(e) {
    if (!drag) return;
    const d = drag; drag = null;
    clearTimeout(d.timer); clearTimeout(d.flipT);
    if (d.started) {
      d.ghost.remove(); d.el.classList.remove("drag-src"); document.body.classList.remove("dragging");
      document.querySelectorAll(".pocket.over").forEach((p) => p.classList.remove("over"));
      if (e.cancelable) e.preventDefault();
      if (e.type !== "touchcancel" && dragCtx) dragCtx.onDrop(d.from, d.pocket, d.inSpread);
    } else if (e.type !== "touchcancel" && dragCtx) {
      if (d.touch && e.cancelable) e.preventDefault();
      dragCtx.onTap(d.from);
    }
  }
  document.addEventListener("mousedown", (e) => dragBegin(e, false));
  document.addEventListener("mousemove", dragMove);
  document.addEventListener("mouseup", dragEnd);
  document.addEventListener("touchstart", (e) => dragBegin(e, true), { passive: true });
  document.addEventListener("touchmove", dragMove, { passive: false });
  document.addEventListener("touchend", dragEnd, { passive: false });
  document.addEventListener("touchcancel", dragEnd);
  document.addEventListener("contextmenu", (e) => { if (e.target.closest && e.target.closest("[data-drag]")) e.preventDefault(); });
  document.addEventListener("dragstart", (e) => { if (e.target.closest && e.target.closest("[data-drag]")) e.preventDefault(); });

  // ---------- the page ----------
  const binderUi = { page: 0, tab: "mine", q: "", findQ: "", found: [], selected: null };
  function viewBinder() {
    const b = activeBinder();
    const per = b.cols * b.rows;
    // each binder remembers its own "Find any card" languages
    const bLangs = () => { if (!Array.isArray(b.langs) || !b.langs.length) b.langs = ["en"]; return b.langs; };
    const perView = () => (window.innerWidth >= 900 ? 2 : 1);
    const listSnaps = {};
    $view.innerHTML = `<h1>Binders</h1>
      <div class="binder-bar">
        ${state.binders.map((x) => `<button class="lchip ${x.id === b.id ? "on" : ""}" data-pick-binder="${esc(x.id)}"><span class="dot" style="background:${esc(x.color)}"></span>${esc(x.name)}</button>`).join("")}
        <button class="lchip" id="new-binder">+ New binder</button>
      </div>
      <div id="spread-wrap"></div>
      <h2>Add cards</h2>
      <p class="muted small" id="bl-hint"></p>
      <div class="chips">
        <button class="chip ${binderUi.tab === "mine" ? "on gold" : ""}" data-tab="mine">My cards</button>
        <button class="chip ${binderUi.tab === "find" ? "on gold" : ""}" data-tab="find">Find any card</button>
      </div>
      ${binderUi.tab === "find" ? `
      <div class="chip-scroller">
        <button class="arrow" data-bscroll="-1" aria-label="Scroll left">‹</button>
        <div class="chip-row" id="bl-langs">
          ${CFG.languages.map((l) => `<button class="lchip ${bLangs().includes(l.code) ? "on" : ""}" data-bl="${l.code}">${bLangs().includes(l.code) ? "✓ " : ""}${esc(l.name)}</button>`).join("")}
        </div>
        <button class="arrow" data-bscroll="1" aria-label="Scroll right">›</button>
      </div>
      <p class="chosen">Chosen: ${bLangs().map((c) => esc(langName(c))).join(", ")}</p>` : ""}
      <form id="bl-form" class="row" style="margin-bottom:8px" autocomplete="off">
        <input type="search" id="bl-q" style="flex:1" placeholder="${binderUi.tab === "mine" ? "Search your cards in any language, e.g. Charizard" : "Search a Pokémon or card name"}" value="${esc(binderUi.tab === "mine" ? binderUi.q : binderUi.findQ)}">
        ${binderUi.tab === "find" ? `<button class="btn primary">Search</button>` : ""}
      </form>
      <p id="bl-info" class="muted small" style="margin:0 0 8px"></p>
      <div id="bl-list" data-droplist></div>`;

    const drawSpread = () => {
      const pv = perView();
      binderUi.page = Math.max(0, Math.min(binderUi.page, b.pages - 1));
      const start = Math.floor(binderUi.page / pv) * pv;
      const occ = {}, faded = {};
      b.slots.forEach((k, i) => { if (!k) return; occ[k] = (occ[k] || 0) + 1; if (occ[k] > ((state.owned[k] && state.owned[k].qty) || 0)) faded[i] = true; });
      const filled = b.slots.filter(Boolean).length, missing = Object.keys(faded).length;
      const pages = [];
      for (let pg = start; pg < Math.min(start + pv, b.pages); pg++) {
        pages.push(`<div class="bpage"><div class="bpage-no">Page ${pg + 1}</div>
          <div class="bgrid" style="grid-template-columns:repeat(${b.cols},1fr)">
          ${Array.from({ length: per }, (_, j) => {
            const i = pg * per + j, k = b.slots[i], c = k && b.cards[k];
            if (!c) return `<div class="pocket" data-pocket="${i}"></div>`;
            const img = cardImg(c.img);
            return `<div class="pocket" data-pocket="${i}"><div class="pcard ${faded[i] ? "faded" : ""} ${binderUi.selected ? "" : ""}" data-drag="slot" data-key="${esc(k)}" data-idx="${i}" title="${esc(c.name)}">
              ${cardPic(c, c.lang, "low", 'draggable="false"')}
              <button class="pocket-x" data-remove="${i}" aria-label="Remove">×</button></div></div>`;
          }).join("")}</div></div>`);
      }
      document.getElementById("spread-wrap").innerHTML = `
        <div class="binder-head" style="--bc:${esc(b.color)}">
          <div><b>${esc(b.name)}</b><div class="muted small">${b.cols}×${b.rows} · ${b.pages} pages · ${filled} card${filled === 1 ? "" : "s"}${missing ? ` · <span class="gold-text">${missing} not owned yet</span>` : ""}</div></div>
          <button class="btn sm" id="edit-binder">✎ Edit</button>
        </div>
        <div class="binder-nav">
          <button class="arrow" data-flip="-1" ${start === 0 ? "disabled" : ""}>‹</button>
          <span class="muted small">${pv === 2 && start + 1 < b.pages ? `Pages ${start + 1}–${start + 2}` : `Page ${start + 1}`} of ${b.pages}</span>
          <button class="arrow" data-flip="1" ${start + pv >= b.pages ? "disabled" : ""}>›</button>
          <button class="btn sm" id="add-page">+ Page</button>
        </div>
        <div class="spread" data-spread style="--bc:${esc(b.color)}">${pages.join("")}</div>`;
      document.getElementById("edit-binder").onclick = () => binderForm(b);
      document.getElementById("add-page").onclick = () => { b.pages++; binderUi.page = b.pages - 1; save(); drawSpread(); };
      $view.querySelectorAll("[data-flip]").forEach((x) => (x.onclick = () => flip(+x.dataset.flip)));
    };
    const flip = (dir) => { const pv = perView(); const n = binderUi.page + dir * pv; if (n < 0 || n >= b.pages) return; binderUi.page = n; drawSpread(); };

    const inBinder = (k) => b.slots.filter((x) => x === k).length;
    const tileFor = (c) => {
      const k = keyOf(c.lang, c.id);
      listSnaps[k] = c;
      const own = state.owned[k], n = inBinder(k), img = cardImg(c.img || c.image);
      return `<div class="ltile ${own ? "" : "faded"} ${binderUi.selected === k ? "picked" : ""}" data-drag="list" data-key="${esc(k)}">
        ${cardPic(c, c.lang, "low", 'draggable="false" loading="lazy"')}
        ${own ? `<span class="badge">×${own.qty}</span>` : ""}
        <span class="badge lang">${esc(langShort(c.lang))}</span>
        <div class="cap">${esc(c.name)}</div>
        <div class="cap muted">${n ? `In binder: ${n}` : "&nbsp;"}</div></div>`;
    };
    let dexSet = new Set(), token = 0;
    const drawList = () => {
      const box = document.getElementById("bl-list"); if (!box) return;
      const info = document.getElementById("bl-info");
      let list;
      if (binderUi.tab === "mine") {
        const q = binderUi.q.toLowerCase().trim();
        const cards = Object.values(state.owned).sort((a, c) => (c.added || 0) - (a.added || 0));
        const hits = cards.filter((c) => q && (c.name + " " + c.setName).toLowerCase().includes(q));
        const dex = new Set(dexSet);
        hits.forEach((c) => { if (Array.isArray(c.dexId) && c.dexId.length === 1) dex.add(c.dexId[0]); });
        list = !q ? cards : cards.filter((c) => hits.includes(c) || (Array.isArray(c.dexId) && c.dexId.some((n) => dex.has(n))));
        info.textContent = q ? `${list.length} of your cards` : "";
        box.innerHTML = list.length ? `<div class="lgrid">${list.map(tileFor).join("")}</div>` : `<div class="panel muted">${cards.length ? "No owned cards match." : "You don't own any cards yet – try “Find any card”."}</div>`;
      } else {
        list = binderUi.found;
        box.innerHTML = list.length ? `<div class="lgrid">${list.map(tileFor).join("")}</div>` : binderUi.findQ ? "" : `<div class="panel muted small">Search any card to plan your binder – cards you don't own show faded.</div>`;
      }
      document.getElementById("bl-hint").innerHTML = binderUi.selected
        ? `Now tap a pocket for <b>${esc((listSnaps[binderUi.selected] || {}).name || "this card")}</b>. <a href="#" id="cancel-pick">Cancel</a>`
        : `Drag a card into a pocket (on a phone: hold, then drag) – or tap a card, then tap a pocket. Drag a card out of the binder to remove it.`;
      const cp = document.getElementById("cancel-pick"); if (cp) cp.onclick = (e) => { e.preventDefault(); binderUi.selected = null; drawList(); };
    };
    const runMine = () => {
      dexSet = new Set(); drawList();
      const q = binderUi.q.trim(), t = ++token;
      if (q.length < 3) return;
      clearTimeout(runMine._t);
      runMine._t = setTimeout(async () => { const ids = await dexIdsFor(q); if (t === token) { dexSet = new Set(ids); drawList(); } }, 350);
    };
    const runFind = async () => {
      const q = binderUi.findQ.trim(); if (!q) return;
      const info = document.getElementById("bl-info");
      info.textContent = "Searching…";
      let pk = null, names = {};
      try { pk = (await loadPokedex()).find((p) => p.name.toLowerCase() === q.toLowerCase()) || null; } catch (e) {}
      if (pk) { try { names = await localNames(pk.id); } catch (e) {} }
      const groups = await Promise.all(bLangs().map(async (l) => {
        const name = (pk && names[l]) || q;
        try {
          const [cards, sets] = await Promise.all([api("/" + l + "/cards?name=" + encodeURIComponent(name), 36e5), loadSets(l).catch(() => ({ index: {} }))]);
          return (cards || []).filter((c) => !pk || nameHasPokemon(c.name || "", name)).reverse()
            .map((c) => ({ id: c.id, lang: l, name: c.name, img: c.image || "", num: c.localId, setId: setIdFromCardId(c.id), setName: (sets.index[setIdFromCardId(c.id)] || {}).name || "" }));
        } catch (e) { return []; }
      }));
      binderUi.found = [].concat(...groups).slice(0, 300);
      if (!document.body.contains(info)) return;
      info.textContent = `${binderUi.found.length} cards found`;
      drawList();
    };

    // binder picker, new binder, tabs, search
    $view.querySelectorAll("[data-pick-binder]").forEach((x) => (x.onclick = () => { state.activeBinder = x.dataset.pickBinder; binderUi.page = 0; binderUi.found = []; save(); viewBinder(); }));
    document.getElementById("new-binder").onclick = () => binderForm(null);
    $view.querySelectorAll("[data-tab]").forEach((x) => (x.onclick = () => { binderUi.tab = x.dataset.tab; binderUi.selected = null; viewBinder(); }));
    const qIn = document.getElementById("bl-q");
    qIn.oninput = () => { if (binderUi.tab === "mine") { binderUi.q = qIn.value; runMine(); } else binderUi.findQ = qIn.value; };
    document.getElementById("bl-form").onsubmit = (e) => { e.preventDefault(); if (binderUi.tab === "find") runFind(); };
    const blRow = document.getElementById("bl-langs");
    if (blRow) {
      blRow.onclick = (e) => {
        const x = e.target.closest("[data-bl]"); if (!x) return;
        const code = x.dataset.bl;
        let ls = bLangs().slice();
        if (ls.includes(code)) { if (ls.length === 1) { toast("Keep at least one language"); return; } ls = ls.filter((c) => c !== code); }
        else ls = CFG.languages.map((l) => l.code).filter((c) => c === code || ls.includes(c));
        b.langs = ls; binderUi.found = []; save();
        const sl = blRow.scrollLeft, y = window.scrollY;
        viewBinder();
        document.getElementById("bl-langs").scrollLeft = sl; window.scrollTo(0, y);
      };
      $view.querySelectorAll("[data-bscroll]").forEach((x) => (x.onclick = () => blRow.scrollBy({ left: 240 * +x.dataset.bscroll, behavior: "smooth" })));
    }

    // taps: remove button, empty pocket while a card is picked
    document.getElementById("spread-wrap").onclick = (e) => {
      const rm = e.target.closest("[data-remove]");
      if (rm) { b.slots[+rm.dataset.remove] = null; binderCleanup(b); save(); drawSpread(); drawList(); return; }
      const pocket = e.target.closest("[data-pocket]");
      if (pocket && binderUi.selected && !e.target.closest("[data-drag]")) placeSelected(+pocket.dataset.pocket);
    };
    const placeSelected = (idx) => {
      const c = listSnaps[binderUi.selected]; if (!c) return;
      binderPlace(b, c, idx); binderUi.selected = null; save(); drawSpread(); drawList();
    };
    dragCtx = {
      onTap(from) {
        if (from.type === "list") { binderUi.selected = binderUi.selected === from.key ? null : from.key; drawList(); }
        else if (from.type === "slot") {
          if (binderUi.selected) placeSelected(from.idx);
          else { const c = b.cards[from.key]; if (c) showCard(c.lang, c.id, c); }
        }
      },
      onDrop(from, pocket, inSpread) {
        if (from.type === "list") {
          if (pocket === null) return;
          const c = listSnaps[from.key]; if (!c) return;
          binderPlace(b, c, pocket);
        } else if (from.type === "slot") {
          if (pocket === null) { if (inSpread) return; b.slots[from.idx] = null; toast("Removed from binder"); }
          else if (pocket !== from.idx) { const t = b.slots[pocket] || null; b.slots[pocket] = b.slots[from.idx]; b.slots[from.idx] = t; }
          else return;
        }
        binderCleanup(b); save(); drawSpread(); drawList();
      },
      onFlip: flip
    };
    drawSpread();
    if (binderUi.tab === "mine") runMine(); else { drawList(); if (binderUi.findQ && !binderUi.found.length) runFind(); }
    window.onresize = () => { if (current === "binder") drawSpread(); };
  }

  function binderForm(b) {
    const isNew = !b;
    const d = b || { name: "", color: BINDER_COLORS[state.binders.length % BINDER_COLORS.length], cols: 3, rows: 3, pages: 4, slots: [] };
    const minPages = (cols, rows) => Math.max(1, Math.ceil((lastUsed(d) + 1) / (cols * rows)));
    openModal(`<h2 style="margin-top:0">${isNew ? "New binder" : "Edit binder"}</h2>
      <form id="bf">
        <label class="field">Name<input type="text" name="name" required value="${esc(d.name)}" placeholder="e.g. Charizard binder"></label>
        <div class="field">Colour<div class="swatches">${BINDER_COLORS.map((c) => `<label class="swatch" style="background:${c}"><input type="radio" name="color" value="${c}" ${d.color === c ? "checked" : ""}></label>`).join("")}</div></div>
        <div class="row">
          <label class="field grow">Pocket size (columns × rows)<select name="size">${BINDER_SIZES.map(([c, r]) => `<option value="${c}x${r}" ${d.cols === c && d.rows === r ? "selected" : ""}>${c}×${r} – ${c * r} per page</option>`).join("")}</select></label>
          <label class="field grow">Pages<input type="number" name="pages" min="1" max="200" value="${d.pages}"></label>
        </div>
        ${isNew ? "" : `<p class="muted small">Changing the size keeps your cards in the same order and adds pages if needed.</p>`}
        <div class="row"><button class="btn primary">${isNew ? "Create binder" : "Save"}</button>
        ${!isNew && state.binders.length > 1 ? `<button type="button" class="btn danger" id="bdel">Delete binder</button>` : ""}</div>
      </form>`);
    document.getElementById("bf").onsubmit = (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target).entries());
      const [cols, rows] = f.size.split("x").map(Number);
      const target = b || newBinder();
      Object.assign(target, { name: f.name.trim() || "Binder", color: f.color || target.color, cols, rows });
      target.pages = Math.max(minPages(cols, rows), Math.min(200, +f.pages || 1));
      if (isNew) { state.binders.push(target); state.activeBinder = target.id; binderUi.page = 0; }
      save(); closeModal();
    };
    const del = document.getElementById("bdel");
    if (del) del.onclick = () => {
      if (!confirm(`Delete “${b.name}”? Your owned cards are not affected.`)) return;
      state.binders = state.binders.filter((x) => x.id !== b.id);
      state.activeBinder = state.binders[0].id; save(); closeModal();
    };
  }

  // ============================================================
  //  VIEW: Wants – max price, live prices, highlights, alerts
  // ============================================================
  // Cheapest price for one card from the card database (TCGdex):
  // Cardmarket lowest listing + TCGplayer market price, both in kr.
  function cardPriceOptions(card, w) {
    const out = [];
    const p = (card && card.pricing) || {};
    const cm = p.cardmarket;
    const cmLink = cm && cm.idProduct ? "https://www.cardmarket.com/en/Pokemon/Products?idProduct=" + cm.idProduct
      : "https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=" + encodeURIComponent(w.name);
    if (cm && cm.low != null) out.push({ source: "Cardmarket", price: cm.low * CFG.eurToDkk, url: cmUrl(cmLink, w.lang) });
    const tp = p.tcgplayer;
    if (tp) {
      let best = null;
      Object.keys(tp).forEach((variant) => { const o = tp[variant]; if (o && typeof o === "object" && o.marketPrice != null && (best == null || o.marketPrice < best)) best = o.marketPrice; });
      if (best != null) out.push({ source: "TCGplayer", price: best * CFG.usdToDkk, url: "https://www.tcgplayer.com/search/pokemon/product?q=" + encodeURIComponent(w.name) });
    }
    return { list: out.sort((a, b) => a.price - b.price), cmLink: cmUrl(cmLink, w.lang) };
  }
  const wantPriceCache = {}; // key -> { list, cmLink } (or null while loading)
  async function loadWantPrices(keys) {
    await Promise.all(keys.map(async (k) => {
      if (wantPriceCache[k] !== undefined) return;
      const w = state.wants[k]; if (!w) return;
      wantPriceCache[k] = null;
      try { wantPriceCache[k] = cardPriceOptions(await api("/" + w.lang + "/cards/" + encodeURIComponent(w.id), 864e5), w); }
      catch (e) { wantPriceCache[k] = { list: [], cmLink: cmUrl("https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=" + encodeURIComponent(w.name), w.lang) }; }
    }));
  }
  let wantsSort = "prio";
  function viewWants() {
    const order = { High: 0, Medium: 1, Low: 2 };
    const seq = renderSeq;
    const info = (k, c) => {
      const pr = wantPriceCache[k];
      const best = pr && pr.list[0] ? { price: pr.list[0].price, source: pr.list[0].source } : null;
      return { pr, best, under: !!(best && +c.maxKr > 0 && best.price <= +c.maxKr) };
    };
    const draw = () => {
      if (seq !== renderSeq) return;
      let list = Object.entries(state.wants);
      const sorters = {
        prio: (a, b) => (order[a[1].prio] - order[b[1].prio]) || (b[1].added - a[1].added),
        deals: (a, b) => {
          const A = info(...a), B = info(...b);
          if (A.under !== B.under) return A.under ? -1 : 1;
          const gap = (x, c) => (x.best && +c.maxKr > 0 ? x.best.price - +c.maxKr : 1e9);
          return gap(A, a[1]) - gap(B, b[1]);
        },
        price: (a, b) => ((info(...a).best || { price: 1e9 }).price - (info(...b).best || { price: 1e9 }).price)
      };
      list.sort(sorters[wantsSort] || sorters.prio);
      const underCount = list.filter(([k, c]) => info(k, c).under).length;
      const signedIn = !!Sync.user;
      $view.innerHTML = `<h1>Wants</h1><p class="sub">${list.length} cards you're hunting for. Add more from any card page. Set a max price to see when a card is a good deal.</p>
        ${underCount ? `<div class="deal-banner">🔔 ${underCount} wanted card${underCount === 1 ? " is" : "s are"} under your max right now</div>` : ""}
        ${sharePanelHtml()}
        ${list.length ? `<div class="row" style="margin-bottom:10px"><span class="muted small">Sort:</span>
          ${[["prio", "Priority"], ["deals", "Best deals"], ["price", "Price"]].map(([v, l]) => `<button class="chip ${wantsSort === v ? "on gold" : ""}" data-sort="${v}">${l}</button>`).join("")}</div>` : ""}
        ${!signedIn && list.length && Sync.configured() ? `<p class="muted small">Sign in (above) to get an email when a wanted card drops under your max.</p>` : ""}
        ${list.length ? list.map(([k, c]) => {
          const x = info(k, c);
          const line = x.pr === null || x.pr === undefined ? `<span class="muted">Checking price…</span>`
            : (+c.maxKr > 0 || x.best) ? watchLine(c.name, c.maxKr, x.best).replace("Type your price above.", "Set your max price.").replace("under your price", "under your max") || `No price found for this card.`
            : `No price found for this card.`;
          const use = x.best && Math.round(x.best.price) !== Math.round(+c.maxKr || 0) ? ` <button class="btn sm" data-use="${esc(k)}">Use ${kr(x.best.price)}</button>` : "";
          return `<div class="sealed-card want-card ${x.under ? "deal" : ""}">
            <div class="row" style="align-items:flex-start;flex-wrap:nowrap">
              ${cardPic(c, c.lang, "low", `class="thumb" data-card="${esc(c.id)}" data-lang="${esc(c.lang)}" style="cursor:pointer"`)}
              <div class="grow">
                <b>${esc(c.name)}</b> <span class="muted small">${esc(c.setName)} #${esc(c.num)} · ${esc(langName(c.lang))}</span>
                ${x.pr && x.pr.list.length ? `<div class="price-chips">${x.pr.list.map((p, i) => `<a class="pchip ${i === 0 ? "best" : ""}" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.source)} <b>${kr(p.price)}</b></a>`).join("")}</div>` : ""}
                <div class="watch-line ${x.under ? "good" : ""}">${line}${use}</div>
                <div class="row small" style="margin-top:8px">
                  <select data-k="${esc(k)}" data-f="prio" style="width:auto">${["High", "Medium", "Low"].map((p) => `<option ${c.prio === p ? "selected" : ""}>${p}</option>`).join("")}</select>
                  <input type="number" data-k="${esc(k)}" data-f="maxKr" placeholder="Max kr" value="${c.maxKr ?? ""}" style="width:110px">
                  <label class="switch-line"><input type="checkbox" data-k="${esc(k)}" data-f="alert" ${c.alert ? "checked" : ""} ${signedIn ? "" : "disabled"}> Email me</label>
                </div>
                <input type="text" data-k="${esc(k)}" data-f="note" placeholder="Note" value="${esc(c.note)}" class="small" style="margin-top:6px">
                <div class="row" style="margin-top:8px">
                  <a class="btn sm" target="_blank" rel="noopener" href="${esc((x.pr && x.pr.cmLink) || "#")}">Cardmarket${c.lang !== "en" ? " (" + esc(langName(c.lang)) + ")" : ""}</a>
                  <a class="btn sm" target="_blank" rel="noopener" href="${esc(ebaySearch(c.name + " " + (c.num || ""), c.lang))}">eBay</a>
                  <a class="btn sm" target="_blank" rel="noopener" href="${esc(dbaSearch(c.name, +c.maxKr, c.lang === "en" ? null : c.lang))}">DBA</a>
                  <button class="btn sm primary" data-got="${esc(k)}" style="margin-left:auto">Got it</button>
                  <button class="btn sm danger" data-del="${esc(k)}">Remove</button>
                </div>
              </div>
            </div></div>`;
        }).join("") : `<div class="panel muted">Nothing on your wants list yet.</div>`}`;
      $view.querySelectorAll("[data-sort]").forEach((b) => (b.onclick = () => { wantsSort = b.dataset.sort; draw(); }));
      wireSharePanel(draw);
      $view.querySelectorAll("[data-f]").forEach((el) => el.addEventListener("change", () => {
        const c = state.wants[el.dataset.k]; if (!c) return;
        const f = el.dataset.f;
        if (f === "alert") {
          if (el.checked && !(+c.maxKr > 0)) { el.checked = false; toast("Set your max price first"); return; }
          c.alert = el.checked;
        } else c[f] = f === "maxKr" ? (el.value === "" ? null : +el.value) : el.value;
        save(); if (f !== "note") draw();
      }));
      $view.querySelectorAll("[data-use]").forEach((b) => (b.onclick = () => {
        const c = state.wants[b.dataset.use]; const x = info(b.dataset.use, c);
        if (x.best) { c.maxKr = Math.round(x.best.price); save(); draw(); }
      }));
      $view.querySelectorAll("[data-got]").forEach((b) => b.addEventListener("click", () => {
        const c = state.wants[b.dataset.got]; delete state.wants[b.dataset.got];
        const { prio, note, maxKr, alert, ...card } = c; addOwned(card, 1); toast("Moved to Owned"); draw();
      }));
      $view.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => { delete state.wants[b.dataset.del]; save(); draw(); }));
    };
    draw();
    loadWantPrices(Object.keys(state.wants)).then(draw).catch(() => {});
  }

  // ============================================================
  //  SHARED WANTS – a read-only link to your wants list only
  // ============================================================
  let shareToken = null;
  // always the same settings object (filled in with defaults), so changes are never lost
  function shareSettings() {
    if (!state.share || typeof state.share !== "object") state.share = {};
    const d = { on: false, name: "", showMax: true, showNotes: true };
    Object.keys(d).forEach((k) => { if (state.share[k] === undefined) state.share[k] = d[k]; });
    return state.share;
  }
  const shareLink = (t) => location.origin + location.pathname + "#share?t=" + t;
  function shareSnapshot() {
    const sh = shareSettings(), order = { High: 0, Medium: 1, Low: 2 };
    const wants = Object.values(state.wants).sort((a, b) => (order[a.prio] - order[b.prio]) || ((b.added || 0) - (a.added || 0))).map((w) => {
      const o = { id: w.id, lang: w.lang, name: w.name, img: w.img || "", num: w.num || "", setName: w.setName || "", prio: w.prio || "Medium" };
      if (sh.showMax && +w.maxKr > 0) o.maxKr = +w.maxKr;
      if (sh.showNotes && w.note) o.note = String(w.note).slice(0, 300);
      return o;
    });
    return { v: 1, name: String(sh.name || "").slice(0, 60), wants };
  }
  async function pushShare() {
    if (!Sync.user || !Sync.client || !shareSettings().on) return;
    const { data, error } = await Sync.client.from("shared_wants")
      .upsert({ user_id: Sync.user.id, data: shareSnapshot(), updated_at: new Date().toISOString() }, { onConflict: "user_id" })
      .select("token").single();
    if (error) { console.error(error); return; }
    if (data) shareToken = data.token;
  }
  async function loadShareToken() {
    if (!Sync.user || !Sync.client) return null;
    const { data } = await Sync.client.from("shared_wants").select("token").eq("user_id", Sync.user.id).maybeSingle();
    shareToken = data ? data.token : null;
    return shareToken;
  }
  async function stopShare() {
    if (Sync.user && Sync.client) await Sync.client.from("shared_wants").delete().eq("user_id", Sync.user.id);
    shareToken = null;
  }
  const wantLine = (w, withMax) => `${w.name} – ${w.setName || "?"} #${w.num || "?"} (${langName(w.lang)})${withMax && +w.maxKr > 0 ? ` – max ${Math.round(+w.maxKr)} kr` : ""}`;
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); toast(okMsg || "Copied"); }
    catch (e) { prompt("Copy this:", text); }
  }
  // the share panel at the top of Wants
  function sharePanelHtml() {
    const sh = shareSettings();
    const count = Object.keys(state.wants).length;
    const copyBtn = `<button class="btn sm" data-share="text">Copy as text</button>`;
    if (!Sync.configured()) return count ? `<div class="panel small share-panel"><div class="row"><span class="grow">Share your wants list</span>${copyBtn}</div></div>` : "";
    if (!Sync.user) return `<div class="panel small share-panel"><div class="row"><span class="grow">Sign in to get a link to share your wants list.</span>${copyBtn}${GOOGLE_BTN}</div></div>`;
    if (!sh.on) return `<div class="panel small share-panel"><div class="row"><span class="grow"><b>Share your wants list</b> – friends get a read-only link. Nothing else from your account is shared.</span>
      ${copyBtn}<button class="btn sm primary" data-share="on">Share my wants list</button></div></div>`;
    return `<div class="panel small share-panel on">
      <div class="row"><b class="grow">🔗 Your wants list is shared</b><button class="btn sm danger" data-share="off">Stop sharing</button></div>
      <div class="row" style="margin-top:8px"><input type="text" readonly id="share-url" value="${esc(shareToken ? shareLink(shareToken) : "Making your link…")}" style="flex:1">
        <button class="btn sm primary" data-share="copy">Copy link</button>${copyBtn}</div>
      <div class="row" style="margin-top:8px">
        <label class="field" style="margin:0;flex:1;min-width:160px">Name shown on the list<input type="text" id="share-name" maxlength="60" placeholder="e.g. Daniel" value="${esc(sh.name)}"></label>
        <label class="switch-line"><input type="checkbox" id="share-max" ${sh.showMax ? "checked" : ""}> Show max prices</label>
        <label class="switch-line"><input type="checkbox" id="share-notes" ${sh.showNotes ? "checked" : ""}> Show notes</label>
        <button class="btn sm" data-share="new" title="Makes a new link – the old one stops working">New link</button>
      </div></div>`;
  }
  function wireSharePanel(redraw) {
    const sh = shareSettings();
    $view.querySelectorAll("[data-share]").forEach((b) => (b.onclick = async () => {
      const a = b.dataset.share;
      if (a === "text") {
        const lines = Object.values(state.wants).map((w) => wantLine(w, sh.showMax));
        return copyText((sh.name ? sh.name + "'s wants" : "My wants") + ":\n" + lines.join("\n"), "List copied");
      }
      if (a === "copy") return shareToken ? copyText(shareLink(shareToken), "Link copied") : null;
      if (a === "on") { sh.on = true; save(); await pushShare(); toast("Your wants list is shared"); return redraw(); }
      if (a === "off") { if (!confirm("Stop sharing? The link will stop working.")) return; sh.on = false; save(); await stopShare(); return redraw(); }
      if (a === "new") { if (!confirm("Make a new link? The old link will stop working.")) return; await stopShare(); await pushShare(); toast("New link made"); return redraw(); }
    }));
    const nm = document.getElementById("share-name"); if (nm) nm.onchange = () => { sh.name = nm.value.trim(); save(); };
    const mx = document.getElementById("share-max"); if (mx) mx.onchange = () => { sh.showMax = mx.checked; save(); };
    const nt = document.getElementById("share-notes"); if (nt) nt.onchange = () => { sh.showNotes = nt.checked; save(); };
    if (sh.on && Sync.user && !shareToken) loadShareToken().then((t) => { if (t) { const u = document.getElementById("share-url"); if (u) u.value = shareLink(t); } else pushShare().then(() => { const u = document.getElementById("share-url"); if (u && shareToken) u.value = shareLink(shareToken); }); });
  }

  // the page friends see when they open a shared link
  async function viewShare(params) {
    const t = params.get("t");
    $view.innerHTML = `<div class="spinner">Loading wants list…</div>`;
    const c = sbClient();
    if (!c || !/^[0-9a-f-]{36}$/i.test(t || "")) { $view.innerHTML = `<div class="panel">This link isn't valid.</div>`; return; }
    const { data, error } = await c.rpc("get_shared_wants", { p_token: t });
    if (error || !data || !data.data) { $view.innerHTML = `<h1>Wants list</h1><div class="panel">This wants list isn't shared any more, or the link is wrong.</div>`; return; }
    const d = data.data, wants = d.wants || [];
    const title = d.name ? `${esc(d.name)}'s wants` : "Wants list";
    const updated = data.updated_at ? new Date(data.updated_at).toLocaleDateString("da-DK", { day: "numeric", month: "short", year: "numeric" }) : "";
    const prioCls = { High: "high", Medium: "med", Low: "low" };
    $view.innerHTML = `<h1>${title}</h1>
      <p class="sub">${wants.length} card${wants.length === 1 ? "" : "s"} wanted${updated ? " · updated " + esc(updated) : ""}. Have one of these? Get in touch with ${d.name ? esc(d.name) : "the owner"}.</p>
      <div class="row" style="margin-bottom:12px"><button class="btn sm" id="shared-copy">Copy as text</button></div>
      ${wants.length ? `<div class="share-grid">${wants.map((w) => `<div class="share-card">
        <div class="card-tile" data-card="${esc(w.id)}" data-lang="${esc(w.lang)}">${cardPic(w, w.lang, "low", 'loading="lazy"')}<span class="badge prio ${prioCls[w.prio] || "med"}">${esc(w.prio || "")}</span></div>
        <div class="share-info"><b>${esc(w.name)}</b>
          <div class="muted small">${esc(w.setName)} #${esc(w.num)} · ${esc(langName(w.lang))}</div>
          ${w.maxKr ? `<div class="small">Max <b>${kr(w.maxKr)}</b></div>` : ""}
          ${w.note ? `<div class="small share-note">${esc(w.note)}</div>` : ""}
          <a class="btn sm" target="_blank" rel="noopener" style="margin-top:6px" href="${esc(cmUrl("https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=" + encodeURIComponent(w.name), w.lang))}">Cardmarket</a>
        </div></div>`).join("")}</div>` : `<div class="panel muted">This list is empty right now.</div>`}
      <p class="muted small" style="margin-top:18px">Made with <a href="./">Peick Pulls</a> – track your own Pokémon TCG collection.</p>`;
    document.getElementById("shared-copy").onclick = () => copyText((d.name ? d.name + "'s wants" : "Wants") + ":\n" + wants.map((w) => wantLine(w, true)).join("\n"), "List copied");
  }

  // ============================================================
  //  VIEW: Profile (sign-in, sync, backup)
  // ============================================================
  function viewProfile() {
    const owned = Object.values(state.owned);
    let syncHtml;
    if (!Sync.configured()) {
      syncHtml = `<p>Sync isn't switched on yet, so everything is saved on this device only.</p>
        <p class="muted small">To sync across your phone, tablet and computer, follow “Turn on sync” in the README, then paste your Supabase URL and key into <code>js/config.js</code>.</p>`;
    } else if (!Sync.user) {
      syncHtml = `<p>Sign in to sync your collection across devices and get price alerts.</p>
        ${GOOGLE_BTN}
        <details class="email-alt"><summary class="small muted">No Google account? Get a sign-in link by email instead</summary>
          <form id="signin" class="row" style="margin-top:8px"><input type="email" id="email" required placeholder="you@example.com" style="flex:1"><button class="btn">Send link</button></form>
          <p id="signin-msg" class="small muted"></p>
        </details>`;
    } else {
      syncHtml = `<p>Signed in as <b>${esc(Sync.user.email)}</b></p>
        <p class="muted small">${Sync.lastSync ? "Last synced " + Sync.lastSync.toLocaleTimeString("da-DK") : "Not synced yet"}</p>
        <div class="row"><button class="btn" id="sync-now">Sync now</button><button class="btn danger" id="signout">Sign out</button></div>`;
    }
    $view.innerHTML = `<h1>Profile</h1>
      <div class="stats">
        <div class="stat"><b>${owned.length}</b><span>cards owned</span></div>
        <div class="stat"><b>${state.binders.reduce((n, b) => n + b.slots.filter(Boolean).length, 0)}</b><span>in binders</span></div>
        <div class="stat"><b>${Object.keys(state.wants).length}</b><span>wanted</span></div>
        <div class="stat"><b>${state.sealed.length}</b><span>sealed items</span></div>
      </div>
      <h2>Sync across devices</h2><div class="panel">${syncHtml}</div>
      <h2>Backup</h2>
      <div class="panel">
        <p class="small muted">Download your whole collection as a file, or load one back in. Good to do now and then.</p>
        <div class="row"><button class="btn" id="export">Download backup</button>
        <label class="btn">Load backup<input type="file" id="import" accept="application/json" hidden></label></div>
      </div>
      <h2>Reset</h2>
      <div class="panel"><button class="btn danger" id="reset">Clear everything on this device</button></div>`;
    const f = document.getElementById("signin");
    if (f) f.onsubmit = async (e) => {
      e.preventDefault();
      const msg = document.getElementById("signin-msg");
      msg.textContent = "Sending…";
      const err = await Sync.signIn(document.getElementById("email").value.trim());
      msg.textContent = err ? "Couldn't send: " + err.message : "Check your email and tap the link on this device.";
    };
    const sn = document.getElementById("sync-now"); if (sn) sn.onclick = async () => { await Sync.pull(); toast("Synced"); viewProfile(); };
    const so = document.getElementById("signout"); if (so) so.onclick = async () => { await Sync.signOut(); viewProfile(); };
    document.getElementById("export").onclick = () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "peick-pulls-backup-" + new Date().toISOString().slice(0, 10) + ".json";
      a.click();
    };
    document.getElementById("import").onchange = async (e) => {
      const file = e.target.files[0]; if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (data.v !== 1) throw new Error("Not a Peick Pulls backup");
        if (!confirm("Replace your current collection with this backup?")) return;
        replaceState(data); save(); toast("Backup loaded");
      } catch (err) { alert("Couldn't load that file: " + err.message); }
    };
    document.getElementById("reset").onclick = () => {
      if (!confirm("Clear everything on this device? (Synced data stays in your account.)")) return;
      localStorage.removeItem(STORE_KEY); state = blankState(); render(); toast("Cleared");
    };
  }

  // ============================================================
  //  VIEW: Sealed – products, target prices and email alerts
  //  Prices come from the "sealed_catalog" table, which the daily
  //  price job (scripts/price-job.mjs) fills from Cardmarket + TCGplayer.
  // ============================================================
  let sealedType = "All";
  const priceCache = {}; // catalog key -> row
  const ebayCache = {};  // product name (lower case) -> cheapest eBay listing
  const nameKey = (n) => String(n || "").toLowerCase().replace(/\s+/g, " ").trim();
  // Product language: "all" or a card language code. Products saved before this existed count as "all".
  const sLang = (s) => (s && s.langSet && s.lang ? s.lang : "all");
  const EBAY_WORD = { en: "english", ja: "japanese", ko: "korean", "zh-cn": "chinese", "zh-tw": "chinese", de: "german", fr: "french", it: "italian", es: "spanish", pt: "portuguese" };
  const DBA_WORD = { en: "engelsk", ja: "japansk", ko: "koreansk", "zh-cn": "kinesisk", "zh-tw": "kinesisk", de: "tysk", fr: "fransk", it: "italiensk", es: "spansk", pt: "portugisisk" };
  const CM_LANG = { en: 1, fr: 2, de: 3, es: 4, it: 5, "zh-cn": 6, ja: 7, pt: 8, ko: 10, "zh-tw": 11 }; // Cardmarket's language filter ids
  const cmUrl = (url, lang) => (url && CM_LANG[lang] ? url + (url.includes("?") ? "&" : "?") + "language=" + CM_LANG[lang] : url);
  const ebayKeyOf = (name, lang) => nameKey(name) + (lang && lang !== "all" ? "|" + lang : "");
  const langLabel = (lang) => (lang === "all" ? "All languages" : langName(lang));
  const ebaySearch = (q, lang) => "https://www.ebay.de/sch/i.html?_nkw=" + encodeURIComponent("pokemon " + q + (EBAY_WORD[lang] && lang !== "en" ? " " + EBAY_WORD[lang] : "")) + "&LH_BIN=1&LH_ItemCondition=1000";
  function sbClient() {
    if (Sync.client) return Sync.client;
    if (CFG.supabaseUrl && CFG.supabaseAnonKey && window.supabase) Sync.client = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { flowType: "pkce" } });
    return Sync.client;
  }
  function guessType(text) {
    const t = String(text || "").toLowerCase();
    if (/elite trainer|\betb\b/.test(t)) return "ETBs";
    if (/booster box|display|booster case/.test(t)) return "Boxes";
    if (/bundle/.test(t)) return "Bundles";
    if (/\btin\b/.test(t)) return "Tins";
    if (/blister|checklane|sleeved/.test(t)) return "Blisters";
    if (/booster|pack/.test(t)) return "Packs";
    return "Collections";
  }
  // DBA has no data access, so we open DBA's own search (with your max price) – from there
  // you can tap "Opret annonceagent" to get DBA's own email/push alerts for new listings.
  function guessFromProduct(r) {
    const byName = guessType(r.name);
    return byName !== "Collections" ? byName : guessType(r.category || r.name);
  }
  const dbaSearch = (q, maxKr, lang) => "https://www.dba.dk/recommerce/forsale/search?q=" + encodeURIComponent("pokemon " + q + (DBA_WORD[lang] ? " " + DBA_WORD[lang] : "")) + (maxKr > 0 ? "&price_to=" + Math.round(maxKr) : "") + "&sort=PRICE_ASC";
  // Best price for a catalog row: Cardmarket = lowest listing, TCGplayer = market price
  function bestOfRow(r) {
    if (!r) return null;
    if (r.source === "cardmarket") return r.low_dkk != null ? { price: +r.low_dkk, source: "Cardmarket", url: r.url } : null;
    const p = r.market_dkk != null ? r.market_dkk : r.low_dkk;
    return p != null ? { price: +p, source: "TCGplayer", url: r.url } : null;
  }
  function itemPrices(s) {
    const lang = sLang(s);
    const e = ebayCache[ebayKeyOf(s.name, lang)];
    const ebay = e && e.price_dkk != null ? { price: +e.price_dkk, source: "eBay", url: e.url } : null;
    const cmRow = priceCache[s.cm], tcgRow = priceCache[s.tcg];
    let cm = bestOfRow(cmRow), info = [];
    if (cm) cm.url = cmUrl(cm.url, lang);
    // Cardmarket's daily price mixes all languages – with one language chosen it's shown, but not used
    if (cm && lang !== "all") { info.push(Object.assign(cm, { info: "any language" })); cm = null; }
    const tcg = tcgRow && (lang === "all" || tcgRow.lang === lang) ? bestOfRow(tcgRow) : null;
    if (tcg && tcgRow.lang && tcgRow.lang !== "en") tcg.source = "TCGplayer";
    const list = [cm, tcg, ebay].filter(Boolean).sort((a, b) => a.price - b.price);
    return { list, info, best: list[0] || null, under: !!(list[0] && +s.target > 0 && list[0].price <= +s.target) };
  }
  const CAT_FIELDS = "key,source,name,lang,category,expansion,url,image,low_dkk,trend_dkk,market_dkk,updated_at";
  // Before the daily price job is set up, read Cardmarket's public price files straight
  // from the browser (if Cardmarket allows it). Saved on the device for a day.
  const CM_FILES = "https://downloads.s3.cardmarket.com/productCatalog";
  let cmDirect = null, cmDirectFailed = false;
  async function loadCmDirect() {
    if (!CFG.cardmarketInBrowser) return []; // Cardmarket blocks this today – prices come from the daily job instead
    if (cmDirect) return cmDirect;
    if (cmDirectFailed) return [];
    const hit = cacheGet("cm_sealed", 864e5);
    if (hit) return (cmDirect = hit);
    try {
      const [prod, guide] = await Promise.all([
        fetch(CM_FILES + "/productList/products_nonsingles_6.json").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
        fetch(CM_FILES + "/priceGuide/price_guide_6.json").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
      ]);
      const prices = new Map((guide.priceGuides || []).map((g) => [g.idProduct, g]));
      const when = guide.createdAt || new Date().toISOString();
      cmDirect = (prod.products || []).map((p) => {
        const g = prices.get(p.idProduct) || {};
        return { key: "cm:" + p.idProduct, source: "cardmarket", name: p.name, category: p.categoryName || null,
          url: "https://www.cardmarket.com/en/Pokemon/Products?idProduct=" + p.idProduct,
          low_dkk: g.low ? Math.round(g.low * CFG.eurToDkk * 100) / 100 : null,
          trend_dkk: g.trend ? Math.round(g.trend * CFG.eurToDkk * 100) / 100 : null, market_dkk: null, updated_at: when };
      });
      cacheSet("cm_sealed", cmDirect);
      return cmDirect;
    } catch (e) { cmDirectFailed = true; console.info("Cardmarket files can't be read from the browser:", e.message); return []; }
  }
  // Search the price list (Supabase first, Cardmarket files as a fallback)
  async function catalogSearch(q, limit) {
    const ws = q.toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.replace(/[%_]/g, ""));
    const c = sbClient();
    if (c) {
      const { data, error } = await c.from("sealed_catalog").select(CAT_FIELDS).ilike("name", "%" + ws.join("%") + "%").order("source").limit(limit);
      if (!error && data && data.length) return data;
    }
    const rows = await loadCmDirect();
    return rows.filter((r) => { const n = r.name.toLowerCase(); return ws.every((w) => n.includes(w)); })
      .sort((a, b) => a.name.length - b.name.length).slice(0, limit);
  }
  async function loadPrices(keys) {
    let need = keys.filter((k) => k && !priceCache[k]);
    if (!need.length) return;
    const c = sbClient();
    if (c) {
      const { data, error } = await c.from("sealed_catalog").select(CAT_FIELDS).in("key", need);
      if (!error) (data || []).forEach((r) => (priceCache[r.key] = r));
      need = need.filter((k) => !priceCache[k]);
    }
    if (need.some((k) => k.startsWith("cm:"))) {
      const rows = await loadCmDirect();
      rows.forEach((r) => { if (need.includes(r.key)) priceCache[r.key] = r; });
    }
  }
  // "Watching X for under Y kr. Cheapest now is Z kr at Cardmarket."
  function watchLine(name, target, best) {
    const t = +target > 0 ? +target : 0;
    if (!best) return t ? `Watching <b>${esc(name || "this product")}</b> for under <b>${kr(t)}</b>. No price found yet.` : "";
    const under = t && best.price <= t;
    const where = `<b>${kr(best.price)}</b> at ${esc(best.source)}`;
    if (!t) return `Cheapest now is ${where}. Type your price above.`;
    return `Watching <b>${esc(name || "this product")}</b> for under <b>${kr(t)}</b>. Cheapest now is ${where}${under ? ` – that's under your price ✓` : "."}`;
  }
  async function loadEbay(keys) {
    const c = sbClient();
    const need = [...new Set(keys.filter((n) => n && !(n in ebayCache)))];
    if (!c || !need.length) return;
    const { data, error } = await c.from("ebay_prices").select("query,price_dkk,title,url,updated_at").in("query", need);
    if (error) return;
    need.forEach((n) => (ebayCache[n] = null));
    (data || []).forEach((r) => (ebayCache[r.query] = r));
  }

  function viewSealed() {
    const types = ["All"].concat(CFG.sealedTypes);
    const list = state.sealed.filter((s) => sealedType === "All" || s.type === sealedType);
    const ownedValue = state.sealed.filter((s) => s.status === "Owned").reduce((a, s) => a + (s.price || 0) * (s.qty || 1), 0);
    const seq = renderSeq;
    const draw = () => {
      if (seq !== renderSeq) return;
      const underCount = state.sealed.filter((s) => itemPrices(s).under).length;
      const dates = Object.values(priceCache).map((r) => r.updated_at).filter(Boolean).sort();
      const priceDate = dates.length ? new Date(dates[dates.length - 1]).toLocaleDateString("da-DK", { day: "numeric", month: "short" }) : "";
      let alertInfo;
      if (!Sync.configured()) alertInfo = `Prices and email alerts start once sync and the daily price job are set up (README steps 3 and 5).`;
      else if (!Sync.user) alertInfo = `<div class="row"><span class="grow">Sign in to get an email when a product drops under your price.</span>${GOOGLE_BTN}</div>`;
      else alertInfo = `Email alerts go to <b>${esc(Sync.user.email)}</b>. Prices are checked once a day${priceDate ? ` (last: ${esc(priceDate)})` : ""}. <span id="pref-box"></span>`;
      $view.innerHTML = `<h1>Sealed</h1><p class="sub">Boxes, ETBs, bundles, tins and packs – owned, wanted or watched. Set your price and get an email when it drops under.</p>
        ${underCount ? `<div class="deal-banner">🔔 ${underCount} product${underCount === 1 ? " is" : "s are"} under your price right now</div>` : ""}
        <div class="stats">
          <div class="stat"><b>${state.sealed.filter((s) => s.status === "Owned").length}</b><span>owned items</span></div>
          <div class="stat"><b>${kr(ownedValue)}</b><span>owned value (what you paid)</span></div>
          <div class="stat"><b>${state.sealed.filter((s) => s.alert).length}</b><span>price alerts on</span></div>
        </div>
        <div class="panel small">${alertInfo}</div>
        <div class="chips">${types.map((t) => `<button class="chip ${sealedType === t ? "on gold" : ""}" data-type="${esc(t)}">${esc(t)}</button>`).join("")}</div>
        <div class="row" style="margin-bottom:12px"><button class="btn primary" id="add-sealed">+ Add product</button></div>
        ${list.length ? list.map((s) => {
          const pr = itemPrices(s);
          return `<div class="sealed-card ${pr.under ? "deal" : ""}">
            <div class="row" style="align-items:flex-start">
              <div class="grow"><b>${esc(s.name)}</b>
                <div class="muted small">${esc(s.type)}${s.set ? " · " + esc(s.set) : ""} · ${esc(langLabel(sLang(s)))}${s.shop ? " · " + esc(s.shop) : ""}</div></div>
              <span class="pill ${s.status === "Owned" ? "ok" : ""}">${esc(s.status)}${s.qty > 1 ? " ×" + s.qty : ""}</span>
            </div>
            ${pr.list.length || pr.info.length ? `<div class="price-chips">${pr.list.map((p, i) => `<a class="pchip ${i === 0 ? "best" : ""}" href="${esc(p.url || "#")}" target="_blank" rel="noopener">${esc(p.source)} <b>${kr(p.price)}</b></a>`).join("")}${pr.info.map((p) => `<a class="pchip info" href="${esc(p.url || "#")}" target="_blank" rel="noopener" title="Cardmarket's daily price includes every language, so it isn't used for your ${esc(langLabel(sLang(s)))} price. Tap to see only ${esc(langLabel(sLang(s)))} offers.">${esc(p.source)} ${kr(p.price)} <span>· ${esc(p.info)}</span></a>`).join("")}</div>`
              : (s.cm || s.tcg) ? `<div class="muted small" style="margin-top:6px">No price today.</div>` : ""}
            ${+s.target > 0 || pr.best ? `<div class="watch-line ${pr.under ? "good" : ""}">${watchLine(s.name, s.target, pr.best)}</div>` : ""}
            <div class="row small" style="margin-top:8px">
              ${s.alert ? `<span class="tag-alert">🔔 Email on</span>` : ""}
              ${s.price ? `<span class="muted">Paid ${kr(s.price)}</span>` : ""}
            </div>
            ${s.note ? `<div class="small" style="margin-top:6px">${esc(s.note)}</div>` : ""}
            <div class="row" style="margin-top:10px">
              ${s.cm && priceCache[s.cm] ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(cmUrl(priceCache[s.cm].url, sLang(s)))}">Cardmarket${sLang(s) !== "all" ? " (" + esc(langName(sLang(s))) + ")" : ""}</a>` : ""}
              ${s.tcg && priceCache[s.tcg] && priceCache[s.tcg].url ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(priceCache[s.tcg].url)}">TCGplayer</a>` : ""}
              <a class="btn sm" target="_blank" rel="noopener" href="${esc((ebayCache[ebayKeyOf(s.name, sLang(s))] && ebayCache[ebayKeyOf(s.name, sLang(s))].url) || ebaySearch(s.name, sLang(s)))}">eBay</a>
              <a class="btn sm" target="_blank" rel="noopener" href="${esc(dbaSearch(s.name, +s.target, sLang(s)))}" title="Opens DBA with your price as the max. Tap “Opret annonceagent” there to get DBA's own alerts.">DBA${+s.target > 0 ? " under " + kr(+s.target) : ""}</a>
              <button class="btn sm" data-edit="${esc(s.id)}" style="margin-left:auto">Edit</button>
            </div>
          </div>`;
        }).join("") : `<div class="panel muted">No products here yet. Tap “+ Add product”.</div>`}`;
      $view.querySelectorAll("[data-type]").forEach((b) => b.addEventListener("click", () => { sealedType = b.dataset.type; viewSealed(); }));
      document.getElementById("add-sealed").onclick = () => sealedForm();
      $view.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => sealedForm(state.sealed.find((s) => s.id === b.dataset.edit))));
      drawPrefs();
    };
    // email on/off switch for the whole account
    const drawPrefs = async () => {
      const box = document.getElementById("pref-box"); if (!box || !Sync.user) return;
      const c = sbClient();
      const { data } = await c.from("alert_prefs").select("email_alerts").eq("user_id", Sync.user.id).maybeSingle();
      const on = !data || data.email_alerts !== false;
      if (!document.body.contains(box)) return;
      box.innerHTML = `<label class="switch-line"><input type="checkbox" id="pref-on" ${on ? "checked" : ""}> Email alerts ${on ? "on" : "off"}</label>`;
      document.getElementById("pref-on").onchange = async (e) => {
        await c.from("alert_prefs").upsert({ user_id: Sync.user.id, email_alerts: e.target.checked });
        toast(e.target.checked ? "Email alerts on" : "Email alerts off"); drawPrefs();
      };
    };
    draw();
    Promise.all([loadPrices(state.sealed.flatMap((s) => [s.cm, s.tcg])), loadEbay(state.sealed.map((s) => ebayKeyOf(s.name, sLang(s))))]).then(draw).catch(() => {});
  }

  const SEALED_KINDS = [["Booster Box", "Boxes"], ["Booster Bundle", "Bundles"], ["Elite Trainer Box", "ETBs"], ["Booster Pack", "Packs"],
    ["Tin", "Tins"], ["Mini Tin", "Tins"], ["Blister", "Blisters"], ["3-Pack Blister", "Blisters"], ["Collection", "Collections"],
    ["Premium Collection", "Collections"], ["Build & Battle Box", "Collections"], ["Booster Display", "Boxes"]];
  let sealedSetCache = null;
  async function sealedSetNames() {
    if (sealedSetCache) return sealedSetCache;
    const names = new Set();
    try { (await loadSets("en")).groups.forEach((g) => g.sets.forEach((x) => names.add(x.name))); } catch (e) {}
    Object.values(window.PACK_PULSE_SET_NAMES || {}).forEach((n) => names.add(n));
    const list = [...names].filter((n) => n && !/promo|starter|deck|start|\bset\b|collection|box|pack/i.test(n));
    if (list.length) sealedSetCache = list;
    return list;
  }
  function sealedForm(item) {
    const s = Object.assign({ name: "", type: sealedType !== "All" ? sealedType : CFG.sealedTypes[0], set: "", lang: "all", langSet: true, price: null, qty: 1, status: "Watching", shop: "", note: "", target: null, alert: false, cm: "", tcg: "" }, item || {});
    const canSearch = true; // Supabase price list, or Cardmarket's files directly
    const signedIn = !!Sync.user;
    const linked = () => [s.cm, s.tcg].filter(Boolean).map((k) => {
      const r = priceCache[k] || {};
      const b = bestOfRow(r);
      return `<span class="linked">${k.startsWith("cm:") ? "Cardmarket (all languages)" : "TCGplayer" + (r.lang ? " (" + esc(langName(r.lang)) + ")" : "")}: ${esc(r.name || k)}${b ? ` · <b>${kr(b.price)}</b>` : ""} <button type="button" data-unlink="${k.startsWith("cm:") ? "cm" : "tcg"}" aria-label="Remove">×</button></span>`;
    }).join("");
    openModal(`<h2 style="margin-top:0">${item ? "Edit" : "Add"} sealed product</h2>
      ${canSearch ? `<div id="linked" class="linked-box">${linked()}</div>
        <p class="muted small" style="margin-top:4px">Pick a product with a price from the name suggestions to link it – one from each shop gives the best price check. eBay is searched with the product name. Prices update once a day.
        For DBA, use the DBA button on the product – then tap “Opret annonceagent” on DBA to get their own alerts.</p>`
      : `<p class="muted small">Switch on sync (see README) to get prices and alerts.</p>`}
      <form id="sf" autocomplete="off">
        <div class="field search-wrap" style="margin-bottom:10px">Name – start typing, e.g. “vstar” or “delta reign bundle”
          <input type="text" name="name" id="sname" required value="${esc(s.name)}" placeholder="e.g. Delta Reign Booster Bundle" style="margin-top:4px">
          <div id="ssug" class="suggest hidden"></div>
        </div>
        <div class="row">
          <label class="field grow">Your price (kr)<input type="number" name="target" min="0" step="1" value="${s.target ?? ""}" placeholder="e.g. 1000"></label>
          <label class="field grow switch-field"><input type="checkbox" name="alert" ${s.alert ? "checked" : ""} ${signedIn ? "" : "disabled"}> Email me when the price is under this</label>
        </div>
        <div id="watchline" class="watch-line hidden"></div>
        ${signedIn ? "" : `<p class="muted small" style="margin-top:-4px">Sign in under Profile to get email alerts.</p>`}
        <div class="row">
          <label class="field grow">Type<select name="type">${CFG.sealedTypes.map((t) => `<option ${s.type === t ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
          <label class="field grow">Status<select name="status">${["Watching", "Want", "Owned"].map((t) => `<option ${s.status === t ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        </div>
        <div class="row">
          <label class="field grow">Set<input type="text" name="set" value="${esc(s.set)}"></label>
          <label class="field grow">Language (prices &amp; alerts)<select name="lang"><option value="all" ${sLang(s) === "all" ? "selected" : ""}>All languages</option>${CFG.languages.map((l) => `<option value="${l.code}" ${sLang(s) === l.code ? "selected" : ""}>${esc(l.name)}</option>`).join("")}</select></label>
        </div>
        <div class="row">
          <label class="field grow">Price paid (kr)<input type="number" name="price" step="1" value="${s.price ?? ""}"></label>
          <label class="field grow">Quantity<input type="number" name="qty" min="1" value="${s.qty || 1}"></label>
        </div>
        <label class="field">Shop<input type="text" name="shop" list="shoplist" value="${esc(s.shop)}"><datalist id="shoplist">${SHOPS.map((x) => `<option value="${esc(x.name)}">`).join("")}</datalist></label>
        <label class="field">Note<textarea name="note" rows="2">${esc(s.note)}</textarea></label>
        <div class="row"><button class="btn primary">Save</button>${item ? `<button type="button" class="btn danger" id="sdel">Delete</button>` : ""}</div>
      </form>`);
    const form = document.getElementById("sf");
    // ---------- name suggestions: real products (with prices) + set name × product type ----------
    const nameIn = document.getElementById("sname"), sug = document.getElementById("ssug");
    let hits = [], active = -1, tmr, token = 0;
    const words = (q) => q.toLowerCase().split(/\s+/).filter(Boolean);
    const hlWords = (text, q) => {
      const ws = words(q).filter((w) => w.length > 0).sort((a, b) => b.length - a.length);
      if (!ws.length) return esc(text);
      const re = new RegExp("(" + ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "gi");
      return text.split(re).map((part, i) => (i % 2 ? "<mark>" + esc(part) + "</mark>" : esc(part))).join("");
    };
    const draw = (q) => {
      const cat = hits.filter((h) => h.kind === "cat"), loc = hits.filter((h) => h.kind === "local");
      if (!hits.length) { sug.innerHTML = `<div class="sug-empty">No suggestions – just type the full name.</div>`; sug.classList.remove("hidden"); return; }
      let i = -1;
      sug.innerHTML = `<div class="sug-head">${hits.length} suggestion${hits.length === 1 ? "" : "s"} for "<span class="gold-text">${esc(q)}</span>"</div>` +
        (cat.length ? `<div class="sug-group">Products with prices</div>` + cat.map((h) => { i++; const b = bestOfRow(h.row);
          return `<button type="button" class="sug-item" data-h="${hits.indexOf(h)}"><span class="src ${h.row.source}">${h.row.source === "cardmarket" ? "Cardmarket" : "TCGplayer"}</span>
            <span class="grow"><span class="sug-name">${hlWords(h.row.name, q)}</span><span class="sug-no">${h.row.lang ? esc(langName(h.row.lang)) + " · " : h.row.source === "cardmarket" ? "All languages · " : ""}${esc(h.row.category || h.row.expansion || "")}</span></span><b>${b ? kr(b.price) : "–"}</b></button>`; }).join("") : "") +
        (loc.length ? `<div class="sug-group">Sets</div>` + loc.map((h) => `<button type="button" class="sug-item" data-h="${hits.indexOf(h)}"><span class="sug-img">📦</span>
            <span><span class="sug-name">${hlWords(h.name, q)}</span><span class="sug-no">${esc(h.typeLabel)}</span></span></button>`).join("") : "");
      sug.classList.remove("hidden");
    };
    const run = async () => {
      const q = nameIn.value.trim();
      if (q.length < 2) { sug.classList.add("hidden"); return; }
      const my = ++token, ws = words(q);
      // set name × product type (works without any setup)
      const sets = await sealedSetNames();
      const local = [];
      for (const setName of sets) {
        SEALED_KINDS.forEach(([label, type], k) => {
          const name = setName + " " + label, low = name.toLowerCase();
          if (ws.every((w) => low.includes(w))) local.push({ kind: "local", name, set: setName, type, typeLabel: type, score: low.startsWith(ws[0]) ? 0 : 1, k });
        });
      }
      // sets that start with what you typed first, then the most common products (box, bundle, ETB…)
      local.sort((a, b) => a.score - b.score || a.k - b.k || a.set.localeCompare(b.set));
      hits = local.slice(0, 8);
      if (my !== token) return;
      draw(q);
      // real products from the price list
      if (q.length >= 3) {
        const data = await catalogSearch(q, 10);
        if (my !== token) return;
        hits = (data || []).map((row) => ({ kind: "cat", row })).concat(local.slice(0, 6));
        draw(q);
      }
    };
    const pickHit = (h) => {
      clearTimeout(tmr); token++; sug.classList.add("hidden"); active = -1;
      if (h.kind === "cat") {
        const r = h.row;
        priceCache[r.key] = r;
        if (r.source === "cardmarket") s.cm = r.key; else s.tcg = r.key;
        nameIn.value = r.name;
        form.type.value = guessFromProduct(r);
        if (r.expansion && !form.set.value.trim()) form.set.value = r.expansion.replace(/^[A-Z0-9.]+:\s*/, "");
        const l = document.getElementById("linked"); if (l) l.innerHTML = linked();
        updateWatch();
      } else {
        nameIn.value = h.name; form.type.value = h.type;
        if (!form.set.value.trim()) form.set.value = h.set;
        autoLink(h.name);
      }
    };
    // a set suggestion was picked: find the matching product on Cardmarket / TCGplayer and link it
    const autoLink = async (name) => {
      const rows = await catalogSearch(name, 20);
      const n = name.toLowerCase();
      const lang = form.lang.value;
      const ok = (r) => r.source !== "tcgplayer" || lang === "all" || r.lang === lang;
      const pick = (src) => rows.filter((r) => r.source === src && ok(r)).find((r) => r.name.toLowerCase() === n)
        || rows.filter((r) => r.source === src && ok(r)).find((r) => r.name.toLowerCase().startsWith(n));
      const cm = pick("cardmarket"), tc = pick("tcgplayer");
      if (cm) { priceCache[cm.key] = cm; s.cm = cm.key; }
      if (tc) { priceCache[tc.key] = tc; s.tcg = tc.key; }
      else if (s.tcg && priceCache[s.tcg] && lang !== "all" && priceCache[s.tcg].lang !== lang) s.tcg = ""; // linked one is another language
      const l = document.getElementById("linked"); if (l) l.innerHTML = linked();
      updateWatch();
    };
    // live "Watching … Cheapest now is …" line under Your price
    const updateWatch = () => {
      const box = document.getElementById("watchline"); if (!box) return;
      const pr = itemPrices({ name: nameIn.value, cm: s.cm, tcg: s.tcg, target: form.target.value, lang: form.lang.value, langSet: true });
      const html = watchLine(nameIn.value.trim(), form.target.value, pr.best);
      box.classList.toggle("hidden", !html);
      box.classList.toggle("good", pr.under);
      box.innerHTML = html + (pr.best && Math.round(pr.best.price) !== Math.round(+form.target.value || 0) ? ` <button type="button" class="btn sm" id="use-price">Use ${kr(pr.best.price)}</button>` : "");
      const u = document.getElementById("use-price");
      if (u) u.onclick = () => { form.target.value = Math.round(pr.best.price); updateWatch(); };
    };
    form.target.addEventListener("input", updateWatch);
    form.lang.addEventListener("change", () => { updateWatch(); if (nameIn.value.trim()) autoLink(nameIn.value.trim(), true); });
    nameIn.addEventListener("change", updateWatch);
    nameIn.oninput = () => { clearTimeout(tmr); tmr = setTimeout(run, 180); };
    nameIn.onkeydown = (e) => {
      const items = sug.querySelectorAll(".sug-item");
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length && !sug.classList.contains("hidden")) {
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items.forEach((el, i) => el.classList.toggle("active", i === active));
        items[active].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && active >= 0 && items[active]) { e.preventDefault(); pickHit(hits[+items[active].dataset.h]); }
      else if (e.key === "Escape") sug.classList.add("hidden");
    };
    sug.onclick = (e) => { const b = e.target.closest("[data-h]"); if (b) pickHit(hits[+b.dataset.h]); };
    modalBody.addEventListener("click", (e) => { if (!e.target.closest(".search-wrap")) sug.classList.add("hidden"); });
    const linkedBox = document.getElementById("linked");
    if (linkedBox) linkedBox.onclick = (e) => {
      const b = e.target.closest("[data-unlink]"); if (!b) return;
      s[b.dataset.unlink] = ""; linkedBox.innerHTML = linked(); updateWatch();
    };
    // editing an existing product: show its prices straight away
    loadPrices([s.cm, s.tcg]).then(() => { const l = document.getElementById("linked"); if (l) l.innerHTML = linked(); updateWatch(); });
    form.onsubmit = (e) => {
      e.preventDefault();
      const o = Object.fromEntries(new FormData(form).entries());
      o.price = o.price === "" ? null : +o.price;
      o.target = o.target === "" ? null : +o.target;
      o.qty = Math.max(1, +o.qty || 1);
      o.alert = !!form.alert.checked;
      o.cm = s.cm || ""; o.tcg = s.tcg || ""; o.langSet = true;
      if (o.alert && !(o.target > 0)) { alert("Type your price first, so we know when to email you."); return; }
      if (o.alert && !o.cm && !o.tcg) { alert("Find and link the product above first, so we can check its price."); return; }
      if (item) Object.assign(item, o); else state.sealed.unshift(Object.assign({ id: uid(), added: Date.now() }, o));
      save(); closeModal();
    };
    const d = document.getElementById("sdel");
    if (d) d.onclick = () => { if (confirm("Delete this product?")) { state.sealed = state.sealed.filter((x) => x.id !== item.id); save(); closeModal(); } };
  }

  // "Stop these emails" link from alert emails
  async function viewUnsubscribe(params) {
    const t = params.get("t");
    $view.innerHTML = `<h1>Price alert emails</h1><div class="panel" id="unsub">Working…</div>`;
    const c = sbClient(), box = document.getElementById("unsub");
    if (!c || !t) { box.textContent = "This link isn't valid."; return; }
    const { error } = await c.rpc("unsubscribe_alerts", { p_token: t });
    box.innerHTML = error ? "Something went wrong – please try again later." : `Done – you won't get price alert emails any more. You can switch them back on in <a href="#sealed">Sealed</a> when signed in.`;
  }

  // ============================================================
  //  VIEW: Shops
  // ============================================================
  function viewShops() {
    const list = SHOPS.slice().sort((a, b) => (a.driveMin || 999) - (b.driveMin || 999));
    $view.innerHTML = `<h1>Shops</h1><p class="sub">${list.length} shops, closest first. Drive times are rough estimates from ${esc(CFG.homeAddress)}. Stock isn't live – check the shop's site before driving.</p>
      ${list.map((s) => `<div class="panel">
        <div class="row"><b class="grow">${esc(s.name)}</b><span class="pill">~${s.driveMin} min</span></div>
        <div class="muted small" style="margin:4px 0 6px">${esc(s.type)}</div>
        <div class="small">📍 ${esc(s.address)}</div>
        ${s.hours ? `<div class="small">🕒 ${esc(s.hours)}</div>` : ""}
        <div class="row" style="margin-top:10px">
          <a class="btn sm" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(CFG.homeAddress)}&destination=${encodeURIComponent(s.address)}">Directions</a>
          ${s.website ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(s.website)}">Website</a>` : ""}
          ${s.phone ? `<a class="btn sm" href="tel:${esc(s.phone.replace(/\s/g, ""))}">Call</a>` : ""}
        </div></div>`).join("")}`;
  }

  // ---------------- router ----------------
  const views = { languages: viewLanguages, sets: viewSets, cards: viewCards, owned: viewOwned, binder: viewBinder, wants: viewWants, profile: viewProfile, sealed: viewSealed, shops: viewShops, unsubscribe: viewUnsubscribe, share: viewShare };
  let current = null;
  let renderSeq = 0;
  function render() {
    renderSeq++;
    dragCtx = null;
    const raw = location.hash.replace(/^#/, "") || "sets";
    const [name, qs] = raw.split("?");
    current = views[name] ? name : "sets";
    document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("active", a.getAttribute("href") === "#" + current));
    const active = document.querySelector("#tabs a.active");
    if (active) active.scrollIntoView({ block: "nearest", inline: "center" });
    updatePills();
    views[current](new URLSearchParams(qs || ""));
  }
  function updatePills() {
    const extra = state.langs.length - 1;
    document.getElementById("lang-pill").textContent = langName(state.lang) + (extra > 0 ? " +" + extra : "");
  }
  function errBox(e) { return `<div class="panel"><b>Couldn't load card data.</b><div class="muted small">${esc(e.message)} – check your connection and try again.</div></div>`; }

  window.addEventListener("hashchange", () => { window.scrollTo(0, 0); render(); });
  // "Contact us on Discord" in the footer (set discordUrl in js/config.js)
  if (CFG.discordUrl) {
    const fc = document.getElementById("footer-contact");
    if (fc) fc.innerHTML = `<a class="discord-link" href="${esc(CFG.discordUrl)}" target="_blank" rel="noopener">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M20.3 4.4A19.6 19.6 0 0 0 15.4 3l-.6 1.3a18.2 18.2 0 0 0-5.6 0L8.6 3a19.5 19.5 0 0 0-4.9 1.4C.6 9-.2 13.6.2 18.1a19.8 19.8 0 0 0 6 3l1.3-2a12.8 12.8 0 0 1-2-1l.5-.4a14 14 0 0 0 12 0l.5.4c-.6.4-1.3.7-2 1l1.3 2a19.7 19.7 0 0 0 6-3c.5-5.2-.8-9.8-3.5-13.7ZM8.3 15.3c-1.2 0-2.1-1.1-2.1-2.4s.9-2.4 2.1-2.4 2.2 1.1 2.1 2.4c0 1.3-.9 2.4-2.1 2.4Zm7.4 0c-1.2 0-2.1-1.1-2.1-2.4s.9-2.4 2.1-2.4 2.2 1.1 2.1 2.4c0 1.3-.9 2.4-2.1 2.4Z"/></svg>
      Contact us on Discord</a>`;
  }
  document.getElementById("site-name").textContent = CFG.siteName || "Peick Pulls";
  document.title = CFG.siteName || "Peick Pulls";
  render();
  Sync.init().catch((e) => { console.error(e); Sync.setStatus("error"); });
})();
