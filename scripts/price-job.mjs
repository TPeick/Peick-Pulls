// ============================================================
//  PEICK PULLS – DAILY PRICE JOB
//  Runs once a day on GitHub (see .github/workflows/price-alerts.yml).
//
//  1. Downloads Cardmarket's public price files (sealed products)
//  2. Downloads TCGplayer's sealed prices via tcgcsv.com
//  3. Saves everything to the "sealed_catalog" table in Supabase
//  4. Looks up the cheapest matching eBay listing for watched products
//  5. Checks every signed-in user's Sealed products against their
//     target price and emails them (via Resend) when one drops under.
//
//  Settings come from GitHub "secrets" – see the README.
// ============================================================

const env = process.env;
const SUPABASE_URL = (() => { try { return new URL((env.SUPABASE_URL || "").trim()).origin; } catch (e) { return ""; } })(); // base address only
const SERVICE_KEY = env.SUPABASE_SERVICE_KEY || "";
const RESEND_KEY = env.RESEND_API_KEY || "";
const ALERT_FROM = env.ALERT_FROM || "Peick Pulls <alerts@example.com>";
const SITE_URL = (env.SITE_URL || "").replace(/\/$/, "");
const EUR_DKK = +(env.EUR_DKK || 7.46);
const USD_DKK = +(env.USD_DKK || 6.90);
const TCG_LANG = { "3": "en", "85": "ja" }; // TCGplayer category -> card language
const TCG_CATEGORIES = (env.TCG_CATEGORIES || "3,85").split(",").map((s) => s.trim()).filter(Boolean); // 3 = Pokémon, 85 = Pokémon Japan
const DRY_RUN = env.DRY_RUN === "1"; // "1" = don't send emails, just print them
// Sources (can be pointed elsewhere for testing)
const CM_BASE = env.CM_BASE || "https://downloads.s3.cardmarket.com/productCatalog";
const TCG_BASE = env.TCG_BASE || "https://tcgcsv.com/tcgplayer";
const RESEND_URL = env.RESEND_URL || "https://api.resend.com/emails";
// eBay (optional – leave the secrets out to skip eBay)
const EBAY_ID = env.EBAY_CLIENT_ID || "";
const EBAY_SECRET = env.EBAY_CLIENT_SECRET || "";
const EBAY_MARKET = env.EBAY_MARKETPLACE || "EBAY_DE";
const EBAY_API = env.EBAY_API || "https://api.ebay.com";
const UA = "PeickPulls/1.0 (price alerts)";
const TCGDEX = env.TCGDEX_BASE || "https://api.tcgdex.net/v2";
const CM_LANG = { en: 1, fr: 2, de: 3, es: 4, it: 5, "zh-cn": 6, ja: 7, pt: 8, ko: 10, "zh-tw": 11 };

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n) => (n == null || isNaN(n) ? null : Math.round(n * 100) / 100);

if (!SUPABASE_URL || !SERVICE_KEY) { console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY"); process.exit(1); }

async function getJson(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
      if (!r.ok) throw new Error(r.status + " " + r.statusText);
      return await r.json();
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await sleep(1500 * i);
    }
  }
}

// ---------- Supabase (REST, using the secret service key) ----------
// Works with both the old "service_role" key (a JWT) and the newer "sb_secret_…" keys
const sbHeaders = { apikey: SERVICE_KEY, "Content-Type": "application/json", ...(SERVICE_KEY.split(".").length === 3 ? { Authorization: "Bearer " + SERVICE_KEY } : {}) };
async function sb(path, opts = {}) {
  const r = await fetch(SUPABASE_URL + path, { ...opts, headers: { ...sbHeaders, ...(opts.headers || {}) } });
  if (!r.ok) throw new Error(`Supabase ${path}: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function sbAll(table, select) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = await sb(`/rest/v1/${table}?select=${select}`, { headers: { Range: `${from}-${from + 999}`, "Range-Unit": "items" } });
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}
async function sbUpsert(table, rows, conflict) {
  for (let i = 0; i < rows.length; i += 500) {
    await sb(`/rest/v1/${table}?on_conflict=${conflict}`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows.slice(i, i + 500))
    });
  }
}

// ---------- 1. Cardmarket ----------
async function cardmarket() {
  log("Cardmarket: downloading sealed product list + price guide…");
  const [products, guide] = await Promise.all([
    getJson(`${CM_BASE}/productList/products_nonsingles_6.json`),
    getJson(`${CM_BASE}/priceGuide/price_guide_6.json`)
  ]);
  const prices = new Map((guide.priceGuides || []).map((p) => [p.idProduct, p]));
  cmGuide = prices;
  const now = new Date().toISOString();
  const rows = (products.products || []).map((p) => {
    const g = prices.get(p.idProduct) || {};
    return {
      key: "cm:" + p.idProduct, source: "cardmarket", product_id: String(p.idProduct), lang: null, // Cardmarket prices cover all languages
      name: p.name, category: p.categoryName || null, expansion: null,
      url: `https://www.cardmarket.com/en/Pokemon/Products?idProduct=${p.idProduct}`, image: null,
      low_dkk: g.low ? round(g.low * EUR_DKK) : null,
      trend_dkk: g.trend ? round(g.trend * EUR_DKK) : null,
      market_dkk: null, updated_at: now
    };
  });
  log(`Cardmarket: ${rows.length} sealed products (${rows.filter((r) => r.low_dkk).length} with prices)`);
  return rows;
}

