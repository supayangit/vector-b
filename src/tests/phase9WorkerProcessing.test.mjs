import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import IORedis from 'ioredis'
import { Queue } from 'bullmq'
import ffmpegPath from 'ffmpeg-static'
import { createPgFixtures } from './helpers/pgFixtures.mjs'
import { getVideoById } from '../repositories/videoRepository.js'
import { generateId } from '../utils/id.js'
import { GUEST_CATEGORY_RAIL_KEY } from '../services/recommendation/recommendationCache.js'
import { sanitizeSensitiveOutput } from '../utils/sanitizeSensitiveOutput.js'

const execFileAsync = promisify(execFile)
const root = fileURLToPath(new URL('../..', import.meta.url))
const preload = new URL('./helpers/phase9WorkerChildPreload.mjs', import.meta.url).href
const workerChild = fileURLToPath(new URL('./helpers/phase9WorkerChild.mjs', import.meta.url))
const memuraiPath = 'C:\\Program Files\\Memurai\\memurai.exe'
const timeout = (promise, ms, label) => new Promise((resolve, reject) => {
	const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
	promise.then((value) => { clearTimeout(timer); resolve(value) }, (error) => { clearTimeout(timer); reject(error) })
})
const skipTranscode = process.argv.includes('--skip-transcode')
const skipCleanupSuccess = process.argv.includes('--skip-cleanup-success')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const safeOutput = (state) => sanitizeSensitiveOutput(state.output).slice(-6000)

const reservePort = async () => {
	const server = net.createServer()
	await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve()))
	const port = server.address().port
	await new Promise((resolve) => server.close(resolve))
	return port
}

const pingPort = (port) => new Promise((resolve) => {
	const socket = net.createConnection({ host: '127.0.0.1', port })
	let response = ''
	const done = (okay) => { socket.destroy(); resolve(okay) }
	socket.setTimeout(500)
	socket.once('connect', () => socket.write('*1\r\n$4\r\nPING\r\n'))
	socket.on('data', (chunk) => {
		response += chunk.toString()
		if (response.includes('+PONG')) done(true)
	})
	socket.once('error', () => done(false))
	socket.once('timeout', () => done(false))
})

const stopExternalProcess = async (child) => {
	if (child.exitCode !== null) return
	child.kill('SIGTERM')
	await Promise.race([new Promise((resolve) => child.once('close', resolve)), sleep(5000)])
	if (child.exitCode === null) {
		child.kill('SIGKILL')
		await Promise.race([new Promise((resolve) => child.once('close', resolve)), sleep(5000)])
	}
}

