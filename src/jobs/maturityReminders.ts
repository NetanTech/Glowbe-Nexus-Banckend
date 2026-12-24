/**
 * Daily maturity reminders: 30 days, 7 days, and 1 day before an investment matures.
 * The API starts this once a day. You can also run: npm run job:maturity-reminders
 */
import "dotenv/config";
import { pool, query } from "../config/database";
import { claimReminder, notifyUser } from "../services/notificationService";

const REMINDER_DAYS = [30, 7, 1] as const;

type DueInvestment = {
  user_id: string;
  reference: string;
  portfolio_name: string;
  days_left: number;
};

function reminderCopy(daysLeft: number) {
  if (daysLeft === 1) return "matures tomorrow";
  return `matures in ${daysLeft} days`;
}

export async function runMaturityReminderJob() {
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
      `select pg_try_advisory_lock(hashtext('glowbe-maturity-reminders')) as locked`
    );
    if (!lock.rows[0]?.locked) {
      console.log("[maturity-reminders] skipped, another runner holds the lock");
      return { skipped: true as const };
    }

    try {
      const today = await client.query<{ ran: boolean }>(
        `select exists(
           select 1 from public.app_job_runs
           where job_name = 'maturity-reminders'
             and last_run_on = (now() at time zone 'UTC')::date
         ) as ran`
      );
      if (today.rows[0]?.ran) {
        console.log("[maturity-reminders] already ran today");
        return { skipped: true as const };
      }

      const due = await query<DueInvestment>(
        `select user_id, reference, portfolio_name,
                (matures_at - (now() at time zone 'UTC')::date) as days_left
         from investments
         where status in ('active', 'notice')
           and (matures_at - (now() at time zone 'UTC')::date) = any($1::int[])`,
        [REMINDER_DAYS]
      );

      let sent = 0;
      for (const row of due) {
        const daysLeft = Number(row.days_left);
        const claimed = await claimReminder(row.user_id, "maturity", row.reference, `d${daysLeft}`);
        if (!claimed) continue;
        try {
          await notifyUser({
            userId: row.user_id,
            kind: "maturity",
            category: "Investments",
            icon: "chart",
            title: `${row.portfolio_name} ${reminderCopy(daysLeft)}`,
            body: `${row.reference} ${reminderCopy(daysLeft)}. Review the investment before it matures.`,
            href: `/investments/${row.reference}`,
          });
          sent += 1;
        } catch (error) {
          console.error("[maturity-reminders] notify failed", row.reference, error);
        }
      }

      await client.query(
        `insert into public.app_job_runs (job_name, last_run_on, last_run_at)
         values ('maturity-reminders', (now() at time zone 'UTC')::date, now())
         on conflict (job_name) do update
           set last_run_on = excluded.last_run_on,
               last_run_at = excluded.last_run_at`
      );

      console.log(`[maturity-reminders] due=${due.length} sent=${sent}`);
      return { skipped: false as const, due: due.length, sent };
    } finally {
      await client.query(`select pg_advisory_unlock(hashtext('glowbe-maturity-reminders'))`);
    }
  } finally {
    client.release();
  }
}

function isDirectRun() {
  const entry = (process.argv[1] || "").replace(/\\/g, "/");
  return entry.endsWith("/maturityReminders.ts") || entry.endsWith("/maturityReminders.js");
}

if (isDirectRun()) {
  runMaturityReminderJob()
    .then((result) => {
      console.log("[maturity-reminders] done", result);
      process.exit(0);
    })
    .catch((err) => {
      console.error("[maturity-reminders] failed", err);
      process.exit(1);
    });
}
