import crypto from "crypto";
import { getJwtSecret } from "../config/jwt";
import { googleAuth, isGoogleAuthConfigured } from "../config/google";

export type GoogleProfile = {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  picture: string | null;
};

export type GoogleOAuthAudience = "user" | "admin";

type OAuthState = {
  n: string;
  next: string;
  exp: number;
  aud?: GoogleOAuthAudience;
};

function b64url(input: Buffer | string) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromB64url(input: string) {
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  return Buffer.from(input.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

export function createGoogleOAuthState(
  next = "/dashboard",
  audience: GoogleOAuthAudience = "user"
) {
  const payload: OAuthState = {
    n: crypto.randomBytes(16).toString("hex"),
    next: next.startsWith("/") ? next : "/dashboard",
    exp: Date.now() + 10 * 60 * 1000,
    aud: audience === "admin" ? "admin" : "user",
  };
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", getJwtSecret()).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function parseGoogleOAuthState(state: string): OAuthState | null {
  const [body, sig] = state.split(".");
  if (!body || !sig) return null;
  const expected = crypto.createHmac("sha256", getJwtSecret()).update(body).digest("base64url");
  const left = Buffer.from(expected);
  const right = Buffer.from(sig);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(fromB64url(body).toString("utf8")) as OAuthState;
    if (!parsed?.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function googleAuthorizeUrl(state: string) {
  if (!isGoogleAuthConfigured()) {
    throw new Error("Google OAuth is not configured");
  }
  const params = new URLSearchParams({
    client_id: googleAuth.clientId,
    redirect_uri: googleAuth.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    prompt: "select_account",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGoogleCode(code: string): Promise<GoogleProfile> {
  if (!isGoogleAuthConfigured()) {
    throw new Error("Google OAuth is not configured");
  }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: googleAuth.clientId,
      client_secret: googleAuth.clientSecret,
      redirect_uri: googleAuth.redirectUri,
      grant_type: "authorization_code",
    }),
  });

  const tokenBody = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenBody.access_token) {
    throw new Error(tokenBody.error_description || tokenBody.error || "Google token exchange failed");
  }

  const profileRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokenBody.access_token}` },
  });
  const profile = (await profileRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
    picture?: string;
  };

  if (!profileRes.ok || !profile.sub || !profile.email) {
    throw new Error("Could not load Google profile");
  }

  return {
    sub: profile.sub,
    email: profile.email.trim().toLowerCase(),
    email_verified: profile.email_verified === true || profile.email_verified === "true",
    name: (profile.name || profile.email.split("@")[0] || "Glowbe user").trim(),
    picture: profile.picture || null,
  };
}
