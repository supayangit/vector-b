import "dotenv/config";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { DATABASE_URL_UNPOOLED } from "../src/config/env.js";
import { assertMigrationChecksums, lineEndingSha256Variants, sha256 } from "./migration-checksum.js";

const { Client } = pg;
const command = process.argv[2];
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const lockKey = "353606475096";
const safeError = (error) => {
	const message = String(error?.message || "database operation failed").replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]");
	console.error(`[db:migrate] ${message}`);
};

if (!["up", "status"].includes(command)) {
	console.error("Usage: node scripts/migrate.js <up|status>");
	process.exitCode = 2;
} else {
	const client = new Client({ connectionString: DATABASE_URL_UNPOOLED, connectionTimeoutMillis: 10000, query_timeout: 30000, statement_timeout: 30000, application_name: "realx-migrations" });
	try {
		await client.connect();
		await client.query("SELECT pg_advisory_lock($1::bigint)", [BigInt(`0x${lockKey}`).toString()]);
		await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
		const files = (await readdir(dir)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
		const appliedResult = await client.query("SELECT filename, checksum FROM schema_migrations ORDER BY filename");
		const applied = new Map(appliedResult.rows.map((row) => [row.filename, row.checksum.trim()]));
		const pending = [];
		for (const filename of files) {
			const sql = await readFile(path.join(dir, filename), "utf8");
			const checksum = sha256(sql);
			if (!applied.has(filename)) pending.push({ filename, sql, checksum });
		}
		const migrationChecks = [];
		for (const filename of files) {
			const sql = await readFile(path.join(dir, filename), "utf8");
			const checksum = sha256(sql);
			const recorded = applied.get(filename);
			if (command === "up" && recorded && recorded !== checksum && lineEndingSha256Variants(sql).includes(recorded)) {
				const result = await client.query(
					"UPDATE schema_migrations SET checksum = $2 WHERE filename = $1 AND checksum = $3",
					[filename, checksum, recorded],
				);
				if (result.rowCount !== 1) throw new Error(`could not normalize line-ending checksum for ${filename}`);
				applied.set(filename, checksum);
				console.log(`[db:migrate] normalized line-ending checksum for ${filename}`);
			}
			migrationChecks.push({ filename, checksum });
		}
		assertMigrationChecksums(migrationChecks, applied);
		if (command === "status") {
			for (const filename of files) console.log(`${applied.has(filename) ? "applied" : "pending"} ${filename}`);
			if (!files.length) console.log("No migration files found.");
		} else {
			for (const migration of pending) {
				await client.query("BEGIN");
				try {
					await client.query(migration.sql);
					await client.query("INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)", [migration.filename, migration.checksum]);
					await client.query("COMMIT");
					console.log(`applied ${migration.filename}`);
				} catch (error) {
					await client.query("ROLLBACK");
					throw error;
				}
			}
			if (!pending.length) console.log("No pending migrations.");
		}
	} catch (error) {
		safeError(error);
		process.exitCode = 1;
	} finally {
		try { await client.query("SELECT pg_advisory_unlock($1::bigint)", [BigInt(`0x${lockKey}`).toString()]); } catch {}
		await client.end().catch(() => {});
	}
}