const startMemurai = async () => {
	assert.equal(await fs.stat(memuraiPath).then(() => true, () => false), true, 'Memurai binary is installed')
	const port = await reservePort()
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phase9-memurai-'))
	const child = spawn(memuraiPath, [
		'--port', String(port), '--bind', '127.0.0.1', '--protected-mode', 'yes',
		'--save', '', '--appendonly', 'no', '--dir', tempDir, '--loglevel', 'warning',
	], { cwd: tempDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
	let output = ''
	child.stdout.on('data', (chunk) => { output += chunk.toString() })
	child.stderr.on('data', (chunk) => { output += chunk.toString() })
	try {
		await timeout((async () => {
			for (;;) {
				if (child.exitCode !== null) throw new Error(`isolated Redis exited early: ${sanitizeSensitiveOutput(output)}`)
				if (await pingPort(port)) return
				await sleep(100)
			}
		})(), 30000, 'isolated Redis readiness')
		const probe = new IORedis({ host: '127.0.0.1', port, connectTimeout: 1000, maxRetriesPerRequest: 1 })
		probe.on('error', () => {})
		assert.equal(await probe.ping(), 'PONG')
		await probe.quit()
		return { child, port, tempDir, output }
	} catch (error) {
		await stopExternalProcess(child)
		await fs.rm(tempDir, { recursive: true, force: true })
		throw new Error(`${error.message}; isolated Redis output: ${sanitizeSensitiveOutput(output)}`)
	}
}

const createWorkerEnv = (port, extra = {}) => ({
	...process.env,
	NODE_ENV: 'development',
	REDIS_URL: `redis://127.0.0.1:${port}`,
	AWS_REGION: '',
	AWS_ACCESS_KEY_ID: '',
	AWS_SECRET_ACCESS_KEY: '',
	S3_ENDPOINT: '',
	S3_BUCKET_NAME: '',
	CDN_BASE_URL: '',
	DELETE_LOCAL_RAW_AFTER_PROCESSING: 'false',
	WORKER_SHUTDOWN_TIMEOUT_MS: '15000',
	...extra,
})

const spawnWorker = (kind, port, extraEnv = {}) => {
	const child = fork(workerChild, [kind], {
		cwd: root,
		env: createWorkerEnv(port, extraEnv),
		windowsHide: true,
		execArgv: ['--import', preload],
		silent: true,
	})
	const state = { child, output: '' }
	child.stdout.on('data', (chunk) => { state.output += chunk.toString() })
	child.stderr.on('data', (chunk) => { state.output += chunk.toString() })
	state.waitFor = async (pattern, ms = 25000) => timeout(new Promise((resolve, reject) => {
		const check = () => {
			if (pattern.test(state.output)) return resolve()
			if (child.exitCode !== null) return reject(new Error(`${kind} worker exited before readiness: ${safeOutput(state)}`))
			setTimeout(check, 50)
		}
		check()
	}), ms, `${kind} worker startup`)
	state.stop = async () => {
		if (child.exitCode !== null) return child.exitCode
		child.send('shutdown')
		const code = await timeout(new Promise((resolve) => child.once('close', resolve)), 20000, `${kind} graceful shutdown`)
		assert.equal(code, 0, `${kind} worker exit code; output:\n${safeOutput(state)}`)
		assert.match(state.output, /shutdown complete|Shutdown complete/)
		assert.match(state.output, /\[phase9-worker-probe\] poolEndCalls=1/)
		const clientLine = state.output.match(/redisClientStates=([^\r\n]*)/)
		assert.ok(clientLine, `${kind} worker must report Redis client closure; output:\n${safeOutput(state)}`)
		assert.ok(clientLine[1] === 'none' || clientLine[1].split(',').every((status) => status.startsWith('end@')), `${kind} Redis clients remained open: ${clientLine[1]}\n${safeOutput(state)}`)
		return code
	}
	return state
}

const makeQueue = async (name, port) => {
	const connection = new IORedis({ host: '127.0.0.1', port, maxRetriesPerRequest: null })
	const queue = new Queue(name, { connection })
	await queue.waitUntilReady()
	return {
		queue,
		close: async () => {
			await queue.close()
			if (connection.status === 'ready') await connection.quit()
			else if (connection.status !== 'end') connection.disconnect()
		},
	}
}

const waitForJob = async (queue, id, ms = 90000) => timeout((async () => {
	for (;;) {
		const job = await queue.getJob(id)
		if (job) {
			const state = await job.getState()
			const attempts = Number(job.opts?.attempts || 1)
			if (state === 'completed' || (state === 'failed' && job.attemptsMade >= attempts)) return { job, state }
		}
		await sleep(200)
	}
})(), ms, `job ${id}`)

const makeS3Mock = async () => {
	const calls = []
	const server = http.createServer(async (request, response) => {
		const url = new URL(request.url, 'http://127.0.0.1')
		if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
			const prefix = url.searchParams.get('prefix') || ''
			const key = `${prefix}/phase9-marker-object`
			calls.push({ kind: 'list', prefix })
			response.writeHead(200, { 'content-type': 'application/xml' })
			response.end(`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>phase9-isolated</Name><Prefix>${prefix}</Prefix><KeyCount>1</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>&quot;marker&quot;</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents></ListBucketResult>`)
			return
		}
		if (request.method === 'POST' && url.searchParams.has('delete')) {
			let body = ''
			for await (const chunk of request) body += chunk.toString()
			const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1])
			const lastListedPrefix = [...calls].reverse().find((call) => call.kind === 'list')?.prefix || ''
			const failing = Boolean(globalThis.__phase9CleanupFailId && lastListedPrefix.includes(globalThis.__phase9CleanupFailId))
			calls.push({ kind: 'delete', keys, failing })
			if (failing) {
				response.writeHead(500, { 'content-type': 'application/xml' })
				response.end('<?xml version="1.0"?><Error><Code>InternalError</Code><Message>phase9 marker mock rejection</Message></Error>')
			} else {
				response.writeHead(200, { 'content-type': 'application/xml' })
				response.end(`<?xml version="1.0"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Deleted><Key>${keys[0]}</Key></Deleted></DeleteResult>`)
			}
			return
		}
		response.writeHead(400)
		response.end('unsupported isolated storage request')
	})
	await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve()))
	return { server, port: server.address().port, calls }
}

