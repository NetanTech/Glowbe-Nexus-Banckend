import { query, queryOne } from "../config/database";
import { emailService } from "./emailService";

export type UserNotifKind =
  | "signin"
  | "sensitive"
  | "kyc"
  | "money"
  | "investment"
  | "maturity"
  | "growth"
  | "courses"
  | "support"
  | "news";

export type UserChannel = "inApp" | "email" | "sms" | "push";
export type UserPrefs = Record<UserNotifKind, Record<UserChannel, boolean>>;
export type AdminPrefId = "n1" | "n2" | "n3" | "n4" | "n5";
export type AdminPrefs = Record<AdminPrefId, boolean>;

type Audience = "user" | "admin";

type NotificationRow = {
  notification_id: string;
  kind: string;
  category: string;
  icon: string;
  title: string;
  body: string;
  href: string | null;
  read_at: string | null;
  created_at: string;
};

const USER_KINDS: UserNotifKind[] = [
  "signin",
  "sensitive",
  "kyc",
  "money",
  "investment",
  "maturity",
  "growth",
  "courses",
  "support",
  "news",
];

const LOCKED = new Set<UserNotifKind>(["signin", "sensitive", "kyc", "money", "investment", "maturity"]);
const CHANNELS: UserChannel[] = ["inApp", "email", "sms", "push"];
const ADMIN_IDS: AdminPrefId[] = ["n1", "n2", "n3", "n4", "n5"];

const channel = (inApp: boolean, email: boolean, sms: boolean, push: boolean) => ({
  inApp,
  email,
  sms,
  push,
});

export const DEFAULT_USER_PREFS: UserPrefs = {
  signin: channel(true, true, true, true),
  sensitive: channel(true, true, true, false),
  kyc: channel(true, true, false, true),
  money: channel(true, true, true, true),
  investment: channel(true, true, false, true),
  maturity: channel(true, true, true, true),
  growth: channel(true, false, false, true),
  courses: channel(true, true, false, false),
  support: channel(true, true, false, true),
  news: channel(true, false, false, false),
};

export const DEFAULT_ADMIN_PREFS: AdminPrefs = {
  n1: true,
  n2: true,
  n3: true,
  n4: true,
  n5: false,
};

let tablesReady: Promise<void> | null = null;

export function ensureNotificationTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
      await query(`
        create table if not exists public.notifications (
          notification_id uuid primary key default gen_random_uuid(),
          recipient_id uuid not null references public.users (user_id) on delete cascade,
          audience text not null,
          kind text not null,
          category text not null,
          icon text not null,
          title text not null,
          body text not null,
          href text,
          read_at timestamptz,
          created_at timestamptz not null default now()
        )`);
      await query(`
        create index if not exists notifications_recipient_idx
          on public.notifications (recipient_id, audience, created_at desc)`);
      await query(`
        create table if not exists public.notification_preferences (
          user_id uuid primary key references public.users (user_id) on delete cascade,
          prefs jsonb not null,
          updated_at timestamptz not null default now()
        )`);
    })();
  }
  return tablesReady;
}

function clip(value: string, max: number) {
  return value.trim().slice(0, max);
}

export function safeNotify(work: Promise<unknown>) {
  void work.catch((error) => console.error("Notification failed:", error));
}

function serialize(row: NotificationRow) {
  return {
    id: row.notification_id,
    title: row.title,
    body: row.body,
    createdAt: row.created_at,
    category: row.category,
    icon: row.icon,
    href: row.href,
    unread: !row.read_at,
  };
}

async function storedPrefs(userId: string) {
  await ensureNotificationTables();
  return queryOne<{ prefs: unknown }>(
    `select prefs from notification_preferences where user_id = $1`,
    [userId]
  );
}

export async function getUserPrefs(userId: string): Promise<UserPrefs> {
  const row = await storedPrefs(userId);
  return normalizeUserPrefs(row?.prefs);
}

export async function saveUserPrefs(userId: string, input: unknown): Promise<UserPrefs> {
  const prefs = normalizeUserPrefs(input);
  await ensureNotificationTables();
  await query(
    `insert into notification_preferences (user_id, prefs)
     values ($1, $2::jsonb)
     on conflict (user_id) do update set prefs = $2::jsonb, updated_at = now()`,
    [userId, JSON.stringify(prefs)]
  );
  return prefs;
}

export async function getAdminPrefs(userId: string): Promise<AdminPrefs> {
  const row = await storedPrefs(userId);
  return normalizeAdminPrefs(row?.prefs);
}

