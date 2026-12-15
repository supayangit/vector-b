import { randomUUID } from 'node:crypto'
import multer from 'multer'
import { findUserById, updateUserProfile } from '../repositories/userRepository.js'
import { isAdminRole } from '../middlewares/authMiddleware.js'
import { getInteractionVideos } from '../services/videoInteractionService.js'
import { getWatchHistoryVideosForUser } from '../services/watchHistoryService.js'
import { uploadAvatarBuffer, deleteAvatarByKey, deleteAvatarByUrl } from '../services/userAvatarStorageService.js'

const maxAvatarBytes = 2 * 1024 * 1024
const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxAvatarBytes, files: 1, fields: 4 } }).single('avatar')

export const parseProfileAvatar = (req, res, next) => avatarUpload(req, res, (error) => {
	if (!error) return next()
	return res.status(400).json({ success: false, message: error.code === 'LIMIT_FILE_SIZE' ? 'Avatar must be 2 MB or smaller.' : error.message })
})

const profileFields = 'name email image age gender country role createdAt'
const getId = (user) => String(user?.id || user?._id || '')
const toProfileUser = (user) => user && Object.fromEntries(['id', '_id', 'name', 'email', 'image', 'age', 'gender', 'country', 'role', 'createdAt'].filter((key) => key in user).map((key) => [key, user[key]]))
const validImage = (file) => {
	if (!file) return false
	const data = file.buffer
	if (file.mimetype === 'image/jpeg') return data[0] === 255 && data[1] === 216 && data[2] === 255
	if (file.mimetype === 'image/png') return data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
	return file.mimetype === 'image/webp' && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
}

export const getMyProfile = async (req, res) => {
	const user = await findUserById(getId(req.user))
	if (!user) return res.status(404).json({ success: false, message: 'Profile not found.' })
	return res.json({ success: true, data: toProfileUser(user) })
}

export const getProfileById = async (req, res) => {
	if (!isAdminRole(req.user?.role)) return res.status(403).json({ success: false, message: 'Only admins can view another user profile.' })
	if (!/^[a-f\d]{24}$/i.test(String(req.params.id || ''))) return res.status(404).json({ success: false, message: 'Profile not found.' })
	const user = await findUserById(req.params.id)
	if (!user) return res.status(404).json({ success: false, message: 'Profile not found.' })
	return res.json({ success: true, data: toProfileUser(user) })
}

export const getProfileLibrary = async (req, res) => {
	const requestedId = String(req.params.id || '')
	if (requestedId !== getId(req.user) && !isAdminRole(req.user?.role)) {
		return res.status(403).json({ success: false, message: 'You can only view your own profile.' })
	}
	const { page = 1, limit = 12, type = 'liked' } = req.query
	if (type === 'history') return res.json(await getWatchHistoryVideosForUser(requestedId, { page, limit }))
	if (!['liked', 'saved'].includes(type)) return res.status(400).json({ success: false, message: 'Unsupported profile tab.' })
	return res.json(await getInteractionVideos({ type, page, limit, userId: requestedId }))
}

export const updateMyProfile = async (req, res) => {
	let newAvatarKey = null
	try {
		const userId = getId(req.user)
		const user = await findUserById(userId)
		if (!user) return res.status(404).json({ success: false, message: 'Profile not found.' })
		const { name, age, gender, country } = req.body || {}
		const updates = {}
		if (name !== undefined) {
			if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) return res.status(400).json({ success: false, message: 'Name must be between 1 and 80 characters.' })
			updates.name = name.trim()
		}
		if (age !== undefined && age === '') {
			updates.age = null
		} else if (age !== undefined) {
			const parsedAge = Number(age)
			if (!Number.isInteger(parsedAge) || parsedAge < 13 || parsedAge > 120) return res.status(400).json({ success: false, message: 'Age must be between 13 and 120.' })
			updates.age = parsedAge
		}
		if (gender !== undefined) {
			if (!['', 'male', 'female', 'other'].includes(gender)) return res.status(400).json({ success: false, message: 'Choose a valid gender.' })
			updates.gender = gender || null
		}
		if (country !== undefined) {
			if (typeof country !== 'string' || country.trim().length > 80) return res.status(400).json({ success: false, message: 'Country must be 80 characters or fewer.' })
			updates.country = country.trim() || null
		}
		if (req.file) {
			if (!['image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype) || !validImage(req.file)) {
				return res.status(400).json({ success: false, message: 'Choose a valid JPEG, PNG, or WebP image.' })
			}
			const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[req.file.mimetype]
			newAvatarKey = `avatars/${randomUUID()}.${extension}`
			updates.image = await uploadAvatarBuffer(req.file.buffer, newAvatarKey, req.file.mimetype)
		}
		const priorImage = user.image
		await updateUserProfile(userId, updates)
		if (newAvatarKey && priorImage) {
			try { await deleteAvatarByUrl(priorImage) } catch (cleanupError) { console.error('Failed to delete replaced avatar:', cleanupError.message) }
		}
		const safeUser = await findUserById(userId)
		return res.json({ success: true, data: toProfileUser(safeUser) })
	} catch (error) {
		if (newAvatarKey) {
			try { await deleteAvatarByKey(newAvatarKey) } catch (cleanupError) { console.error('Failed to clean up failed profile avatar:', cleanupError.message) }
		}
		return res.status(400).json({ success: false, message: error.message || 'Could not update profile.' })
	}
}
