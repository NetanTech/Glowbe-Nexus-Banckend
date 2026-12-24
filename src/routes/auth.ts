import express, { Request, Response } from "express";
import { query, queryOne } from "../config/database";
import {
  hashPassword,
  comparePassword,
  generateAccessToken,
  generateTemporaryToken,
  generatePre2faToken,
  generateSecureOTP,
  validateEmail,
  validatePassword,
  verifyToken,
  OTP_CONFIG,
} from "../utils/auth";
import { authenticateToken, AuthRequest } from "../middleware/auth";
import { authLimiter, authStrictLimiter } from "../middleware/rateLimit";
import { emailService } from "../services/emailService";
import { notifyUser, safeNotify } from "../services/notificationService";
import { PUBLIC_USER_FIELDS, type PublicUser } from "../types/user";
import { ensureUserWallets } from "../services/walletService";
import {
  assertSessionActive,
  isPhone,
  listActiveSessions,
  openSession,
  revokeAllSessions,
  revokeOtherSessions,
  revokeSession,
  touchSession,
} from "../services/sessionService";
import { googleAuth, isGoogleAuthConfigured } from "../config/google";
import {
  createGoogleOAuthState,
  exchangeGoogleCode,
  googleAuthorizeUrl,
  parseGoogleOAuthState,
} from "../services/googleAuthService";
import crypto from "crypto";

const router = express.Router();

type AuthUser = PublicUser & {
  password: string | null;
  token_version: number;
  email_otp: string | null;
  email_otp_expires_at: string | Date | null;
  reset_otp: string | null;
  reset_otp_expires_at: string | Date | null;
  totp_enabled?: boolean;
};

router.use(["/login", "/register", "/refresh"], authLimiter);
router.use(
  [
    "/forgot-password",
    "/verify-reset-code",
    "/reset-password",
    "/change-password",
    "/verify-email",
    "/resend-verification",
    "/resend-reset-code",
  ],
  authStrictLimiter
);

function hasLocalPassword(user: { password?: string | null }): boolean {
  return typeof user.password === "string" && user.password.trim().length > 0;
}

function expired(value: string | Date | null | undefined) {
  if (!value) return false;
  return new Date(value).getTime() < Date.now();
}

