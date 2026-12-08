import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import {
  processFileSource,
  processWebsiteSource,
} from "@/services/ingestions/pipeline";
import {
  dbCreateSource,
  dbGetBotForOwner,
  dbListSources,
} from "@/services/db";

// Ingestion runs inside the request. Vercel Hobby caps this at 60s.
export const maxDuration = 60;

export async function GET(
  _request: NextRequest,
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

  try {
    const bot = await dbGetBotForOwner(botId, user.id);
    if (!bot) {
      return NextResponse.json(
        { success: false, error: "Bot not found." },
        { status: 404 }
      );
    }

    const sources = await dbListSources(botId);
    return NextResponse.json({ success: true, sources });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message },
      { status: 500 }
    );
  }
}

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

  try {
    const bot = await dbGetBotForOwner(botId, user.id);
    if (!bot) {
      return NextResponse.json(
        { success: false, error: "Bot not found." },
        { status: 404 }
      );
    }
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message },
      { status: 500 }
    );
  }

  const contentType = request.headers.get("content-type") ?? "";

  // ---- File upload branch ----
  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const file = formData.get("file");

    if (!(file instanceof File)) {
      return NextResponse.json(
        { success: false, error: "File is required." },
        { status: 400 }
      );
    }

    try {
      const source = await dbCreateSource(botId, {
        type: "file",
        file_name: file.name,
        file_type: file.type || file.name.split(".").pop(),
      });

      const buffer = Buffer.from(await file.arrayBuffer());

      const result = await processFileSource({
        botId,
        sourceId: source.id,
        buffer,
        fileName: file.name,
        mimeType: file.type,
      });

      return NextResponse.json({
        success: result.success,
        source,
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

  // ---- JSON branch ----
  const body = await request.json().catch(() => ({}));

  if (body.type === "website") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) {
      return NextResponse.json(
        { success: false, error: "url is required." },
        { status: 400 }
      );
    }

    try {
      new URL(url);
    } catch {
      return NextResponse.json(
        { success: false, error: "Invalid URL format." },
        { status: 400 }
      );
    }

    try {
      const source = await dbCreateSource(botId, {
        type: "website",
        input_url: url,
      });

      const result = await processWebsiteSource({ botId, sourceId: source.id, url });

      return NextResponse.json({
        success: result.success,
        source,
        pageCount: result.pageCount,
        chunkCount: result.chunkCount,
        brand: result.brand,
        error: result.error,
      });
    } catch (err: any) {
      return NextResponse.json(
        { success: false, error: err.message },
        { status: 500 }
      );
    }
  }

  if (body.type === "qna") {
    const question = typeof body.question === "string" ? body.question.trim() : "";
    const answer = typeof body.answer === "string" ? body.answer.trim() : "";

    if (!question || !answer) {
      return NextResponse.json(
        { success: false, error: "question and answer are required." },
        { status: 400 }
      );
    }

    try {
      const source = await dbCreateSource(botId, {
        type: "qna",
        file_name: question.slice(0, 80),
      });

      const result = await processFileSource({
        botId,
        sourceId: source.id,
        buffer: Buffer.from(`${question}\n\n${answer}`, "utf-8"),
        fileName: `${question.slice(0, 60)}.txt`,
        mimeType: "text/plain",
      });

      return NextResponse.json({
        success: result.success,
        source,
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

  return NextResponse.json(
    { success: false, error: "Unsupported source type." },
    { status: 400 }
  );
}