// ---------- 1b. Cardmarket singles ----------
// TCGdex often links every version of a card (normal, full art, secret rare) to the same
// Cardmarket product. We save Cardmarket's own list of singles + prices, so the site can
// pick the right product for each version (matched by name, attacks and number order).
let cmGuide = null;
const num = (v) => (v == null || v === "" ? null : +v);
async function cardmarketSingles() {
  const manual = process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
  if (!manual && new Date().getUTCHours() >= 8 && !process.env.FORCE_SINGLES) { log("Cardmarket singles: done in the morning run only"); return; }
  if (!cmGuide) { log("Cardmarket singles: skipped (no price guide)"); return; }
  const list = (await getJson(`${CM_BASE}/productList/products_singles_6.json`)).products || [];
  const now = new Date().toISOString();
  const rows = list.map((p) => {
    const g = cmGuide.get(p.idProduct) || {};
    return { id_product: p.idProduct, id_expansion: p.idExpansion, name: p.name, added: /^\d{4}-\d\d-\d\d/.test(p.dateAdded || "") && !/^0000/.test(p.dateAdded) ? p.dateAdded.slice(0, 10) : null,
      trend: num(g.trend), low: num(g.low), avg: num(g.avg), avg30: num(g.avg30),
      trend_holo: num(g["trend-holo"]), low_holo: num(g["low-holo"]), avg_holo: num(g["avg-holo"]), avg30_holo: num(g["avg30-holo"]), updated_at: now };
  });
  log(`Cardmarket singles: saving ${rows.length} cards…`);
  for (let i = 0; i < rows.length; i += 1000) {
    await sb(`/rest/v1/cm_singles?on_conflict=id_product`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(rows.slice(i, i + 1000)) });
  }
  log("Cardmarket singles: saved");
}

// ---------- 2. TCGplayer (via tcgcsv.com) ----------
async function tcgplayer() {
  const rows = [];
  const now = new Date().toISOString();
  for (const cat of TCG_CATEGORIES) {
    let groups;
    try { groups = (await getJson(`${TCG_BASE}/${cat}/groups`)).results || []; }
    catch (e) { log("TCGplayer: couldn't load category", cat, e.message); continue; }
    log(`TCGplayer: category ${cat}, ${groups.length} sets`);
    for (const g of groups) {
      try {
        const products = (await getJson(`${TCG_BASE}/${cat}/${g.groupId}/products`)).results || [];
        await sleep(110);
        // sealed products have no card number
        const sealed = products.filter((p) => !(p.extendedData || []).some((x) => x.name === "Number"));
        if (!sealed.length) continue;
        const prices = (await getJson(`${TCG_BASE}/${cat}/${g.groupId}/prices`)).results || [];
        await sleep(110);
        const byId = new Map();
        prices.forEach((p) => { if (!byId.has(p.productId) || p.subTypeName === "Normal") byId.set(p.productId, p); });
        for (const p of sealed) {
          const pr = byId.get(p.productId) || {};
          rows.push({
            key: "tcg:" + p.productId, source: "tcgplayer", product_id: String(p.productId), lang: TCG_LANG[cat] || null,
            name: p.name, category: null, expansion: g.name || null,
            url: p.url || null, image: p.imageUrl || null,
            low_dkk: pr.lowPrice ? round(pr.lowPrice * USD_DKK) : null,
            trend_dkk: null,
            market_dkk: pr.marketPrice ? round(pr.marketPrice * USD_DKK) : null,
            updated_at: now
          });
        }
      } catch (e) { log("TCGplayer: skipped set", g.name, "-", e.message); }
    }
  }
  log(`TCGplayer: ${rows.length} sealed products`);
  return rows;
}

