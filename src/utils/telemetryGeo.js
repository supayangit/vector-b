// Coarse geographic resolution for playback telemetry (Phase 3 — Milestone 3).
//
// DESIGN: geography is resolved EXACTLY ONCE per viewing session (on the
// upsert insert) and only a coarse country/region pair is persisted. The raw
// IP address is never stored.
//
// The country is read from the reverse-proxy / CDN edge that already sits in
// front of the API (the app sets `trust proxy`). This avoids any external
// geolocation HTTP call on the heartbeat hot path and needs no new dependency
// or bundled IP database. When no country header is present the location is
// simply unknown (`null`) rather than guessed.

// Header names emitted by common edges (Cloudflare, Vercel, CloudFront,
// App Engine) that carry an ISO-3166 alpha-2 country code.
const COUNTRY_HEADERS = [
  'cf-ipcountry',
  'x-vercel-ip-country',
  'x-country-code',
  'cloudfront-viewer-country',
  'x-appengine-country',
]

// Optional coarse region/subdivision headers (best-effort, may be absent).
const REGION_HEADERS = [
  'cf-region',
  'x-vercel-ip-country-region',
  'cloudfront-viewer-country-region',
  'x-appengine-region',
]

const COUNTRY_CODE = /^[A-Z]{2}$/
const MAX_REGION_LENGTH = 64

const firstHeader = (headers, names) => {
  if (!headers) return null
  for (const name of names) {
    const value = headers[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/**
 * Derives a coarse `{ country, region }` from the request headers.
 * Returns `null` when no usable country is present (location unknown) — the
 * caller stores null rather than a fabricated value.
 *
 * @param {{ headers?: Record<string, unknown> }} req
 * @returns {{ country: string, region: string|null } | null}
 */
export const resolveGeoFromRequest = (req) => {
  const rawCountry = firstHeader(req?.headers, COUNTRY_HEADERS)
  if (!rawCountry) return null

  const country = rawCountry.toUpperCase()
  if (!COUNTRY_CODE.test(country)) return null

  const rawRegion = firstHeader(req?.headers, REGION_HEADERS)
  const region = rawRegion ? rawRegion.slice(0, MAX_REGION_LENGTH) : null

  return { country, region }
}

export default { resolveGeoFromRequest }
