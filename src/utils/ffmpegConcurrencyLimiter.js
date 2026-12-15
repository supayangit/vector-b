/**
 * FFmpeg Concurrency Limiter
 * 
 * Ensures only one FFmpeg process runs at a time across the entire video
 * processing pipeline. This prevents OOM failures by serializing:
 * - HLS variant transcoding (480p, 360p, 240p, 144p)
 * - Poster keyframe extraction (default, frame_25, frame_50, frame_75)
 * - Sprite sheet generation
 * 
 * Architecture:
 * BullMQ concurrency = 1 (one job per worker)
 *   └─> FFmpeg limiter = 1 (one child process at a time)
 *       ├─> HLS transcodeVariant(480p)
 *       ├─> HLS transcodeVariant(360p)
 *       ├─> Poster captureFrame(default)
 *       ├─> Poster captureFrame(frame_25)
 *       ├─> Sprite generateSpriteSheet()
 *       └─> ... etc
 * 
 * Only one FFmpeg child process will actually execute at any given moment,
 * even though multiple requests may be queued.
 */

/**
 * Global limiter instance - shared across all FFmpeg operations in this worker.
 */
let globalLimiter = null

/**
 * Get or create the shared FFmpeg concurrency limiter for this worker.
 */
const getLimiter = () => {
	if (!globalLimiter) {
		globalLimiter = new FfmpegLimiter()
	}
	return globalLimiter
}

/**
 * FFmpeg operation limiter - ensures only 1 FFmpeg process runs at a time.
 */
class FfmpegLimiter {
	constructor(maxConcurrent = 1) {
		this.maxConcurrent = maxConcurrent
		this.activeCount = 0
		this.queue = [] // { fn, resolve, reject, metadata }
	}

	/**
	 * Acquire a slot to run an FFmpeg operation.
	 * 
	 * @param {Function} fn - Async function that spawns and manages an FFmpeg process
	 * @param {Object} metadata - Optional metadata for logging (videoId, jobId, purpose, etc.)
	 * @returns {Promise} - Resolves when FFmpeg operation completes (success or error)
	 */
	async acquire(fn, metadata = {}) {
		return new Promise((resolve, reject) => {
			const task = { fn, resolve, reject, metadata, queuedAt: Date.now() }
			this.queue.push(task)
			this._tryRun()
		})
	}

	/**
	 * Process the next queued FFmpeg operation if a slot is available.
	 * @private
	 */
	_tryRun() {
		if (this.activeCount >= this.maxConcurrent || this.queue.length === 0) {
			return
		}

		const task = this.queue.shift()
		this.activeCount++

		const { fn, resolve, reject, metadata } = task
		const waitMs = Date.now() - task.queuedAt

		if (metadata.videoId || metadata.purpose) {
			console.log(
				`[FFMPEG-LIMITER] starting queued operation ` +
				`video=${metadata.videoId || 'unknown'} ` +
				`job=${metadata.jobId || 'unknown'} ` +
				`purpose=${metadata.purpose || 'unknown'} ` +
				`waitMs=${waitMs} ` +
				`queueLength=${this.queue.length} ` +
				`timestamp=${new Date().toISOString()}`
			)
		}

		Promise.resolve()
			.then(() => fn())
			.then((result) => {
				this.activeCount--
				if (metadata.videoId || metadata.purpose) {
					console.log(
						`[FFMPEG-LIMITER] completed operation ` +
						`video=${metadata.videoId || 'unknown'} ` +
						`job=${metadata.jobId || 'unknown'} ` +
						`purpose=${metadata.purpose || 'unknown'} ` +
						`queueLength=${this.queue.length} ` +
						`timestamp=${new Date().toISOString()}`
					)
				}
				resolve(result)
				this._tryRun()
			})
			.catch((error) => {
				this.activeCount--
				if (metadata.videoId || metadata.purpose) {
					console.error(
						`[FFMPEG-LIMITER] failed operation ` +
						`video=${metadata.videoId || 'unknown'} ` +
						`job=${metadata.jobId || 'unknown'} ` +
						`purpose=${metadata.purpose || 'unknown'} ` +
						`error=${error?.message || String(error)} ` +
						`queueLength=${this.queue.length} ` +
						`timestamp=${new Date().toISOString()}`
					)
				}
				reject(error)
				this._tryRun()
			})
	}

	/**
	 * Get current queue statistics for diagnostics.
	 */
	getStats() {
		return {
			activeCount: this.activeCount,
			maxConcurrent: this.maxConcurrent,
			queueLength: this.queue.length,
			totalQueued: this.queue.length + this.activeCount,
		}
	}

	/**
	 * Clear the queue (used on error/abort).
	 */
	clear() {
		// Reject every queued task so callers awaiting acquire() are not left
		// pending indefinitely. Keep the currently running task untouched.
		const queued = this.queue.splice(0, this.queue.length)
		for (const task of queued) {
			try {
				task.reject(new Error('FFMPEG-LIMITER: operation aborted'))
			} catch (e) {
				// ignore per-task rejection failures
			}
		}
		return queued.length
	}
}

export { getLimiter, FfmpegLimiter }
