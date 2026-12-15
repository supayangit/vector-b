import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const roots = ['src/controllers', 'src/services', 'src/middlewares', 'src/utils', 'src/workers']
const patterns = [
  ['req.user._id', /req\s*\.\s*user\s*\.\s*_id/g],
  ['ObjectId', /ObjectId/g],
  ['isValidObjectId', /isValidObjectId/g],
  ['_id', /_id/g],
  ['id.toString()', /\b(?:id|\w+Id)\s*\.\s*toString\s*\(/g],
]

const filesUnder = (directory) => readdirSync(directory).flatMap((name) => {
  const path = join(directory, name)
  return statSync(path).isDirectory() ? filesUnder(path) : /\.(?:mjs|js)$/.test(name) ? [path] : []
})

console.log('file\tline\tpattern\tmatch')
for (const root of roots) {
  for (const file of filesUnder(root)) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
      for (const [label, regex] of patterns) {
        regex.lastIndex = 0
        const match = regex.exec(line)
        if (match) console.log(`${relative('.', file).replaceAll('\\', '/') }\t${index + 1}\t${label}\t${match[0]}`)
      }
    })
  }
}
