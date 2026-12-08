import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { GeminiEmbeddingProvider } from "@/services/gemini/embedder";
import { MockEmbeddingProvider } from "@/services/ingestions/embedder";
import { generateAnswer, type RetrievedChunk } from "@/services/gemini/chat";
import { recallMekoContext, storeMekoContext } from "@/services/meko/client";
import { dbGetBotByPublicId } from "@/services/db";

export const maxDuration = 60;

// Very small in-memory rate limiter (per-process). Swap for a durable store
// (Upstash/Redis) before running multiple instances.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const requestLog = new Map<string, number[]>();

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const timestamps = (requestLog.get(key) ?? []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS
  );
  timestamps.push(now);
  requestLog.set(key, timestamps);
  return timestamps.length > RATE_LIMIT_MAX_REQUESTS;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ publicId: string }> }
) {
  const { publicId } = await params;

  const ip = request.headers.get("x-forwarded-for") ?? "unknown";
  if (isRateLimited(`${publicId}:${ip}`)) {
    return NextResponse.json(
      { success: false, error: "Too many requests, slow down." },
      { status: 429 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const question =
    typeof body.question === "string" ? body.question.trim() : "";

  if (!question) {
    return NextResponse.json(
      { success: false, error: "question is required." },
      { status: 400 }
    );
  }

  const startedAt = Date.now();

  const bot = await dbGetBotByPublicId(publicId);
  if (!bot || (bot.status !== "ready" && bot.status !== "draft")) {
    return NextResponse.json(
      { success: false, error: "This assistant isn't available." },
      { status: 404 }
    );
  }

  try {
    const embedder = process.env.GEMINI_API_KEY
      ? new GeminiEmbeddingProvider()
      : {
          embedQuery: async (q: string) => {
            const mock = new MockEmbeddingProvider();
            const res = await mock.embedMany([q]);
            return res[0];
          },
        };

    const queryEmbedding = await embedder.embedQuery(question);

    const supabase = createAdminClient();
    const { data: matched, error: matchError } = await supabase.rpc(
      "match_chunks",
      {
        p_bot_id: bot.id,
        p_query_embedding: queryEmbedding,
        p_match_count: 6,
      }
    );

    if (matchError) {
      throw new Error(matchError.message);
    }

    const chunks: RetrievedChunk[] = (matched ?? []).map((m: any) => ({
      content: m.content,
      similarity: Number(m.similarity),
      metadata: m.metadata ?? {},
    }));

    const mekoMemory = await recallMekoContext({ botId: bot.id, question });

    const generated = await generateAnswer({
      question,
      chunks,
      botName: bot.name,
      mekoContext: mekoMemory.recalled,
      history: Array.isArray(body.history) ? body.history : [],
    });

    const latencyMs = Date.now() - startedAt;

    // Meko Agent Memory Store (Async)
    storeMekoContext({
      botId: bot.id,
      kind: "answer",
      content: `User asked: "${question}"\nAssistant replied: "${generated.answer}"`,
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      answer: generated.answer,
      sources: chunks.map((c) => ({
        similarity: c.similarity,
        title: c.metadata?.title,
        url: c.metadata?.url,
      })),
      latencyMs,
      meko: {
        enabled: mekoMemory.enabled,
        recalled: mekoMemory.recalled.length > 0,
      },
    });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error.message ?? "Failed to generate answer." },
      { status: 500 }
    );
  }
}
