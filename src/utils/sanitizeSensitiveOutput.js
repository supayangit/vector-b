const connectionStringPattern = /\b(?:redis|rediss|postgres(?:ql)?):\/\/[^\s'"`<>]+/gi
const emailPattern = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const credentialPattern = /\b(username|user|password|passwd|pwd|token|secret|api[_-]?key)\s*([=:])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi
const hostFieldPattern = /\b(host|hostname|endpoint|server)\s*([=:])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi

/** Scrubs connection details and credential-like fields from captured logs. */
export const sanitizeSensitiveOutput = (output) => String(output ?? '')
  .replace(emailPattern, '[redacted-email]')
  .replace(connectionStringPattern, '[redacted-connection-string]')
  .replace(credentialPattern, '$1$2[redacted]')
  .replace(hostFieldPattern, '$1$2[redacted-host]')
  .replace(/\b(?:ENOTFOUND|EAI_AGAIN)\s+([^\s,:;]+)/gi, (match) => `${match.split(/\s+/)[0]} [redacted-host]`)
  .replace(/\b(?:ETIMEDOUT|ECONNREFUSED|ECONNRESET)\s+([A-Z0-9.-]+)(?::\d+)?\b/gi, (match) => `${match.split(/\s+/)[0]} [redacted-host]`)
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-host]')
  .replace(/\b[0-9a-f]{24}\b/gi, '[redacted-id]')
  .replace(/\b(?:sk|pk|cus|sub|evt)_(?:test_)?[A-Za-z0-9_-]+\b/g, '[redacted-provider-id]')

export default sanitizeSensitiveOutput
