import os from 'node:os'
import path from 'node:path'
import { sanitizeSensitiveOutput } from './sanitizeSensitiveOutput.js'

const nowIso = () => new Date().toISOString()

export const formatExtra = (extra = {}) => {
	const entries = Object.entries(extra).filter(([, value]) => value !== undefined && value !== null && value !== '')
	if (!entries.length) return ''
	return ' ' + entries.map(([key, value]) => `${key}=${String(value)}`).join(' ')
}

export const safePath = (input) => {
	if (!input) return '(none)'
	try {
		const value = String(input)
		return path.basename(value) || value
	} catch {
		return '(unknown)'
	}
}

export const getProcessSnapshot = () => ({
	timestamp: nowIso(),
	pid: process.pid,
	ppid: process.ppid,
	node: process.version,
	uptimeSeconds: Number(process.uptime().toFixed(2)),
	hostname: os.hostname(),
})

export const logProcessStartup = (component, extra = {}) => {
	const info = getProcessSnapshot()
	console.log(
		`[PROCESS] ${component} pid=${info.pid} ppid=${info.ppid} node=${info.node} uptime=${info.uptimeSeconds}s hostname=${info.hostname} timestamp=${info.timestamp}${formatExtra(extra)}`
	)
}

export const logSignal = (component, signal, extra = {}) => {
	const info = getProcessSnapshot()
	console.warn(
		`[SIGNAL] ${component} pid=${info.pid} ppid=${info.ppid} signal=${signal} timestamp=${info.timestamp}${formatExtra(extra)}`
	)
}

export const logCrash = (component, kind, error, extra = {}) => {
	const info = getProcessSnapshot()
	const errorMessage = sanitizeSensitiveOutput(error instanceof Error ? error.message : String(error))
	const stack = error instanceof Error ? sanitizeSensitiveOutput(error.stack) : undefined
	console.error(
		`[CRASH] ${component} kind=${kind} pid=${info.pid} ppid=${info.ppid} timestamp=${info.timestamp} error=${errorMessage}${formatExtra(extra)}`
	)
	if (stack) {
		console.error(`[CRASH] ${component} stack=${stack}`)
	}
}

export const logResource = (component, extra = {}) => {
	const mem = process.memoryUsage()
	const cpuInfo = os.cpus() || []
	const cpuSummary = cpuInfo.length
		? { model: cpuInfo[0]?.model || 'unknown', cores: cpuInfo.length }
		: { model: 'unknown', cores: 0 }
	console.log(
		`[RESOURCE] ${component} pid=${process.pid} rssMB=${(mem.rss / 1024 / 1024).toFixed(1)} heapUsedMB=${(mem.heapUsed / 1024 / 1024).toFixed(1)} heapTotalMB=${(mem.heapTotal / 1024 / 1024).toFixed(1)} externalMB=${(mem.external / 1024 / 1024).toFixed(1)} systemFreeMB=${(os.freemem() / 1024 / 1024).toFixed(1)} systemTotalMB=${(os.totalmem() / 1024 / 1024).toFixed(1)} cpuModel=${cpuSummary.model} cpuCores=${cpuSummary.cores} timestamp=${nowIso()}${formatExtra(extra)}`
	)
}

const getFfmpegRegistry = () => {
	if (!globalThis.__VECTORFfmpegRegistry) {
		globalThis.__VECTORFfmpegRegistry = new Map()
	}
	return globalThis.__VECTORFfmpegRegistry
}

export const registerFfmpegProcess = ({ pid, parentPid, purpose, videoId, jobId, startedAt = Date.now(), cmdLine = null }) => {
	if (!pid || !Number.isFinite(Number(pid))) return null
	const registry = getFfmpegRegistry()
	const entry = {
		pid: Number(pid),
		parentPid: parentPid ? Number(parentPid) : null,
		purpose: purpose || 'unknown',
		videoId: videoId || null,
		jobId: jobId || null,
		startedAt,
		state: 'running',
		exitCode: null,
		signal: null,
		elapsedMs: 0,
		progress: null,
		cmdLine: cmdLine || null,
		lastUpdatedAt: Date.now(),
		stderr: '',
		error: null,
	}
	registry.set(entry.pid, entry)
	return entry
}

export const updateFfmpegProcess = (pid, patch = {}) => {
	if (!pid || !Number.isFinite(Number(pid))) return null
	const registry = getFfmpegRegistry()
	const current = registry.get(Number(pid)) || registerFfmpegProcess({ pid, ...patch })
	if (!current) return null
	Object.assign(current, patch, { lastUpdatedAt: Date.now() })
	if (patch.state === 'stopped' || patch.exitCode !== undefined || patch.signal !== undefined) {
		current.elapsedMs = Date.now() - (current.startedAt || Date.now())
	}
	registry.set(Number(pid), current)
	return current
}

