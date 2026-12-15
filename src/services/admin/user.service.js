import { deleteUserById, deleteUserContent, findUserById, listUsers as queryUsers, updateUserAccess } from '../../repositories/userRepository.js'
import { withTransaction } from '../../config/pg.js'
import { getPaginationMetadata } from '../../utils/pagination.js'
import { deleteAvatarByUrl } from '../userAvatarStorageService.js'

const toAdminUser = (user) => {
	const userObj = user
	return {
		...userObj,
		id: String(userObj._id || userObj.id),
		verified: userObj.emailVerified || false,
		status: userObj.isActive === false ? 'suspended' : 'active',
	}
}


export const listAdminUsers = async ({ page = 1, limit = 15, search = '', role = '', status = '' } = {}) => {
	const normalizedSearch = String(search).trim()
	const normalizedRole = String(role).trim().toLowerCase()
	const normalizedStatus = String(status).trim().toLowerCase()
	const { users, total, page: safePage, limit: safeLimit } = await queryUsers({ page, limit, search: normalizedSearch, role: normalizedRole, status: normalizedStatus })

	return {
		users: users.map(toAdminUser),
		pagination: getPaginationMetadata(safePage, safeLimit, total),
	}
}

export const getAdminUserById = async (id) => {
	try {
		const user = await findUserById(id)
		return user ? toAdminUser(user) : null
	} catch (error) {
		return null
	}
}

export const updateAdminUser = async (id, changes = {}) => {
	try {
		// Define allowed fields for admin update
		const allowedFields = ['role', 'isActive', 'emailVerified']
		const filteredChanges = Object.fromEntries(
			Object.entries(changes).filter(([key]) => allowedFields.includes(key))
		)

		const user = await updateUserAccess(id, filteredChanges)

		return user ? toAdminUser(user) : null
	} catch (error) {
		throw error
	}
}

export const deleteAdminUser = async (id) => {
	try {
		const user = await withTransaction(async (client) => {
			await deleteUserContent(id, client)
			return deleteUserById(id, client)
		})
		if (user?.image) {
			try {
				await deleteAvatarByUrl(user.image)
			} catch (error) {
				console.error('Failed to remove deleted user avatar from cloud storage:', error.message)
			}
		}
		return user ? toAdminUser(user) : null
	} catch (error) {
		const code = error?.code || error?.cause?.code
		if (code === '23001' || code === '23503') {
			throw Object.assign(new Error('User cannot be deleted while uploaded videos, admin activity, or a subscription still references the account'), { statusCode: 409, status: 409, name: 'Conflict', code })
		}
		throw error
	}
}
