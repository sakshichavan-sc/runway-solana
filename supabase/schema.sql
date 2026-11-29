-- Runway indexer + scorer schema (Supabase / Postgres)
-- Apply: supabase db push  (or paste into the SQL editor)

create table if not exists agents (
  address        text primary key,
  name           text,
  endpoint       text,              -- a paid x402 resource (watchdog probes it)
  line_pda       text unique,       -- credit line PDA = expected x402 payTo
  created_at     timestamptz default now()
);

-- Raw USDC transfers touching agents and their payers (from RPC / Helius webhooks)
create table if not exists payments (
  signature   text not null,
  ix_index    int  not null default 0,
  slot        bigint not null,
  ts          timestamptz not null,
  from_addr   text not null,
  to_addr     text not null,
  amount_raw  numeric(20,0) not null check (amount_raw >= 0),
  is_x402     boolean default true,
  primary key (signature, ix_index)
);
create index if not exists payments_to_ts on payments (to_addr, ts desc);
create index if not exists payments_from_ts on payments (from_addr, ts desc);

-- Funding graph: first inbound funder of each wallet (sybil detection)
create table if not exists wallets (
  address       text primary key,
  funder        text,
  first_seen    timestamptz not null,
  is_public     boolean default false   -- exchanges / faucets / bridges
);
create index if not exists wallets_funder on wallets (funder);

-- Every score the scorer signs (audit trail; the reason codes are shown in the UI)
create table if not exists scores (
  id                 bigserial primary key,
  agent              text references agents(address),
  nonce              bigint not null,
  score              int not null check (score between 0 and 1000),
  tier               smallint,          -- null = declined, no signature issued
  gross_rev_raw      numeric(20,0) not null,
  verified_rev_raw   numeric(20,0) not null,
  risk_flags         int not null,
  reasons            jsonb not null,
  features           jsonb not null,
  payload_hex        text,              -- 139-byte signed payload
  signature_hex      text,
  expiry_slot        bigint,
  created_at         timestamptz default now(),
  unique (agent, nonce)
);

-- Program events decoded from logs (Anchor `emit!`)
create table if not exists program_events (
  signature   text not null,
  slot        bigint not null,
  ts          timestamptz not null,
  name        text not null,           -- LineOpened, Drawn, Swept, LineFrozen, LineDefaulted, ...
  line        text,
  data        jsonb not null,
  primary key (signature, name)
);
create index if not exists program_events_line on program_events (line, slot desc);

create table if not exists watchdog_alerts (
  id          bigserial primary key,
  agent       text references agents(address),
  code        text not null,          -- PAYTO_CHANGED | ENDPOINT_DOWN | REVENUE_COLLAPSE
  detail      text,
  freeze_tx   text,
  created_at  timestamptz default now()
);

-- Convenience views for the dashboard
create or replace view agent_revenue_30d as
select to_addr as agent,
       sum(amount_raw) as gross_raw,
       count(distinct from_addr) as payers,
       count(*) as payments
from payments
where ts > now() - interval '30 days'
group by to_addr;

create or replace view latest_scores as
select distinct on (agent) * from scores order by agent, nonce desc;

-- Read-only public access for the dashboard; writes only via service role.
alter table agents enable row level security;
alter table payments enable row level security;
alter table wallets enable row level security;
alter table scores enable row level security;
alter table program_events enable row level security;
alter table watchdog_alerts enable row level security;

do $$ declare t text; begin
  foreach t in array array['agents','payments','wallets','scores','program_events','watchdog_alerts'] loop
    execute format('drop policy if exists "public read" on %I', t);
    execute format('create policy "public read" on %I for select using (true)', t);
  end loop;
end $$;

-- Realtime feed for the live dashboard
alter publication supabase_realtime add table program_events, watchdog_alerts, scores;
