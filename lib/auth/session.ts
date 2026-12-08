import { createClient } from "@/lib/supabase/server";

export interface CurrentUser {
  id: string;
  email: string;
  user_metadata?: {
    full_name?: string | null;
    avatar_url?: string | null;
  };
}

/**
 * Returns the authenticated Supabase user, or null when there is no valid
 * session. Callers must treat null as unauthenticated — there is no demo
 * fallback user.
 */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();

    if (error || !user) return null;

    return {
      id: user.id,
      email: user.email ?? "",
      user_metadata: {
        full_name:
          (user.user_metadata?.full_name as string | undefined) ?? null,
        avatar_url:
          (user.user_metadata?.avatar_url as string | undefined) ?? null,
      },
    };
  } catch (err: any) {
    // Let Next.js opt the route into dynamic rendering instead of swallowing
    // its own bail-out signal (Server Components that read cookies).
    if (
      err?.digest === "DYNAMIC_SERVER_USAGE" ||
      String(err?.message ?? "").includes("Dynamic server usage")
    ) {
      throw err;
    }

    console.warn(
      "[AUTH] Unable to resolve Supabase session:",
      err instanceof Error ? err.message : err
    );
    return null;
  }
}
