-- ============================================================
--  PEICK PULLS – Supabase setup
--  Paste all of this into Supabase → SQL Editor → New query → Run
-- ============================================================

create table if not exists public.collections (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Each user can only see and change their own collection
alter table public.collections enable row level security;

drop policy if exists "read own"   on public.collections;
drop policy if exists "insert own" on public.collections;
drop policy if exists "update own" on public.collections;
drop policy if exists "delete own" on public.collections;

create policy "read own"   on public.collections for select using (auth.uid() = user_id);
create policy "insert own" on public.collections for insert with check (auth.uid() = user_id);
create policy "update own" on public.collections for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "delete own" on public.collections for delete using (auth.uid() = user_id);

-- ============================================================
--  PRICE ALERTS (Sealed section)
--  Run this part too. It is safe to run the whole file again.
-- ============================================================

-- Sealed products with today's prices. Filled once a day by the
-- price job on GitHub. Everyone can read it, only the job can write.
create table if not exists public.sealed_catalog (
  key        text primary key,          -- e.g. "cm:123456" (Cardmarket) or "tcg:98765" (TCGplayer)
  source     text not null,             -- "cardmarket" or "tcgplayer"
  product_id text not null,
  name       text not null,
  category   text,
  expansion  text,
  url        text,
  image      text,
  low_dkk    numeric,                   -- lowest listed price (Cardmarket) / low price (TCGplayer)
  trend_dkk  numeric,                   -- Cardmarket trend price
  market_dkk numeric,                   -- TCGplayer market price
  updated_at timestamptz not null default now()
);
alter table public.sealed_catalog enable row level security;
drop policy if exists "catalog readable" on public.sealed_catalog;
create policy "catalog readable" on public.sealed_catalog for select using (true);

-- Remembers which products were already under target, so people
-- only get one email per price drop. Only the price job uses it.
create table if not exists public.alert_state (
  user_id    uuid not null references auth.users(id) on delete cascade,
  item_id    text not null,
  was_under  boolean not null default false,
  last_best  numeric,
  notified_at timestamptz,
  primary key (user_id, item_id)
);
alter table public.alert_state enable row level security;

-- Each person's email setting + the secret code used in "Stop these emails" links
create table if not exists public.alert_prefs (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  email_alerts boolean not null default true,
  token        uuid not null default gen_random_uuid()
);
alter table public.alert_prefs enable row level security;
drop policy if exists "prefs read own"   on public.alert_prefs;
drop policy if exists "prefs insert own" on public.alert_prefs;
drop policy if exists "prefs update own" on public.alert_prefs;
create policy "prefs read own"   on public.alert_prefs for select using (auth.uid() = user_id);
create policy "prefs insert own" on public.alert_prefs for insert with check (auth.uid() = user_id);
create policy "prefs update own" on public.alert_prefs for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- "Stop these emails" link works without signing in
create or replace function public.unsubscribe_alerts(p_token uuid)
returns boolean language sql security definer set search_path = public as $$
  update public.alert_prefs set email_alerts = false where token = p_token returning true;
$$;
grant execute on function public.unsubscribe_alerts(uuid) to anon, authenticated;

-- Cheapest matching eBay listing per watched product (filled by the price job)
create table if not exists public.ebay_prices (
  query      text primary key,          -- the product name, lower case
  price_dkk  numeric,
  title      text,
  url        text,
  updated_at timestamptz not null default now()
);
alter table public.ebay_prices enable row level security;
drop policy if exists "ebay readable" on public.ebay_prices;
create policy "ebay readable" on public.ebay_prices for select using (true);
