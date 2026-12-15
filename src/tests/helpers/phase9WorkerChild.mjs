const kind = process.argv[2]
const entries = {
	transcode: '../../workers/transcodeWorker.js',
	cleanup: '../../workers/videoCleanupWorker.js',
	category: '../../workers/categoryVelocityWorker.js',
}
const entry = entries[kind]
if (!entry) throw new Error('Unknown Phase 9 worker kind')

const worker = await import(new URL(entry, import.meta.url).href)
process.on('message', async (message) => {
	if (message !== 'shutdown') return
	try {
		await worker.shutdown('PHASE9_TEST')
	} catch (error) {
		console.error(`[phase9-worker-child] shutdown failed: ${error?.message || String(error)}`)
		process.exitCode = 1
	}
})
