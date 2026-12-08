-- Tensor-Bot — full Supabase setup (run once in the SQL Editor)
-- Combines migrations 0001 through 0004 in order. Safe to re-run.



-- ============================================================
-- supabase/migrations/0001_init.sql
-- ============================================================

-- Tensor Bot MVP schema
-- Run against your Supabase project (SQL editor or `supabase db push`).

create extension if not exists pgcrypto;
create extension if not exists vector;

-- ============================================================
-- BOTS
-- ============================================================
create table if not exists bots (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Untitled Assistant',
  description text,
  website_url text,
  status text not null default 'draft'
    check (status in ('draft', 'processing', 'ready', 'failed')),
  public_id text unique not null default encode(gen_random_bytes(12), 'hex'),
  -- {primaryColor, accentColor, font, tone, applyStyling, logoUrl}
  branding jsonb not null default '{}'::jsonb,
  -- {crawlLimit, chunkSize, chunkOverlap, topK, embeddingModel, chatModel}
  settings jsonb not null default '{
    "crawlLimit": 20,
    "chunkSize": 1200,
    "chunkOverlap": 150,
    "topK": 6
  }'::jsonb,
  -- {enabled, tools: [{name, description, endpoint, authRef}]}
  -- NOTE: never store raw API keys/DB passwords in this column in production.
  -- Store a reference to a secret in a vault/kms and keep only non-sensitive
  -- config (tool names, endpoints, schemas) here.
  live_data jsonb not null default '{"enabled": false, "tools": []}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists bots_owner_id_idx on bots(owner_id);
create index if not exists bots_public_id_idx on bots(public_id);

