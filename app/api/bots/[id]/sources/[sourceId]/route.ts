import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import {
  dbDeleteSource,
  dbGetBotForOwner,
  dbGetSource,
} from "@/services/db";
import { processWebsiteSource } from "@/services/ingestions/pipeline";

// Retry re-runs the crawl inside the request.
export const maxDuration = 60;

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; sourceId: string }> }
) {
  const { id: botId, sourceId } = await params;
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { success: false, error: "Not authenticated." },
      { status: 401 }
    );
  }

  try {
    const bot = await dbGetBotForOwner(botId, user.id);
    if (!bot) {
      return NextResponse.json(
        { success: false, error: "Bot not found." },
        { status: 404 }
      );
    }

    const source = await dbGetSource(botId, sourceId);
    if (!source) {
      return NextResponse.json(
        { success: false, error: "Source not found." },
        { status: 404 }
      );
    }

    await dbDeleteSource(botId, sourceId);
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message },
      { status: 500 }
    );
  }
}

// Retry processing
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; sourceId: string }> }
) {
  const { id: botId, sourceId } = await params;
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { success: false, error: "Not authenticated." },
      { status: 401 }
    );
  }

  try {
    const bot = await dbGetBotForOwner(botId, user.id);
    if (!bot) {
      return NextResponse.json(
        { success: false, error: "Bot not found." },
        { status: 404 }
      );
    }

    const source = await dbGetSource(botId, sourceId);
    if (!source) {
      return NextResponse.json(
        { success: false, error: "Source not found." },
        { status: 404 }
      );
    }

    if (source.type !== "website" || !source.input_url) {
      return NextResponse.json(
        {
          success: false,
          error: "Only website sources can be retried automatically.",
        },
        { status: 400 }
      );
    }

    const result = await processWebsiteSource({
      botId,
      sourceId,
      url: source.input_url,
    });

    return NextResponse.json({
      success: result.success,
      pageCount: result.pageCount,
      chunkCount: result.chunkCount,
      error: result.error,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message },
      { status: 500 }
    );
  }
}
