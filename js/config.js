// ============================================================
//  PEICK PULLS – SETTINGS
//  This is the file you edit to change the basics of your site.
// ============================================================

window.PACK_PULSE_CONFIG = {
  // Name shown at the top of the site
  siteName: "Peick Pulls",

    // Discord invite link shown as "Contact us on Discord" at the bottom of every page.
  // Paste your invite link between the quotes, e.g. "https://discord.gg/abc123". Leave empty to hide it.
  discordUrl: "https://discord.gg/Pw36sBH6Nj",

  // ---- Sync across devices (Supabase) ----
  // Paste these from Supabase → Project Settings → API.
  // Leave empty and the site still works, saving on each device only.
  supabaseUrl: "https://wcjijilvpyvhxtlihykj.supabase.co",
  supabaseAnonKey: "sb_publishable_fh0zQF3RtHqnpiqPZPFn7w_IBrc2x5Z",

  // Card language used the first time someone opens the site
  defaultLanguage: "en",

  // Currency conversion to Danish kroner (update when you like)
  eurToDkk: 7.46,
  usdToDkk: 6.90,

  // Starting point for "Directions" links in Shops
  homeAddress: "Ahlgade 10, 4300 Holbæk",

  // Card languages offered (code must match TCGdex)
  languages: [
    { code: "en",    name: "English" },
    { code: "de",    name: "German" },
    { code: "fr",    name: "French" },
    { code: "it",    name: "Italian" },
    { code: "es",    name: "Spanish" },
    { code: "pt",    name: "Portuguese" },
    { code: "ja",    name: "Japanese" },
    { code: "ko",    name: "Korean" },
    { code: "zh-cn", name: "Chinese (Simplified)" },
    { code: "zh-tw", name: "Chinese (Traditional)" }
  ],

  // Try reading Cardmarket's price files straight from the browser.
  // Off: Cardmarket blocks this (tested Dec 2026). Prices come from the daily price job.
  cardmarketInBrowser: false,

  // Types offered in the Sealed section
  sealedTypes: ["Boxes", "ETBs", "Bundles", "Tins", "Packs", "Blisters", "Collections"]
};
