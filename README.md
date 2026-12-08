# Peick Pulls – your own site

Everything here is yours: plain HTML, CSS and JavaScript, with no builder or company behind it.
You can open any file in a text editor and change it.

## What's in the folder

| File | What it is | Edit it when… |
|---|---|---|
| `index.html` | The page itself | you want to rename tabs or change the footer |
| `css/style.css` | Colours and layout | you want a new look (colours are at the top) |
| `js/config.js` | **Your settings** – site name, sync keys, kr rates, languages, sealed types | most everyday changes |
| `js/data-shops.js` | The shop list | a shop opens, closes or changes hours |
| `js/data-set-names.js` | English names for Japanese, Korean & Chinese sets and eras, and the starter-deck words | a name is missing or wrong |
| `js/app.js` | All the logic for the 9 sections | you add new features |
| `supabase-setup.sql` | Database setup for sync and price alerts | only once, in step 3 (run again after updates) |
| `scripts/price-job.mjs` | The daily price job (Cardmarket + TCGplayer prices, alert emails) | you change how prices are checked |
| `.github/workflows/price-alerts.yml` | Tells GitHub to run the price job every morning | you change the time |

Card names, images, sets and prices come free from TCGdex (tcgdex.dev). Nothing to set up.

---

## Step 1 – Put the files on GitHub (free)

1. Make an account at **github.com**.
2. Click **New repository**, call it `peick-pulls`, choose **Public**, and click **Create**.
3. Click **uploading an existing file** and drag in *everything inside this folder* (keep the `css` and `js` folders).
4. Click **Commit changes**.

## Step 2 – Turn on the website (GitHub Pages, free)

1. In the repository, go to **Settings → Pages**.
2. Under *Branch*, pick `main` and `/ (root)`, then click **Save**.
3. After a minute your site is live at `https://YOUR-USERNAME.github.io/peick-pulls/`.

From now on, any file you change on GitHub updates the site automatically.

## Step 3 – Turn on sync across devices (Supabase, free)

1. Make an account at **supabase.com** and click **New project**. Pick region *Central EU (Frankfurt)*.
2. Open **SQL Editor → New query**, paste everything from `supabase-setup.sql`, and click **Run**.
3. Go to **Project Settings → API** and copy the **Project URL** and the **anon public** key.
4. Paste both into `js/config.js` (`supabaseUrl` and `supabaseAnonKey`) and save the file on GitHub.
   *The anon key is meant to be public, and the database rules only let each person see their own data.*
5. Go to **Authentication → URL Configuration**:
   - **Site URL:** your site address (your own domain once step 4 is done)
   - **Redirect URLs:** add the same address, plus the github.io address
6. Open the site, go to **Profile**, enter your email and tap the link you get. Do this on each device and they stay in sync.

## Step 3b – "Sign in with Google" (recommended)

Google sign-in sends no emails, so Supabase's email limit doesn't matter. The email link stays as a backup.

**In Supabase:** **Authentication → Sign In / Providers → Google**. Keep this tab open – copy the
**Callback URL** shown there (it looks like `https://YOUR-PROJECT.supabase.co/auth/v1/callback`).

**In Google Cloud (free):**
1. Go to **console.cloud.google.com** and sign in. At the top, click the project picker → **New project** → name it `Peick Pulls` → **Create**, then select it.
2. Search for **"Google Auth Platform"** (or go to **APIs & Services → OAuth consent screen**) → **Get started**:
   - App name: `Peick Pulls`, support email: your email
   - Audience: **External**
   - Contact email: your email → agree → **Create**
3. Go to **Clients → Create client**:
   - Application type: **Web application**, name: `Peick Pulls`
   - **Authorized JavaScript origins:** your site's origin, e.g. `https://tpeick.github.io` (no path)
   - **Authorized redirect URIs:** the **Callback URL** you copied from Supabase
   - **Create** → copy the **Client ID** and **Client secret**
4. Go to **Audience** → **Publish app** → confirm. (While it says "Testing", only test users you add can sign in.)

**Back in Supabase:** turn **Google** on, paste the **Client ID** and **Client Secret**, and **Save**.

Test it: open your site → **Profile** → **Sign in with Google**.

## Step 4 – Your own domain

1. **Buy the domain.** A `.dk` name (e.g. `peickpacks.dk`) is bought through a Danish registrar such as Simply.com or One.com. Punktum dk, the .dk registry, will ask you to confirm your identity with MitID. A `.com` works too, through any registrar (Cloudflare, Namecheap, etc.).
2. **Tell GitHub:** In **Settings → Pages → Custom domain**, type your domain (e.g. `peickpacks.dk`) and click **Save**.
3. **Point the domain to GitHub:** In your registrar's DNS settings, add:

   | Type | Name | Value |
   |---|---|---|
   | A | @ | 185.199.108.153 |
   | A | @ | 185.199.109.153 |
   | A | @ | 185.199.110.153 |
   | A | @ | 185.199.111.153 |
   | CNAME | www | YOUR-USERNAME.github.io |

