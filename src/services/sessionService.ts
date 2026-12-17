import crypto from "crypto";
import type { Request } from "express";
import { query, queryOne } from "../config/database";
import { notifyUser, safeNotify } from "./notificationService";
import { generateAccessToken, generateRefreshToken } from "../utils/auth";

export type SessionRow = {
  session_id: string;
  user_id: string;
  user_agent: string | null;
  ip: string | null;
  device_label: string;
  created_at: string | Date;
  last_seen_at: string | Date;
  revoked_at: string | Date | null;
};

export function clientIp(req: Request) {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(",")[0]?.trim();
  return first || req.ip || null;
}

export function deviceLabel(userAgent: string | undefined) {
  const ua = userAgent || "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : "device";
  return `${browser} on ${os}`;
}

export function isPhone(userAgent: string | null | undefined) {
  return /iPhone|iPad|Android|Mobile/i.test(userAgent || "");
}

export async function openSession(input: {
  req: Request;
  userId: string;
  email: string;
  tokenVersion: number;
}) {
  const sessionId = crypto.randomUUID();
  const ua = input.req.get("user-agent") || null;
  const label = deviceLabel(ua || undefined);
  const prior = await queryOne(
    `select session_id from user_sessions where user_id = $1 limit 1`,
    [input.userId]
  );
  const sameDevice = await queryOne(
    `select session_id from user_sessions where user_id = $1 and device_label = $2 limit 1`,
    [input.userId, label]
  );
  await query(
    `insert into user_sessions (session_id, user_id, user_agent, ip, device_label)
     values ($1, $2, $3, $4, $5)`,
    [sessionId, input.userId, ua, clientIp(input.req), label]
  );
  if (prior && !sameDevice) {
    safeNotify(
      notifyUser({
        userId: input.userId,
        kind: "signin",
        category: "Security",
        icon: "monitor",
        title: "New sign-in to your account",
        body: `${label}. If this was not you, secure your account.`,
        href: "/settings",
      })
    );
  }
  return {
    sessionId,
    accessToken: generateAccessToken(input.userId, input.email, input.tokenVersion, sessionId),
    refreshToken: generateRefreshToken(input.userId, input.tokenVersion, sessionId),
  };
}

export async function touchSession(sessionId: string) {
  await query(
    `update user_sessions
     set last_seen_at = now()
     where session_id = $1
       and revoked_at is null
       and last_seen_at < now() - interval '45 seconds'`,
    [sessionId]
  );
}

export async function assertSessionActive(sessionId: string, userId: string) {
  const row = await queryOne<{ revoked_at: string | null }>(
    `select revoked_at from user_sessions where session_id = $1 and user_id = $2`,
    [sessionId, userId]
  );
  return Boolean(row && !row.revoked_at);
}

export async function listActiveSessions(userId: string) {
  return query<SessionRow>(
    `select session_id, user_id, user_agent, ip, device_label, created_at, last_seen_at, revoked_at
     from user_sessions
     where user_id = $1 and revoked_at is null
     order by last_seen_at desc`,
    [userId]
  );
}

export async function revokeSession(userId: string, sessionId: string) {
  const rows = await query<{ session_id: string }>(
    `update user_sessions
     set revoked_at = now()
     where user_id = $1 and session_id = $2 and revoked_at is null
     returning session_id`,
    [userId, sessionId]
  );
  return rows.length > 0;
}

export async function revokeOtherSessions(userId: string, keepSessionId?: string | null) {
  if (keepSessionId) {
    await query(
      `update user_sessions
       set revoked_at = now()
       where user_id = $1 and session_id <> $2 and revoked_at is null`,
      [userId, keepSessionId]
    );
    return;
  }
  await query(
    `update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null`,
    [userId]
  );
}

export async function revokeAllSessions(userId: string) {
  await query(
    `update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null`,
    [userId]
  );
}
