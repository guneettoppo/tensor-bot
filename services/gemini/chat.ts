import { GoogleGenAI } from "@google/genai";

/**
 * Chat models are tried in order. Gemini flagship/preview models regularly
 * return 503 "high demand"; a single failed call used to fall straight through
 * to the keyword synthesizer. Override the order with GEMINI_CHAT_MODEL.
 */
const DEFAULT_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
];

const MAX_CONTEXT_CHUNKS = 4;
const MAX_CONTEXT_CHARS = 6000;
const REQUEST_TIMEOUT_MS = 10000;
const MODEL_ATTEMPTS = 2;

export type RetrievedChunk = {
  content: string;
  similarity: number;
  metadata: Record<string, unknown>;
};

export type GenerateAnswerInput = {
  botName: string;
  question: string;
  chunks: RetrievedChunk[];
  mekoContext?: string[];
  history?: { role: "user" | "assistant"; content: string }[];
};

export type GenerateAnswerOutput = {
  answer: string;
  usedChunkCount: number;
};

function chatModels(): string[] {
  const raw = process.env.GEMINI_CHAT_MODEL;
  const models = (raw ? raw.split(",") : DEFAULT_MODELS)
    .map((m) => m.trim())
    .filter(Boolean);
  return models.length > 0 ? models : DEFAULT_MODELS;
}

function buildSystemPrompt(botName: string): string {
  return [
    `You are ${botName}, a customer support assistant answering questions about a specific business.`,
    "Use ONLY the CONTEXT below. If the context does not contain the answer, say you don't have that information and offer to connect the visitor with a human.",
    "Answer the question that was asked in at most three sentences.",
    "Never repeat the context verbatim, never list the whole page, and never mention details unrelated to the question.",
    "Do not invent prices, stock levels, or policies that are not in the context.",
  ].join(" ");
}

function trimChunks(chunks: RetrievedChunk[]): RetrievedChunk[] {
  const sorted = [...chunks].sort((a, b) => b.similarity - a.similarity);
  const selected: RetrievedChunk[] = [];
  let chars = 0;

  for (const chunk of sorted) {
    if (selected.length >= MAX_CONTEXT_CHUNKS) break;
    if (chars + chunk.content.length > MAX_CONTEXT_CHARS) continue;
    selected.push(chunk);
    chars += chunk.content.length;
  }

  return selected;
}

function buildContextBlock(chunks: RetrievedChunk[], mekoContext: string[] = []): string {
  if (chunks.length === 0) return "(no relevant context found)";

  const vectorContext = chunks
    .map((chunk, i) => `[${i + 1}] ${chunk.content}`)
    .join("\n\n");

  return [...mekoContext.map((item) => `[Meko memory] ${item}`), vectorContext].join("\n\n");
}

function cleanChunkText(text: string): string {
  return text
    .replace(/!\[.*?\]\(.*?\)/g, "")
    .replace(/\[\s*View Details\s*→\s*\]\([^)]+\)/gi, "")
    .replace(/View Details\s*→/gi, "")
    .replace(/\]\([^)]+\)/g, "")
    .replace(/\[/g, "")
    .replace(/#{1,6}\s*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 30);
}

function isTransient(err: any): boolean {
  const status = err?.status ?? err?.code;
  const message = String(err?.message ?? "");
  return (
    status === 503 ||
    status === 429 ||
    /UNAVAILABLE|high demand|overloaded|RESOURCE_EXHAUSTED|rate limit|timeout/i.test(message)
  );
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Last-resort answer: pull only the sentences that overlap the question.
 * Never dumps whole chunks.
 */
function synthesizeFromChunks(
  chunks: RetrievedChunk[],
  mekoContext: string[],
  question: string
): string | null {
  const terms = question
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ""))
    .filter((w) => w.length >= 3);

  if (terms.length === 0) return null;

  const sentences = [
    ...mekoContext.flatMap((m) => splitSentences(m)),
    ...chunks.flatMap((c) => splitSentences(cleanChunkText(c.content))),
  ];

  const scored = sentences
    .map((sentence) => {
      const lower = sentence.toLowerCase();
      const score = terms.reduce((acc, term) => acc + (lower.includes(term) ? 1 : 0), 0);
      return { sentence, score };
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return null;

  const picked: string[] = [];
  let chars = 0;
  for (const row of scored) {
    if (picked.length >= 3) break;
    if (chars + row.sentence.length > 500 && picked.length > 0) break;
    picked.push(row.sentence);
    chars += row.sentence.length;
  }

  return picked.join(" ").slice(0, 600);
}

export async function generateAnswer(
  input: GenerateAnswerInput,
  apiKey?: string
): Promise<GenerateAnswerOutput> {
  const question = input.question.trim();
  const qClean = question.toLowerCase();
  const isGreeting =
    /^(hi|hey|hello|good (morning|afternoon|evening)|yo|hola|greetings|howdy)(\s+there|\s+bot)?$/.test(
      qClean
    );

  if (isGreeting) {
    return {
      answer: `Hello! Welcome to ${input.botName}. How can I help you today?`,
      usedChunkCount: 0,
    };
  }

  const contextChunks = trimChunks(input.chunks);
  const key = apiKey ?? process.env.GEMINI_API_KEY;

  if (key) {
    let client: GoogleGenAI | undefined;
    try {
      client = new GoogleGenAI({
        apiKey: key,
        httpOptions: { timeout: REQUEST_TIMEOUT_MS },
      });
    } catch {
      client = undefined;
    }

    if (client) {
      const contextBlock = buildContextBlock(contextChunks, input.mekoContext);
      const historyText = (input.history ?? [])
        .slice(-6)
        .map((m) => `${m.role === "user" ? "Visitor" : "Assistant"}: ${m.content}`)
        .join("\n");

      const prompt = [
        historyText ? `CONVERSATION SO FAR:\n${historyText}\n` : "",
        `CONTEXT:\n${contextBlock}`,
        `QUESTION:\n${question}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      for (const model of chatModels()) {
        for (let attempt = 1; attempt <= MODEL_ATTEMPTS; attempt++) {
          try {
            const response = await client.models.generateContent({
              model,
              contents: prompt,
              config: {
                systemInstruction: buildSystemPrompt(input.botName),
                temperature: 0.2,
                maxOutputTokens: 400,
              },
            });

            const text = response.text?.trim();
            if (text) {
              return { answer: text, usedChunkCount: contextChunks.length };
            }
            break;
          } catch (err) {
            const retryable = isTransient(err);
            console.warn(
              `[CHAT] ${model} attempt ${attempt} failed (${retryable ? "transient" : "fatal"}):`,
              err instanceof Error ? err.message : err
            );
            if (!retryable || attempt === MODEL_ATTEMPTS) break;
            await sleep(400 * attempt);
          }
        }
      }
    }
  }

  // Model chain unavailable: answer with the matching sentences only.
  const grounded = synthesizeFromChunks(contextChunks, input.mekoContext ?? [], question);

  if (grounded) {
    return { answer: grounded, usedChunkCount: contextChunks.length };
  }

  return {
    answer:
      "I couldn't find that in the indexed content. Try rephrasing the question, or ask about something covered on the site.",
    usedChunkCount: contextChunks.length,
  };
}
