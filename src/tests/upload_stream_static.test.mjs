import fs from 'fs'
import path from 'path'

// Static check: ensure storageService.uploadFile uses createReadStream and not readFileSync
const srcPath = path.join(process.cwd(), 'src', 'services', 'video', 'storageService.js')
const src = fs.readFileSync(srcPath).toString()
if (!/createReadStream\(/.test(src)) {
  console.error('storageService does not use createReadStream')
  process.exit(1)
}
if (/readFileSync\(/.test(src)) {
  console.error('storageService still uses readFileSync somewhere')
  process.exit(1)
}
console.log('storageService static stream check passed')
