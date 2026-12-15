// Local disk cleanup utility — Milestone 3
//
// Removes staging files/directories once their contents have been safely
// pushed to cloud storage, so the app server doesn't slowly fill its disk
// with HLS renditions and poster frames that now live on the CDN.

import fs from 'fs'
import path from 'path'

/**
 * Deletes every path given, whether it's a single file or a whole
 * directory (removed recursively). Missing paths are silently skipped -
 * cleanup can run after a partial pipeline failure where not everything
 * was created, and that's not itself an error worth surfacing.
 *
 * @param {string | string[]} paths
 */
export const cleanupStagingFiles = (paths = []) => {
	const targets = Array.isArray(paths) ? paths : [paths]

	for (const targetPath of targets) {
		if (!targetPath || !fs.existsSync(targetPath)) continue

		try {
			const stats = fs.statSync(targetPath)
			if (stats.isDirectory()) {
				fs.rmSync(targetPath, { recursive: true, force: true })
			} else {
				fs.unlinkSync(targetPath)
			}
		} catch (error) {
			console.error(`[cleanup] Failed to remove ${targetPath}:`, error.message)
		}
	}
}

/**
 * True only when `targetPath` resolves STRICTLY INSIDE `rootDir` (and is not
 * the root itself). Used as a traversal guard before any admin-triggered
 * deletion: cleanup targets are always derived server-side from a validated
 * videoId, never from client-supplied strings.
 */
export const isPathInsideRoot = (targetPath, rootDir) => {
	if (!targetPath || !rootDir) return false
	const resolvedTarget = path.resolve(String(targetPath))
	const resolvedRoot = path.resolve(String(rootDir))
	// Equality is refused as well — the upload root itself is never a target.
	if (resolvedTarget === resolvedRoot) return false
	return resolvedTarget.startsWith(resolvedRoot + path.sep)
}

/**
 * Deletes one file or directory tree AFTER verifying it lives inside
 * `rootDir`. Idempotent by contract: a missing path is reported as
 * { status: 'missing' } (already clean / success), never as an error.
 * Throws on traversal attempts and unexpected fs errors.
 *
 * @param {string} targetPath
 * @param {{ rootDir: string }} options
 * @returns {{ status: 'deleted'|'missing', bytes?: number, wasDirectory?: boolean }}
 */
export const removePathSafe = (targetPath, { rootDir }) => {
	if (!targetPath) return { status: 'missing' }
	if (!isPathInsideRoot(targetPath, rootDir)) {
		throw new Error('Refusing to delete a path outside the upload root')
	}

	if (!fs.existsSync(targetPath)) return { status: 'missing' }

	const stats = fs.statSync(targetPath)
	if (stats.isDirectory()) {
		fs.rmSync(targetPath, { recursive: true, force: true })
		return { status: 'deleted', bytes: 0, wasDirectory: true }
	}

	fs.unlinkSync(targetPath)
	return { status: 'deleted', bytes: stats.size, wasDirectory: false }
}

export default { cleanupStagingFiles, isPathInsideRoot, removePathSafe }