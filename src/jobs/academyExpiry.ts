/**
 * Daily Academy job: expire due access, send renewal offers, SMM remove digest.
 * Run via: npx ts-node-dev --transpile-only src/jobs/academyExpiry.ts
 * Or: npm run job:academy-expiry
 */
import "dotenv/config";
import { query } from "../config/database";
import {
  expireDuePurchases,
  getCourse,
  listExpiredPendingRemoval,
  unlockedCoursesFor,
  type CoursePurchaseRow,
} from "../services/academyAccessService";
import {
  sendAcademyAccessEndedEmail,
  sendAcademyRemoveAccessDigestEmail,
  sendAcademyRenewalOfferEmail,
} from "../services/emailService";

function frontendBase() {
  return (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
}

function adminBase() {
  return (
    process.env.ADMIN_FRONTEND_URL ||
    process.env.FRONTEND_ADMIN_URL ||
    "http://localhost:3001"
  ).replace(/\/+$/, "");
}

const RENEWAL_LEAD_DAYS = Number(process.env.ACADEMY_RENEWAL_LEAD_DAYS || 7);

async function sendRenewalOffers() {
  const rows = await query<CoursePurchaseRow & { buyer_name: string; buyer_email: string }>(
    `select p.*, u.name as buyer_name, u.email as buyer_email
     from purchases p
     join users u on u.user_id = p.user_id
     join academy_courses c on c.course_id = p.product_id
     where p.category = 'Courses'
       and p.access_status = 'granted'
       and p.access_ends_at is not null
       and p.renewal_offer_sent_at is null
       and c.renewal_price is not null
       and p.access_ends_at > now()
       and p.access_ends_at <= now() + ($1 || ' days')::interval`,
    [RENEWAL_LEAD_DAYS]
  );

  for (const row of rows) {
    const course = await getCourse(row.product_id);
    if (!course || course.renewal_price == null || !row.buyer_email) continue;
    await sendAcademyRenewalOfferEmail({
      to: row.buyer_email,
      buyerName: row.buyer_name || "there",
      courseTitle: row.title,
      renewalPriceUsd: Number(course.renewal_price),
      expiresAt: new Date(row.access_ends_at!).toISOString().slice(0, 10),
      renewUrl: `${frontendBase()}/academy?renew=${encodeURIComponent(row.product_id)}`,
    });
    await query(
      `update purchases set renewal_offer_sent_at = now(), updated_at = now() where purchase_id = $1`,
      [row.purchase_id]
    );
  }
  return rows.length;
}

async function notifyExpired(rows: CoursePurchaseRow[]) {
  for (const row of rows) {
    const buyer = await query<{ email: string; name: string }>(
      `select email, name from users where user_id = $1`,
      [row.user_id]
    );
    const u = buyer[0];
    if (!u?.email) continue;
    await sendAcademyAccessEndedEmail({
      to: u.email,
      buyerName: u.name || "there",
      courseTitle: row.title,
      renewUrl: `${frontendBase()}/academy?renew=${encodeURIComponent(row.product_id)}`,
    });
  }
}

async function main() {
  console.log("[academy-expiry] starting");
  const expired = await expireDuePurchases();
  console.log(`[academy-expiry] marked expired=${expired.length}`);
  await notifyExpired(expired);

  const renewalCount = await sendRenewalOffers();
  console.log(`[academy-expiry] renewal offers sent=${renewalCount}`);

  const pendingRemoval = await listExpiredPendingRemoval();
  const digestItems = [];
  for (const row of pendingRemoval) {
    const bought = await getCourse(row.product_id);
    const unlocked = bought ? await unlockedCoursesFor(bought) : [];
    digestItems.push({
      buyerName: row.buyer_name || "",
      googleEmail: row.google_email || "",
      courseTitle: row.title,
      unlockedTitles: unlocked.map((c) => c.title),
      expiresAt: row.access_ends_at,
    });
  }
  await sendAcademyRemoveAccessDigestEmail({
    items: digestItems,
    adminUrl: `${adminBase()}/academy?tab=access`,
  });
  console.log(`[academy-expiry] remove digest items=${digestItems.length}`);
  console.log("[academy-expiry] done");
  process.exit(0);
}

main().catch((err) => {
  console.error("[academy-expiry] failed", err);
  process.exit(1);
});