export const getActiveFfmpegProcesses = () => {
	return [...getFfmpegRegistry().values()].filter((entry) => entry.state === 'running' || entry.exitCode === null)
}

export const getProcessMemorySnapshot = (extra = {}) => {
	const mem = process.memoryUsage()
	const systemTotal = os.totalmem()
	const systemFree = os.freemem()
	const cpuInfo = os.cpus() || []
	const cpuModel = cpuInfo[0]?.model || 'unknown'
	return {
		pid: process.pid,
		rssMb: (mem.rss / 1024 / 1024).toFixed(1),
		heapUsedMb: (mem.heapUsed / 1024 / 1024).toFixed(1),
		heapTotalMb: (mem.heapTotal / 1024 / 1024).toFixed(1),
		externalMb: (mem.external / 1024 / 1024).toFixed(1),
		systemFreeMb: (systemFree / 1024 / 1024).toFixed(1),
		systemTotalMb: (systemTotal / 1024 / 1024).toFixed(1),
		cpuModel,
		cpuCores: cpuInfo.length || 0,
		...extra,
	}
}

export const logWorkerLoad = ({ jobId, videoId, jobState, stage, progress, attempt, workerPid = process.pid, startedAt = Date.now() }) => {
	const mem = getProcessMemorySnapshot()
	const ffmpegProcesses = getActiveFfmpegProcesses()
	const ffmpegSummary = ffmpegProcesses.map((p) => `${p.pid}:${p.purpose}`).join(', ') || 'none'
	console.log(
		`[WORKER-LOAD] pid=${workerPid} job=${jobId || 'unknown'} video=${videoId || 'unknown'} state=${jobState || 'unknown'} stage=${stage || 'unknown'} attempt=${attempt ?? 'unknown'} progress=${progress ?? 'unknown'} rss=${mem.rssMb}MB heap=${mem.heapUsedMb}MB cpuModel=${mem.cpuModel} cpuCores=${mem.cpuCores} activeFfmpeg=${ffmpegProcesses.length} ffmpegSummary=${ffmpegSummary} startedAt=${new Date(startedAt).toISOString()} timestamp=${new Date().toISOString()}`
	)
	for (const processEntry of ffmpegProcesses) {
		console.log(
			`[FFMPEG-LOAD] pid=${processEntry.pid} parent=${processEntry.parentPid ?? workerPid} purpose=${processEntry.purpose} state=${processEntry.state} elapsed=${Math.round((Date.now() - (processEntry.startedAt || Date.now())) / 1000)}s progress=${processEntry.progress ?? 'unknown'} job=${processEntry.jobId || jobId || 'unknown'} video=${processEntry.videoId || videoId || 'unknown'} timestamp=${new Date().toISOString()}`
		)
	}
	console.log(
		`[FFMPEG-SUMMARY] workerPid=${workerPid} job=${jobId || 'unknown'} video=${videoId || 'unknown'} activeFfmpeg=${ffmpegProcesses.length} pids=${ffmpegSummary} rss=${mem.rssMb}MB freeSystem=${mem.systemFreeMb}MB totalSystem=${mem.systemTotalMb}MB timestamp=${new Date().toISOString()}`
	)
}

export const logFfmpegExit = ({ pid, purpose, videoId, jobId, exitCode, signal, startedAt, elapsedMs, error, stderr }) => {
	console.error(
		`[FFMPEG-EXIT] pid=${pid} parent=${process.pid} purpose=${purpose || 'unknown'} video=${videoId || 'unknown'} job=${jobId || 'unknown'} exitCode=${exitCode ?? 'none'} signal=${signal ?? 'none'} runtimeMs=${elapsedMs ?? 'unknown'} startedAt=${new Date(startedAt || Date.now()).toISOString()} error=${error || 'none'} stderr=${stderr ? String(stderr).slice(0, 400) : 'none'} timestamp=${new Date().toISOString()}`
	)
}

/**
 * Logs container/cgroup memory usage and limitations.
 * On Render/Docker/Kubernetes, reports the actual service memory limit.
 * On local development, gracefully falls back to unavailable.
 */
export const logContainerMemory = (extra = {}) => {
	try {
		// Dynamically import to avoid circular dependencies
		const { formatContainerMemoryLog } = require('./cgroupMemory.js')
		const log = formatContainerMemoryLog()
		console.log(`${log}${formatExtra(extra)}`)
	} catch (error) {
		console.log(`[CONTAINER-MEMORY] limitMB=unknown usageMB=unknown availableMB=unknown usagePercent=unknown processMB=unknown source=error${formatExtra(extra)}`)
	}
}

/**
 * Samples per-FFmpeg process memory (RSS) and CPU usage.
 * Logs individual process resources and aggregated snapshot.
 * Handles gracefully if a process disappears between sampling and inspection.
 */
