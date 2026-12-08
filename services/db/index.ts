import { createAdminClient } from "@/lib/supabase/admin";

export interface BotRecord {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  website_url: string | null;
  status: "draft" | "processing" | "ready" | "failed";
  public_id: string;
  branding: Record<string, unknown>;
  settings: Record<string, unknown>;
  live_data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface SourceRecord {
  id: string;
  bot_id: string;
  type: "website" | "file" | "qna";
  status: string;
  input_url: string | null;
  file_name: string | null;
  file_type: string | null;
  file_path: string | null;
  page_count: number | null;
  error_message: string | null;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
}

function db() {
  return createAdminClient();
}

function fail(context: string, error: { message: string } | null): never {
  throw new Error(`[DB] ${context}: ${error?.message ?? "unknown error"}`);
}

// -----------------------------------------------------------------------------
// BOTS
// -----------------------------------------------------------------------------
export async function dbCreateBot(
  ownerId: string,
  name = "Untitled Assistant"
): Promise<BotRecord> {
  const { data, error } = await db()
    .from("bots")
    .insert({ owner_id: ownerId, name, status: "draft" })
    .select("*")
    .single();

  if (error || !data) fail("create bot", error);
  return data as BotRecord;
}

export async function dbListBots(ownerId: string): Promise<BotRecord[]> {
  const { data, error } = await db()
    .from("bots")
    .select("*")
    .eq("owner_id", ownerId)
    .order("created_at", { ascending: false });

  if (error) fail("list bots", error);
  return (data ?? []) as BotRecord[];
}

export async function dbGetBotForOwner(
  id: string,
  ownerId: string
): Promise<BotRecord | null> {
  const { data, error } = await db()
    .from("bots")
    .select("*")
    .eq("id", id)
    .eq("owner_id", ownerId)
    .maybeSingle();

  if (error) fail("get bot for owner", error);
  return (data as BotRecord) ?? null;
}

export async function dbGetBotWithSources(
  id: string
): Promise<{ bot: BotRecord | null; sources: SourceRecord[] }> {
  const { data: bot, error: botError } = await db()
    .from("bots")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (botError) fail("get bot", botError);
  if (!bot) return { bot: null, sources: [] };

  const { data: sources, error: sourcesError } = await db()
    .from("sources")
    .select("*")
    .eq("bot_id", id)
    .order("created_at", { ascending: true });

  if (sourcesError) fail("list sources for bot", sourcesError);

  return {
    bot: bot as BotRecord,
    sources: (sources ?? []) as SourceRecord[],
  };
}

export async function dbGetBotByPublicId(
  publicId: string
): Promise<BotRecord | null> {
  const { data, error } = await db()
    .from("bots")
    .select("*")
    .eq("public_id", publicId)
    .maybeSingle();

  if (error) fail("get bot by public id", error);
  return (data as BotRecord) ?? null;
}

export async function dbUpdateBot(
  id: string,
  patch: Record<string, unknown>
): Promise<BotRecord> {
  const { data, error } = await db()
    .from("bots")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .single();

  if (error || !data) fail("update bot", error);
  return data as BotRecord;
}

export async function dbDeleteBot(id: string): Promise<void> {
  const { error } = await db().from("bots").delete().eq("id", id);
  if (error) fail("delete bot", error);
}

// -----------------------------------------------------------------------------
// SOURCES
// -----------------------------------------------------------------------------
export async function dbCreateSource(
  botId: string,
  typeOrPayload:
    | "website"
    | "file"
    | "qna"
    | {
        type: "website" | "file" | "qna" | string;
        input_url?: string | null;
        file_name?: string | null;
        file_type?: string | null;
        file_path?: string | null;
      },
  maybePayload: {
    input_url?: string | null;
    file_name?: string | null;
    file_type?: string | null;
    file_path?: string | null;
  } = {}
): Promise<SourceRecord> {
  const type = (
    typeof typeOrPayload === "string" ? typeOrPayload : typeOrPayload.type
  ) as "website" | "file" | "qna";
  const payload =
    typeof typeOrPayload === "object" ? typeOrPayload : maybePayload;

  const { data, error } = await db()
    .from("sources")
    .insert({
      bot_id: botId,
      type,
      status: "pending",
      input_url: payload.input_url || null,
      file_name: payload.file_name || null,
      file_type: payload.file_type || null,
      file_path: payload.file_path || null,
    })
    .select("*")
    .single();

  if (error || !data) fail("create source", error);
  return data as SourceRecord;
}

export async function dbGetSource(
  botId: string,
  sourceId: string
): Promise<SourceRecord | null> {
  const { data, error } = await db()
    .from("sources")
    .select("*")
    .eq("id", sourceId)
    .eq("bot_id", botId)
    .maybeSingle();

  if (error) fail("get source", error);
  return (data as SourceRecord) ?? null;
}

export async function dbListSources(botId: string): Promise<SourceRecord[]> {
  const { data, error } = await db()
    .from("sources")
    .select("*")
    .eq("bot_id", botId)
    .order("created_at", { ascending: true });

  if (error) fail("list sources", error);
  return (data ?? []) as SourceRecord[];
}

export async function dbDeleteSource(
  sourceIdOrBotId: string,
  maybeSourceId?: string
): Promise<void> {
  const sourceId = maybeSourceId || sourceIdOrBotId;
  const botId = maybeSourceId ? sourceIdOrBotId : undefined;

  let query = db().from("sources").delete().eq("id", sourceId);
  if (botId) query = query.eq("bot_id", botId);

  const { error } = await query;
  if (error) fail("delete source", error);
}
