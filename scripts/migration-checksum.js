import { createHash } from "node:crypto";

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export const assertMigrationChecksums = (migrations, applied) => {
	for (const migration of migrations) {
		const recorded = applied.get(migration.filename);
		if (recorded && recorded !== migration.checksum) {
			throw new Error(`checksum mismatch for applied migration ${migration.filename}; no pending migration applied`);
		}
	}
};
