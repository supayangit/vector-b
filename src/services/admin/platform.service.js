import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { exec as execCallback } from 'child_process'
import { countVideos } from '../../repositories/videoRepository.js'
import { getContainerMemorySnapshot } from '../../utils/cgroupMemory.js'

const exec = promisify(execCallback)

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const KB = 1024
const MB = KB * KB
const GB = MB * KB

const VIDEO_STATUS = {
  PROCESSING: 'processing',
  FAILED: 'failed',
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const formatPercentage = (value) => {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 1. Server status — unchanged logic, same as before
// ---------------------------------------------------------------------------

const getServerStatus = () => ({
  status: 'online',
  uptimeSeconds: Math.floor(process.uptime()),
})

// ---------------------------------------------------------------------------
// 2. Memory — same os.totalmem/os.freemem calculation, same output shape.
//    Only numerical-safety/rounding improved (guards against total === 0).
// ---------------------------------------------------------------------------

const getMemoryUsage = () => {
  const totalBytes = os.totalmem()
  const freeBytes = os.freemem()
  const usedBytes = Math.max(totalBytes - freeBytes, 0)

  if (!totalBytes) {
    return { usedMB: 0, totalMB: 0, usedPercent: 0 }
  }

  return {
    usedMB: Math.round(usedBytes / MB),
    totalMB: Math.round(totalBytes / MB),
    usedPercent: formatPercentage((usedBytes / totalBytes) * 100),
  }
}

// ---------------------------------------------------------------------------
// 3. CPU — same process.cpuUsage()/hrtime approach, purpose unchanged:
//    measures the Node process's own CPU consumption over a short window,
//    not total machine CPU. Improved: div-by-zero guard, cpu-count guard,
//    clearer variable names.
// ---------------------------------------------------------------------------

const getCpuUsagePercent = async (measurementMs = 100) => {
  const startUsage = process.cpuUsage()
  const startTime = process.hrtime.bigint()

  await delay(measurementMs)

  const elapsedSeconds = Number(process.hrtime.bigint() - startTime) / 1e9
  const usageDiff = process.cpuUsage(startUsage)
  const totalMicroseconds = usageDiff.user + usageDiff.system

  // process.availableParallelism() is cgroup-aware (Node 19+), so it
  // reflects an actual container CPU quota on Render rather than the
  // host's full core count. Falls back to os.cpus().length on older Node.
  const cpuCount = Math.max(
    typeof process.availableParallelism === 'function'
      ? process.availableParallelism()
      : os.cpus().length,
    1
  )

  if (elapsedSeconds <= 0) return 0

  const percent = (totalMicroseconds / 1e6 / elapsedSeconds / cpuCount) * 100
  return formatPercentage(percent)
}

// ---------------------------------------------------------------------------
// 4. Filesystem / storage — the main portability fix.
//    Preferred path: fs.promises.statfs() (Node 18.15+, Linux/macOS/Windows).
//    Only falls back to shelling out (df / wmic) if statfs is genuinely
//    unavailable, and that fallback is isolated + safe.
// ---------------------------------------------------------------------------

const getFilesystemRoot = () => {
  const cwd = process.cwd()
  if (process.platform === 'win32') {
    // Root of whatever drive the process is running from, e.g. "C:\\".
    // Falls back to "C:\\" only if parsing genuinely fails.
    return path.parse(cwd).root || 'C:\\'
  }
  return '/'
}

const hasNativeStatfs = () =>
  !!(fs.promises && typeof fs.promises.statfs === 'function')

const hasCallbackStatfs = () => typeof fs.statfs === 'function'

const getNativeStatfs = async (rootPath) => {
  const stats = await fs.promises.statfs(rootPath)
  return {
    total: stats.blocks * stats.bsize,
    free: stats.bfree * stats.bsize,
  }
}

const getCallbackStatfs = (rootPath) =>
  new Promise((resolve, reject) => {
    fs.statfs(rootPath, (error, stats) => {
      if (error) return reject(error)
      resolve({
        total: stats.blocks * stats.bsize,
        free: stats.bfree * stats.bsize,
      })
    })
  })

// Last-resort Unix fallback — only reached if Node has no statfs support
// at all (very old Node). Isolated so a missing/failing `df` binary can
// never crash the request.
const getUnixDiskStatsViaDf = async (rootPath) => {
  try {
    const { stdout } = await exec(`df -k "${rootPath}"`)
    const lines = stdout.trim().split(/\r?\n/)
    if (lines.length < 2) return null

    const parts = lines[1].trim().split(/\s+/)
    if (parts.length < 4) return null

    const total = Number(parts[1]) * KB
    const free = Number(parts[3]) * KB
    if (!Number.isFinite(total) || !Number.isFinite(free)) return null

    return { total, free }
  } catch (error) {
    console.error('Platform service df fallback error:', error)
    return null
  }
}

// Absolute last resort on Windows, and only if statfs is unavailable.
// WMIC is deprecated and should never be hit on a modern Node runtime,
// but is kept here purely as a safety net for old environments.
const getWindowsDiskStatsViaWmic = async (rootPath) => {
  try {
    const driveLetter = rootPath.replace(/\\/g, '').slice(0, 2)
    const { stdout } = await exec(
      `wmic logicaldisk where "DeviceID='${driveLetter}'" get FreeSpace,Size /format:list`
    )
    const freeMatch = stdout.match(/FreeSpace=(\d+)/)
    const sizeMatch = stdout.match(/Size=(\d+)/)
    if (!freeMatch || !sizeMatch) return null

    return {
      total: Number(sizeMatch[1]),
      free: Number(freeMatch[1]),
    }
  } catch (error) {
    console.error('Platform service wmic fallback error:', error)
    return null
  }
}

const getFilesystemStats = async (rootPath) => {
  // 1. Preferred: native promise-based statfs.
  if (hasNativeStatfs()) {
    return getNativeStatfs(rootPath)
  }

  // 2. Next: native callback-based statfs (older Node versions that
  //    exposed fs.statfs before the promises API existed).
  if (hasCallbackStatfs()) {
    return getCallbackStatfs(rootPath)
  }

  // 3. Last resort only: shell out, platform-appropriate, isolated,
  //    and never throws — callers get null and treat it as degraded.
  if (process.platform === 'win32') {
    return getWindowsDiskStatsViaWmic(rootPath)
  }
  return getUnixDiskStatsViaDf(rootPath)
}

const getStorageUsage = async () => {
  const rootPath = getFilesystemRoot()
  try {
    const stats = await getFilesystemStats(rootPath)
    if (!stats || !stats.total) {
      throw new Error('Unable to read filesystem stats')
    }

    const used = Math.max(stats.total - stats.free, 0)
    return {
      status: 'healthy',
      usedPercent: formatPercentage((used / stats.total) * 100),
      freeGB: Math.round(stats.free / GB),
      totalGB: Math.round(stats.total / GB),
    }
  } catch (error) {
    console.error('Platform service storage error:', error)
    return {
      status: 'degraded',
      usedPercent: 0,
      freeGB: 0,
      totalGB: 0,
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Processing status — same field names/shape, corrected semantics:
//    "failed" must reflect actual failed-processing videos, not archived
//    ones. Also parallelized and wrapped so a PostgreSQL hiccup degrades
//    gracefully instead of throwing the whole endpoint over.
// ---------------------------------------------------------------------------

const getProcessingStatus = async () => {
  try {
    const [activeJobs, failedJobs] = await Promise.all([
      countVideos({ status: VIDEO_STATUS.PROCESSING }),
      countVideos({ status: VIDEO_STATUS.FAILED }),
    ])

    let status = 'idle'
    if (activeJobs > 0) status = 'active'
    else if (failedJobs > 0) status = 'failed'

    return { status, activeJobs, failedJobs }
  } catch (error) {
    console.error('Platform service processing status error:', error)
    return { status: 'idle', activeJobs: 0, failedJobs: 0 }
  }
}

// ---------------------------------------------------------------------------
// 6. Aggregation — same fields, now collected in parallel where the
//    metrics are independent of one another (cpu/storage/processing all
//    take real time; running them concurrently cuts total latency).
// ---------------------------------------------------------------------------

const getServerPlatformStats = async () => {
  const [cpuUsagePercent, storage, processing] = await Promise.all([
    getCpuUsagePercent(),
    getStorageUsage(),
    getProcessingStatus(),
  ])

  // Prefer container/cgroup memory snapshot when available (Render/Docker/K8s).
  const containerSnapshot = getContainerMemorySnapshot()
  let memory = null
  if (containerSnapshot && containerSnapshot.limitMB !== 'unknown') {
    memory = {
      usedMB: containerSnapshot.usageMB,
      totalMB: containerSnapshot.limitMB,
      freeMB: containerSnapshot.availableMB,
      usedPercent: containerSnapshot.usagePercent,
    }
  } else {
    memory = getMemoryUsage()
  }

  return {
    type: 'server',
    server: getServerStatus(),
    cpu: { usagePercent: cpuUsagePercent },
    memory,
    storage,
    processing,
    timestamp: new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// 7. Entry point — same validation/contract as before.
// ---------------------------------------------------------------------------

const SUPPORTED_PLATFORM_TYPES = ['server']

export const getPlatformStats = async ({ type } = {}) => {
  if (type !== 'server') {
    throw new Error(
      `Unsupported platform type: "${type}". Supported types: ${SUPPORTED_PLATFORM_TYPES.join(', ')}`
    )
  }
  return getServerPlatformStats()
}
