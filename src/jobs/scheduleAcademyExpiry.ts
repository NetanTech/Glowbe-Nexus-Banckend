import { runAcademyExpiryJob } from "./academyExpiry";

let started = false;

/** Run the Academy expiry job once per UTC day, including shortly after the API boots. */
export function startAcademyExpirySchedule() {
  if (started) return;
  const flag = (process.env.ACADEMY_EXPIRY_JOB || "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") {
    console.log("[academy-expiry] schedule disabled");
    return;
  }
  started = true;

  const tick = () => {
    void runAcademyExpiryJob().catch((err) => {
      console.error("[academy-expiry] scheduled run failed", err);
    });
  };

  setTimeout(tick, 20_000);
  setInterval(tick, 60 * 60 * 1000);
  console.log("[academy-expiry] scheduled (once per UTC day)");
}