export const sampleFfmpegResources = async (extra = {}) => {
	let totalFfmpegMB = 0
	let activeFfmpegCount = 0
	try {
		const processes = getActiveFfmpegProcesses()
		activeFfmpegCount = processes.length

		// Linux-only cheap CPU sampling: read /proc/<pid>/stat and /proc/stat
		// twice with a short interval to compute CPU% per-process. This is
		// low-frequency (called by the resource monitor) and intentionally
		// small delay to avoid expensive sampling.
		if (process.platform === 'linux' && processes.length > 0) {
			const fsSync = require('fs')
			const readProcStat = (pid) => {
				try {
					const stat = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8')
					const fields = stat.split(/\s+/)
					const utime = Number(fields[13] || 0)
					const stime = Number(fields[14] || 0)
					const rssPages = Number(fields[23] || 0)
					return { utime, stime, rssPages }
				} catch (e) {
					return null
				}
			}

			const readTotalJiffies = () => {
				try {
					const cpuLine = fsSync.readFileSync('/proc/stat', 'utf8').split(/\n/)[0]
					const parts = cpuLine.trim().split(/\s+/).slice(1).map((v) => Number(v || 0))
					return parts.reduce((a, b) => a + b, 0)
				} catch (e) {
					return null
				}
			}

			const startTotal = readTotalJiffies()
			const startPer = processes.map((p) => ({ pid: p.pid, stat: readProcStat(p.pid), meta: p }))

			// Short pause for delta measurement
			const DELAY_MS = 200
			const wait = (ms) => new Promise((r) => setTimeout(r, ms))
			await wait(DELAY_MS)

			const endTotal = readTotalJiffies()
			const endPer = processes.map((p) => ({ pid: p.pid, stat: readProcStat(p.pid), meta: p }))

			for (let i = 0; i < endPer.length; i++) {
				const start = startPer[i]
				const end = endPer[i]
				if (!start || !end || !start.stat || !end.stat) continue
				const procDelta = (end.stat.utime + end.stat.stime) - (start.stat.utime + start.stat.stime)
				const totalDelta = (endTotal || 0) - (startTotal || 0)
				const cpuPercent = totalDelta > 0 ? Math.round((procDelta / totalDelta) * 100) : 0
				const pageSize = 4096
				const rssMB = (end.stat.rssPages * pageSize) / 1024 / 1024
				totalFfmpegMB += rssMB

				const pmeta = end.meta
				console.log(
					`[FFMPEG-RESOURCE] pid=${pmeta.pid} purpose=${pmeta.purpose || 'unknown'} rssMB=${rssMB.toFixed(1)} cpuPercent=${cpuPercent} elapsed=${Math.round((Date.now() - (pmeta.startedAt || Date.now())) / 1000)}s job=${pmeta.jobId || 'unknown'} video=${pmeta.videoId || 'unknown'} timestamp=${nowIso()}${formatExtra(extra)}`
				)
			}
		} else {
			// Fallback: non-Linux platforms - only sample RSS via /proc if available
			for (const pmeta of processes) {
				try {
					const statPath = `/proc/${pmeta.pid}/stat`
					const stat = require('fs').readFileSync(statPath, 'utf8')
					const fields = stat.split(/\s+/)
					const rssPages = Number(fields[23] || 0)
					const pageSize = process.platform === 'linux' ? 4096 : 0
					if (rssPages && pageSize) {
						const rssMB = (rssPages * pageSize) / 1024 / 1024
						totalFfmpegMB += rssMB
						console.log(
							`[FFMPEG-RESOURCE] pid=${pmeta.pid} purpose=${pmeta.purpose || 'unknown'} rssMB=${rssMB.toFixed(1)} cpuPercent=unknown elapsed=${Math.round((Date.now() - (pmeta.startedAt || Date.now())) / 1000)}s job=${pmeta.jobId || 'unknown'} video=${pmeta.videoId || 'unknown'} timestamp=${nowIso()}${formatExtra(extra)}`
						)
					}
				} catch (e) {
					// ignore per-process read failures
				}
			}
		}

		const nodeMem = process.memoryUsage()
		const nodeRSSMB = (nodeMem.rss / 1024 / 1024).toFixed(1)
		const totalRSSMB = (Number(nodeRSSMB) + totalFfmpegMB).toFixed(1)

		console.log(
			`[PROCESS-TOTAL] nodeRSSMB=${nodeRSSMB} ffmpegRSSMB=${totalFfmpegMB.toFixed(1)} totalRSSMB=${totalRSSMB} ffmpegCPUPercent=unknown activeFfmpeg=${activeFfmpegCount} timestamp=${nowIso()}${formatExtra(extra)}`
		)
	} catch (error) {
		console.log(
			`[PROCESS-TOTAL] nodeRSSMB=unknown ffmpegRSSMB=unknown totalRSSMB=unknown ffmpegCPUPercent=unknown activeFfmpeg=${activeFfmpegCount} timestamp=${nowIso()}${formatExtra(extra)}`
		)
	}
}

