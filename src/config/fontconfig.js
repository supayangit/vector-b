import path from 'node:path'

const fontDirectory = path.resolve(process.cwd(), 'assets', 'fonts')
process.env.FONTCONFIG_FILE = path.join(fontDirectory, 'fonts.conf')
process.env.FONTCONFIG_PATH = fontDirectory
