import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { getMigrations } from "better-auth/db/migration";
import { getAuthSchemaOptions } from "./auth-schema.config.js";

const { Pool } = pg;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "migrations", "0001_better_auth.sql");
const checkOnly = process.argv.includes("--check");
if (!process.env.DATABASE_URL_UNPOOLED) throw new Error("DATABASE_URL_UNPOOLED is required");

const pool = new Pool({
	connectionString: process.env.DATABASE_URL_UNPOOLED,
	connectionTimeoutMillis: 15000,
	max: 1,
	application_name: "realx-auth-schema-generator-read-only",
});

try {
	const migration = await getMigrations(getAuthSchemaOptions(pool));
	const sql = await migration.compileMigrations();
	if (typeof sql !== "string" || !sql.trim()) throw new Error("Better Auth returned no migration SQL");
	const header = `-- Generated using the public better-auth/db/migration getMigrations API.\n-- Better Auth version: 1.6.23\n-- Generator: node scripts/generate-auth-schema.js\n-- Generated: ${new Date().toISOString().slice(0, 10)}\n-- Compiled only; generated DDL was not executed.\n\n`;
	if (checkOnly) {
		const existing = await readFile(output, "utf8");
		const stripHeader = (value) => value.slice(value.indexOf("\n\n") + 2).trim();
		if (sql.trim() === ";") {
			console.log("Better Auth reports no pending DDL on the introspected database; this empty delta cannot be compared to the original migration SQL. No SQL was executed.");
		} else if (stripHeader(existing) !== sql.trim()) {
			console.error("Generated Better Auth SQL differs from migrations/0001_better_auth.sql (header ignored). No SQL was executed.");
			process.exitCode = 2;
		} else {
			console.log("Generated Better Auth SQL matches migrations/0001_better_auth.sql (header ignored); no SQL was executed.");
		}
	} else {
		await mkdir(path.dirname(output), { recursive: true });
		await writeFile(output, header + sql + "\n", { encoding: "utf8", flag: "wx" });
		console.log("Generated migrations/0001_better_auth.sql; no SQL was executed.");
	}
} catch (error) {
	const code = typeof error?.code === "string" ? error.code : "unknown";
	console.error(`[auth-schema] generation failed (code=${code}); no SQL was executed.`);
	process.exitCode = 1;
} finally {
	await pool.end();
}
