import { query, queryOne } from "../config/database";

export type AccessStatus = "pending" | "granted" | "expired" | "removed";

export type AcademyCourseRow = {
  course_id: string;
  title: string;
  level: string;
  level_rank: number | null;
  description: string;
  badge: string;
  image_url: string | null;
  price: string;
  renewal_price: string | null;
  currency: "NGN" | "USD";
  access_type: "lifetime" | "days";
  access_days: number | null;
  access_url: string;
  youtube_playlist_url: string;
  video_ids: unknown;
  features: unknown;
  link_label: string;
  link_host: string;
  active: boolean;
  sort_order: number;
};

export type CoursePurchaseRow = {
  purchase_id: string;
  user_id: string;
  category: string;
  product_id: string;
  title: string;
  badge: string | null;
  currency: "NGN" | "USD";
  amount: string;
  status: string;
  reference: string;
  access_url: string;
  link_label: string;
  link_host: string;
  plan: string | null;
  paid_with: string | null;
  access_starts_at: string;
  access_ends_at: string | null;
  google_email: string | null;
  access_status: AccessStatus | null;
  granted_at: string | null;
  removed_at: string | null;
  is_renewal: boolean;
  renewal_offer_sent_at: string | null;
  metadata: unknown;
  created_at: string;
  updated_at: string;
  buyer_name?: string;
  buyer_email?: string;
};

const LEVEL_RANK: Record<string, number> = {
  foundation: 1,
  "market-mastery": 2,
  "advanced-strategy": 3,
};

export function courseLevelRank(course: Pick<AcademyCourseRow, "course_id" | "level_rank">) {
  if (course.level_rank != null) return Number(course.level_rank);
  return LEVEL_RANK[course.course_id] || 1;
}

export function parseFeatures(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).map((item) => item.trim()).filter(Boolean);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map(String).map((item) => item.trim()).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

export function parseVideoIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch {
      return raw
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

export async function listActiveCourses() {
  return query<AcademyCourseRow>(
    `select * from academy_courses where active = true order by coalesce(level_rank, sort_order) asc, title asc`
  );
}

export async function getCourse(courseId: string) {
  return queryOne<AcademyCourseRow>(
    `select * from academy_courses where course_id = $1 and active = true`,
    [courseId]
  );
}

/** Higher purchase unlocks every course at or below its level. */
export async function unlockedCoursesFor(bought: AcademyCourseRow) {
  const rank = courseLevelRank(bought);
  const all = await listActiveCourses();
  return all.filter((c) => courseLevelRank(c) <= rank);
}

export function playlistFor(course: AcademyCourseRow) {
  return (course.youtube_playlist_url || course.access_url || "").trim();
}

export function accessStatusToPurchaseStatus(access: AccessStatus) {
  switch (access) {
    case "pending":
      return "Delivering link";
    case "granted":
      return "Active";
    case "expired":
      return "Expired";
    case "removed":
      return "Cancelled";
    default:
      return "Delivering link";
  }
}

export function usdNgnRate() {
  const n = Number(process.env.USD_NGN_RATE || 1452.3);
  return Number.isFinite(n) && n > 0 ? n : 1452.3;
}

export function ngnFromUsd(usd: number) {
  return Math.round(usd * usdNgnRate() * 100) / 100;
}

export async function activeViewerCountForCourse(courseId: string) {
  const course = await queryOne<AcademyCourseRow>(
    `select * from academy_courses where course_id = $1`,
    [courseId]
  );
  if (!course) return 0;

  const rank = courseLevelRank(course);
  const row = await queryOne<{ count: string }>(
    `select count(distinct lower(p.google_email))::text as count
     from purchases p
     join academy_courses c on c.course_id = p.product_id
     where p.category = 'Courses'
       and p.access_status = 'granted'
       and p.google_email is not null
       and (p.access_ends_at is null or p.access_ends_at > now())
       and coalesce(c.level_rank, 0) >= $1`,
    [rank]
  );
  return Number(row?.count || 0);
}

export async function expireDuePurchases() {
  const rows = await query<CoursePurchaseRow>(
    `update purchases
     set access_status = 'expired',
         status = 'Expired',
         updated_at = now()
     where category = 'Courses'
       and access_status = 'granted'
       and access_ends_at is not null
       and access_ends_at <= now()
     returning *`
  );
  return rows;
}

export async function listPendingAccess() {
  return query<CoursePurchaseRow>(
    `select p.*, u.name as buyer_name, u.email as buyer_email
     from purchases p
     join users u on u.user_id = p.user_id
     where p.category = 'Courses' and p.access_status = 'pending'
     order by p.created_at asc`
  );
}

export async function listExpiredPendingRemoval() {
  return query<CoursePurchaseRow>(
    `select p.*, u.name as buyer_name, u.email as buyer_email
     from purchases p
     join users u on u.user_id = p.user_id
     where p.category = 'Courses'
       and p.access_status = 'expired'
       and p.removed_at is null
     order by p.access_ends_at asc nulls last`
  );
}
