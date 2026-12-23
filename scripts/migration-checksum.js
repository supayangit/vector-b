import { createHash } from "node:crypto";

const rawSha256 = (value) => createHash("sha256").update(value).digest("hex");

// Hash the SQL text consistently on Windows and Linux. Git checkouts can use
// CRLF locally and LF in production, but those line endings do not change SQL.
export const sha256 = (value) => rawSha256(String(value).replace(/\r\n/g, "\n"));

// Older migration runs hashed the raw file bytes. Accept the two standard
// newline encodings during a one-time checksum metadata normalization.
export const lineEndingSha256Variants = (value) => {
	const text = String(value);
	return [...new Set([
		rawSha256(text),
		rawSha256(text.replace(/\r\n/g, "\n")),
		rawSha256(text.replace(/\r?\n/g, "\r\n")),
	])];
};

export const assertMigrationChecksums = (migrations, applied) => {
	for (const migration of migrations) {
		const recorded = applied.get(migration.filename);
		if (recorded && recorded !== migration.checksum) {
			throw new Error(`checksum mismatch for applied migration ${migration.filename}; no pending migration applied`);
		}
	}
};