export async function saveAdminPrefs(userId: string, input: unknown): Promise<AdminPrefs> {
  const prefs = normalizeAdminPrefs(input);
  await ensureNotificationTables();
  await query(
    `insert into notification_preferences (user_id, prefs)
     values ($1, $2::jsonb)
     on conflict (user_id) do update set prefs = $2::jsonb, updated_at = now()`,
    [userId, JSON.stringify(prefs)]
  );
  return prefs;
}

function normalizeUserPrefs(input: unknown): UserPrefs {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const next = { ...DEFAULT_USER_PREFS };
  for (const kind of USER_KINDS) {
    const raw = source[kind];
    const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const channels = { ...DEFAULT_USER_PREFS[kind] };
    for (const name of CHANNELS) {
      if (typeof row[name] === "boolean") channels[name] = row[name];
    }
    if (LOCKED.has(kind)) {
      channels.inApp = true;
      channels.email = true;
    }
    next[kind] = channels;
  }
  return next;
}

function normalizeAdminPrefs(input: unknown): AdminPrefs {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const next = { ...DEFAULT_ADMIN_PREFS };
  for (const id of ADMIN_IDS) {
    if (typeof source[id] === "boolean") next[id] = source[id];
  }
  return next;
}

export async function listNotifications(userId: string, audience: Audience) {
  await ensureNotificationTables();
  const rows = await query<NotificationRow>(
    `select notification_id, kind, category, icon, title, body, href, read_at, created_at
     from notifications
     where recipient_id = $1 and audience = $2
     order by created_at desc
     limit 80`,
    [userId, audience]
  );
  return rows.map(serialize);
}

export async function markNotificationRead(userId: string, audience: Audience, id: string) {
  await ensureNotificationTables();
  const row = await queryOne<NotificationRow>(
    `update notifications
     set read_at = coalesce(read_at, now())
     where notification_id = $1 and recipient_id = $2 and audience = $3
     returning notification_id, kind, category, icon, title, body, href, read_at, created_at`,
    [id, userId, audience]
  );
  return row ? serialize(row) : null;
}

export async function markAllNotificationsRead(userId: string, audience: Audience) {
  await ensureNotificationTables();
  await query(
    `update notifications
     set read_at = now()
     where recipient_id = $1 and audience = $2 and read_at is null`,
    [userId, audience]
  );
}

export async function notifyUser(input: {
  userId: string;
  kind: UserNotifKind;
  category: string;
  icon: string;
  title: string;
  body: string;
  href?: string;
  skipEmail?: boolean;
}) {
  await ensureNotificationTables();
  const prefs = await getUserPrefs(input.userId);
  const locked = LOCKED.has(input.kind);
  const channels = prefs[input.kind];
  const inApp = locked || channels.inApp;
  const emailOn = (locked || channels.email) && !input.skipEmail;
  if (!inApp && !emailOn) return;

  if (inApp) {
    await query(
      `insert into notifications (recipient_id, audience, kind, category, icon, title, body, href)
       values ($1, 'user', $2, $3, $4, $5, $6, $7)`,
      [
        input.userId,
        input.kind,
        input.category,
        input.icon,
        clip(input.title, 160),
        clip(input.body, 500),
        input.href || null,
      ]
    );
  }

  if (emailOn) {
    const user = await queryOne<{ email: string }>(`select email from users where user_id = $1`, [input.userId]);
    if (user?.email) {
      await emailService.sendMail(
        user.email,
        clip(input.title, 160),
        `<p>${escapeHtml(input.body)}</p>`,
        input.body,
        `notification-${input.kind}`
      );
    }
  }
}

export async function notifyAdmins(input: {
  title: string;
  body: string;
  href?: string;
  icon: string;
  category?: string;
  prefId?: AdminPrefId;
  onlyUserId?: string;
}) {
  await ensureNotificationTables();
  const admins = await query<{ user_id: string }>(
    `select user_id from users where role = 'admin' and coalesce(account_status, 'active') <> 'suspended'`
  );
  for (const admin of admins) {
    if (input.onlyUserId && admin.user_id !== input.onlyUserId) continue;
    if (input.prefId) {
      const prefs = await getAdminPrefs(admin.user_id);
      if (!prefs[input.prefId]) continue;
    }
    await query(
      `insert into notifications (recipient_id, audience, kind, category, icon, title, body, href)
       values ($1, 'admin', $2, $3, $4, $5, $6, $7)`,
      [
        admin.user_id,
        input.prefId || "ops",
        input.category || "Ops",
        input.icon,
        clip(input.title, 160),
        clip(input.body, 500),
        input.href || null,
      ]
    );
  }
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
