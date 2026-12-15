import { randomBytes } from "node:crypto";

export const generateId = () => randomBytes(12).toString("hex");

export const isValidId = (value) =>
	typeof value === "string" && /^[0-9a-f]{24}$/.test(value);

// Stripe metadata has historically carried Mongo ObjectId-shaped IDs in
// either hex case. PostgreSQL stores the canonical identity as lowercase.
export const normalizeLegacyId = (value) =>
	typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)
		? value.toLowerCase()
		: null;
