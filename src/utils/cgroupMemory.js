/**
 * cgroup Memory Detection & Diagnostics
 *
 * On containerized platforms (Render, Docker, Kubernetes), the actual service
 * memory limit may be set via cgroups, not the host's total RAM. This utility
 * detects and reads the container memory limit and current usage from the
 * cgroup filesystem, falling back to system memory if cgroups are unavailable.
 *
 * Supports:
 * - cgroup v2: /sys/fs/cgroup/memory.max, memory.current
 * - cgroup v1: /sys/fs/cgroup/memory/memory.limit_in_bytes, memory.usage_in_bytes
 *
 * All functions return values safely; never throw or crash the worker.
 */

import fs from 'fs'
import path from 'path'
import os from 'os'

/**
 * Safely read a cgroup file, returning the numeric value or null.
 * Gracefully handles missing files, permission errors, unparseable content.
 */
const readCgroupFile = (filePath) => {
	try {
		if (!fs.existsSync(filePath)) {
			return null
		}
		const content = fs.readFileSync(filePath, 'utf8').trim()
		const value = Number(content)
		if (!Number.isFinite(value) || value < 0) {
			return null
		}
		return value
	} catch (error) {
		// Silently ignore permission errors, ENOENT, parse errors, etc.
		return null
	}
}

/**
 * Detects the cgroup version by checking for v2 unified hierarchy.
 * Returns 'v2', 'v1', or 'unknown'.
 */
const detectCgroupVersion = () => {
	try {
		// cgroup v2 unified: /sys/fs/cgroup/memory.max exists
		if (fs.existsSync('/sys/fs/cgroup/memory.max')) {
			return 'v2'
		}
		// cgroup v1: /sys/fs/cgroup/memory/ directory exists
		if (fs.existsSync('/sys/fs/cgroup/memory')) {
			return 'v1'
		}
	} catch {
		// Ignore errors during detection
	}
	return 'unknown'
}

/**
 * Reads cgroup v2 memory information.
 * Returns { limitBytes, usageBytes } or null if unavailable.
 */
const getCgroupV2Memory = () => {
	const cgroupRoot = '/sys/fs/cgroup'

	// In cgroup v2, memory.max is the limit (can be "max" for unlimited)
	const limitFile = path.join(cgroupRoot, 'memory.max')
	const usageFile = path.join(cgroupRoot, 'memory.current')

	try {
		let limitValue = null

		// Read memory.max
		if (fs.existsSync(limitFile)) {
			const limitContent = fs.readFileSync(limitFile, 'utf8').trim()
			if (limitContent === 'max' || limitContent === '') {
				// Unlimited or not set; return null
				limitValue = null
			} else {
				limitValue = Number(limitContent)
				if (!Number.isFinite(limitValue) || limitValue <= 0) {
					limitValue = null
				}
			}
		}

		// Read memory.current (always a number)
		const usageBytes = readCgroupFile(usageFile)

		if (limitValue !== null && usageBytes !== null) {
			return { limitBytes: limitValue, usageBytes }
		}
	} catch (error) {
		// Silently ignore
	}

	return null
}

/**
 * Reads cgroup v1 memory information.
 * Returns { limitBytes, usageBytes } or null if unavailable.
 */
const getCgroupV1Memory = () => {
	const cgroupRoot = '/sys/fs/cgroup/memory'

	const limitFile = path.join(cgroupRoot, 'memory.limit_in_bytes')
	const usageFile = path.join(cgroupRoot, 'memory.usage_in_bytes')

	try {
		const limitBytes = readCgroupFile(limitFile)
		const usageBytes = readCgroupFile(usageFile)

		if (limitBytes !== null && usageBytes !== null) {
			// cgroup v1 often returns 9223372036854771712 for unlimited
			const CGROUP_V1_UNLIMITED = 9223372036854771712
			if (limitBytes > 0 && limitBytes < CGROUP_V1_UNLIMITED) {
				return { limitBytes, usageBytes }
			}
		}
	} catch (error) {
		// Silently ignore
	}

	return null
}

