const kind = process.argv[2]
const entries = {
	transcode: '../../workers/transcodeWorker.js',
	cleanup: '../../workers/videoCleanupWorker.js',
	category: '../../workers/categoryVelocityWorker.js',
}
if (!entries[kind]) throw new Error('unknown worker kind')

process.env.NODE_ENV = 'development'
process.env.DATABASE_URL = 'invalid-phase8-startup-test-value'
delete process.env.REDIS_URL
delete process.env.S3_ENDPOINT
delete process.env.S3_BUCKET_NAME
delete process.env.AWS_ACCESS_KEY_ID
delete process.env.AWS_SECRET_ACCESS_KEY
delete process.env.CDN_BASE_URL

await import(entries[kind])
throw new Error('worker unexpectedly started with invalid PostgreSQL configuration')