// ---------- eBay (official Browse API) ----------
const ebayKey = (name, lang) => queryKey(name) + (lang && lang !== "all" ? "|" + lang : "");
const queryKey = (name) => String(name || "").toLowerCase().replace(/\s+/g, " ").trim();
// Words a listing title uses for each language (eBay)
const LANG_WORDS = {
  en: ["english", "englisch", "anglais", "eng"],
  ja: ["japanese", "japan", "japanisch", "japonais", "jpn", "jp"],
  ko: ["korean", "korea", "koreanisch", "coréen", "kor"],
  "zh-cn": ["chinese", "china", "chinesisch", "simplified", "s-chinese"],
  "zh-tw": ["chinese", "traditional", "taiwan", "t-chinese"],
  de: ["german", "deutsch", "deutsche"], fr: ["french", "français", "francais", "französisch"],
  it: ["italian", "italiano", "italienisch"], es: ["spanish", "español", "espanol", "spanisch"],
  pt: ["portuguese", "português", "portugues"]
};
const OTHER_LANGS = (lang) => Object.entries(LANG_WORDS).filter(([k]) => k !== lang && !(lang === "zh-cn" && k === "zh-tw") && !(lang === "zh-tw" && k === "zh-cn")).flatMap(([, w]) => w);
const hasWord = (title, w) => new RegExp("(^|[^a-z])" + w.replace(/[-]/g, "\\-") + "([^a-z]|$)", "i").test(title);
const STOP = new Set(["pokemon", "pokémon", "the", "and", "&", "-", "tcg", "of"]);
const BAD = ["empty", "leer", "vide", "replica", "proxy", "custom", "no cards", "sleeve", "binder", "display stand", "acrylic", "case only", "box only", "ohne inhalt"];
// A product word counts as found when the title has it, or a word that starts almost the same
// (sellers often translate: Universe → Universum, Booster → Boosters, Collection → Kollektion is NOT close enough on purpose)
const titleWords = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
function titleHas(title, words, w) {
  if (title.includes(w)) return true;
  if (w.length < 5 || /\d/.test(w)) return false;          // short words and set codes must match exactly
  const stem = w.slice(0, Math.max(5, w.length - 2));      // "universe" → "univer", "booster" → "boost"
  return words.some((t) => t.length >= stem.length && t.startsWith(stem) && Math.abs(t.length - w.length) <= 3);
}
async function ebayToken() {
  const r = await fetch(EBAY_API + "/identity/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(EBAY_ID + ":" + EBAY_SECRET).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials&scope=" + encodeURIComponent("https://api.ebay.com/oauth/api_scope")
  });
  if (!r.ok) throw new Error("eBay login " + r.status + " " + (await r.text()));
  return (await r.json()).access_token;
}
// Cheapest new, buy-it-now listing that ships to Denmark and whose title has all the product's words
async function ebayCheapest(token, name, refDkk, lang) {
  const words = queryKey(name).split(" ").filter((w) => w.length > 1 && !STOP.has(w));
  const want = lang && lang !== "all" && lang !== "en" ? LANG_WORDS[lang] || [] : [];
  const minEur = refDkk ? Math.floor((refDkk * 0.5) / EUR_DKK) : 5; // ignore listings far below the normal price (single packs, fakes)
  const filter = `conditions:{NEW},buyingOptions:{FIXED_PRICE},deliveryCountry:DK,price:[${minEur}..],priceCurrency:EUR`;
  const q = "pokemon " + name + (want.length ? " " + want[0] : "");
  const url = `${EBAY_API}/buy/browse/v1/item_summary/search?q=${encodeURIComponent(q)}&limit=50&sort=price&filter=${encodeURIComponent(filter)}`;
  const r = await fetch(url, { headers: { Authorization: "Bearer " + token, "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKET } });
  if (!r.ok) throw new Error("eBay search " + r.status);
  const items = (await r.json()).itemSummaries || [];
  for (const it of items) {
    const title = String(it.title || "").toLowerCase(), tw = titleWords(it.title);
    if (!words.every((w) => titleHas(title, tw, w))) continue;
    if (BAD.some((b) => title.includes(b))) continue;
    if (want.length && !want.some((w) => hasWord(title, w))) continue;            // must say e.g. "Japanese"
    if (lang === "en" && OTHER_LANGS("en").some((w) => hasWord(title, w))) continue; // English: skip other languages
    if (!it.price || it.price.currency !== "EUR") continue;
    return { price_dkk: round(+it.price.value * EUR_DKK), title: it.title, url: it.itemWebUrl || null };
  }
  return null;
}
async function ebayPrices(watched) {
  if (!EBAY_ID || !EBAY_SECRET) { log("eBay: skipped (no EBAY_CLIENT_ID / EBAY_CLIENT_SECRET)"); return new Map(); }
  const names = new Map(); // "name|lang" -> { name, lang, ref }
  for (const w of watched) {
    const n = queryKey(w.item.name);
    if (!n) continue;
    const k = ebayKey(w.item.name, w.lang);
    const ref = w.best ? w.best.price : null;
    const cur = names.get(k);
    if (!cur || (ref && (!cur.ref || ref < cur.ref))) names.set(k, { name: n, lang: w.lang, ref });
  }
  const out = new Map();
  let token;
  try { token = await ebayToken(); } catch (e) { log("eBay:", e.message); return out; }
  const now = new Date().toISOString(), rows = [];
  for (const [q, { name, lang, ref }] of names) {
    try {
      const hit = await ebayCheapest(token, name, ref, lang);
      rows.push({ query: q, price_dkk: hit ? hit.price_dkk : null, title: hit ? hit.title : null, url: hit ? hit.url : null, updated_at: now });
      if (hit) out.set(q, hit);
    } catch (e) { log("eBay: skipped", q, "-", e.message); }
    await sleep(250);
  }
  if (rows.length) await sbUpsert("ebay_prices", rows, "query");
  log(`eBay: ${out.size} of ${names.size} products found`);
  return out;
}

// ---------- wanted single cards (prices from TCGdex) ----------
const cardCache = new Map();
async function wantBest(w) {
  const k = w.lang + "|" + w.id;
  if (!cardCache.has(k)) {
    let card = null;
    try { card = await getJson(`${TCGDEX}/${encodeURIComponent(w.lang)}/cards/${encodeURIComponent(w.id)}`, 2); } catch (e) { log("Card price: skipped", k, "-", e.message); }
    cardCache.set(k, card);
    await sleep(60);
  }
  const card = cardCache.get(k);
  const p = (card && card.pricing) || {}, out = [];
  const cm = p.cardmarket;
  if (cm && cm.low != null) {
    const base = cm.idProduct ? `https://www.cardmarket.com/en/Pokemon/Products?idProduct=${cm.idProduct}` : `https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=${encodeURIComponent(w.name || "")}`;
    out.push({ price: round(cm.low * EUR_DKK), source: "Cardmarket", url: base + (CM_LANG[w.lang] ? (base.includes("?") ? "&" : "?") + "language=" + CM_LANG[w.lang] : "") });
  }
  const tp = p.tcgplayer;
  if (tp) {
    let best = null;
    for (const v of Object.values(tp)) if (v && typeof v === "object" && v.marketPrice != null && (best == null || v.marketPrice < best)) best = v.marketPrice;
    if (best != null) out.push({ price: round(best * USD_DKK), source: "TCGplayer", url: `https://www.tcgplayer.com/search/pokemon/product?q=${encodeURIComponent(w.name || "")}` });
  }
  return out.sort((a, b) => a.price - b.price)[0] || null;
}

// ---------- 3. Check targets ----------
// Best price per catalog row: Cardmarket = lowest listing, TCGplayer = market price
const bestOf = (row) => {
  if (!row) return null;
  if (row.source === "cardmarket") return row.low_dkk != null ? { price: +row.low_dkk, source: "Cardmarket", url: row.url } : null;
  const p = row.market_dkk != null ? row.market_dkk : row.low_dkk;
  return p != null ? { price: +p, source: "TCGplayer", url: row.url } : null;
};

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const kr = (n) => Math.round(n).toLocaleString("da-DK") + " kr";

function emailHtml(hits, token) {
  const unsub = SITE_URL ? `${SITE_URL}/#unsubscribe?t=${token}` : "";
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1b1f1b">
    <h2 style="margin:0 0 6px">Price drop on things you're watching</h2>
    <p style="color:#555;margin:0 0 16px">These are now under the price you set in Peick Pulls:</p>
    ${hits.map((h) => `<div style="border:1px solid #ddd;border-radius:10px;padding:12px 14px;margin-bottom:10px">
      <b>${esc(h.name)}</b><br>
      <span style="font-size:20px;font-weight:bold;color:#1a7f37">${kr(h.price)}</span>
      <span style="color:#555"> at ${esc(h.source)} · your ${h.isCard ? "max" : "price"} ${kr(h.target)}</span><br>
      ${h.url ? `<a href="${esc(h.url)}" style="color:#b8913a">See it on ${esc(h.source)} →</a>` : ""}
    </div>`).join("")}
    <p style="color:#888;font-size:12px;margin-top:18px">Prices are updated once a day and converted to kroner, so they may have changed since.
    ${SITE_URL ? `<a href="${SITE_URL}/#sealed">Open Peick Pulls</a>` : ""}${unsub ? ` · <a href="${unsub}">Stop these emails</a>` : ""}</p>
  </div>`;
}

async function sendEmail(to, hits, token) {
  const subject = hits.length === 1 ? `${hits[0].name} is now ${kr(hits[0].price)}` : `${hits.length} things you watch are under your price`;
  if (DRY_RUN || !RESEND_KEY) { log(`[${DRY_RUN ? "dry run" : "no RESEND_API_KEY"}] would email ${to}: ${subject}`); return; }
  const r = await fetch(RESEND_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + RESEND_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ from: ALERT_FROM, to: [to], subject, html: emailHtml(hits, token) })
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
  log("Emailed", to, "-", subject);
}

async function checkAlerts(catalog) {
  const collections = await sbAll("collections", "user_id,data");
  const watched = [];
  for (const c of collections) {
    for (const it of ((c.data && c.data.sealed) || [])) {
      if (!it || !it.alert || !(+it.target > 0) || !(it.cm || it.tcg)) continue;
      const lang = it.langSet && it.lang ? it.lang : "all";
      // Cardmarket's price mixes all languages, so it only counts for "All languages"
      const cm = lang === "all" ? bestOf(catalog.get(it.cm)) : null;
      const tcgRow = catalog.get(it.tcg);
      const tcg = tcgRow && (lang === "all" || tcgRow.lang === lang) ? bestOf(tcgRow) : null;
      const options = [cm, tcg].filter(Boolean);
      const best = options.sort((a, b) => a.price - b.price)[0] || null;
      watched.push({ user: c.user_id, item: it, best, lang });
    }
    // wanted cards with "Email me" on
    for (const [k, wnt] of Object.entries((c.data && c.data.wants) || {})) {
      if (!wnt || !wnt.alert || !(+wnt.maxKr > 0) || !wnt.id || !wnt.lang) continue;
      const best = await wantBest(wnt);
      const label = wnt.name + (wnt.setName ? ` (${wnt.setName}${wnt.num ? " #" + wnt.num : ""})` : "");
      watched.push({ user: c.user_id, item: { id: "want:" + k, name: label, target: +wnt.maxKr }, best, lang: wnt.lang, isCard: true });
    }
  }
  log(`Alerts: ${watched.length} watched products from ${collections.length} users`);
  // every sealed product anyone has added gets an eBay price (not only those with "Email me" on)
  const allSealed = [];
  for (const c of collections) for (const it of ((c.data && c.data.sealed) || [])) {
    if (!it || !String(it.name || "").trim()) continue;
    const lang = it.langSet && it.lang ? it.lang : "all";
    const cm = lang === "all" ? bestOf(catalog.get(it.cm)) : null;
    const tcgRow = catalog.get(it.tcg);
    const tcg = tcgRow && (lang === "all" || tcgRow.lang === lang) ? bestOf(tcgRow) : null;
    const best = [cm, tcg].filter(Boolean).sort((a, b) => a.price - b.price)[0] || null;
    allSealed.push({ item: it, best, lang });
  }

  // ---- price history: today's price for every sealed product someone has added ----
  const today = new Date().toISOString().slice(0, 10), hist = new Map();
  for (const c of collections) for (const it of ((c.data && c.data.sealed) || [])) {
    for (const key of [it && it.cm, it && it.tcg]) {
      const b = key && bestOf(catalog.get(key));
      if (b) hist.set(key, { key, day: today, price_dkk: b.price });
    }
  }
  const saveHistory = async () => {
    if (!hist.size) return;
    try { await sbUpsert("sealed_history", [...hist.values()], "key,day"); log(`History: saved ${hist.size} prices for ${today}`); }
    catch (e) { log("History: skipped –", e.message.slice(0, 120), "(run the latest supabase-setup.sql)"); }
  };
  // eBay prices (and their history) for every sealed product
  const ebay = await ebayPrices(allSealed);
  for (const [k, e] of ebay) if (e && e.price_dkk != null) hist.set("ebay:" + k, { key: "ebay:" + k, day: today, price_dkk: e.price_dkk });
  await saveHistory();
  if (!watched.length) return;
  for (const w of watched) {
    if (w.isCard) continue;
    const e = ebay.get(ebayKey(w.item.name, w.lang));
    if (e && (!w.best || e.price_dkk < w.best.price)) w.best = { price: e.price_dkk, source: "eBay", url: e.url };
  }

  const states = new Map((await sbAll("alert_state", "*")).map((s) => [s.user_id + "|" + s.item_id, s]));
  let prefs = new Map((await sbAll("alert_prefs", "*")).map((p) => [p.user_id, p]));
  const missingPrefs = [...new Set(watched.map((w) => w.user))].filter((u) => !prefs.has(u));
  if (missingPrefs.length) {
    await sbUpsert("alert_prefs", missingPrefs.map((u) => ({ user_id: u })), "user_id");
    prefs = new Map((await sbAll("alert_prefs", "*")).map((p) => [p.user_id, p]));
  }

  const newState = [], toEmail = new Map(), now = new Date().toISOString();
  for (const w of watched) {
    const k = w.user + "|" + w.item.id;
    const prev = states.get(k);
    const under = !!(w.best && w.best.price <= +w.item.target);
    if (under && !(prev && prev.was_under)) {
      if (!toEmail.has(w.user)) toEmail.set(w.user, []);
      toEmail.get(w.user).push({ name: w.item.name, price: w.best.price, source: w.best.source, url: w.best.url, target: +w.item.target, isCard: !!w.isCard });
    }
    newState.push({ user_id: w.user, item_id: String(w.item.id), was_under: under, last_best: w.best ? w.best.price : null,
      notified_at: under && !(prev && prev.was_under) ? now : (prev ? prev.notified_at : null) });
  }

  if (toEmail.size) {
    const emails = new Map();
    for (let page = 1; ; page++) {
      const res = await sb(`/auth/v1/admin/users?page=${page}&per_page=200`);
      const users = (res && res.users) || [];
      users.forEach((u) => emails.set(u.id, u.email));
      if (users.length < 200) break;
    }
    for (const [user, hits] of toEmail) {
      const p = prefs.get(user);
      if (p && p.email_alerts === false) { log("Skipped (alerts switched off):", user); continue; }
      const to = emails.get(user);
      if (!to) continue;
      try { await sendEmail(to, hits, p ? p.token : ""); } catch (e) { log("Email failed for", to, e.message); }
    }
  }
  await sbUpsert("alert_state", newState, "user_id,item_id");
  log(`Alerts: ${toEmail.size} user(s) with new price drops`);
}

// ---------- run ----------
(async () => {
  const rows = [];
  try { rows.push(...(await cardmarket())); } catch (e) { log("Cardmarket failed:", e.message); }
  try { rows.push(...(await tcgplayer())); } catch (e) { log("TCGplayer failed:", e.message); }
  if (rows.length) {
    log(`Saving ${rows.length} products to Supabase…`);
    await sbUpsert("sealed_catalog", rows, "key");
  }
  // check alerts against everything in the catalog (today's rows + any older ones)
  const catalog = new Map((await sbAll("sealed_catalog", "key,source,name,url,lang,low_dkk,trend_dkk,market_dkk")).map((r) => [r.key, r]));
  await checkAlerts(catalog);
  try { await cardmarketSingles(); } catch (e) { log("Cardmarket singles failed:", e.message.slice(0, 200), "(run the latest supabase-setup.sql)"); }
  log("Done.");
})().catch((e) => { console.error(e); process.exit(1); });