/**
 * Attempts to read container memory limit and usage from cgroups.
 * Falls back to process RSS for usage if cgroup limit isn't available.
 *
 * Returns:
 * {
 *   limitBytes: number | null,    // Container memory limit in bytes
 *   usageBytes: number | null,    // Current cgroup memory usage
 *   processMB: number,            // Node process RSS in MB
 *   source: 'cgroup-v2' | 'cgroup-v1' | 'process-rss-only' | 'unavailable'
 * }
 */
export const getContainerMemory = () => {
	// Try to detect and read cgroup information
	const cgroupVersion = detectCgroupVersion()

	let cgroupData = null

	if (cgroupVersion === 'v2') {
		cgroupData = getCgroupV2Memory()
	} else if (cgroupVersion === 'v1') {
		cgroupData = getCgroupV1Memory()
	}

	// Always get process RSS as a backup/additional info
	const processMem = process.memoryUsage()
	const processMB = (processMem.rss / 1024 / 1024).toFixed(1)

	if (cgroupData && cgroupData.limitBytes && cgroupData.usageBytes) {
		return {
			limitBytes: cgroupData.limitBytes,
			usageBytes: cgroupData.usageBytes,
			processMB: Number(processMB),
			source: cgroupVersion,
		}
	}

	// Cgroup data unavailable
	return {
		limitBytes: null,
		usageBytes: null,
		processMB: Number(processMB),
		source: 'unavailable',
	}
}

/**
 * Formats container memory info into a readable snapshot object.
 *
 * If cgroup data is available:
 * {
 *   limitMB: number,
 *   usageMB: number,
 *   availableMB: number,
 *   usagePercent: number (0-100),
 *   processMB: number
 * }
 *
 * If cgroup data is unavailable:
 * {
 *   limitMB: 'unknown',
 *   usageMB: 'unknown',
 *   availableMB: 'unknown',
 *   usagePercent: 'unknown',
 *   processMB: number
 * }
 */
export const getContainerMemorySnapshot = () => {
	const container = getContainerMemory()

	if (container.limitBytes && container.usageBytes) {
		const limitMB = Math.round(container.limitBytes / 1024 / 1024)
		const usageMB = Math.round(container.usageBytes / 1024 / 1024)
		const availableMB = Math.max(0, limitMB - usageMB)
		const usagePercent = Math.round((container.usageBytes / container.limitBytes) * 100)

		return {
			limitMB,
			usageMB,
			availableMB,
			usagePercent,
			processMB: container.processMB,
			source: container.source,
		}
	}

	// Cgroup unavailable; return unknown but include process info
	return {
		limitMB: 'unknown',
		usageMB: 'unknown',
		availableMB: 'unknown',
		usagePercent: 'unknown',
		processMB: container.processMB,
		source: 'unavailable',
	}
}

/**
 * Formats container memory data into a compact diagnostic log string.
 *
 * If cgroup data available:
 *   "[CONTAINER-MEMORY] limitMB=512 usageMB=125 availableMB=387 usagePercent=24 processMB=45.2 source=cgroup-v2"
 *
 * If unavailable:
 *   "[CONTAINER-MEMORY] limitMB=unknown usageMB=unknown availableMB=unknown usagePercent=unknown processMB=45.2 source=unavailable"
 */
export const formatContainerMemoryLog = () => {
	const snapshot = getContainerMemorySnapshot()
	const parts = [
		`limitMB=${snapshot.limitMB}`,
		`usageMB=${snapshot.usageMB}`,
		`availableMB=${snapshot.availableMB}`,
		`usagePercent=${snapshot.usagePercent}`,
		`processMB=${snapshot.processMB}`,
		`source=${snapshot.source}`,
	]
	return `[CONTAINER-MEMORY] ${parts.join(' ')}`
}

export default {
	getContainerMemory,
	getContainerMemorySnapshot,
	formatContainerMemoryLog,
	detectCgroupVersion,
}
