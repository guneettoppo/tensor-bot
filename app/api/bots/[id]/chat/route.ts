import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { createAdminClient } from "@/lib/supabase/admin";
import { GeminiEmbeddingProvider } from "@/services/gemini/embedder";
import { MockEmbeddingProvider } from "@/services/ingestions/embedder";
import { generateAnswer, type RetrievedChunk } from "@/services/gemini/chat";
import { recallMekoContext, storeMekoContext } from "@/services/meko/client";
import { dbGetBotForOwner } from "@/services/db";

// Embedding + LLM + memory recall can exceed the default serverless timeout.
export const maxDuration = 60;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: botId } = await params;
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { success: false, error: "Not authenticated." },
      { status: 401 }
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

  try {
    const bot = await dbGetBotForOwner(botId, user.id);
    if (!bot) {
      return NextResponse.json(
        { success: false, error: "Bot not found." },
        { status: 404 }
      );
    }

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
        p_bot_id: botId,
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

    const meko = await recallMekoContext({ botId, question });

    const result = await generateAnswer({
      botName: bot.name,
      question,
      chunks,
      history: Array.isArray(body.history) ? body.history : [],
      mekoContext: meko.recalled,
    });

    const stored = await storeMekoContext({
      botId,
      kind: "answer",
      content: `Question: ${question}\nAnswer: ${result.answer}`,
    });

    return NextResponse.json({
      success: true,
      answer: result.answer,
      sourcesUsed: chunks.map((c) => c.metadata),
      latencyMs: Date.now() - startedAt,
      meko: {
        ...meko,
        stored: stored.stored,
        error: meko.error ?? stored.error,
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to generate an answer.";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    );
  }
}
