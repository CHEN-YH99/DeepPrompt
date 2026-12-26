import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { Client } from "pg";

const currentFile = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);
const rootEnvPath = path.resolve(currentDir, "../../../.env");
const schemaPath = path.resolve(currentDir, "schema.sql");
const gate5SchemaPath = path.resolve(currentDir, "schema-gate5.sql");
const migrationsDir = path.resolve(currentDir, "../migrations");
const seedPath = path.resolve(currentDir, "seed.sql");
const schemaSql = fs.readFileSync(schemaPath, "utf8");
const gate5SchemaSql = fs.existsSync(gate5SchemaPath)
  ? fs.readFileSync(gate5SchemaPath, "utf8")
  : "";

const allMigrationFiles = fs.existsSync(migrationsDir)
  ? fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .map((name) => ({ name, sql: fs.readFileSync(path.join(migrationsDir, name), "utf8") }))
  : [];

const transactionalMigrations = allMigrationFiles.filter((f) => !f.name.endsWith(".concurrent.sql"));
const concurrentMigrations = allMigrationFiles.filter((f) => f.name.endsWith(".concurrent.sql"));

const seedOnly = process.argv.includes("--seed-only");

dotenv.config({ path: rootEnvPath });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required to run migrations.");
}

async function run() {
  const useSsl = process.env.PGSSL === "1" || /[?&]sslmode=/.test(databaseUrl ?? "");
  const client = new Client({
    connectionString: databaseUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : undefined
  });
  await client.connect();
  try {
    // 同一数据库只允许一个迁移进程，锁在连接关闭时自动释放。
    await client.query("SELECT pg_advisory_lock(hashtext('deepprompt:schema'))");
    await client.query("BEGIN");
    if (seedOnly) {
      await client.query(fs.readFileSync(seedPath, "utf8"));
      await client.query("COMMIT");
      console.log("[database] missing default models initialized");
      return;
    }
    await client.query("CREATE TABLE IF NOT EXISTS deepprompt_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    const applied = new Set((await client.query<{ name: string }>("SELECT name FROM deepprompt_migrations")).rows.map(row => row.name));
    const record = (name: string) => client.query("INSERT INTO deepprompt_migrations(name) VALUES ($1)", [name]);
    for (const file of [{ name: "schema.sql", sql: schemaSql }, { name: "schema-gate5.sql", sql: gate5SchemaSql }, ...transactionalMigrations]) {
      if (applied.has(file.name) || !file.sql.trim()) continue;
      console.log("[database] applying", file.name);
      await client.query(file.sql);
      await record(file.name);
    }
    await client.query("COMMIT");
    for (const file of concurrentMigrations) {
      if (applied.has(file.name)) continue;
      // CONCURRENTLY 语句不能在事务内执行。整份文件成功后才记录，失败可重试。
      for (const stmt of file.sql.split(";").map(sql => sql.trim()).filter(Boolean)) {
        await client.query(stmt);
      }
      await record(file.name);
    }
    console.log("[database] migration complete");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

run().catch((error) => {
  console.error("[database] migration failed", error);
  process.exit(1);
});