function sameCode(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

type ResetCheck =
  | { ok: true; userId: string; tokenVersion: number }
  | { ok: false; status: number; message: string };

/**
 * Checks a reset code without consuming it. Wrong guesses count against
 * OTP_MAX_ATTEMPTS, and the code is burned once they run out.
 */
async function checkResetCode(email: string, submitted: string): Promise<ResetCheck> {
  const user = await queryOne<{
    user_id: string;
    reset_otp: string | null;
    reset_otp_expires_at: string | Date | null;
    reset_otp_attempts: number | null;
    token_version: number | null;
  }>(
    `select user_id, reset_otp, reset_otp_expires_at, reset_otp_attempts, token_version
     from users where email = $1`,
    [email]
  );

  if (!user || !user.reset_otp) {
    return { ok: false, status: 400, message: "This code is no longer valid. Request a new one." };
  }

  if (expired(user.reset_otp_expires_at)) {
    return { ok: false, status: 400, message: "Reset code expired. Request a new one." };
  }

  if (!sameCode(user.reset_otp, submitted)) {
    const attempts = (user.reset_otp_attempts || 0) + 1;
    const left = OTP_CONFIG.maxAttempts - attempts;

    if (left <= 0) {
      await query(
        `update users set reset_otp = null, reset_otp_expires_at = null, reset_otp_attempts = 0
         where user_id = $1`,
        [user.user_id]
      );
      return { ok: false, status: 429, message: "Too many incorrect attempts. Request a new code." };
    }

    await query("update users set reset_otp_attempts = $1 where user_id = $2", [attempts, user.user_id]);
    return {
      ok: false,
      status: 400,
      message: `Invalid reset code. ${left} attempt${left === 1 ? "" : "s"} left.`,
    };
  }

  return { ok: true, userId: user.user_id, tokenVersion: user.token_version || 0 };
}

async function sendCode(email: string, otp: string, purpose: "verify" | "reset") {
  try {
    const result = await emailService.sendOtpEmail(email, otp, purpose);
    const delivered = Boolean(result.queued && !result.preview);
    // Only expose the code outside production when inbox delivery failed.
    const devCode =
      process.env.NODE_ENV !== "production" && !delivered ? otp : undefined;
    return { delivered, provider: result.provider, devCode };
  } catch (error) {
    console.error("OTP email failed:", error);
    if (process.env.NODE_ENV !== "production") {
      console.warn(`[email:dev] purpose=${purpose} to=${email} code=${otp}`);
      return { delivered: false, provider: "console", devCode: otp };
    }
    return { delivered: false, provider: "none" };
  }
}

// ============================================================
// REGISTER
// ============================================================
router.post("/register", async (req: Request, res: Response) => {
  try {
    const { name, email: rawEmail, password, phone_number } = req.body;
    const email =
      typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";

    if (!name || !email || !password) {
      res.status(400).json({
        success: false,
        message: "Name, email and password are required",
      });
      return;
    }

    if (!validateEmail(email)) {
      res.status(400).json({ success: false, message: "Invalid email address" });
      return;
    }

    const passwordCheck = validatePassword(password);
    if (!passwordCheck.isValid) {
      res.status(400).json({ success: false, message: passwordCheck.message });
      return;
    }

    const existingUser = await queryOne<{ user_id: string }>(
      "select user_id from users where email = $1",
      [email]
    );

    if (existingUser) {
      res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
      return;
    }

    const hashedPassword = await hashPassword(password);
    const otp = generateSecureOTP();
    const otpExpiresAt = new Date(Date.now() + OTP_CONFIG.expiresIn * 1000);

    const newUser = await queryOne<PublicUser>(
      `insert into users (
        name, email, password, phone_number, role, email_verified,
        account_status, email_otp, email_otp_expires_at, token_version
      ) values ($1, $2, $3, $4, 'user', false, 'pending', $5, $6, 0)
      returning ${PUBLIC_USER_FIELDS}`,
      [
        String(name).trim(),
        email,
        hashedPassword,
        phone_number || null,
        otp,
        otpExpiresAt,
      ]
    );

    if (!newUser) {
      res.status(500).json({
        success: false,
        message: "Failed to create user account",
      });
      return;
    }

    // PRD: every user gets separate NGN and USD wallets at registration.
    await ensureUserWallets(newUser.user_id);

    const mail = await sendCode(email, otp, "verify");

    const tempToken = generateTemporaryToken(newUser.user_id, email);

    res.status(201).json({
      success: true,
      message: mail.delivered
        ? "Account created. Please verify your email."
        : "Account created. Email delivery is offline, use the on-screen code.",
      data: {
        user: newUser,
        email,
        temporaryToken: tempToken,
        emailDelivered: mail.delivered,
        ...(mail.devCode ? { devCode: mail.devCode } : {}),
      },
    });
  } catch (error) {
    console.error("Register error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// LOGIN
// ============================================================
router.post("/login", async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, password, audience: rawAudience } = req.body;
    const email =
      typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    const audience = rawAudience === "admin" ? "admin" : "user";

    if (!email || !password) {
      res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
      return;
    }

    const user = await queryOne<AuthUser>(
      `select ${PUBLIC_USER_FIELDS}, password, token_version
       from users where email = $1`,
      [email]
    );

    if (!user || !hasLocalPassword(user) || !user.password) {
      res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
      return;
    }

    const valid = await comparePassword(password, user.password);
    if (!valid) {
      res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
      return;
    }

    if (audience === "admin" && user.role !== "admin") {
      res.status(403).json({
        success: false,
        message: "Staff access only",
      });
      return;
    }

    if (user.account_status === "suspended" || user.account_status === "banned") {
      res.status(403).json({
        success: false,
        message: "Account is not allowed to sign in",
      });
      return;
    }

    if (!user.email_verified) {
      const otp = generateSecureOTP();
      const otpExpiresAt = new Date(Date.now() + OTP_CONFIG.expiresIn * 1000);

      await query(
        `update users
         set email_otp = $1, email_otp_expires_at = $2, updated_at = now()
         where user_id = $3`,
        [otp, otpExpiresAt, user.user_id]
      );

      const mail = await sendCode(email, otp, "verify");

      const temporaryToken = generateTemporaryToken(user.user_id, email);

      res.status(403).json({
        success: false,
        message: "Please verify your email to continue",
        data: {
          verification_required: true,
          email,
          temporaryToken,
          emailDelivered: mail.delivered,
          ...(mail.devCode ? { devCode: mail.devCode } : {}),
        },
      });
      return;
    }

    const tokenVersion = user.token_version || 0;
    const { password: _pw, token_version: _tv, ...safeUser } = user;

    if (user.totp_enabled) {
      const pre2faToken = generatePre2faToken(user.user_id, user.email, tokenVersion);
      res.json({
        success: true,
        message: "Enter your authenticator code to finish signing in",
        data: {
          requires2fa: true,
          pre2faToken,
          email: user.email,
        },
      });
      return;
    }

    const tokens = await openSession({
      req,
      userId: user.user_id,
      email: user.email,
      tokenVersion,
    });

    res.json({
      success: true,
      message: "Logged in successfully",
      data: {
        user: safeUser,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// VERIFY EMAIL
// ============================================================
router.post("/verify-email", async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, otp, code } = req.body;
    const email =
      typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    const submitted = String(otp || code || "").trim();

    if (!email || !submitted) {
      res.status(400).json({
        success: false,
        message: "Email and verification code are required",
      });
      return;
    }

    const user = await queryOne<AuthUser>(
      `select user_id, email, email_otp, email_otp_expires_at, email_verified, token_version
       from users where email = $1`,
      [email]
    );

    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    if (user.email_verified) {
      res.json({
        success: true,
        message: "Email already verified",
      });
      return;
    }

    if (!user.email_otp || user.email_otp !== submitted) {
      res.status(400).json({ success: false, message: "Invalid verification code" });
      return;
    }

    if (expired(user.email_otp_expires_at)) {
      res.status(400).json({ success: false, message: "Verification code expired" });
      return;
    }

    const updated = await queryOne<PublicUser>(
      `update users
       set email_verified = true,
           account_status = 'active',
           email_otp = null,
           email_otp_expires_at = null,
           updated_at = now()
       where user_id = $1
       returning ${PUBLIC_USER_FIELDS}`,
      [user.user_id]
    );

    if (!updated) {
      res.status(500).json({ success: false, message: "Failed to verify email" });
      return;
    }

    const tokenVersion = user.token_version || 0;
    const tokens = await openSession({
      req,
      userId: user.user_id,
      email: user.email,
      tokenVersion,
    });

    res.json({
      success: true,
      message: "Email verified successfully",
      data: {
        user: updated,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      },
    });
  } catch (error) {
    console.error("Verify email error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// RESEND VERIFICATION
// ============================================================
router.post("/resend-verification", async (req: Request, res: Response) => {
  try {
    const email =
      typeof req.body.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";

    if (!email) {
      res.status(400).json({ success: false, message: "Email is required" });
      return;
    }

    const user = await queryOne<{
      user_id: string;
      email_verified: boolean;
    }>(
      "select user_id, email_verified from users where email = $1",
      [email]
    );

    if (!user) {
      res.json({
        success: true,
        message: "If an account exists, a code has been sent",
      });
      return;
    }

    if (user.email_verified) {
      res.json({ success: true, message: "Email already verified" });
      return;
    }

    const otp = generateSecureOTP();
    const otpExpiresAt = new Date(Date.now() + OTP_CONFIG.expiresIn * 1000);

    await query(
      `update users
       set email_otp = $1, email_otp_expires_at = $2, updated_at = now()
       where user_id = $3`,
      [otp, otpExpiresAt, user.user_id]
    );

    const mail = await sendCode(email, otp, "verify");

    res.json({
      success: true,
      message: mail.delivered
        ? "Verification code sent"
        : "Email delivery is offline. Use the on-screen code.",
      data: {
        emailDelivered: mail.delivered,
        ...(mail.devCode ? { devCode: mail.devCode } : {}),
      },
    });
  } catch (error) {
    console.error("Resend verification error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// FORGOT PASSWORD
// ============================================================
router.post("/forgot-password", async (req: Request, res: Response) => {
  try {
    const email =
      typeof req.body.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";

    if (!email) {
      res.status(400).json({ success: false, message: "Email is required" });
      return;
    }

    const user = await queryOne<{ user_id: string }>(
      "select user_id from users where email = $1",
      [email]
    );

    let mail: Awaited<ReturnType<typeof sendCode>> | null = null;

    if (user) {
      const otp = generateSecureOTP();
      const otpExpiresAt = new Date(Date.now() + OTP_CONFIG.expiresIn * 1000);

      await query(
        `update users
         set reset_otp = $1, reset_otp_expires_at = $2, reset_otp_attempts = 0, updated_at = now()
         where user_id = $3`,
        [otp, otpExpiresAt, user.user_id]
      );

      mail = await sendCode(email, otp, "reset");
    }

    res.json({
      success: true,
      message:
        mail && !mail.delivered
          ? "Email delivery is offline. Use the on-screen code to continue."
          : "If an account exists, a reset code has been sent",
      data: {
        email,
        emailDelivered: mail?.delivered ?? false,
        ...(mail?.devCode ? { devCode: mail.devCode } : {}),
      },
    });
  } catch (error) {
    console.error("Forgot password error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

router.post("/resend-reset-code", async (req: Request, res: Response) => {
  try {
    const email =
      typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";

    if (!email) {
      res.status(400).json({ success: false, message: "Email is required" });
      return;
    }

    const user = await queryOne<{ user_id: string }>(
      "select user_id from users where email = $1",
      [email]
    );

    let mail: Awaited<ReturnType<typeof sendCode>> | null = null;

    if (user) {
      const otp = generateSecureOTP();
      const otpExpiresAt = new Date(Date.now() + OTP_CONFIG.expiresIn * 1000);
      await query(
        `update users
         set reset_otp = $1, reset_otp_expires_at = $2, reset_otp_attempts = 0, updated_at = now()
         where user_id = $3`,
        [otp, otpExpiresAt, user.user_id]
      );
      mail = await sendCode(email, otp, "reset");
    }

    res.json({
      success: true,
      message:
        mail && !mail.delivered
          ? "Email delivery is offline. Use the on-screen code to continue."
          : "If an account exists, a reset code has been sent",
      data: {
        emailDelivered: mail?.delivered ?? false,
        ...(mail?.devCode ? { devCode: mail.devCode } : {}),
      },
    });
  } catch (error) {
    console.error("Resend reset code error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// VERIFY RESET CODE (checks the code before the new-password step)
// ============================================================
router.post("/verify-reset-code", async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, otp, code } = req.body;
    const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    const submitted = String(otp || code || "").trim();

    if (!email || !submitted) {
      res.status(400).json({ success: false, message: "Email and code are required" });
      return;
    }

    const check = await checkResetCode(email, submitted);
    if ("status" in check) {
      res.status(check.status).json({ success: false, message: check.message });
      return;
    }

    res.json({ success: true, message: "Code verified" });
  } catch (error) {
    console.error("Verify reset code error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// RESET PASSWORD
// ============================================================
router.post("/reset-password", async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, otp, code, password } = req.body;
    const email =
      typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    const submitted = String(otp || code || "").trim();

    if (!email || !submitted || !password) {
      res.status(400).json({
        success: false,
        message: "Email, code and new password are required",
      });
      return;
    }

    const passwordCheck = validatePassword(password);
    if (!passwordCheck.isValid) {
      res.status(400).json({ success: false, message: passwordCheck.message });
      return;
    }

    const check = await checkResetCode(email, submitted);
    if ("status" in check) {
      res.status(check.status).json({ success: false, message: check.message });
      return;
    }

    const hashedPassword = await hashPassword(password);

    // Bumping token_version signs out every existing session.
    await query(
      `update users
       set password = $1,
           reset_otp = null,
           reset_otp_expires_at = null,
           reset_otp_attempts = 0,
           token_version = $2,
           updated_at = now()
       where user_id = $3`,
      [hashedPassword, check.tokenVersion + 1, check.userId]
    );

    await revokeAllSessions(check.userId);

    emailService.sendPasswordChangedEmail(email).catch((error) => console.error("Password changed email failed:", error));
    safeNotify(
      notifyUser({
        userId: check.userId,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Password changed",
        body: "Your Glowbe Nexus password was reset. If this was not you, contact support.",
        href: "/settings",
        skipEmail: true,
      })
    );

    res.json({
      success: true,
      message: "Password updated successfully",
    });
  } catch (error) {
    console.error("Reset password error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// CHANGE PASSWORD (signed in)
// ============================================================
router.post("/change-password", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (typeof currentPassword !== "string" || typeof newPassword !== "string" || !currentPassword || !newPassword) {
      res.status(400).json({ success: false, message: "Current and new password are required" });
      return;
    }

    const user = await queryOne<{ user_id: string; email: string; password: string | null; token_version: number | null }>(
      "select user_id, email, password, token_version from users where user_id = $1",
      [req.user!.id]
    );

    if (!user || !hasLocalPassword(user) || !user.password) {
      res.status(400).json({ success: false, message: "This account doesn't have a password yet" });
      return;
    }

    if (!(await comparePassword(currentPassword, user.password))) {
      res.status(400).json({ success: false, field: "currentPassword", message: "That password is incorrect" });
      return;
    }

    const passwordCheck = validatePassword(newPassword);
    if (!passwordCheck.isValid) {
      res.status(400).json({ success: false, field: "newPassword", message: passwordCheck.message });
      return;
    }

    if (await comparePassword(newPassword, user.password)) {
      res.status(400).json({ success: false, field: "newPassword", message: "Choose a password you haven't used here before" });
      return;
    }

    const nextVersion = (user.token_version || 0) + 1;
    await query(
      `update users set password = $1, token_version = $2, password_changed_at = now(), updated_at = now() where user_id = $3`,
      [await hashPassword(newPassword), nextVersion, user.user_id]
    );
    await revokeAllSessions(user.user_id);

    emailService.sendPasswordChangedEmail(user.email).catch((error) => console.error("Password changed email failed:", error));
    safeNotify(
      notifyUser({
        userId: user.user_id,
        kind: "sensitive",
        category: "Security",
        icon: "monitor",
        title: "Password changed",
        body: "Your Glowbe Nexus password was updated.",
        href: "/settings",
        skipEmail: true,
      })
    );

    const tokens = await openSession({
      req,
      userId: user.user_id,
      email: user.email,
      tokenVersion: nextVersion,
    });
    res.json({
      success: true,
      message: "Password updated",
      data: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      },
    });
  } catch (error) {
    console.error("Change password error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

// ============================================================
// REFRESH
// ============================================================
router.post("/refresh", async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      res.status(400).json({ success: false, message: "Refresh token required" });
      return;
    }

    const decoded = verifyToken(refreshToken) as {
      userId: string;
      type?: string;
      tv?: number;
      sid?: string;
    };

    if (decoded.type !== "refresh") {
      res.status(401).json({ success: false, message: "Invalid refresh token" });
      return;
    }

    const user = await queryOne<{
      user_id: string;
      email: string;
      token_version: number | null;
    }>(
      "select user_id, email, token_version from users where user_id = $1",
      [decoded.userId]
    );

    if (!user) {
      res.status(401).json({ success: false, message: "User not found" });
      return;
    }

    if ((decoded.tv || 0) !== (user.token_version || 0)) {
      res.status(401).json({ success: false, message: "Session expired" });
      return;
    }

    if (decoded.sid) {
      const active = await assertSessionActive(decoded.sid, user.user_id);
      if (!active) {
        res.status(401).json({ success: false, message: "This session was signed out" });
        return;
      }
      await touchSession(decoded.sid);
    }

    const accessToken = generateAccessToken(
      user.user_id,
      user.email,
      user.token_version || 0,
      decoded.sid
    );

    res.json({
      success: true,
      data: { accessToken },
    });
  } catch {
    res.status(401).json({ success: false, message: "Invalid refresh token" });
  }
});

// ============================================================
// GOOGLE OAUTH
// ============================================================
function frontendBaseUrl() {
  return (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
}

function adminFrontendBaseUrl() {
  return (
    process.env.ADMIN_FRONTEND_URL ||
    process.env.FRONTEND_ADMIN_URL ||
    "http://localhost:3001"
  ).replace(/\/+$/, "");
}

function destinationAfterGoogle(
  user: AuthUser,
  requested: string,
  audience: "user" | "admin"
) {
  const safe =
    requested.startsWith("/") && !requested.startsWith("//") ? requested : "/dashboard";
  if (audience === "admin") return safe;
  const identityDone = Boolean(user.identity_submitted_at);
  const onboarding =
    safe === "/verify-identity" ||
    safe.startsWith("/verify-identity/") ||
    safe.startsWith("/verify-identity?");
  if (identityDone) return onboarding ? "/dashboard" : safe;
  return "/verify-identity";
}

function oauthFrontBase(audience: "user" | "admin") {
  return audience === "admin" ? adminFrontendBaseUrl() : frontendBaseUrl();
}

router.get("/google", authLimiter, (req: Request, res: Response) => {
  const audience = req.query.audience === "admin" ? "admin" : "user";
  const front = oauthFrontBase(audience);
  try {
    if (!isGoogleAuthConfigured()) {
      res.status(503).json({
        success: false,
        message: "Google sign-in is not configured yet",
      });
      return;
    }
    const next =
      typeof req.query.next === "string" && req.query.next.startsWith("/")
        ? req.query.next
        : "/dashboard";
    const state = createGoogleOAuthState(next, audience);
    res.redirect(googleAuthorizeUrl(state));
  } catch (error) {
    console.error("Google OAuth start error:", error);
    res.redirect(`${front}/login?error=${encodeURIComponent("Could not start Google sign-in")}`);
  }
});

router.get("/google/callback", authLimiter, async (req: Request, res: Response) => {
  const stateRawEarly = typeof req.query.state === "string" ? req.query.state : "";
  const stateEarly = parseGoogleOAuthState(stateRawEarly);
  const audience = stateEarly?.aud === "admin" ? "admin" : "user";
  const front = oauthFrontBase(audience);
  try {
    const errorParam = typeof req.query.error === "string" ? req.query.error : "";
    if (errorParam) {
      res.redirect(`${front}/login?error=${encodeURIComponent("Google sign-in was cancelled")}`);
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = stateEarly;
    if (!code || !state) {
      res.redirect(`${front}/login?error=${encodeURIComponent("Invalid Google sign-in response")}`);
      return;
    }

    const profile = await exchangeGoogleCode(code);
    if (!profile.email_verified) {
      res.redirect(`${front}/login?error=${encodeURIComponent("Verify your Google email, then try again")}`);
      return;
    }

    let user = await queryOne<AuthUser>(
      `select ${PUBLIC_USER_FIELDS}, password, token_version
       from users where google_id = $1 or email = $2
       order by case when google_id = $1 then 0 else 1 end
       limit 1`,
      [profile.sub, profile.email]
    );

    if (!user) {
      if (audience === "admin") {
        res.redirect(
          `${front}/login?error=${encodeURIComponent("Staff access only. Ask a Super Admin to invite you.")}`
        );
        return;
      }
      user = await queryOne<AuthUser>(
        `insert into users (
           name, email, password, role, email_verified, account_status, google_id, profile_picture
         ) values ($1, $2, null, 'user', true, 'active', $3, $4)
         returning ${PUBLIC_USER_FIELDS}, password, token_version`,
        [profile.name, profile.email, profile.sub, profile.picture]
      );
    } else {
      if (user.account_status === "suspended" || user.account_status === "banned") {
        res.redirect(`${front}/login?error=${encodeURIComponent("Account is not allowed to sign in")}`);
        return;
      }

      user = await queryOne<AuthUser>(
        `update users set
           google_id = coalesce(google_id, $1),
           email_verified = true,
           account_status = case when account_status = 'pending' then 'active' else account_status end,
           profile_picture = coalesce(profile_picture, $2),
           name = case when name is null or name = '' then $3 else name end,
           updated_at = now()
         where user_id = $4
         returning ${PUBLIC_USER_FIELDS}, password, token_version`,
        [profile.sub, profile.picture, profile.name, user.user_id]
      );
    }

    if (!user) {
      res.redirect(`${front}/login?error=${encodeURIComponent("Could not create your account")}`);
      return;
    }

    if (audience === "admin" && user.role !== "admin") {
      res.redirect(
        `${front}/login?error=${encodeURIComponent("Staff access only. This Google account is not an admin.")}`
      );
      return;
    }

    await ensureUserWallets(user.user_id);

    const tokenVersion = user.token_version || 0;
    if (user.totp_enabled) {
      const pre2faToken = generatePre2faToken(user.user_id, user.email, tokenVersion);
      const params = new URLSearchParams({
        google2fa: "1",
        pre2faToken,
        email: user.email,
      });
      res.redirect(`${front}/login?${params.toString()}`);
      return;
    }

    const tokens = await openSession({
      req,
      userId: user.user_id,
      email: user.email,
      tokenVersion,
    });
    const params = new URLSearchParams({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      next: destinationAfterGoogle(user, state.next || "/dashboard", audience),
    });
    res.redirect(`${front}/auth/google/callback?${params.toString()}`);
  } catch (error) {
    console.error("Google OAuth callback error:", error);
    const message = error instanceof Error ? error.message : "Google sign-in failed";
    res.redirect(`${front}/login?error=${encodeURIComponent(message)}`);
  }
});

router.get("/google/status", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      configured: isGoogleAuthConfigured(),
      clientId: googleAuth.clientId || null,
      redirectUri: googleAuth.redirectUri,
    },
  });
});

function seenLabel(value: string | Date) {
  const then = new Date(value).getTime();
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 2) return "Active now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

router.get("/sessions", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await listActiveSessions(req.user!.id);
    res.json({
      success: true,
      data: {
        sessions: rows.map((row) => ({
          id: row.session_id,
          device: row.device_label,
          ip: row.ip || "Unknown IP",
          seen: seenLabel(row.last_seen_at),
          current: Boolean(req.sessionId && row.session_id === req.sessionId),
          phone: isPhone(row.user_agent),
          createdAt: row.created_at,
        })),
      },
    });
  } catch (error) {
    console.error("List sessions error:", error);
    res.status(500).json({ success: false, message: "Could not load sessions" });
  }
});

router.post("/sessions/revoke-others", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    await revokeOtherSessions(req.user!.id, req.sessionId);
    res.json({ success: true, message: "Signed out of other sessions" });
  } catch (error) {
    console.error("Revoke other sessions error:", error);
    res.status(500).json({ success: false, message: "Could not sign out other sessions" });
  }
});

router.delete("/sessions/:sessionId", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const sessionId = String(req.params.sessionId || "");
    if (req.sessionId && sessionId === req.sessionId) {
      res.status(400).json({ success: false, message: "Use sign out to end this device." });
      return;
    }
    const ok = await revokeSession(req.user!.id, sessionId);
    if (!ok) {
      res.status(404).json({ success: false, message: "Session not found" });
      return;
    }
    res.json({ success: true, message: "Session signed out" });
  } catch (error) {
    console.error("Revoke session error:", error);
    res.status(500).json({ success: false, message: "Could not sign out that session" });
  }
});

// ============================================================
// ME
// ============================================================
router.get("/me", authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const user = await queryOne<PublicUser>(
      `select ${PUBLIC_USER_FIELDS} from users where user_id = $1`,
      [req.user!.id]
    );

    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    res.json({
      success: true,
      data: { user },
    });
  } catch (error) {
    console.error("Me error:", error);
    res.status(500).json({ success: false, message: "Something went wrong!" });
  }
});

export default router;
