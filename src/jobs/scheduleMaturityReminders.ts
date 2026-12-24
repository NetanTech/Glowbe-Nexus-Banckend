import { runMaturityReminderJob } from "./maturityReminders";

let started = false;

/** Run maturity reminders once per UTC day, including shortly after the API boots. */
export function startMaturityReminderSchedule() {
  if (started) return;
  const flag = (process.env.MATURITY_REMINDER_JOB || "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") {
    console.log("[maturity-reminders] schedule disabled");
    return;
  }
  started = true;

  const tick = () => {
    void runMaturityReminderJob().catch((err) => {
      console.error("[maturity-reminders] scheduled run failed", err);
    });
  };

  setTimeout(tick, 25_000);
  setInterval(tick, 60 * 60 * 1000);
  console.log("[maturity-reminders] scheduled (once per UTC day)");
}
