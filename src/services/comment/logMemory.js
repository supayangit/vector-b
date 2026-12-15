export const logMemory = (label) => {
  try {
    const m = process.memoryUsage()
    console.log('[MEMORY]', label, {
      rss: `${Math.round(m.rss / 1024 / 1024)} MB`,
      heapTotal: `${Math.round(m.heapTotal / 1024 / 1024)} MB`,
      heapUsed: `${Math.round(m.heapUsed / 1024 / 1024)} MB`,
      external: `${Math.round((m.external || 0) / 1024 / 1024)} MB`,
    })
  } catch (e) {
    console.log('[MEMORY] logMemory error', e && (e.stack || e.message || e))
  }
}

export default { logMemory }
