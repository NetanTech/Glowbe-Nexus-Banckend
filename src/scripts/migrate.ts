import fs from "fs";
import path from "path";
import dotenv from "dotenv";

dotenv.config();

import { pool } from "../config/database";

(async () => {
  const file = path.join(__dirname, "../../db/schema.sql");
  const sql = fs.readFileSync(file, "utf8");
  await pool.query(sql);
  console.log("Schema applied");

  const migrationsDir = path.join(__dirname, "../../db/migrations");
  if (fs.existsSync(migrationsDir)) {
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const name of files) {
      const migrationSql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
      await pool.query(migrationSql);
      console.log(`Migration applied: ${name}`);
    }
  }

  await pool.end();
})().catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