const makeLocalArtifacts = async (videoId) => {
	const rawRoot = path.join(root, 'uploads', 'raw')
	const hlsDir = path.join(root, 'uploads', 'hls', videoId)
	const postersDir = path.join(root, 'uploads', 'posters', videoId)
	const rawName = `phase9-${videoId}.marker`
	const rawPath = path.join(rawRoot, rawName)
	await fs.mkdir(rawRoot, { recursive: true })
	await fs.mkdir(hlsDir, { recursive: true })
	await fs.mkdir(postersDir, { recursive: true })
	await Promise.all([
		fs.writeFile(rawPath, 'phase9 marker raw object'),
		fs.writeFile(path.join(hlsDir, 'phase9-marker.ts'), 'phase9 marker hls object'),
		fs.writeFile(path.join(postersDir, 'phase9-marker.jpg'), 'phase9 marker poster object'),
	])
	return { rawPath, rawName, hlsDir, postersDir }
}

const awaitChildClose = async (child) => {
	if (child.exitCode !== null) return
	child.kill('SIGTERM')
	await Promise.race([new Promise((resolve) => child.once('close', resolve)), sleep(5000)])
	if (child.exitCode === null) child.kill('SIGKILL')
}

const isolated = await startMemurai()
const fixtures = createPgFixtures('phase9-workers')
const resources = { queues: [], workers: [], servers: [] }
let sourcePath = null
const localArtifactPaths = []
globalThis.__phase9CleanupFailId = null

