import {
	deleteAdminUser,
	getAdminUserById,
	listAdminUsers,
	updateAdminUser,
} from '../../services/admin/user.service.js'
import { recordActivity } from '../../services/admin/activity.service.js'


const sendError = (res, error, message) => res.status(500).json({
	success: false,
	message: error.message || message,
})

export const getUsers = async (req, res) => {
	try {
		const result = await listAdminUsers(req.query)
		return res.status(200).json({ success: true, data: result.users, pagination: result.pagination })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin users')
	}
}

export const getUser = async (req, res) => {
	try {
		const user = await getAdminUserById(req.params.id)
		if (!user) return res.status(404).json({ success: false, message: 'User not found' })
		return res.status(200).json({ success: true, data: user })
	} catch (error) {
		return sendError(res, error, 'Failed to fetch admin user')
	}
}

export const updateUser = async (req, res) => {
	try {
		const user = await updateAdminUser(req.params.id, req.body)
		if (!user) return res.status(404).json({ success: false, message: 'User not found' })
		
		// Record activity: admin updated user (role change or deactivation)
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				let action = 'user_updated'
				const metadata = {}
				
				// Determine specific action based on updates
				if (req.body.role) {
					action = 'user_role_changed'
					metadata.role = user.role
				}
				if (req.body.hasOwnProperty('isActive') && req.body.isActive === false) {
					action = 'user_deactivated'
				}
				
				metadata.email = user.email
				
				await recordActivity({
					actorId,
					actorType: 'admin',
					action,
					entityType: 'user',
					entityId: user._id,
					metadata,
				})
			}
		} catch (err) {
			console.error('Failed to record activity for user update', err)
		}
		return res.status(200).json({ success: true, data: user, message: 'User updated successfully' })
	} catch (error) {
		return sendError(res, error, 'Failed to update admin user')
	}
}

export const deleteUser = async (req, res) => {
	try {
		const user = await deleteAdminUser(req.params.id)
		if (!user) return res.status(404).json({ success: false, message: 'User not found' })
		
		// Record activity: admin deleted user
		try {
			const actorId = req.user?.id || req.session?.user?.id || null
			if (actorId) {
				await recordActivity({
					actorId,
					actorType: 'admin',
					action: 'user_deleted',
					entityType: 'user',
					entityId: user._id,
					metadata: { email: user.email },
				})
			}
		} catch (err) {
			console.error('Failed to record activity for user delete', err)
		}
		return res.status(200).json({ success: true, data: user, message: 'User deleted successfully' })
	} catch (error) {
		return sendError(res, error, 'Failed to delete admin user')
	}
}
