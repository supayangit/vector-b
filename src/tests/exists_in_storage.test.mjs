import { existsInStorage } from '../services/video/storageService.js'

const run = async () => {
  // When S3 not configured, existsInStorage should return false (no throw)
  const prevEnv = { ...process.env }
  delete process.env.S3_ENDPOINT
  delete process.env.AWS_ACCESS_KEY_ID
  delete process.env.AWS_SECRET_ACCESS_KEY

  const res = await existsInStorage('some/key/that/doesnt/exist')
  if (res !== false) {
    throw new Error('expected existsInStorage to return false when s3 not configured')
  }

  // restore env
  Object.assign(process.env, prevEnv)
  console.log('existsInStorage fallback test passed')
}

run().catch((err) => { console.error(err); process.exit(1) })
