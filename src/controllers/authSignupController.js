import { randomUUID } from 'node:crypto'
import multer from 'multer'
import { fromNodeHeaders } from 'better-auth/node'
import { getAuth } from '../config/betterAuth.js'
import { uploadAvatarBuffer, deleteAvatarByKey } from '../services/userAvatarStorageService.js'

const MAX_AVATAR_BYTES = 2 * 1024 * 1024
const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])

const signupAvatarUpload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: MAX_AVATAR_BYTES, files: 1, fields: 3 },
}).single('avatar')

export const parseSignupAvatar = (req, res, next) => signupAvatarUpload(req, res, (error) => {
	if (!error) return next()
	const status = error instanceof multer.MulterError ? 400 : 500
	return res.status(status).json({ message: error.code === 'LIMIT_FILE_SIZE'
		? 'Avatar must be 2 MB or smaller.'
		: error.message || 'Could not read the signup form.' })
})

const isValidImage = (file) => {
	if (!file || !allowedTypes.has(file.mimetype)) return false
	const bytes = file.buffer
	if (file.mimetype === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
	if (file.mimetype === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
	return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
}

export const signupWithAvatar = async (req, res) => {
	let uploadedKey = null
	try {
		const { name, email, password } = req.body || {}
		if (!name || !email || !password) {
			return res.status(400).json({ message: 'Name, email, and password are required.' })
		}

		let image
		if (req.file) {
			if (!isValidImage(req.file)) return res.status(400).json({ message: 'Choose a valid JPEG, PNG, or WebP image.' })
			const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[req.file.mimetype]
			uploadedKey = `avatars/${randomUUID()}.${extension}`
			image = await uploadAvatarBuffer(req.file.buffer, uploadedKey, req.file.mimetype)
		}

		const body = { name, email, password, ...(image ? { image } : {}) }
		const result = await getAuth().api.signUpEmail({ body, headers: fromNodeHeaders(req.headers) })
		return res.status(200).json(result)
	} catch (error) {
		if (uploadedKey) {
			try { await deleteAvatarByKey(uploadedKey) } catch (cleanupError) {
				console.error('Failed to clean up avatar after signup failure:', cleanupError.message)
			}
		}
		const status = Number(error.statusCode || error.status) || 500
		return res.status(status).json({ message: error.message || 'Failed to create account.' })
	}
}