try {
	const owner = await fixtures.user({ name: 'worker marker owner' })

	// Transcode: one complete HLS pipeline, then a missing-source failure with one retry.
	if (!skipTranscode) {
	const ffmpegFixture = path.join(os.tmpdir(), `phase9-${generateId()}.mp4`)
	sourcePath = ffmpegFixture
	await execFileAsync(ffmpegPath, [
		'-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=12:d=1',
		'-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100', '-shortest', '-c:v', 'libx264',
		'-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', ffmpegFixture,
	], { timeout: 20000 })
	const transcodeVideo = await fixtures.video(owner._id, { title: 'transcode marker', status: 'processing' })
	const failedTranscodeVideo = await fixtures.video(owner._id, { title: 'transcode retry marker', status: 'processing' })
	for (const videoId of [transcodeVideo._id, failedTranscodeVideo._id]) {
		localArtifactPaths.push(path.join(root, 'uploads', 'hls', videoId), path.join(root, 'uploads', 'posters', videoId))
	}
	const transcodeWorker = spawnWorker('transcode', isolated.port)
	resources.workers.push(transcodeWorker)
	await transcodeWorker.waitFor(/\[TranscodeWorker\] Worker ready/)
	const transcodeQueue = await makeQueue('video-processing-queue', isolated.port)
	resources.queues.push(transcodeQueue)
	const successJob = await transcodeQueue.queue.add('transcode-hls', { videoId: transcodeVideo._id, rawFilePath: ffmpegFixture }, { jobId: `phase9-success-${generateId()}`, attempts: 1 })
	const successResult = await waitForJob(transcodeQueue.queue, successJob.id)
	assert.equal(successResult.state, 'completed', `transcode success job; worker output:\n${safeOutput(transcodeWorker)}`)
	const processed = await getVideoById(transcodeVideo._id)
	assert.equal(processed.status, 'ready')
	assert.ok(processed.hlsMasterUrl?.includes(`/uploads/hls/${transcodeVideo._id}/master.m3u8`))
	assert.ok(processed.resolutionsAvailable.includes('144p'))
	assert.equal(processed.mediaWidth, 160)
	assert.ok(processed.generatedThumbnails.length > 0)
	assert.equal(await fs.stat(path.join(root, 'uploads', 'hls', transcodeVideo._id, 'master.m3u8')).then(() => true), true)
	const failureJob = await transcodeQueue.queue.add('transcode-hls', { videoId: failedTranscodeVideo._id, rawFilePath: `${ffmpegFixture}.missing` }, { jobId: `phase9-failure-${generateId()}`, attempts: 2, backoff: { type: 'fixed', delay: 100 } })
	const failureResult = await waitForJob(transcodeQueue.queue, failureJob.id)
	assert.equal(failureResult.state, 'failed')
	assert.equal(failureResult.job.attemptsMade, 2)
	assert.equal((await getVideoById(failedTranscodeVideo._id)).status, 'failed')
	await transcodeWorker.stop()
	console.log('Phase 9 transcode worker: success metadata/HLS, 2-attempt failure, and shutdown/pool close passed.')
	}

	// Cleanup: all storage traffic is directed to this loopback S3 protocol mock.
	const s3Mock = await makeS3Mock()
	resources.servers.push(s3Mock.server)
	const cleanupWorker = spawnWorker('cleanup', isolated.port, {
		AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'phase9-test-access', AWS_SECRET_ACCESS_KEY: 'phase9-test-secret',
		S3_ENDPOINT: `http://127.0.0.1:${s3Mock.port}`, S3_BUCKET_NAME: 'phase9-isolated', CDN_BASE_URL: 'http://local.invalid',
	})
	resources.workers.push(cleanupWorker)
	await cleanupWorker.waitFor(/Listening on queue video-cleanup-queue/)
	const cleanupQueue = await makeQueue('video-cleanup-queue', isolated.port)
	resources.queues.push(cleanupQueue)
	if (!skipCleanupSuccess) {
	const cleanupSuccess = await fixtures.video(owner._id, { title: 'cleanup success marker', status: 'ready' })
	const cleanupSuccessArtifacts = await makeLocalArtifacts(cleanupSuccess._id)
	localArtifactPaths.push(cleanupSuccessArtifacts.rawPath, cleanupSuccessArtifacts.hlsDir, cleanupSuccessArtifacts.postersDir)
	await (await import('../repositories/videoRepository.js')).updateVideoFields(cleanupSuccess._id, { rawFileUrl: `/uploads/raw/${cleanupSuccessArtifacts.rawName}` })
	const cleanupSuccessJob = await cleanupQueue.queue.add('delete-video-storage', { videoId: cleanupSuccess._id }, { jobId: `phase9-clean-${generateId()}`, attempts: 1 })
	const cleanupSuccessResult = await waitForJob(cleanupQueue.queue, cleanupSuccessJob.id)
	assert.equal(cleanupSuccessResult.state, 'completed', `cleanup success job; worker output:\n${safeOutput(cleanupWorker)}`)
	assert.equal(await getVideoById(cleanupSuccess._id), undefined)
	for (const file of [cleanupSuccessArtifacts.rawPath, cleanupSuccessArtifacts.hlsDir, cleanupSuccessArtifacts.postersDir]) {
		assert.equal(await fs.stat(file).then(() => true, () => false), false, `marker storage removed: ${path.basename(file)}`)
	}
	await cleanupWorker.stop()
	console.log('Phase 9 cleanup worker success: marker local/cloud deletion, transactional row deletion, and shutdown/pool close passed.')
	}

	const cleanupFailureWorker = skipCleanupSuccess ? cleanupWorker : spawnWorker('cleanup', isolated.port, {
		AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'phase9-test-access', AWS_SECRET_ACCESS_KEY: 'phase9-test-secret',
		S3_ENDPOINT: `http://127.0.0.1:${s3Mock.port}`, S3_BUCKET_NAME: 'phase9-isolated', CDN_BASE_URL: 'http://local.invalid',
	})
	if (!skipCleanupSuccess) {
		resources.workers.push(cleanupFailureWorker)
		await cleanupFailureWorker.waitFor(/Listening on queue video-cleanup-queue/)
	}

	const cleanupFailure = await fixtures.video(owner._id, { title: 'cleanup failure marker', status: 'ready' })
	const cleanupFailureArtifacts = await makeLocalArtifacts(cleanupFailure._id)
	localArtifactPaths.push(cleanupFailureArtifacts.rawPath, cleanupFailureArtifacts.hlsDir, cleanupFailureArtifacts.postersDir)
	await (await import('../repositories/videoRepository.js')).updateVideoFields(cleanupFailure._id, { rawFileUrl: `/uploads/raw/${cleanupFailureArtifacts.rawName}` })
	globalThis.__phase9CleanupFailId = cleanupFailure._id
	const cleanupFailureJob = await cleanupQueue.queue.add('delete-video-storage', { videoId: cleanupFailure._id }, { jobId: `phase9-clean-fail-${generateId()}`, attempts: 2, backoff: { type: 'fixed', delay: 100 } })
	const cleanupFailureResult = await waitForJob(cleanupQueue.queue, cleanupFailureJob.id)
	assert.equal(cleanupFailureResult.state, 'failed', `cleanup failure did not retry/fail; calls=${sanitizeSensitiveOutput(JSON.stringify(s3Mock.calls))} result=${sanitizeSensitiveOutput(JSON.stringify(cleanupFailureResult.job.returnvalue))}`)
	assert.equal(cleanupFailureResult.job.attemptsMade, 2)
	const preserved = await getVideoById(cleanupFailure._id)
	assert.equal(preserved.deletionStatus, 'purge_failed')
	assert.equal(preserved.storageCleanupStatus, 'partial')
	assert.ok(s3Mock.calls.filter((call) => call.kind === 'delete' && call.failing).length >= 2)
	assert.ok(s3Mock.calls.every((call) => call.kind !== 'list' || call.prefix.startsWith('videos/')))
	await cleanupFailureWorker.stop()
	console.log('Phase 9 cleanup worker: marker local/cloud deletion, transactional row deletion, persisted failure, 2 attempts, and shutdown/pool close passed.')

	// Category velocity: run a real repeatable job on isolated Redis and verify PG-derived output.
	const category = await fixtures.category({ name: 'velocity marker', isActive: true })
	const categoryVideo = await fixtures.video(owner._id, { title: 'velocity marker video', status: 'published', categoryIds: [category._id] })
	await fixtures.watchHistory(owner._id, categoryVideo._id, { watchedAt: new Date(), duration: 10, progress: 10 })
	const categoryWorker = spawnWorker('category', isolated.port)
	resources.workers.push(categoryWorker)
	await categoryWorker.waitFor(/repeatable job registered queue=category-velocity-queue/)
	const categoryQueue = await makeQueue('category-velocity-queue', isolated.port)
	resources.queues.push(categoryQueue)
	const scheduled = await categoryQueue.queue.add('calculate-category-velocity', { marker: 'phase9-scheduled' }, { repeat: { every: 1000 }, attempts: 1 })
	const categoryResult = await waitForJob(categoryQueue.queue, scheduled.id, 30000)
	assert.equal(categoryResult.state, 'completed', `scheduled category job; worker output:\n${safeOutput(categoryWorker)}`)
	const categoryClient = new IORedis({ host: '127.0.0.1', port: isolated.port, maxRetriesPerRequest: 1 })
	const rail = JSON.parse(await categoryClient.get(GUEST_CATEGORY_RAIL_KEY))
	const markerRailItem = rail.categories.find((entry) => entry.id === category._id)
	assert.ok(markerRailItem, 'category worker published the PostgreSQL marker category')
	assert.equal(markerRailItem.recentViewCount, 1)
	await categoryQueue.queue.removeRepeatable('calculate-category-velocity', { every: 1000 })
	await categoryClient.quit()
	await categoryWorker.stop()
	console.log('Phase 9 category worker: repeatable execution, PostgreSQL watch-history aggregation, Redis publish, and shutdown/pool close passed.')

	// Inject a single repository failure to verify BullMQ error/retry handling without changing worker code.
	const failingCategoryWorker = spawnWorker('category', isolated.port, { PHASE9_INJECT_CATEGORY_FAILURE: '1' })
	resources.workers.push(failingCategoryWorker)
	await failingCategoryWorker.waitFor(/repeatable job registered queue=category-velocity-queue/)
	const failedScheduled = await categoryQueue.queue.add('calculate-category-velocity', { marker: 'phase9-error' }, { repeat: { every: 1000 }, attempts: 2, backoff: { type: 'fixed', delay: 100 } })
	const categoryFailureResult = await waitForJob(categoryQueue.queue, failedScheduled.id, 30000)
	assert.equal(categoryFailureResult.state, 'failed')
	assert.equal(categoryFailureResult.job.attemptsMade, 2)
	assert.match(failingCategoryWorker.output, /phase9 injected category aggregation failure/)
	await categoryQueue.queue.removeRepeatable('calculate-category-velocity', { every: 1000 })
	await failingCategoryWorker.stop()
	console.log('Phase 9 category worker error path: injected aggregation rejection retried twice, failed event recorded, shutdown/pool close passed.')

	await fixtures.cleanup()
	assert.equal(await fixtures.assertNoLeftovers(), true)
	console.log('Phase 9 isolated worker fixtures assertNoLeftovers passed.')
} finally {
	for (const worker of resources.workers.reverse()) await awaitChildClose(worker.child)
	for (const queue of resources.queues.reverse()) await queue.close().catch(() => {})
	for (const server of resources.servers) await new Promise((resolve) => server.close(resolve))
	if (sourcePath) await fs.rm(sourcePath, { force: true })
	for (const artifact of localArtifactPaths) {
		const resolved = path.resolve(artifact)
		const allowedRoots = ['uploads/raw', 'uploads/hls', 'uploads/posters'].map((part) => path.resolve(root, part) + path.sep)
		if (allowedRoots.some((allowed) => resolved.startsWith(allowed))) await fs.rm(resolved, { recursive: true, force: true })
	}
	await fixtures.cleanup()
	await awaitChildClose(isolated.child)
	const markerTempRoot = path.resolve(isolated.tempDir)
	const safeTempRoot = path.resolve(os.tmpdir()) + path.sep
	if (markerTempRoot.startsWith(safeTempRoot)) await fs.rm(markerTempRoot, { recursive: true, force: true })
}
