// ============================================================================
// TEMPORARY DIAGNOSTIC — REMOVE AFTER AUTH INVESTIGATION
// ============================================================================
// Read-only request tap for POST /api/auth/sign-in/email, mounted in app.js
// between the auth rate limiter and the Better Auth handler.
//
// Purpose: compare the request arriving from the localhost:3000 frontend vs
// the Vercel production frontend (origin, headers, body shape) WITHOUT
// changing any authentication behavior.
//
// Safety properties:
//   - PASSIVE stream observer: never parses, pauses, resumes, reads() or
//     consumes the request body. Better Auth must receive the raw stream
//     (it is mounted BEFORE express.json()); this tap only listens to
//     'data'/'end' events, which Node broadcasts to every listener.
//   - HEADER ALLOWLIST only: cookies, authorization, CSRF/token headers and
//     query strings are never read or logged.
//   - Body: key NAMES only + masked email + password presence/length.
//     Values are never logged. Capture capped at 64 KB (sign-in bodies are
//     tiny; anything larger is not parsed).
//   - Never throws into the request path; all work is guarded.
// ============================================================================

const CAPTURE_LIMIT_BYTES = 64 * 1024;
const SIGN_IN_PATH = "/api/auth/sign-in/email";

const maskEmail = (email) => {
  if (typeof email !== "string" || email.length === 0) return null;
  const at = email.indexOf("@");
  if (at <= 0) return "(malformed)";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${local.slice(0, 2)}***@${domain}`;
};

// Referer can carry path/query; reduce it to the bare origin.
const originOnly = (value) => {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return new URL(value).origin;
  } catch {
    return "(unparseable)";
  }
};

export default function authRequestDiagnostics(req, res, next) {
  try {
    const rawPath =
      String(req.originalUrl || req.url || "").split("?")[0].replace(/\/+$/, "") || "/";

    if (req.method === "POST" && rawPath === SIGN_IN_PATH) {
      const service = process.env.BETTER_AUTH_URL || "(BETTER_AUTH_URL unset)";
      const startedAt = Date.now();

      const chunks = [];
      let captured = 0;
      let overflow = false;

      // Observe only — the stream keeps flowing to Better Auth untouched.
      req.on("data", (chunk) => {
        captured += chunk.length;
        if (captured <= CAPTURE_LIMIT_BYTES) chunks.push(chunk);
        else overflow = true;
      });

      req.on("end", () => {
        try {
          let parsed = null;
          let bodyStatus = "empty";
          const raw = overflow ? null : Buffer.concat(chunks).toString("utf8");

          if (overflow) {
            bodyStatus = "too-large";
          } else if (raw && raw.length > 0) {
            try {
              const candidate = JSON.parse(raw);
              if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
                parsed = candidate;
                bodyStatus = "ok";
              } else {
                bodyStatus = "non-object-json";
              }
            } catch {
              bodyStatus = "invalid-json";
            }
          }

          const email = typeof parsed?.email === "string" ? parsed.email : null;
          const password = parsed?.password;

          const diagnostic = {
            service,
            env: process.env.NODE_ENV || "(unset)",
            method: req.method,
            path: rawPath,
            origin: req.headers.origin ?? null,
            refererOrigin: originOnly(req.headers.referer),
            host: req.headers.host ?? null,
            forwardedHost: req.headers["x-forwarded-host"] ?? null,
            forwardedProto: req.headers["x-forwarded-proto"] ?? null,
            contentType: req.headers["content-type"] ?? null,
            contentLength: req.headers["content-length"] ?? null,
            userAgent: req.headers["user-agent"] ?? null,
            secFetchSite: req.headers["sec-fetch-site"] ?? null,
            bodyStatus,
            bodyKeys: parsed ? Object.keys(parsed) : null,
            emailMasked: maskEmail(email),
            passwordPresent: typeof password === "string",
            passwordLength: typeof password === "string" ? password.length : null,
          };

          console.log("[AUTH REQUEST DEBUG] " + JSON.stringify(diagnostic));
        } catch (logError) {
          console.log(`[AUTH REQUEST DEBUG] log-error ${logError?.name}: ${logError?.message}`);
        }
      });

      // Correlate the captured request with its outcome (401 vs 200, etc.).
      res.on("finish", () => {
        try {
          console.log(
            `[AUTH REQUEST DEBUG] response service=${service} path=${rawPath} status=${res.statusCode} durationMs=${Date.now() - startedAt}`
          );
        } catch {
          /* diagnostics must never throw */
        }
      });

      // Swallow stream errors so diagnostics can never crash the request.
      req.on("error", () => {});
    }
  } catch (setupError) {
    console.log(`[AUTH REQUEST DEBUG] setup-error ${setupError?.name}: ${setupError?.message}`);
  }

  next();
}