4. Wait from 10 minutes to a few hours. Then tick **Enforce HTTPS** in GitHub Pages.
5. Update the **Site URL** in Supabase (step 3.5) to your new domain, and add `https://yourdomain.dk` to **Authorized JavaScript origins** in Google Cloud (step 3b).

---

## Step 5 – Price alerts for sealed products (optional)

The Sealed section can email people when a product drops under their price. Prices come from
**Cardmarket's** official daily price files and **TCGplayer's** daily prices (via tcgcsv.com).
A small job on GitHub collects them every morning and sends the emails.

Do steps 1–4 first (the site must be on GitHub, sync switched on and your domain working).

**A. Update the database** – In Supabase → **SQL Editor**, run `supabase-setup.sql` again (it's safe to run twice).
This adds the price tables.

**B. Make an email account (Resend, free)**
1. Sign up at **resend.com**.
2. **Domains → Add domain** → type your domain (e.g. `peickpulls.dk`). Resend shows a few DNS records –
   add them at your domain registrar (same place as in step 4) and click **Verify**.
3. **API Keys → Create API key** → copy it.

**C. Add the job's settings to GitHub** – in your repository: **Settings → Secrets and variables → Actions → New repository secret**.
Add these five (name on the left, value on the right):

| Name | Value |
|---|---|
| `SUPABASE_URL` | Your Supabase Project URL (same as in `config.js`) |
| `SUPABASE_SERVICE_KEY` | Supabase → Project Settings → API → **service_role** key (**secret – never put this in `config.js`**) |
| `RESEND_API_KEY` | The key from Resend |
| `ALERT_FROM` | e.g. `Peick Pulls <alerts@peickpulls.dk>` (must use your verified domain) |
| `SITE_URL` | Your site address, e.g. `https://peickpulls.dk` |

**Optional – eBay prices.** To also check eBay (cheapest new Buy It Now listing that ships to Denmark):
1. Join the free **eBay Developers Program** at developer.ebay.com.
2. Go to **Application Keys** and create a **Production** keyset. eBay asks about "marketplace account deletion
   notifications" – choose the **exemption**, because Peick Pulls doesn't store any eBay user data.
3. Add two more GitHub secrets: `EBAY_CLIENT_ID` (the **App ID**) and `EBAY_CLIENT_SECRET` (the **Cert ID**).
Without these, the job simply skips eBay.

**D. Make sure the job file is there** – the folder `.github` is hidden on many computers and may not
upload when you drag files. If you don't see `.github/workflows/price-alerts.yml` in your repository:
click **Add file → Create new file**, type `.github/workflows/price-alerts.yml` as the name,
paste the contents of that file, and commit.

**E. Run it once** – go to **Actions → Price alerts → Run workflow**. It takes a few minutes.
After that it runs by itself every morning at about 06:43 (Danish time). Now the product search in
Sealed works, and people who are signed in can tick **"Email me when the price is under this"**.

Good to know about alerts:
- Each person gets **one email per price drop** – not every day. If the price goes back up and drops again, they get a new one.
- Every email has a **"Stop these emails"** link, and people can switch alerts off in Sealed.
- Prices are **once a day**: Cardmarket = lowest listed price, TCGplayer = US market price, eBay = cheapest matching new listing (eBay Germany, ships to Denmark). All converted to kr without postage.
- **DBA** doesn't share its data, so it isn't part of the emails. Each product has a **DBA** button that opens DBA's search
  with your price as the maximum – tap **"Opret annonceagent"** there to get DBA's own email/push alerts for new listings.
- eBay is searched with the product's name, so keep names precise (e.g. "VSTAR Universe Booster Box"). Listings marked empty, replica etc. and anything far below the normal price are skipped.

## Checking for missing card data

Open `missing.html` on your site (e.g. `https://tpeick.github.io/Peick-Pulls/missing.html`) and press **Start check**.
It scans every set in the card database (TCGdex) in all 10 languages for missing pictures, missing cards and
whole missing sets, and lets you **Download CSV** – handy to attach when reporting problems at
https://github.com/tcgdex/cards-database/issues

## Good to know

- **Without sync**, the site saves to each device's browser. **Profile → Download backup** saves a copy of everything at any time.
- **Prices** are Cardmarket (EUR) and TCGplayer (USD) estimates converted to kr. You can change the exchange rates in `config.js`.
- **Moving away later:** The files run on any web host (Netlify, Cloudflare Pages, one.com webspace…). Upload the same folder there.