-- ============================================================
-- SOURCES
-- ============================================================
create table if not exists sources (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references bots(id) on delete cascade,
  type text not null check (type in ('website', 'file', 'qna')),
  status text not null default 'pending'
    check (status in ('pending','crawling','extracting','chunking','embedding','completed','failed')),
  input_url text,
  file_name text,
  file_type text,
  file_path text,
  page_count int,
  error_message text,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists sources_bot_id_idx on sources(bot_id);

-- ============================================================
-- DOCUMENTS  (one row per crawled page / parsed file)
-- ============================================================
create table if not exists documents (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources(id) on delete cascade,
  bot_id uuid not null references bots(id) on delete cascade,
  title text,
  content text not null,
  origin_url text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists documents_bot_id_idx on documents(bot_id);
create index if not exists documents_source_id_idx on documents(source_id);

-- ============================================================
-- CHUNKS  (embedded units used for retrieval)
-- Gemini text-embedding-004 -> 768 dims
-- ============================================================
create table if not exists chunks (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references documents(id) on delete cascade,
  source_id uuid not null references sources(id) on delete cascade,
  bot_id uuid not null references bots(id) on delete cascade,
  chunk_index int not null,
  content text not null,
  content_hash text not null,
  metadata jsonb not null default '{}'::jsonb,
  embedding vector(768),
  created_at timestamptz not null default now()
);

create index if not exists chunks_bot_id_idx on chunks(bot_id);
create index if not exists chunks_document_id_idx on chunks(document_id);
-- ivfflat requires ANALYZE after bulk insert; fine for MVP scale.
create index if not exists chunks_embedding_idx
  on chunks using ivfflat (embedding vector_cosine_ops) with (lists = 100);

-- ============================================================
-- JOBS  (ingestion pipeline tracking)
-- ============================================================
create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  source_id uuid references sources(id) on delete cascade,
  job_type text not null,
  status text not null default 'queued'
    check (status in ('queued','running','completed','failed')),
  attempt_count int not null default 0,
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists jobs_source_id_idx on jobs(source_id);

-- ============================================================
-- CHAT SESSIONS / MESSAGES
-- ============================================================
create table if not exists chat_sessions (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references bots(id) on delete cascade,
  visitor_id text,
  source text not null default 'widget' check (source in ('widget', 'playground')),
  created_at timestamptz not null default now()
);

create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references chat_sessions(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  sources_used jsonb,
  latency_ms int,
  created_at timestamptz not null default now()
);

create index if not exists chat_messages_session_id_idx on chat_messages(session_id);

-- ============================================================
-- updated_at triggers
-- ============================================================
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists bots_set_updated_at on bots;
create trigger bots_set_updated_at before update on bots
  for each row execute function set_updated_at();

drop trigger if exists sources_set_updated_at on sources;
create trigger sources_set_updated_at before update on sources
  for each row execute function set_updated_at();

-- ============================================================
-- RETRIEVAL RPC — cosine similarity search scoped to one bot
-- ============================================================
create or replace function match_chunks(
  p_bot_id uuid,
  p_query_embedding vector(768),
  p_match_count int default 6
)
returns table (
  id uuid,
  document_id uuid,
  content text,
  metadata jsonb,
  similarity float
)
language sql stable
as $$
  select
    c.id,
    c.document_id,
    c.content,
    c.metadata,
    1 - (c.embedding <=> p_query_embedding) as similarity
  from chunks c
  where c.bot_id = p_bot_id
    and c.embedding is not null
  order by c.embedding <=> p_query_embedding
  limit p_match_count;
$$;

-- ============================================================
-- ROW LEVEL SECURITY
-- Dashboard access: only the bot owner (via Supabase auth).
-- Public widget/playground access goes through server routes using the
-- service-role key, which bypasses RLS — RLS below only protects the
-- authenticated dashboard surface.
-- ============================================================
alter table bots enable row level security;
alter table sources enable row level security;
alter table documents enable row level security;
alter table chunks enable row level security;
alter table jobs enable row level security;
alter table chat_sessions enable row level security;
alter table chat_messages enable row level security;

drop policy if exists "owners manage their bots" on bots;
create policy "owners manage their bots" on bots
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

drop policy if exists "owners manage their sources" on sources;
create policy "owners manage their sources" on sources
  for all using (
    exists (select 1 from bots b where b.id = sources.bot_id and b.owner_id = auth.uid())
  ) with check (
    exists (select 1 from bots b where b.id = sources.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their documents" on documents;
create policy "owners read their documents" on documents
  for select using (
    exists (select 1 from bots b where b.id = documents.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their chunks" on chunks;
create policy "owners read their chunks" on chunks
  for select using (
    exists (select 1 from bots b where b.id = chunks.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their jobs" on jobs;
create policy "owners read their jobs" on jobs
  for select using (
    exists (
      select 1 from sources s
      join bots b on b.id = s.bot_id
      where s.id = jobs.source_id and b.owner_id = auth.uid()
    )
  );

drop policy if exists "owners read their chat sessions" on chat_sessions;
create policy "owners read their chat sessions" on chat_sessions
  for select using (
    exists (select 1 from bots b where b.id = chat_sessions.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their chat messages" on chat_messages;
create policy "owners read their chat messages" on chat_messages
  for select using (
    exists (
      select 1 from chat_sessions cs
      join bots b on b.id = cs.bot_id
      where cs.id = chat_messages.session_id and b.owner_id = auth.uid()
    )
  );


-- ============================================================
-- supabase/migrations/0002_add_missing_columns.sql
-- ============================================================

-- Migration 0002: Add missing columns from partial initial schema
-- Safe to run multiple times (uses IF NOT EXISTS / DO blocks).
-- Run this in the Supabase SQL Editor for project: chmqgtwwntmotwborkir

-- ============================================================
-- BOTS — add missing columns if initial migration was partial
-- ============================================================
alter table bots add column if not exists description text;
alter table bots add column if not exists website_url text;
alter table bots add column if not exists public_id text unique default encode(gen_random_bytes(12), 'hex');
alter table bots add column if not exists branding jsonb not null default '{}'::jsonb;
alter table bots add column if not exists settings jsonb not null default '{"crawlLimit":20,"chunkSize":1200,"chunkOverlap":150,"topK":6}'::jsonb;
alter table bots add column if not exists live_data jsonb not null default '{"enabled":false,"tools":[]}'::jsonb;
alter table bots add column if not exists updated_at timestamptz not null default now();

-- ============================================================
-- SOURCES — add missing columns
-- ============================================================
-- name column: the table may already have it as NOT NULL with no default.
-- Set a safe default first so the ALTER doesn't fail on existing null rows.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_name = 'sources' and column_name = 'name'
  ) then
    alter table sources add column name text not null default '';
  else
    -- Column exists but may lack a default — set one so inserts without name don't fail
    alter table sources alter column name set default '';
  end if;
end $$;

alter table sources add column if not exists input_url text;
alter table sources add column if not exists file_name text;
alter table sources add column if not exists file_type text;
alter table sources add column if not exists file_path text;
alter table sources add column if not exists page_count int;
alter table sources add column if not exists error_message text;
alter table sources add column if not exists processed_at timestamptz;
alter table sources add column if not exists updated_at timestamptz not null default now();

-- ============================================================
-- DOCUMENTS — create if missing
-- ============================================================
create table if not exists documents (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources(id) on delete cascade,
  bot_id uuid not null references bots(id) on delete cascade,
  title text,
  content text not null,
  origin_url text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists documents_bot_id_idx on documents(bot_id);
create index if not exists documents_source_id_idx on documents(source_id);

-- ============================================================
-- CHUNKS — create if missing (requires pgvector extension)
-- ============================================================
create extension if not exists vector;

create table if not exists chunks (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references documents(id) on delete cascade,
  source_id uuid not null references sources(id) on delete cascade,
  bot_id uuid not null references bots(id) on delete cascade,
  chunk_index int not null,
  content text not null,
  content_hash text not null,
  metadata jsonb not null default '{}'::jsonb,
  embedding vector(768),
  created_at timestamptz not null default now()
);
create index if not exists chunks_bot_id_idx on chunks(bot_id);
create index if not exists chunks_document_id_idx on chunks(document_id);
create index if not exists chunks_embedding_idx
  on chunks using ivfflat (embedding vector_cosine_ops) with (lists = 100);

-- ============================================================
-- JOBS — create if missing
-- ============================================================
create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  source_id uuid references sources(id) on delete cascade,
  job_type text not null,
  status text not null default 'queued'
    check (status in ('queued','running','completed','failed')),
  attempt_count int not null default 0,
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists jobs_source_id_idx on jobs(source_id);

-- ============================================================
-- CHAT SESSIONS / MESSAGES — create if missing
-- ============================================================
create table if not exists chat_sessions (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references bots(id) on delete cascade,
  visitor_id text,
  source text not null default 'widget' check (source in ('widget', 'playground')),
  created_at timestamptz not null default now()
);

create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references chat_sessions(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  sources_used jsonb,
  latency_ms int,
  created_at timestamptz not null default now()
);
create index if not exists chat_messages_session_id_idx on chat_messages(session_id);

-- ============================================================
-- updated_at triggers (idempotent)
-- ============================================================
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists bots_set_updated_at on bots;
create trigger bots_set_updated_at before update on bots
  for each row execute function set_updated_at();

drop trigger if exists sources_set_updated_at on sources;
create trigger sources_set_updated_at before update on sources
  for each row execute function set_updated_at();

-- ============================================================
-- RLS — enable and create policies (idempotent drops first)
-- ============================================================
alter table bots enable row level security;
alter table sources enable row level security;
alter table documents enable row level security;
alter table chunks enable row level security;
alter table jobs enable row level security;
alter table chat_sessions enable row level security;
alter table chat_messages enable row level security;

drop policy if exists "owners manage their bots" on bots;
create policy "owners manage their bots" on bots
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

drop policy if exists "owners manage their sources" on sources;
create policy "owners manage their sources" on sources
  for all using (
    exists (select 1 from bots b where b.id = sources.bot_id and b.owner_id = auth.uid())
  ) with check (
    exists (select 1 from bots b where b.id = sources.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their documents" on documents;
create policy "owners read their documents" on documents
  for select using (
    exists (select 1 from bots b where b.id = documents.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their chunks" on chunks;
create policy "owners read their chunks" on chunks
  for select using (
    exists (select 1 from bots b where b.id = chunks.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their jobs" on jobs;
create policy "owners read their jobs" on jobs
  for select using (
    exists (
      select 1 from sources s
      join bots b on b.id = s.bot_id
      where s.id = jobs.source_id and b.owner_id = auth.uid()
    )
  );

drop policy if exists "owners read their chat sessions" on chat_sessions;
create policy "owners read their chat sessions" on chat_sessions
  for select using (
    exists (select 1 from bots b where b.id = chat_sessions.bot_id and b.owner_id = auth.uid())
  );

drop policy if exists "owners read their chat messages" on chat_messages;
create policy "owners read their chat messages" on chat_messages
  for select using (
    exists (
      select 1 from chat_sessions cs
      join bots b on b.id = cs.bot_id
      where cs.id = chat_messages.session_id and b.owner_id = auth.uid()
    )
  );

-- ============================================================
-- RETRIEVAL RPC (idempotent)
-- ============================================================
create or replace function match_chunks(
  p_bot_id uuid,
  p_query_embedding vector(768),
  p_match_count int default 6
)
returns table (
  id uuid,
  document_id uuid,
  content text,
  metadata jsonb,
  similarity float
)
language sql stable
as $$
  select
    c.id,
    c.document_id,
    c.content,
    c.metadata,
    1 - (c.embedding <=> p_query_embedding) as similarity
  from chunks c
  where c.bot_id = p_bot_id
    and c.embedding is not null
  order by c.embedding <=> p_query_embedding
  limit p_match_count;
$$;


-- ============================================================
-- supabase/migrations/0003_profiles_and_triggers.sql
-- ============================================================

-- Migration 0003: Create public.profiles table and automatic sync triggers from auth.users
-- This ensures that both Email/Password and Google OAuth users are properly synced to the DB.

CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT,
  full_name TEXT,
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable RLS on profiles
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- Policies
DROP POLICY IF EXISTS "Public profiles are viewable by everyone" ON public.profiles;
CREATE POLICY "Public profiles are viewable by everyone" ON public.profiles
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
CREATE POLICY "Users can update their own profile" ON public.profiles
  FOR UPDATE USING (auth.uid() = id);

-- Function and trigger to auto-create profile on new user signup or Google OAuth sign in
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name, avatar_url)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(
      NEW.raw_user_meta_data->>'full_name',
      NEW.raw_user_meta_data->>'name',
      CONCAT_WS(' ', NEW.raw_user_meta_data->>'first_name', NEW.raw_user_meta_data->>'last_name')
    ),
    NEW.raw_user_meta_data->>'avatar_url'
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    full_name = COALESCE(EXCLUDED.full_name, public.profiles.full_name),
    avatar_url = COALESCE(EXCLUDED.avatar_url, public.profiles.avatar_url),
    updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Trigger execution
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT OR UPDATE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();


-- ============================================================
-- supabase/migrations/0004_grants.sql
-- ============================================================

-- Migration 0004: PostgREST role grants.
--
-- Objects created from the Supabase SQL Editor are owned by `postgres`, so the
-- API roles do not automatically inherit privileges on them. Without this,
-- PostgREST answers 42501 / 403 "permission denied for table ..." even when
-- using the service_role key.
--
-- RLS stays the security boundary for `authenticated`; `service_role` bypasses
-- RLS by design and is only used from server-side code.
-- `anon` is intentionally not granted table access: every public read in this
-- app goes through a server route using the service role.

grant usage on schema public to authenticated, service_role;

grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on all functions in schema public to authenticated;

-- Future objects created by the same role inherit the same privileges.
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;

alter default privileges in schema public
  grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public
  grant usage, select on sequences to authenticated;
alter default privileges in schema public
  grant execute on functions to authenticated;
