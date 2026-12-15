import {
	getDashboardActivity,
	getDashboardData,
	getDashboardMetrics,
} from '../../services/admin/dashboard.service.js'

const sendError = (res, error, message) => {
	res.status(500).json({
		success: false,
		message: error.message || message,
	})
}

export const getMetrics = async (_req, res) => {
	try {
		const result = await getDashboardMetrics()
		if (result.success) {
			return res.status(200).json(result)
		} else {
			return res.status(500).json(result)
		}
	} catch (error) {
		return sendError(res, error, 'Server error while fetching admin metrics')
	}
}

export const getActivity = async (req, res) => {
	try {
		const activities = await getDashboardActivity({ role: req.query.role })
		return res.status(200).json({ success: true, data: activities })
	} catch (error) {
		return sendError(res, error, 'Server error while fetching admin activity')
	}
}

export const getDashboard = async (_req, res) => {
	try {
		const result = await getDashboardMetrics()
		return res.status(result.success ? 200 : 500).json(result)
	} catch (error) {
		return sendError(res, error, 'Server error while fetching admin dashboard')
	}
}
