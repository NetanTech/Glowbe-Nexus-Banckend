/**
 * Daily Academy job: expire due access, send renewal offers, SMM remove digest.
 * The API starts this once a day. You can also run: npm run job:academy-expiry
 */
import "dotenv/config";
import { pool, query } from "../config/database";
import {
  expireDuePurchases,
  getCourse,
  listExpiredPendingRemoval,
  parseVideoIds,
  playlistFor,
  unlockedCoursesFor,
  type CoursePurchaseRow,
} from "../services/academyAccessService";
import {
  sendAcademyAccessEndedEmail,
  sendAcademyRemoveAccessDigestEmail,
  sendAcademyRenewalOfferEmail,
} from "../services/emailService";
import { emailAllowed, notifyUser } from "../services/notificationService";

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
       and c.renewal_price > 0
       and p.access_ends_at > now()
       and p.access_ends_at <= now() + ($1 || ' days')::interval`,
    [RENEWAL_LEAD_DAYS]
  );

  let sent = 0;
  for (const row of rows) {
    const course = await getCourse(row.product_id);
    if (!course || course.renewal_price == null || Number(course.renewal_price) <= 0) {
      continue;
    }
    const expiresAt = new Date(row.access_ends_at!).toISOString().slice(0, 10);
    if (row.buyer_email && (await emailAllowed(row.user_id, "courses"))) {
      await sendAcademyRenewalOfferEmail({
        to: row.buyer_email,
        buyerName: row.buyer_name || "there",
        courseTitle: row.title,
        renewalPriceUsd: Number(course.renewal_price),
        expiresAt,
        renewUrl: `${frontendBase()}/academy?renew=${encodeURIComponent(row.product_id)}`,
      });
    }
    await notifyUser({
      userId: row.user_id,
      kind: "courses",
      category: "Purchases",
      icon: "link",
      title: `Renew ${row.title}`,
      body: `Your access ends on ${expiresAt}. Renew to keep the course.`,
      href: `/academy?renew=${encodeURIComponent(row.product_id)}`,
      skipEmail: true,
    });
    await query(
      `update purchases set renewal_offer_sent_at = now(), updated_at = now() where purchase_id = $1`,
      [row.purchase_id]
    );
    sent += 1;
  }
  return sent;
}

async function notifyExpired(rows: CoursePurchaseRow[]) {
  let sent = 0;
  for (const row of rows) {
    const buyer = await query<{ email: string; name: string }>(
      `select email, name from users where user_id = $1`,
      [row.user_id]
    );
    const u = buyer[0];
    if (u?.email && (await emailAllowed(row.user_id, "courses"))) {
      await sendAcademyAccessEndedEmail({
        to: u.email,
        buyerName: u.name || "there",
        courseTitle: row.title,
        renewUrl: `${frontendBase()}/academy?renew=${encodeURIComponent(row.product_id)}`,
      });
    }
    await notifyUser({
      userId: row.user_id,
      kind: "courses",
      category: "Purchases",
      icon: "link",
      title: `${row.title} access has ended`,
      body: "Renew the course if you want to keep watching.",
      href: `/academy?renew=${encodeURIComponent(row.product_id)}`,
      skipEmail: true,
    });
    sent += 1;
  }
  return sent;
}

export async function runAcademyExpiryJob() {
  const client = await pool.connect();
  try {
    await client.query(
      `create table if not exists public.app_job_runs (
         job_name text primary key,
         last_run_on date not null,
         last_run_at timestamptz not null default now()
       )`
    );

    const lock = await client.query<{ locked: boolean }>(
      `select pg_try_advisory_lock(hashtext('glowbe-academy-expiry')) as locked`
    );
    if (!lock.rows[0]?.locked) {
      console.log("[academy-expiry] skipped, another runner holds the lock");
      return { skipped: true as const };
    }

    try {
      const today = await client.query<{ ran: boolean }>(
        `select exists(
           select 1 from public.app_job_runs
           where job_name = 'academy-expiry'
             and last_run_on = (now() at time zone 'UTC')::date
         ) as ran`
      );
      if (today.rows[0]?.ran) {
        console.log("[academy-expiry] already ran today");
        return { skipped: true as const };
      }

      console.log("[academy-expiry] starting");
      const expired = await expireDuePurchases();
      const endedEmails = await notifyExpired(expired);
      const renewalCount = await sendRenewalOffers();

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
          videoIds: unlocked.flatMap((c) => parseVideoIds(c.video_ids)),
          playlists: unlocked.map((c) => playlistFor(c)).filter(Boolean),
          expiresAt: row.access_ends_at,
        });
      }
      await sendAcademyRemoveAccessDigestEmail({
        items: digestItems,
        adminUrl: `${adminBase()}/academy?tab=access`,
      });

      await client.query(
        `insert into public.app_job_runs (job_name, last_run_on, last_run_at)
         values ('academy-expiry', (now() at time zone 'UTC')::date, now())
         on conflict (job_name) do update
           set last_run_on = excluded.last_run_on,
               last_run_at = excluded.last_run_at`
      );

      console.log(
        `[academy-expiry] expired=${expired.length} endedEmails=${endedEmails} renewals=${renewalCount} digest=${digestItems.length}`
      );
      return {
        skipped: false as const,
        expired: expired.length,
        endedEmails,
        renewals: renewalCount,
        digest: digestItems.length,
      };
    } finally {
      await client.query(`select pg_advisory_unlock(hashtext('glowbe-academy-expiry'))`);
    }
  } finally {
    client.release();
  }
}

function isDirectRun() {
  const entry = (process.argv[1] || "").replace(/\\/g, "/");
  return entry.endsWith("/academyExpiry.ts") || entry.endsWith("/academyExpiry.js");
}

if (isDirectRun()) {
  runAcademyExpiryJob()
    .then((result) => {
      console.log("[academy-expiry] done", result);
      process.exit(0);
    })
    .catch((err) => {
      console.error("[academy-expiry] failed", err);
      process.exit(1);
    });
}
