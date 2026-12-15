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

  // Pokémon TCG Pocket (the phone game) has no physical cards, so its sets are left out everywhere
  const POCKET_SET = /^(?:A\d+[a-z]?|B\d+[a-z]?|P-A)$/;
  const isPocketSet = (setId, seriesId) => seriesId === "tcgp" || POCKET_SET.test(String(setId || ""));
  const isPocketCard = (cardId) => POCKET_SET.test(String(cardId || "").replace(/-[^-]+$/, ""));
  // Sets grouped by series for a language
  async function loadSets(lang) {
    const k = "groups3_" + lang;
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
      if (isPocketSet(st.id, sr.id)) return;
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
      if (state.tradeShare && state.tradeShare.on) pushTrade().catch(() => {});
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
    const k = "ptcg4_" + setId, hit = cacheGet(k, 7 * 864e5);
    if (hit) return (ptcgSets[setId] = hit);
    ptcgSets[setId] = (async () => {
      for (let tries = 0; tries < 3; tries++) {
        try {
          const list = [];
          for (let page = 1; page < 6; page++) {
            const r = await fetch("https://api.pokemontcg.io/v2/cards?q=" + encodeURIComponent("set.id:" + setId) + "&page=" + page + "&pageSize=250&select=id,number,name,images,nationalPokedexNumbers");
            if (!r.ok) throw new Error(r.status);
            const data = (await r.json()).data || [];
            list.push(...data.map((x) => ({ id: x.id, n: String(x.number), name: x.name, s: x.images && x.images.small, l: x.images && x.images.large, dex: (x.nationalPokedexNumbers || [])[0] || null })));
            if (data.length < 250) break;
          }
          cacheSet(k, list); ptcgSets[setId] = list; return list;
        } catch (e) { await new Promise((res) => setTimeout(res, 1000)); }
      }
      ptcgSets[setId] = []; return [];
    })();
    return ptcgSets[setId];
  }
  const normNo = (n) => String(n || "").toUpperCase().replace(/^[A-Z]{0,3}0*(?=\d)/, "").replace(/^0+(?=\d)/, "");
  const normName = (n) => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim().replace(/^basic (?=\w+ energy$)/, "");
  const IMG_TWINS = window.PACK_PULSE_IMAGE_TWINS || {};
  // Words in front of / after a Pokémon's name that make it a different card
  const TWIN_PREFIX = [["メガ", "mega"], ["アローラ", "alolan"], ["ガラル", "galarian"], ["ヒスイ", "hisuian"], ["パルデア", "paldean"], ["ロケット団の", "team rocket's"], ["메가", "mega"], ["超级", "mega"]];
  const twinSuffix = (n) => { const m = String(n).match(/(VMAX|VSTAR|V-UNION|V|GX|EX|ex|BREAK|LV\.X|LEGEND)\s*$/); return m ? m[1].toLowerCase() : ""; };
  const twinKey = (dex, name, isJa) => {
    const low = String(name).toLowerCase();
    const pre = TWIN_PREFIX.filter(([ja, en]) => (isJa ? String(name).includes(ja) : low.includes(en))).map((x) => x[1])
      .concat((isJa ? /の/.test(name) : /['’]s\s/.test(name)) ? ["owner"] : []);
    return dex + "|" + [...new Set(pre)].sort().join("+") + "|" + twinSuffix(name);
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
        // exact printed number first (so H1 Ampharos doesn't pick card 1), then the looser matches
        const rawNo = (n) => String(n || "").toUpperCase().replace(/^([A-Z]*)0+(?=\d)/, "$1");
        const exact = list.find((x) => rawNo(x.number || x.n) === rawNo((own && own.localId) || id.split("-").pop()) && normName(x.name) === wantName);
        const hit = (manual && list.find((x) => x.id === String(manual))) || exact || byNo.find((x) => normName(x.name) === wantName) || (byName.length === 1 ? byName[0] : null) || (byNo.length === 1 && !wantName ? byNo[0] : null);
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

  // ---- the right Cardmarket product for every version of a card ----
  // TCGdex often links all versions (normal, full art, secret rare) to one Cardmarket product.
  // The price job saves Cardmarket's own list (cm_singles); here we pick the product whose name
  // and attacks match, in card-number order (Cardmarket added the versions in that order).
  const cmExpMem = {}, cmProdMem = {};
  const cmKey = (n) => String(n || "").toLowerCase().replace(/\[.*$/, "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
  const cmMove = (n) => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
  async function cmExpansionRows(idProduct) {
    const sb = sbClient(); if (!sb) return null;
    let exp = cmProdMem[idProduct] || cacheGet("cmprod1_" + idProduct, 30 * 864e5);
    if (!exp) {
      const { data } = await sb.from("cm_singles").select("id_expansion").eq("id_product", idProduct).limit(1);
      if (!data || !data[0]) return null;
      exp = data[0].id_expansion; cacheSet("cmprod1_" + idProduct, exp);
    }
    cmProdMem[idProduct] = exp;
    if (cmExpMem[exp]) return cmExpMem[exp];
    const hit = cacheGet("cmexp1_" + exp, 6 * 36e5);
    if (hit) return (cmExpMem[exp] = hit);
    return (cmExpMem[exp] = (async () => {
      const { data, error } = await sb.from("cm_singles").select("id_product,name,added,trend,low,avg,avg30,trend_holo,low_holo,avg_holo,avg30_holo").eq("id_expansion", exp).limit(3000);
      if (error || !data) { delete cmExpMem[exp]; return null; }
      cacheSet("cmexp1_" + exp, data); return data;
    })());
  }
  const movesOf = (c) => [...(c.abilities || []), ...(c.attacks || [])].map((x) => cmMove(x.name)).filter(Boolean);
  const numOrder = (a, b) => { const x = parseInt(String(a.localId).replace(/^\D+/, ""), 10), y = parseInt(String(b.localId).replace(/^\D+/, ""), 10); return (isNaN(x) || isNaN(y) || x === y) ? String(a.localId).localeCompare(String(b.localId)) : x - y; };
  const tcgUsdOf = (c) => { let u = null; for (const v of Object.values((c && c.pricing && c.pricing.tcgplayer) || {})) if (v && typeof v === "object" && v.marketPrice != null && (u == null || v.marketPrice < u)) u = v.marketPrice; return u; };
  // a steady price for ranking: the middle of trend, average and 30-day average (one odd number can't flip it)
  const cmEurOf = (r) => { const v = [r.trend, r.avg, r.avg30].filter((x) => x != null).sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : null; };
  async function cmPick(card) {
    const cm = card.pricing.cardmarket;
    const rows = await cmExpansionRows(cm.idProduct); if (!rows || !rows.length) return null;
    const p0 = rows.find((r) => r.id_product === cm.idProduct); if (!p0) return null;
    const en = /^en$/.test(card._lang || "") ? card : await api("/en/cards/" + encodeURIComponent(card.id), 864e5).catch(() => null);
    if (!en || !en.set || !en.set.id) return null;
    const key = cmKey(en.name), myMoves = movesOf(en);
    const partsOf = (r) => { const m = String(r.name).match(/\[(.*)\]\s*$/); return m ? m[1].split("|").map(cmMove).filter(Boolean) : []; };
    const fits = (r) => cmKey(r.name) === key && partsOf(r).every((p) => myMoves.includes(p));
    const set = await api("/en/sets/" + encodeURIComponent(en.set.id), 864e5).catch(() => null);
    if (!set) return null;
    const sibs = await Promise.all((set.cards || []).filter((c) => cmKey(c.name) === key)
      .map((c) => (c.id === en.id ? en : api("/en/cards/" + encodeURIComponent(c.id), 864e5).catch(() => null))));
    if (sibs.some((x) => !x)) return null;
    const shared = sibs.filter((c) => c.pricing && c.pricing.cardmarket && c.pricing.cardmarket.idProduct === cm.idProduct);
    if (fits(p0) && shared.length < 2) return null; // TCGdex is fine for this card
    const sig = (c) => movesOf(c).slice().sort().join("|"), mine = sig(en);
    const same = sibs.filter((c) => sig(c) === mine);
    let cands = rows.filter(fits).sort((a, b) => a.id_product - b.id_product);
    // later reprints get added years after the set: drop them when the first batch is enough
    const dated = cands.filter((r) => r.added);
    if (cands.length > same.length && dated.length) {
      const t0 = Math.min(...dated.map((r) => new Date(r.added).getTime()));
      const early = cands.filter((r) => r.added && new Date(r.added).getTime() - t0 < 180 * 864e5);
      if (early.length >= same.length) cands = early;
    }
    if (!cands.length || cands.length !== same.length) return null; // not sure – keep TCGdex
    if (same.length === 1) return cands[0];
    // several versions: pair them up by price rank (TCGplayer is right per card), else by number order
    if (same.every((c) => tcgUsdOf(c) != null) && cands.every((r) => cmEurOf(r) != null)) {
      const s = same.slice().sort((a, b) => tcgUsdOf(a) - tcgUsdOf(b) || numOrder(a, b));
      const c = cands.slice().sort((a, b) => cmEurOf(a) - cmEurOf(b) || a.id_product - b.id_product);
      return c[s.findIndex((x) => x.id === en.id)] || null;
    }
    return cands[same.slice().sort(numOrder).findIndex((x) => x.id === en.id)] || null;
  }
  async function withCmFix(card, lang) {
    try {
      const cm = card && card.pricing && card.pricing.cardmarket;
      if (!cm || !cm.idProduct) return card;
      card._lang = lang;
      const r = await cmPick(card);
      if (r && r.id_product !== cm.idProduct && (r.trend != null || r.low != null || r.avg != null)) {
        card.pricing.cardmarket = { idProduct: r.id_product, trend: r.trend, low: r.low, avg: r.avg, avg30: r.avg30,
          "trend-holo": r.trend_holo, "low-holo": r.low_holo, "avg-holo": r.avg_holo, "avg30-holo": r.avg30_holo, unit: "EUR", fixed: true };
      }
    } catch (e) {}
    return card;
  }
  // a card with its own prices, ready to show
  async function cardWithPrices(lang, id, maxAge) { return withCmFix(await api("/" + lang + "/cards/" + encodeURIComponent(id), maxAge || 864e5), lang); }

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
    try { card = await cardWithPrices(lang, id); } catch (e) { card = null; }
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
      ${own ? `<div class="details-box">
        <div class="row">
          <label class="field grow">Condition<select data-det="cond">${["", "NM", "LP", "MP", "HP", "DMG"].map((c) => `<option value="${c}" ${(own.cond || "") === c ? "selected" : ""}>${c || "—"}</option>`).join("")}</select></label>
          <label class="field grow">Graded<select data-det="gradeCo">${["", "PSA", "BGS", "CGC", "TAG", "ACE", "Other"].map((c) => `<option value="${c}" ${(own.gradeCo || "") === c ? "selected" : ""}>${c || "Not graded"}</option>`).join("")}</select></label>
          <label class="field" style="width:80px">Grade<input type="text" data-det="grade" maxlength="5" value="${esc(own.grade || "")}" placeholder="10"></label>
        </div>
        <div class="row">
          <label class="field grow">You paid (kr, total)<input type="number" min="0" data-det="paidKr" value="${own.paidKr ?? ""}" placeholder="e.g. 250"></label>
          <label class="field grow">For trade (copies)<input type="number" min="0" max="${own.qty}" data-det="trade" value="${own.trade || ""}" placeholder="0"></label>
        </div>
      </div>` : ""}
      <div class="row"><button class="btn ${want ? "on" : ""}" data-act="want">${want ? "✓ On wants" : "Add to wants"}</button></div>
      <h2>Add to a binder</h2>
      <div class="row">${state.binders.map((b) => `<button class="btn" data-act="binder" data-binder="${esc(b.id)}"><span class="dot" style="background:${esc(b.color)}"></span>${esc(b.name)}${binderCount(b) ? ` <span class="muted small">· ${binderCount(b)} in it</span>` : ""}</button>`).join("")}</div>
      ${own ? "" : `<p class="muted small">You don't own this card yet – it will show faded in the binder until you do.</p>`}`;
    modalBody.querySelectorAll("[data-det]").forEach((el) => (el.onchange = () => {
      const o = state.owned[k]; if (!o) return;
      const f = el.dataset.det;
      if (f === "paidKr") o.paidKr = el.value === "" ? null : Math.max(0, +el.value);
      else if (f === "trade") o.trade = Math.max(0, Math.min(o.qty, +el.value || 0));
      else o[f] = el.value.trim();
      if (f === "gradeCo" && !o.gradeCo) o.grade = "";
      save();
    }));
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
      ${own && own.gradeCo ? `<span class="badge graded">${esc(own.gradeCo)} ${esc(own.grade || "")}</span>` : ""}
      ${own && own.trade > 0 ? `<span class="badge trade">Trade ×${own.trade}</span>` : ""}
      <div class="cap">${esc(c.name)} <span class="muted">#${esc(c.localId || c.num || "")}</span></div>
      ${opts && opts.value != null ? `<div class="cap value">${opts.value ? kr(opts.value) : "–"}</div>` : ""}
    </div>`;
  }
  // one click handler for every card tile on the page
  const hintCache = {};
  // ---------- Quick add: tap = +1 owned, long-press / right-click = −1 ----------
  const quickOn = () => !!state.quickAdd;
  const quickChip = () => `<button class="chip ${quickOn() ? "on gold" : ""}" data-quick-toggle>⚡ Quick add${quickOn() ? ": on" : ""}</button>`;
  const quickHint = () => (quickOn() ? `<p class="muted small quick-hint">Tap a card to add one. Hold it (or right-click) to remove one.</p>` : "");
  function wireQuickChip(redraw) {
    $view.querySelectorAll("[data-quick-toggle]").forEach((b) => (b.onclick = () => { state.quickAdd = !quickOn(); save(); redraw(); }));
  }
  function quickChange(tileEl, delta) {
    const lang = tileEl.getAttribute("data-lang"), id = tileEl.getAttribute("data-card"), k = keyOf(lang, id);
    const hint = hintCache[k] || state.owned[k];
    if (!hint && delta > 0) return;
    if (delta < 0 && !state.owned[k]) return;
    addOwned(snapshot(lang, hint || state.owned[k]), delta);
    // update just this tile, so the page doesn't jump
    const own = state.owned[k];
    let badge = tileEl.querySelector(".badge:not(.want):not(.lang):not(.prio)");
    if (own) { if (!badge) { badge = document.createElement("span"); badge.className = "badge"; tileEl.appendChild(badge); } badge.textContent = "×" + own.qty; }
    else if (badge) badge.remove();
    tileEl.classList.toggle("missing", !own && !!tileEl.closest("[data-set-total]"));
    const pop = document.createElement("span");
    pop.className = "quick-pop " + (delta > 0 ? "plus" : "minus"); pop.textContent = delta > 0 ? "+1" : "−1";
    tileEl.appendChild(pop); setTimeout(() => pop.remove(), 700);
    const grid = tileEl.closest("[data-set-total]");
    if (grid) {
      const have = ownedInSet(grid.dataset.setLang, grid.dataset.setId), total = +grid.dataset.setTotal;
      const h = document.getElementById("set-have"), bar = document.getElementById("set-bar");
      if (h) h.textContent = have; if (bar) bar.style.width = (total ? Math.round((have / total) * 100) : 0) + "%";
    }
    try { navigator.vibrate && navigator.vibrate(delta > 0 ? 8 : [8, 40, 8]); } catch (e) {}
  }
  let quickPress = null;
  $view.addEventListener("pointerdown", (e) => {
    const t = e.target.closest && e.target.closest(".grid.quick [data-card]");
    if (!t || e.button > 0) return;
    quickPress = { t, done: false, timer: setTimeout(() => { if (quickPress) { quickPress.done = true; quickChange(t, -1); } }, 500), x: e.clientX, y: e.clientY };
  });
  $view.addEventListener("pointermove", (e) => { if (quickPress && Math.hypot(e.clientX - quickPress.x, e.clientY - quickPress.y) > 10) { clearTimeout(quickPress.timer); quickPress = null; } });
  ["pointerup", "pointercancel"].forEach((ev) => $view.addEventListener(ev, () => { if (quickPress && !quickPress.done) clearTimeout(quickPress.timer); setTimeout(() => (quickPress = null), 0); }));
  $view.addEventListener("contextmenu", (e) => {
    const t = e.target.closest && e.target.closest(".grid.quick [data-card]");
    if (!t) return;
    e.preventDefault();
    if (!(quickPress && quickPress.done)) quickChange(t, -1);
  });

  $view.addEventListener("click", (e) => {
    const qt = e.target.closest && e.target.closest(".grid.quick [data-card]");
    if (qt) { e.preventDefault(); if (!(quickPress && quickPress.done)) quickChange(qt, +1); return; }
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
    if (!metaMem[lang]) { try { metaMem[lang] = JSON.parse(localStorage.getItem(CACHE_PREFIX + "meta2_" + lang)) || {}; } catch (e) { metaMem[lang] = {}; } }
    return metaMem[lang];
  }
  function metaSave(lang) { try { localStorage.setItem(CACHE_PREFIX + "meta2_" + lang, JSON.stringify(metaMem[lang])); } catch (e) {} }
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
          store[id] = { code: (d.abbreviation && (d.abbreviation.official || d.abbreviation.normal)) || "", date: d.releaseDate || "", listed: (d.cards || []).length };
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
          <span class="set-code">${esc(setCode(s, m))}${m && m.listed === 0 ? ` <span class="no-cards-tag">No cards yet</span>` : ""}</span>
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
      tileEl.querySelector(".set-code").innerHTML = esc(setCode(s, m)) + (m && m.listed === 0 ? ` <span class="no-cards-tag">No cards yet</span>` : "");
      tileEl.querySelector(".set-name").textContent = setTitle(s, m);
      tileEl.querySelector(".set-sub").innerHTML = metaLine(s, m);
    };
    // once all release dates are in, redraw so the order is newest first
    fillMeta(lang, allIds).then((n) => { if (n && seq === renderSeq && document.getElementById("set-list")) draw(); });
  }

  // ============================================================
  //  VIEW: Cards (search or browse a set)
  // ============================================================
  let cardsState = { q: "", missingOnly: false, pokemon: null, setShow: "all", setQ: "", setQFor: "" };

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
      box.innerHTML = `<div class="results-head"><b>${esc(title)}</b> <span class="muted small">${total} card${total === 1 ? "" : "s"}</span></div>
        <div class="chips" style="margin-top:8px">${quickChip()}</div>${quickHint()}` +
        groups.map((g) => g.error
          ? `<h3 class="era">${esc(langName(g.lang))}</h3><div class="panel muted small">Couldn't load ${esc(langName(g.lang))} cards.</div>`
          : `<h3 class="era">${esc(langName(g.lang))}${g.name ? " · " + esc(g.name) : ""} <span class="muted">· ${g.cards.length}</span></h3>` +
            (g.cards.length ? `<div class="grid ${quickOn() ? "quick" : ""}">${g.cards.map((c) => tile(g.lang, c, { showLang: multi })).join("")}</div>` : `<div class="muted small">None found.</div>`)
        ).join("");
      wireQuickChip(() => showResults(groups, title));
    };
    async function fetchLang(l, name, filterPk) {
      const [cards, sets] = await Promise.all([api("/" + l + "/cards?name=" + encodeURIComponent(name), 36e5), loadSets(l).catch(() => ({ index: {} }))]);
      let list = (cards || []).filter((c) => !isPocketCard(c.id));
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
    // search inside the set: name or number; English names also find the card in other languages
    if (cardsState.setQFor !== lang + "|" + setId) { cardsState.setQ = ""; cardsState.setQFor = lang + "|" + setId; }
    let alias = [], aliasFor = "";
    const fold = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const matchQ = (c, q) => {
      if (!q) return true;
      if (/^#?\d+$/.test(q)) { const n = q.replace("#", ""); const id = String(c.localId || ""); return id === n || String(parseInt(id, 10)) === String(parseInt(n, 10)) || id.includes(n); }
      const nm = fold(c.name), fq = fold(q);
      return nm.includes(fq) || (aliasFor === fq && alias.some((a) => nameHasPokemon(c.name, a)));
    };
    const filtered = () => {
      const q = cardsState.setQ.trim(), show = cardsState.setShow;
      const list = cards.filter((c) => {
        const own = !!state.owned[keyOf(lang, c.id)];
        return (show === "all" || (show === "owned" ? own : !own)) && matchQ(c, q);
      });
      if (!/^#?\d+$/.test(q)) return list;
      const n = parseInt(q.replace("#", ""), 10), exact = (c) => parseInt(c.localId, 10) === n;
      return list.filter(exact).concat(list.filter((c) => !exact(c))); // card #2 first, then 25, 125…
    };
    const gridHtml = (list) => list.length ? list.map((c) => tile(lang, c, { dimMissing: true })).join("")
      : `<div class="panel muted small set-none">${cardsState.setQ.trim() ? `No cards matching “${esc(cardsState.setQ.trim())}”` : cardsState.setShow === "owned" ? "You don't own any cards from this set yet" : "You have every card in this set 🎉"}${cardsState.setShow !== "all" && cardsState.setQ.trim() ? ` (showing ${cardsState.setShow} only)` : ""}.</div>`;
    const countText = (n) => (n === cards.length ? `${cards.length} cards` : `${n} of ${cards.length} cards`);
    const refreshGrid = () => {
      const list = filtered(), g = document.getElementById("set-grid"), c = document.getElementById("set-count");
      if (g) g.innerHTML = gridHtml(list);
      if (c) c.textContent = countText(list.length);
    };
    // translate an English (or any) Pokémon name to this set's language
    let aliasTimer = null, aliasSeq = 0;
    const lookAlias = (q) => {
      clearTimeout(aliasTimer);
      const fq = fold(q);
      if (lang === "en" || fq.length < 3 || /^#?\d+$/.test(fq) || CJK.test(q)) return;
      const my = ++aliasSeq;
      aliasTimer = setTimeout(async () => {
        try {
          const dex = await loadPokedex();
          const hits = dex.filter((p) => fold(p.name).startsWith(fq)).concat(dex.filter((p) => !fold(p.name).startsWith(fq) && fold(p.name).includes(fq))).slice(0, 6);
          const names = (await Promise.all(hits.map((p) => localNames(p.id).catch(() => ({}))))).map((n) => n[lang]).filter(Boolean);
          if (my !== aliasSeq || seq !== renderSeq) return;
          alias = names; aliasFor = fq; refreshGrid();
        } catch (e) {}
      }, 250);
    };
    const draw = () => {
      const have = ownedInSet(lang, setId);
      const shown = filtered();
      const watched = watchedList(lang).includes(setId);
      $view.innerHTML = `<a href="#sets" class="small">← All sets</a>
        <h1>${esc(set.name)}</h1>
        ${langSwitch()}
        <p class="sub">${esc((set.serie && set.serie.name) || "")} ${set.releaseDate ? "· " + esc(set.releaseDate) : ""} · <span id="set-have">${have}</span>/${total} owned</p>
        <div class="progress" style="margin-bottom:12px"><span id="set-bar" style="width:${total ? Math.round((have / total) * 100) : 0}%"></span></div>
        ${cards.length ? `<div class="set-search"><input type="search" id="set-q" autocomplete="off" placeholder="Search this set – name or number${lang !== "en" ? " (English names work too)" : ""}" value="${esc(cardsState.setQ)}"></div>
        <div class="chips">
          <span class="seg">${[["all", "All"], ["missing", "Missing"], ["owned", "Owned"]].map(([k, l]) => `<button class="chip ${cardsState.setShow === k ? "on" : ""}" data-show="${k}">${l}</button>`).join("")}</span>
          <button class="chip ${watched ? "on" : ""}" id="watch">${watched ? "✓ Watching" : "Watch set"}</button>
          ${quickChip()}
          <span class="muted small set-count" id="set-count">${countText(shown.length)}</span>
        </div>
        ${quickHint()}
        <div class="grid ${quickOn() ? "quick" : ""}" id="set-grid" data-set-total="${total}" data-set-id="${esc(setId)}" data-set-lang="${esc(lang)}">${gridHtml(shown)}</div>`
        : `<div class="panel empty-set"><b>No cards in the card database yet</b>
            <div class="muted small" style="margin-top:4px">TCGdex lists this set but hasn't added its cards. They'll appear here automatically once they're added.</div></div>`}`;
      if (!cards.length) return;
      $view.querySelectorAll("[data-show]").forEach((b) => (b.onclick = () => { cardsState.setShow = b.dataset.show; draw(); }));
      const sq = document.getElementById("set-q");
      sq.oninput = () => { cardsState.setQ = sq.value; refreshGrid(); lookAlias(sq.value.trim()); };
      sq.addEventListener("keydown", (e) => { if (e.key === "Escape") { sq.value = ""; cardsState.setQ = ""; refreshGrid(); } });
      if (cardsState.setQ.trim()) lookAlias(cardsState.setQ.trim());
      wireQuickChip(draw);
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
      for (const c of (brief || []).filter((x) => !isPocketCard(x.id)).slice(0, 4)) {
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

  // Today's value of one card (kr): Cardmarket trend → average → TCGplayer market
  const ownedNow = {}; // key -> kr or 0 (no price)
  function cardValueKr(card) {
    const p = (card && card.pricing) || {}, cm = p.cardmarket || {};
    const eur = cm.trend != null ? cm.trend : cm.avg != null ? cm.avg : cm.avg30;
    if (eur != null) return eur * CFG.eurToDkk;
    let usd = null;
    for (const v of Object.values(p.tcgplayer || {})) if (v && typeof v === "object" && v.marketPrice != null && (usd == null || v.marketPrice < usd)) usd = v.marketPrice;
    return usd != null ? usd * CFG.usdToDkk : 0;
  }
  let ownedRefreshing = false;
  async function refreshOwnedValues(onProgress) {
    if (ownedRefreshing) return;
    const keys = Object.keys(state.owned).filter((k) => ownedNow[k] === undefined);
    if (!keys.length) return;
    ownedRefreshing = true;
    let i = 0, done = 0, lastDraw = 0;
    const worker = async () => {
      while (i < keys.length) {
        const k = keys[i++], c = state.owned[k];
        if (!c) { done++; continue; }
        try { ownedNow[k] = cardValueKr(await cardWithPrices(c.lang, c.id)); } catch (e) { ownedNow[k] = 0; }
        done++;
        if (Date.now() - lastDraw > 600 || done === keys.length) { lastDraw = Date.now(); onProgress(done, keys.length); }
      }
    };
    await Promise.all([1, 2, 3, 4].map(worker));
    ownedRefreshing = false;
  }
  let ownedSort = "new", ownedTradeOnly = false;
  async function viewOwned() {
    const all = () => Object.values(state.owned).sort((a, b) => (b.added || 0) - (a.added || 0));
    const list0 = all();
    const totalQty = list0.reduce((s, c) => s + c.qty, 0);
    $view.innerHTML = `<h1>Owned</h1>
      <div class="stats" id="own-stats"></div>
      <p id="own-progress" class="muted small" style="margin:-6px 0 10px"></p>
      ${tradePanelHtml()}
      <h2>Master sets</h2><div id="masters" class="panel"><div class="muted small">Loading…</div></div>
      <h2>All owned cards</h2>
      <input type="search" id="own-q" placeholder="Search any language, e.g. Charizard…" value="${esc(ownedFilter)}" style="margin-bottom:8px">
      <div class="row" style="margin-bottom:8px"><span class="muted small">Sort:</span>
        ${[["new", "Newest"], ["value", "Value"], ["name", "Name"], ["set", "Set"]].map(([v, l]) => `<button class="chip ${ownedSort === v ? "on gold" : ""}" data-osort="${v}">${l}</button>`).join("")}
        <button class="chip ${ownedTradeOnly ? "on gold" : ""}" id="own-trade">For trade only</button>
      </div>
      <p id="own-info" class="muted small" style="margin:0 0 10px"></p>
      <div id="own-grid"></div>`;
    const seq = renderSeq;
    let dexSet = new Set();
    const keyC = (c) => keyOf(c.lang, c.id);
    const drawStats = () => {
      const el = document.getElementById("own-stats"); if (!el) return;
      const cards = all();
      let now = 0, then = 0, both = 0, paid = 0, priced = 0;
      cards.forEach((c) => {
        const v = ownedNow[keyC(c)];
        if (v) { now += v * c.qty; priced++; }
        if (v && c.priceKr) { then += c.priceKr * c.qty; both += v * c.qty; }
        if (c.paidKr) paid += +c.paidKr;
      });
      const change = both - then;
      el.innerHTML = `<div class="stat"><b>${cards.length}</b><span>different cards</span></div>
        <div class="stat"><b>${totalQty}</b><span>cards in total</span></div>
        <div class="stat"><b>${kr(now)}</b><span>value today${priced < cards.length ? ` (${priced}/${cards.length} priced)` : ""}</span></div>
        ${then ? `<div class="stat"><b class="${change >= 0 ? "up" : "down"}">${change >= 0 ? "↑" : "↓"} ${kr(Math.abs(change))}</b><span>since you added them</span></div>` : ""}
        ${paid ? `<div class="stat"><b>${kr(paid)}</b><span>you paid (where noted)</span></div>` : ""}`;
    };
    const drawGrid = () => {
      if (seq !== renderSeq || !document.getElementById("own-grid")) return;
      const q = ownedFilter.toLowerCase().trim();
      let cards = all();
      if (ownedTradeOnly) cards = cards.filter((c) => c.trade > 0);
      const sorters = { value: (a, b) => (ownedNow[keyC(b)] || 0) - (ownedNow[keyC(a)] || 0), name: (a, b) => a.name.localeCompare(b.name), set: (a, b) => (a.setName || "").localeCompare(b.setName || "") || String(a.num).localeCompare(String(b.num), undefined, { numeric: true }) };
      if (sorters[ownedSort]) cards.sort(sorters[ownedSort]);
      // name matches also tell us which Pokédex numbers to include
      const nameHits = cards.filter((c) => q && (c.name + " " + c.setName).toLowerCase().includes(q));
      const dex = new Set(dexSet);
      nameHits.forEach((c) => { if (Array.isArray(c.dexId) && c.dexId.length === 1) dex.add(c.dexId[0]); });
      const list = !q ? cards : cards.filter((c) => nameHits.includes(c) || (Array.isArray(c.dexId) && c.dexId.some((n) => dex.has(n))));
      const langsIn = new Set(list.map((c) => c.lang));
      const multi = new Set(cards.map((c) => c.lang)).size > 1;
      document.getElementById("own-info").textContent = q ? `${list.length} card${list.length === 1 ? "" : "s"} found${langsIn.size ? " in " + [...langsIn].map(langName).join(", ") : ""}` : "";
      document.getElementById("own-grid").innerHTML = list.length
        ? `<div class="grid">${list.map((c) => tile(c.lang, c, { showLang: multi, value: ownedNow[keyC(c)] === undefined ? null : ownedNow[keyC(c)] * c.qty })).join("")}</div>`
        : cards.length || ownedTradeOnly ? `<div class="panel muted">${ownedTradeOnly && !q ? "No cards marked for trade yet. Open a card and set “For trade”." : `No owned cards match “${esc(ownedFilter)}”.`}</div>`
        : `<div class="panel muted">No owned cards yet. Find cards in <a href="#cards">Cards</a> and tap “+ Owned”.</div>`;
    };
    drawStats();
    $view.querySelectorAll("[data-osort]").forEach((b) => (b.onclick = () => { ownedSort = b.dataset.osort; $view.querySelectorAll("[data-osort]").forEach((x) => { x.classList.toggle("on", x === b); x.classList.toggle("gold", x === b); }); drawGrid(); }));
    document.getElementById("own-trade").onclick = (e) => { ownedTradeOnly = !ownedTradeOnly; e.target.classList.toggle("on", ownedTradeOnly); e.target.classList.toggle("gold", ownedTradeOnly); drawGrid(); };
    wireTradePanel(() => viewOwned());
    refreshOwnedValues((done, total) => {
      if (seq !== renderSeq) return;
      const pEl = document.getElementById("own-progress");
      if (pEl) pEl.textContent = done < total ? `Updating today's prices… ${done}/${total}` : "";
      drawStats(); drawGrid();
    });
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
          return (cards || []).filter((c) => !isPocketCard(c.id) && (!pk || nameHasPokemon(c.name || "", name))).reverse()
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
      try { wantPriceCache[k] = cardPriceOptions(await cardWithPrices(w.lang, w.id), w); }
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
  //  SHARED TRADE LIST – read-only link to the cards you marked "for trade"
  // ============================================================
  let tradeToken = null;
  function tradeSettings() {
    if (!state.tradeShare || typeof state.tradeShare !== "object") state.tradeShare = {};
    const d = { on: false, name: "" };
    Object.keys(d).forEach((k) => { if (state.tradeShare[k] === undefined) state.tradeShare[k] = d[k]; });
    return state.tradeShare;
  }
  const tradeLink = (t) => location.origin + location.pathname + "#trade?t=" + t;
  const tradeCards = () => Object.values(state.owned).filter((c) => c.trade > 0);
  function tradeSnapshot() {
    const ts = tradeSettings();
    return { v: 1, name: String(ts.name || (state.share && state.share.name) || "").slice(0, 60),
      cards: tradeCards().sort((a, b) => a.name.localeCompare(b.name)).map((c) => ({ id: c.id, lang: c.lang, name: c.name, img: c.img || "", num: c.num || "", setName: c.setName || "",
        qty: Math.min(c.trade, c.qty), cond: c.cond || "", grade: c.gradeCo ? (c.gradeCo + " " + (c.grade || "")).trim() : "" })) };
  }
  async function pushTrade() {
    if (!Sync.user || !Sync.client || !tradeSettings().on) return;
    const { data, error } = await Sync.client.from("shared_trades")
      .upsert({ user_id: Sync.user.id, data: tradeSnapshot(), updated_at: new Date().toISOString() }, { onConflict: "user_id" })
      .select("token").single();
    if (error) { console.error(error); return; }
    if (data) tradeToken = data.token;
  }
  async function loadTradeToken() {
    if (!Sync.user || !Sync.client) return null;
    const { data } = await Sync.client.from("shared_trades").select("token").eq("user_id", Sync.user.id).maybeSingle();
    return (tradeToken = data ? data.token : null);
  }
  async function stopTrade() {
    if (Sync.user && Sync.client) await Sync.client.from("shared_trades").delete().eq("user_id", Sync.user.id);
    tradeToken = null;
  }
  const tradeLine = (c) => `${c.qty || c.trade}× ${c.name} – ${c.setName || "?"} #${c.num || "?"} (${langName(c.lang)})${c.grade ? " – " + c.grade : c.cond ? " – " + c.cond : ""}`;
  function tradePanelHtml() {
    const ts = tradeSettings(), n = tradeCards().length;
    if (!n && !ts.on) return "";
    const copyBtn = `<button class="btn sm" data-trade="text">Copy as text</button>`;
    if (!Sync.configured() || !Sync.user) return `<div class="panel small share-panel"><div class="row"><span class="grow"><b>${n} card${n === 1 ? "" : "s"} for trade.</b>${Sync.configured() ? " Sign in to share them as a link." : ""}</span>${copyBtn}</div></div>`;
    if (!ts.on) return `<div class="panel small share-panel"><div class="row"><span class="grow"><b>${n} card${n === 1 ? "" : "s"} for trade</b> – share them as a read-only link. Nothing else from your account is shared.</span>
      ${copyBtn}<button class="btn sm primary" data-trade="on">Share my trade list</button></div></div>`;
    return `<div class="panel small share-panel on">
      <div class="row"><b class="grow">🔁 Your trade list is shared (${n} card${n === 1 ? "" : "s"})</b><button class="btn sm danger" data-trade="off">Stop sharing</button></div>
      <div class="row" style="margin-top:8px"><input type="text" readonly id="trade-url" value="${esc(tradeToken ? tradeLink(tradeToken) : "Making your link…")}" style="flex:1">
        <button class="btn sm primary" data-trade="copy">Copy link</button>${copyBtn}</div>
      <div class="row" style="margin-top:8px">
        <label class="field" style="margin:0;flex:1;min-width:160px">Name shown on the list<input type="text" id="trade-name" maxlength="60" placeholder="e.g. Daniel" value="${esc(ts.name)}"></label>
        <button class="btn sm" data-trade="new" title="Makes a new link – the old one stops working">New link</button>
      </div></div>`;
  }
  function wireTradePanel(redraw) {
    const ts = tradeSettings();
    $view.querySelectorAll("[data-trade]").forEach((b) => (b.onclick = async () => {
      const a = b.dataset.trade;
      if (a === "text") return copyText((ts.name ? ts.name + "'s trades" : "For trade") + ":\n" + tradeCards().map(tradeLine).join("\n"), "List copied");
      if (a === "copy") return tradeToken ? copyText(tradeLink(tradeToken), "Link copied") : null;
      if (a === "on") { ts.on = true; save(); await pushTrade(); toast("Your trade list is shared"); return redraw(); }
      if (a === "off") { if (!confirm("Stop sharing? The link will stop working.")) return; ts.on = false; save(); await stopTrade(); return redraw(); }
      if (a === "new") { if (!confirm("Make a new link? The old link will stop working.")) return; await stopTrade(); await pushTrade(); toast("New link made"); return redraw(); }
    }));
    const nm = document.getElementById("trade-name"); if (nm) nm.onchange = () => { ts.name = nm.value.trim(); save(); };
    if (ts.on && Sync.user && !tradeToken) loadTradeToken().then((t) => { const set = () => { const u = document.getElementById("trade-url"); if (u && tradeToken) u.value = tradeLink(tradeToken); }; if (t) set(); else pushTrade().then(set); });
  }
  async function viewTrade(params) {
    const t = params.get("t");
    $view.innerHTML = `<div class="spinner">Loading trade list…</div>`;
    const c = sbClient();
    if (!c || !/^[0-9a-f-]{36}$/i.test(t || "")) { $view.innerHTML = `<div class="panel">This link isn't valid.</div>`; return; }
    const { data, error } = await c.rpc("get_shared_trades", { p_token: t });
    if (error || !data || !data.data) { $view.innerHTML = `<h1>Trade list</h1><div class="panel">This trade list isn't shared any more, or the link is wrong.</div>`; return; }
    const d = data.data, cards = d.cards || [];
    const updated = data.updated_at ? new Date(data.updated_at).toLocaleDateString("da-DK", { day: "numeric", month: "short", year: "numeric" }) : "";
    $view.innerHTML = `<h1>${d.name ? esc(d.name) + "'s trades" : "Trade list"}</h1>
      <p class="sub">${cards.length} card${cards.length === 1 ? "" : "s"} up for trade${updated ? " · updated " + esc(updated) : ""}. Interested? Get in touch with ${d.name ? esc(d.name) : "the owner"}.</p>
      <div class="row" style="margin-bottom:12px"><button class="btn sm" id="shared-copy">Copy as text</button></div>
      ${cards.length ? `<div class="share-grid">${cards.map((w) => `<div class="share-card">
        <div class="card-tile" data-card="${esc(w.id)}" data-lang="${esc(w.lang)}">${cardPic(w, w.lang, "low", 'loading="lazy"')}${w.qty > 1 ? `<span class="badge">×${w.qty}</span>` : ""}</div>
        <div class="share-info"><b>${esc(w.name)}</b>
          <div class="muted small">${esc(w.setName)} #${esc(w.num)} · ${esc(langName(w.lang))}</div>
          ${w.grade ? `<div class="small"><b>${esc(w.grade)}</b></div>` : w.cond ? `<div class="small">Condition: <b>${esc(w.cond)}</b></div>` : ""}
        </div></div>`).join("")}</div>` : `<div class="panel muted">Nothing up for trade right now.</div>`}
      <p class="muted small" style="margin-top:18px">Made with <a href="./">Peick Pulls</a> – track your own Pokémon TCG collection.</p>`;
    document.getElementById("shared-copy").onclick = () => copyText((d.name ? d.name + "'s trades" : "For trade") + ":\n" + cards.map(tradeLine).join("\n"), "List copied");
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
      <h2>Install as an app</h2>${installPanelHtml()}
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
              ${(s.cm || s.tcg) && Sync.configured() ? `<button class="btn sm" data-hist="${esc(s.id)}">📈 History</button>` : ""}
              <button class="btn sm" data-edit="${esc(s.id)}" style="margin-left:auto">Edit</button>
            </div>
            <div class="hist-box hidden" id="hist-${esc(s.id)}"></div>
            <div class="row hidden">
            </div>
          </div>`;
        }).join("") : `<div class="panel muted">No products here yet. Tap “+ Add product”.</div>`}`;
      $view.querySelectorAll("[data-type]").forEach((b) => b.addEventListener("click", () => { sealedType = b.dataset.type; viewSealed(); }));
      document.getElementById("add-sealed").onclick = () => sealedForm();
      $view.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => sealedForm(state.sealed.find((s) => s.id === b.dataset.edit))));
      $view.querySelectorAll("[data-hist]").forEach((b) => b.addEventListener("click", () => toggleHistory(state.sealed.find((s) => s.id === b.dataset.hist))));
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

  // ---------- price history graph (saved daily by the price job) ----------
  async function toggleHistory(s) {
    const box = document.getElementById("hist-" + s.id); if (!box) return;
    if (!box.classList.contains("hidden")) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    box.innerHTML = `<div class="muted small">Loading price history…</div>`;
    const lang = sLang(s);
    const series = [
      s.cm && { key: s.cm, label: "Cardmarket" + (lang !== "all" ? " (any language)" : ""), color: "#6fa8ff" },
      s.tcg && { key: s.tcg, label: "TCGplayer", color: "#ef6f6c" },
      { key: "ebay:" + ebayKeyOf(s.name, lang), label: "eBay", color: "#e0b85c" }
    ].filter(Boolean);
    const since = new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10);
    const c = sbClient(); if (!c) { box.innerHTML = `<div class="muted small">Sign-in isn't set up, so there's no price history.</div>`; return; }
    const { data, error } = await c.from("sealed_history").select("key,day,price_dkk").in("key", series.map((x) => x.key)).gte("day", since).order("day");
    if (error) { box.innerHTML = `<div class="muted small">Price history isn't switched on yet (run the latest supabase-setup.sql).</div>`; return; }
    series.forEach((x) => (x.points = (data || []).filter((r) => r.key === x.key).map((r) => ({ day: r.day, price: +r.price_dkk }))));
    const withData = series.filter((x) => x.points.length);
    const days = new Set((data || []).map((r) => r.day)).size;
    if (days < 2) { box.innerHTML = `<div class="muted small">📈 Price history has just started – a new point is added every morning, so check back in a few days.</div>`; return; }
    box.innerHTML = priceChart(withData, +s.target || 0);
  }
  function priceChart(series, target) {
    const W = 560, H = 180, L = 52, R = 10, T = 12, B = 26;
    const all = series.flatMap((x) => x.points);
    const days = [...new Set(all.map((p) => p.day))].sort();
    let lo = Math.min(...all.map((p) => p.price), target || Infinity), hi = Math.max(...all.map((p) => p.price), target || 0);
    if (lo === hi) { lo *= 0.95; hi *= 1.05; }
    const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    const t0 = new Date(days[0]).getTime(), t1 = Math.max(new Date(days[days.length - 1]).getTime(), t0 + 864e5);
    const x = (d) => L + ((new Date(d).getTime() - t0) / (t1 - t0)) * (W - L - R);
    const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    const fmtD = (d) => new Date(d).toLocaleDateString("da-DK", { day: "numeric", month: "short" });
    const grid = [0, 0.5, 1].map((f) => { const v = lo + (hi - lo) * (1 - f), yy = T + f * (H - T - B); return `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" class="g"/><text x="${L - 6}" y="${yy + 4}" text-anchor="end">${Math.round(v).toLocaleString("da-DK")}</text>`; }).join("");
    const lines = series.map((sr) => {
      const pts = sr.points.map((p) => `${x(p.day).toFixed(1)},${y(p.price).toFixed(1)}`).join(" ");
      const last = sr.points[sr.points.length - 1];
      return `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="2.2" stroke-linejoin="round"/>` +
        `<circle cx="${x(last.day)}" cy="${y(last.price)}" r="3.5" fill="${sr.color}"/>`;
    }).join("");
    const tl = target ? `<line x1="${L}" x2="${W - R}" y1="${y(target)}" y2="${y(target)}" class="t"/><text x="${W - R}" y="${y(target) - 4}" text-anchor="end" class="tl">your price ${kr(target)}</text>` : "";
    const legend = series.map((sr) => { const last = sr.points[sr.points.length - 1], first = sr.points[0], ch = last.price - first.price;
      return `<span class="lg"><i style="background:${sr.color}"></i>${esc(sr.label)} <b>${kr(last.price)}</b> <span class="${ch <= 0 ? "dn" : "up"}">${ch === 0 ? "±0" : (ch < 0 ? "↓ " : "↑ ") + kr(Math.abs(ch))}</span></span>`; }).join("");
    return `<svg class="hist-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Price history">${grid}${tl}${lines}
      <text x="${L}" y="${H - 6}">${esc(fmtD(days[0]))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(fmtD(days[days.length - 1]))}</text></svg>
      <div class="hist-legend">${legend}</div><div class="muted small">Change since ${esc(fmtD(days[0]))} · prices in kr, saved once a day.</div>`;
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
  // Shops – near any address you pick, with your own favourites, notes and "last visited" (saved to your account)
  const SHOP_HOME = window.PACK_PULSE_SHOP_HOME || { address: CFG.homeAddress || "", lat: 55.71848, lng: 11.70804 };
  const OSM_KIND = { games: "Game shop", toys: "Toy shop", comic: "Comic shop", collector: "Collector shop", hobby: "Hobby shop", anime: "Anime shop", trade_cards: "Card shop" };
  const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter"];
  const mapShopsRun = {};
  function kmBetween(a, b) {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(h));
  }
  function shopArea() {
    const a = state.shopArea && typeof state.shopArea === "object" ? state.shopArea : {};
    return { address: a.address || SHOP_HOME.address, lat: +a.lat || SHOP_HOME.lat, lng: +a.lng || SHOP_HOME.lng, km: Math.min(200, Math.max(5, +a.km || 50)) };
  }
  async function geocode(q) {
    const r = await fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" + encodeURIComponent(q), { headers: { "Accept-Language": "da,en" } });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    return j[0] ? { lat: +j[0].lat, lng: +j[0].lon, label: j[0].display_name } : null;
  }
  // address suggestions while typing (Photon – OpenStreetMap search made for search-as-you-type)
  async function addressSuggest(q, near) {
    const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=10&lat=${near.lat.toFixed(3)}&lon=${near.lng.toFixed(3)}`);
    if (!r.ok) throw new Error(r.status);
    const seen = new Set(), out = [];
    for (const f of (await r.json()).features || []) {
      const p = f.properties || {}, [lng, lat] = (f.geometry && f.geometry.coordinates) || [];
      if (!lat) continue;
      const road = [p.street || (p.type === "street" ? p.name : ""), p.housenumber].filter(Boolean).join(" ");
      const town = [p.postcode, p.city || p.district || p.county].filter(Boolean).join(" ");
      let main, sub;
      if (p.housenumber || (p.type === "street")) { main = road || p.name; sub = town; }
      else if (p.name && p.type === "house") { main = p.name; sub = [road, town].filter(Boolean).join(", "); }
      else { main = p.name || town; sub = [p.postcode && p.postcode !== main ? p.postcode : "", p.country].filter(Boolean).join(", "); }
      if (!main) continue;
      if (p.countrycode && p.countrycode !== "DK" && sub.indexOf(p.country || "#") < 0) sub = [sub, p.country].filter(Boolean).join(", ");
      const k = (main + "|" + sub).toLowerCase();
      if (seen.has(k)) continue; seen.add(k);
      out.push({ main, sub, lat: +lat.toFixed(5), lng: +lng.toFixed(5), dk: p.countrycode === "DK" });
    }
    return out.sort((a, b) => b.dk - a.dk).slice(0, 5);
  }
  async function reverseGeocode(lat, lng) {
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&lat=${lat}&lon=${lng}`, { headers: { "Accept-Language": "da,en" } });
      const j = await r.json(), a = j.address || {};
      return [[a.road, a.house_number].filter(Boolean).join(" "), [a.postcode, a.town || a.city || a.village].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "My location";
    } catch (e) { return "My location"; }
  }
  // game/toy/comic/collector shops from OpenStreetMap around a point (saved for a week)
  function mapShops(area) {
    const km = Math.min(area.km, 100);
    const key = "osmshops1_" + area.lat.toFixed(2) + "_" + area.lng.toFixed(2) + "_" + km;
    const hit = cacheGet(key, 7 * 864e5);
    if (hit) return Promise.resolve(hit);
    if (mapShopsRun[key]) return mapShopsRun[key];
    const q = `[out:json][timeout:60];nwr["shop"~"^(games|toys|comic|collector|hobby|anime|trade_cards)$"](around:${km * 1000},${area.lat.toFixed(5)},${area.lng.toFixed(5)});out center tags 300;`;
    return (mapShopsRun[key] = (async () => {
      let last = null;
      for (const ep of OVERPASS) {
        try {
          const r = await fetch(ep, { method: "POST", body: "data=" + encodeURIComponent(q) });
          if (!r.ok) throw new Error(r.status);
          const j = await r.json();
          const list = (j.elements || []).filter((e) => e.tags && e.tags.name).map((e) => {
            const t = e.tags, lat = e.lat || (e.center && e.center.lat), lng = e.lon || (e.center && e.center.lon);
            const street = [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" "), town = [t["addr:postcode"], t["addr:city"]].filter(Boolean).join(" ");
            return { key: "osm:" + e.type[0] + e.id, name: t.name, kind: t.shop, lat, lng, address: [street, town].filter(Boolean).join(", "),
              hours: t.opening_hours || "", phone: t.phone || t["contact:phone"] || "", website: t.website || t["contact:website"] || "" };
          }).filter((x) => x.lat && x.lng);
          cacheSet(key, list);
          return list;
        } catch (e) { last = e; }
      }
      delete mapShopsRun[key];
      throw last || new Error("map search failed");
    })());
  }
  function viewShops() {
    if (!state.shops || typeof state.shops !== "object") state.shops = {};
    const area = shopArea(), here = { lat: area.lat, lng: area.lng };
    const seq = renderSeq;
    const mine = (k) => state.shops[k] || {};
    const visited = (d) => { if (!d) return ""; const days = Math.round((Date.now() - new Date(d).getTime()) / 864e5); return days <= 0 ? "today" : days === 1 ? "yesterday" : days < 60 ? days + " days ago" : new Date(d).toLocaleDateString("da-DK", { day: "numeric", month: "short", year: "numeric" }); };
    const kmText = (d) => (d < 10 ? d.toFixed(1).replace(".", ",") : Math.round(d)) + " km";
    const byDist = (a, b) => (!!mine(b.key).fav - !!mine(a.key).fav) || a.dist - b.dist;
    const checked = SHOPS.map((s) => Object.assign({ key: s.name, checked: true }, s, { dist: s.lat ? kmBetween(here, s) : 9999 }))
      .filter((s) => s.dist <= area.km || mine(s.key).fav).sort(byDist);
    const card = (s) => { const m = mine(s.key); const dest = s.address || s.lat + "," + s.lng;
      return `<div class="panel shop ${m.fav ? "fav" : ""}" data-shop="${esc(s.key)}">
        <div class="row"><button class="star ${m.fav ? "on" : ""}" data-fav title="${m.fav ? "Remove from favourites" : "Add to favourites"}">${m.fav ? "★" : "☆"}</button><b class="grow">${esc(s.name)}</b><span class="pill">${kmText(s.dist)}</span></div>
        <div class="muted small" style="margin:4px 0 6px">${s.checked ? esc(s.type) : `${esc(OSM_KIND[s.kind] || "Shop")} · <span class="map-tag">found on the map – may not sell Pokémon</span>`}</div>
        ${s.address ? `<div class="small">📍 ${esc(s.address)}</div>` : ""}
        ${s.hours ? `<div class="small">🕒 ${esc(s.hours)}</div>` : ""}
        ${m.visited ? `<div class="small gold-text">✓ Last visited ${esc(visited(m.visited))}</div>` : ""}
        <textarea data-note rows="1" placeholder="Your notes, e.g. “has Japanese boxes”" class="shop-note">${esc(m.note || "")}</textarea>
        <div class="row" style="margin-top:8px">
          <a class="btn sm" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(area.lat + "," + area.lng)}&destination=${encodeURIComponent(dest)}">Directions</a>
          ${s.website ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(/^https?:/i.test(s.website) ? s.website : "https://" + s.website)}">Website</a>` : ""}
          ${s.phone ? `<a class="btn sm" href="tel:${esc(s.phone.replace(/\s/g, ""))}">Call</a>` : ""}
          <button class="btn sm" data-visit style="margin-left:auto">I was here today</button>
          ${m.visited ? `<button class="btn sm" data-unvisit title="Clear last visited">×</button>` : ""}
        </div></div>`; };
    $view.innerHTML = `<h1>Shops</h1>
      <div class="panel shop-area">
        <div class="row"><div class="addr-box grow"><input id="shop-addr" type="search" autocomplete="off" placeholder="Address, town or postcode" value="${esc(area.address)}"><div class="addr-list hidden" id="addr-list" role="listbox"></div></div><button class="btn sm primary" id="shop-find">Search</button></div>
        <div class="row" style="margin-top:8px"><button class="btn sm" id="shop-gps">📍 Use my location</button>
          <label class="grow small range-lab">Within <b id="km-val">${area.km} km</b><input id="shop-km" type="range" min="5" max="200" step="5" value="${area.km}"></label></div>
      </div>
      <p class="sub">Closest first${Object.values(state.shops).some((m) => m.fav) ? ", your favourites on top" : ""}. Distances are straight-line from your address – tap Directions for the real drive. Stock isn't live, so check the shop's site before driving.</p>
      <h2 class="shop-h">Pokémon shops we've checked <span class="muted small">(${checked.length})</span></h2>
      ${checked.length ? checked.map(card).join("") : `<div class="panel muted small">None of our checked shops are within ${area.km} km. Try a bigger distance, or look at the map results below.</div>`}
      <h2 class="shop-h">More shops nearby on the map <span class="muted small" id="map-count"></span></h2>
      <div id="map-shops"><div class="panel muted small">Searching the map for game, toy and collector shops… this can take up to half a minute the first time.</div></div>`;
    const set = (k, patch) => { state.shops[k] = Object.assign({}, state.shops[k] || {}, patch); save(); };
    const wire = (root) => root.querySelectorAll("[data-shop]").forEach((el) => {
      const k = el.dataset.shop;
      el.querySelector("[data-fav]").onclick = () => { set(k, { fav: !mine(k).fav }); viewShops(); };
      el.querySelector("[data-visit]").onclick = () => { set(k, { visited: new Date().toISOString().slice(0, 10) }); toast("Saved"); viewShops(); };
      const un = el.querySelector("[data-unvisit]"); if (un) un.onclick = () => { set(k, { visited: null }); viewShops(); };
      const note = el.querySelector("[data-note]");
      const grow = () => { note.style.height = "auto"; note.style.height = note.scrollHeight + 2 + "px"; };
      grow(); note.oninput = grow;
      note.onchange = () => { set(k, { note: note.value.trim() }); toast("Note saved"); };
    });
    wire($view);
    const setArea = (patch) => {
      if (patch.address && patch.lat) {
        const rec = (Array.isArray(state.shopRecent) ? state.shopRecent : []).filter((x) => x.address.toLowerCase() !== patch.address.toLowerCase());
        state.shopRecent = [{ address: patch.address, lat: patch.lat, lng: patch.lng }].concat(rec).slice(0, 5);
      }
      state.shopArea = Object.assign({}, area, patch); save(); viewShops();
    };
    const addr = document.getElementById("shop-addr"), findBtn = document.getElementById("shop-find");
    const find = async () => {
      const q = addr.value.trim(); if (!q) return;
      findBtn.disabled = true; findBtn.textContent = "Searching…";
      try { const g = await geocode(q); if (!g) { toast("Couldn't find that address – try adding the town or postcode"); return; } setArea({ address: q, lat: g.lat, lng: g.lng }); }
      catch (e) { toast("Address search isn't answering – try again in a moment"); }
      finally { findBtn.disabled = false; findBtn.textContent = "Search"; }
    };
    findBtn.onclick = find;
    // dropdown with recent addresses (🕒) and suggestions (📍) while typing
    const listEl = document.getElementById("addr-list");
    let items = [], active = -1, typeSeq = 0, timer = null;
    const recentFor = (q) => (Array.isArray(state.shopRecent) ? state.shopRecent : []).filter((x) => !q || x.address.toLowerCase().includes(q.toLowerCase())).slice(0, q ? 2 : 5)
      .map((x) => ({ recent: true, main: x.address.split(",")[0], sub: x.address.split(",").slice(1).join(",").trim(), address: x.address, lat: x.lat, lng: x.lng }));
    const close = () => { listEl.classList.add("hidden"); active = -1; };
    const draw = () => {
      if (!items.length) return close();
      listEl.innerHTML = items.map((it, i) => `<div class="addr-item ${i === active ? "on" : ""}" data-i="${i}" role="option"><span class="addr-ico">${it.recent ? "🕒" : "📍"}</span><span class="addr-txt"><b>${esc(it.main)}</b>${it.sub ? ` <span class="muted">${esc(it.sub)}</span>` : ""}</span></div>`).join("");
      listEl.classList.remove("hidden");
    };
    const pick = (it) => { close(); addr.value = it.address || [it.main, it.sub].filter(Boolean).join(", "); setArea({ address: addr.value, lat: it.lat, lng: it.lng }); };
    listEl.addEventListener("mousedown", (e) => e.preventDefault()); // keep the box focused while tapping a suggestion
    listEl.addEventListener("click", (e) => { const el = e.target.closest("[data-i]"); if (el) pick(items[+el.dataset.i]); });
    addr.addEventListener("focus", () => { if (!addr.value.trim() || addr.value === area.address) { items = recentFor(""); active = -1; draw(); } });
    addr.addEventListener("blur", () => setTimeout(close, 150));
    addr.addEventListener("input", () => {
      const q = addr.value.trim(), my = ++typeSeq;
      clearTimeout(timer);
      items = recentFor(q); active = -1; draw();
      if (q.length < 3) return;
      timer = setTimeout(async () => {
        try {
          const sug = await addressSuggest(q, here);
          if (my !== typeSeq) return;
          const rec = recentFor(q);
          items = rec.concat(sug.filter((s) => !rec.some((r) => Math.abs(r.lat - s.lat) < 1e-4 && Math.abs(r.lng - s.lng) < 1e-4))).slice(0, 6);
          draw();
        } catch (e) {}
      }, 250);
    });
    addr.addEventListener("keydown", (e) => {
      const open = !listEl.classList.contains("hidden") && items.length;
      if (e.key === "ArrowDown" && open) { e.preventDefault(); active = (active + 1) % items.length; draw(); }
      else if (e.key === "ArrowUp" && open) { e.preventDefault(); active = (active - 1 + items.length) % items.length; draw(); }
      else if (e.key === "Escape") close();
      else if (e.key === "Enter") { e.preventDefault(); if (open && active >= 0) pick(items[active]); else { close(); find(); } }
    });
    document.getElementById("shop-gps").onclick = (ev) => {
      if (!navigator.geolocation) return toast("This browser can't share your location");
      ev.target.textContent = "📍 Finding you…";
      navigator.geolocation.getCurrentPosition(async (p) => {
        const lat = +p.coords.latitude.toFixed(5), lng = +p.coords.longitude.toFixed(5);
        setArea({ lat, lng, address: await reverseGeocode(lat, lng) });
      }, () => { ev.target.textContent = "📍 Use my location"; toast("Location was blocked – type your address instead"); }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
    };
    const km = document.getElementById("shop-km");
    km.oninput = () => (document.getElementById("km-val").textContent = km.value + " km");
    km.onchange = () => setArea({ km: +km.value });
    // map results (skipping shops that are already in our checked list)
    mapShops(area).then((list) => {
      if (seq !== renderSeq) return;
      const box = document.getElementById("map-shops"); if (!box) return;
      const found = list.map((s) => Object.assign({}, s, { dist: kmBetween(here, s) }))
        .filter((s) => s.dist <= area.km && !SHOPS.some((c) => c.lat && kmBetween(c, s) < 0.15))
        .sort(byDist);
      document.getElementById("map-count").textContent = "(" + found.length + ")";
      box.innerHTML = found.length ? found.map(card).join("") : `<div class="panel muted small">No other game, toy or collector shops on the map within ${area.km} km${area.km > 100 ? " (the map search goes up to 100 km)" : ""}.</div>`;
      wire(box);
    }).catch(() => {
      if (seq !== renderSeq) return;
      const box = document.getElementById("map-shops");
      if (box) box.innerHTML = `<div class="panel muted small">The free map service is busy right now. <button class="btn sm" id="map-retry">Try again</button></div>`;
      const b = document.getElementById("map-retry"); if (b) b.onclick = () => viewShops();
    });
  }

  // ---------------- router ----------------
  const views = { languages: viewLanguages, sets: viewSets, cards: viewCards, owned: viewOwned, binder: viewBinder, wants: viewWants, profile: viewProfile, sealed: viewSealed, shops: viewShops, unsubscribe: viewUnsubscribe, share: viewShare, trade: viewTrade };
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
  // ---------------- install as an app ----------------
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; if (current === "profile") render(); });
  window.addEventListener("appinstalled", () => { installPrompt = null; toast("Installed – find Peick Pulls on your home screen"); });
  const isInstalled = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  function installPanelHtml() {
    if (isInstalled()) return `<div class="panel small">✓ You're using Peick Pulls as an app.</div>`;
    if (installPrompt) return `<div class="panel small"><div class="row"><span class="grow">Install Peick Pulls on this device – it opens full-screen from its own icon, starts faster and works with bad signal.</span><button class="btn primary sm" id="install-app">Install app</button></div></div>`;
    if (isIOS()) return `<div class="panel small">To install on iPhone or iPad: open this site in <b>Safari</b>, tap <b>Share</b> <span aria-hidden="true">⬆︎</span>, then <b>Add to Home Screen</b>.</div>`;
    return `<div class="panel small">To install: open the browser menu and choose <b>Install app</b> or <b>Add to Home screen</b>.</div>`;
  }
  document.addEventListener("click", async (e) => {
    if (!e.target.closest || !e.target.closest("#install-app") || !installPrompt) return;
    installPrompt.prompt();
    try { await installPrompt.userChoice; } catch (x) {}
    installPrompt = null; if (current === "profile") render();
  });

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
