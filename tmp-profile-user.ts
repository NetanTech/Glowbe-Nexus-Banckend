import dotenv from "dotenv";
dotenv.config();
import { pool, queryOne } from "./src/config/database";

(async () => {
  const email = "profile.cache.20261221@example.com";
  const password = "TestPass1!";
  const existing = await queryOne<{ email_verified: boolean }>("select email_verified from users where email = $1", [email]);
  if (!existing) {
    const reg = await fetch("http://localhost:3006/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Profile Cache", email, password }),
    }).then((r) => r.json());
    if (!reg.success) throw new Error(reg.message || "register failed");
  }

  const row = await queryOne<{ email_otp: string | null; email_verified: boolean; account_status: string }>(
    "select email_otp, email_verified, account_status from users where email = $1",
    [email]
  );
  if (!row) throw new Error("user missing");
  if (!row.email_verified) {
    if (!row.email_otp) throw new Error("missing otp");
    const verify = await fetch("http://localhost:3006/api/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code: row.email_otp }),
    }).then((r) => r.json());
    if (!verify.success) throw new Error(verify.message || "verify failed");
  } else if (row.account_status === "suspended") {
    await pool.query(
      "update users set account_status = 'active', deleted_at = null, updated_at = now() where email = $1",
      [email]
    );
  }

  console.log("ready");
  await pool.end();
})().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await pool.end();
  process.exit(1);
});
