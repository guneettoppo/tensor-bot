"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

export type AuthState = {
  error: string | null;
  success: string | null;
};

async function getOrigin(): Promise<string> {
  const h = await headers();
  const origin = h.get("origin");
  if (origin) return origin;
  const host = h.get("x-forwarded-host");
  if (host) return `https://${host}`;
  return process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
}

export async function signInWithGoogleAction(redirectToPath: string = "/dashboard") {
  const supabase = await createClient();
  const origin = await getOrigin();

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: `${origin}/auth/callback?next=${encodeURIComponent(redirectToPath)}`,
      queryParams: {
        access_type: "offline",
        prompt: "consent",
      },
    },
  });

  if (error) {
    redirect(`/sign-in?error=${encodeURIComponent(error.message)}`);
  }

  if (data?.url) {
    redirect(data.url);
  }

  redirect("/sign-in?error=Failed+to+initialize+Google+Sign-In");
}

export async function signInAction(
  _: AuthState,
  formData: FormData
): Promise<AuthState> {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");

  if (!email || !password) {
    return { error: "Email and password are required.", success: null };
  }

  let failure: string | null = null;

  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      failure =
        error.message.includes("Invalid login credentials") ||
        error.message.includes("invalid_credentials")
          ? "Invalid email or password. Please try again."
          : error.message;
    } else if (!data.session) {
      failure = "Sign in failed. Please try again.";
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : "Sign in failed.";
  }

  if (failure) {
    return { error: failure, success: null };
  }

  redirect("/dashboard");
}

export async function signUpAction(
  _: AuthState,
  formData: FormData
): Promise<AuthState> {
  const firstName = String(formData.get("firstName") ?? "").trim();
  const lastName = String(formData.get("lastName") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const fullName = `${firstName} ${lastName}`.trim();

  if (!email || !password) {
    return { error: "Email and password are required.", success: null };
  }

  if (password.length < 8) {
    return { error: "Password must be at least 8 characters.", success: null };
  }

  let failure: string | null = null;
  let hasSession = false;

  try {
    const supabase = await createClient();
    const origin = await getOrigin();

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName },
        emailRedirectTo: `${origin}/auth/callback?next=/dashboard`,
      },
    });

    if (error) {
      if (
        error.message.includes("already registered") ||
        error.message.includes("already exists")
      ) {
        failure = "An account with this email already exists. Try signing in instead.";
      } else {
        failure = error.message;
      }
    } else {
      hasSession = Boolean(data.session);
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : "Failed to create account.";
  }

  if (failure) {
    return { error: failure, success: null };
  }

  if (hasSession) {
    redirect("/dashboard");
  }

  return {
    error: null,
    success: "Account created! Check your email to verify your account before signing in.",
  };
}

export async function forgotPasswordAction(
  _: AuthState,
  formData: FormData
): Promise<AuthState> {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();

  if (!email) {
    return { error: "Email is required.", success: null };
  }

  try {
    const supabase = await createClient();
    const origin = await getOrigin();

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${origin}/auth/callback?next=/reset-password`,
    });

    if (error) {
      return { error: error.message, success: null };
    }

    return {
      error: null,
      success: "Password reset link sent. Check your email.",
    };
  } catch {
    return {
      error: null,
      success: "If an account exists, a reset link will be sent.",
    };
  }
}

export async function resetPasswordAction(
  _: AuthState,
  formData: FormData
): Promise<AuthState> {
  const password = String(formData.get("password") ?? "");
  const confirmPassword = String(formData.get("confirmPassword") ?? "");

  if (!password || password.length < 8) {
    return {
      error: "Password must be at least 8 characters long.",
      success: null,
    };
  }

  if (password !== confirmPassword) {
    return {
      error: "Passwords do not match.",
      success: null,
    };
  }

  let failure: string | null = null;

  try {
    const supabase = await createClient();
    const { error } = await supabase.auth.updateUser({ password });
    if (error) {
      failure = error.message;
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : "Failed to reset password.";
  }

  if (failure) {
    return { error: failure, success: null };
  }

  redirect("/sign-in");
}

export async function signOutAction() {
  try {
    const supabase = await createClient();
    await supabase.auth.signOut();
  } catch (err) {
    console.warn("Sign out error:", err);
  }

  redirect("/sign-in");
}
