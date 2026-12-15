function clean(value: string | undefined) {
  return (value || "").trim().replace(/^["']|["']$/g, "");
}

export const googleAuth = {
  clientId: clean(process.env.GOOGLE_CLIENT_ID),
  clientSecret: clean(process.env.GOOGLE_CLIENT_SECRET),
  /** Must match an Authorized redirect URI in Google Cloud Console. */
  redirectUri: clean(
    process.env.GOOGLE_REDIRECT_URI ||
      `${(process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 3006}`).replace(/\/+$/, "")}/api/auth/google/callback`
  ),
};

export function isGoogleAuthConfigured() {
  return Boolean(googleAuth.clientId && googleAuth.clientSecret);
}
