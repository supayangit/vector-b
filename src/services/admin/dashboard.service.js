import { countUsers } from '../../repositories/userRepository.js'
import { countVideos, videoStatusBuckets, videoAggregateStats } from '../../repositories/videoRepository.js'
import { listActivities } from './activity.service.js'

export const collectDashboardMetrics = async ({
	countUsers: countUsersQuery = countUsers,
	countVideos: countVideosQuery = countVideos,
	videoStatusBuckets: videoStatusBucketsQuery = videoStatusBuckets,
	videoAggregateStats: videoAggregateStatsQuery = videoAggregateStats,
	now = new Date(),
} = {}) => {
	const startOfWeek = new Date(now)
	startOfWeek.setDate(now.getDate() - 7)
	const startOfMonth = new Date(now)
	startOfMonth.setMonth(now.getMonth() - 1)

	// All counts and aggregates are independent read queries. Run them together
	// so a dashboard request pays one pool/round-trip wave instead of a series
	// of sequential PostgreSQL round trips.
	const [totalUsers, usersThisWeek, usersThisMonth, totalVideos, statusRows, videosThisWeek, videosThisMonth, stats] = await Promise.all([
		countUsersQuery({ active: true }),
		countUsersQuery({ createdAfter: startOfWeek }),
		countUsersQuery({ createdAfter: startOfMonth }),
		countVideosQuery(),
		videoStatusBucketsQuery(),
		countVideosQuery({ createdAfter: startOfWeek }),
		countVideosQuery({ createdAfter: startOfMonth }),
		videoAggregateStatsQuery(),
	])

		const statusMap = {}
		for (const b of statusRows) statusMap[String(b.status)] = Number(b.count)

		const publishedVideos = statusMap['published'] || 0
		const processingVideos = statusMap['processing'] || 0
		const draftVideos = statusMap['draft'] || 0
		const readyVideos = statusMap['ready'] || 0
		const archivedVideos = statusMap['archived'] || 0
		const failedVideos = statusMap['failed'] || 0

		const totalViews = Number(stats?.total_views || 0)
		const totalLikes = Number(stats?.total_likes || 0)
		const totalDislikes = Number(stats?.total_dislikes || 0)
		const totalComments = Number(stats?.total_comments || 0)

	return {
			success: true,
			data: {
				overview: {
					totalUsers,
					totalVideos,
					publishedVideos,
					processingVideos,
					draftVideos,
					readyVideos,
					archivedVideos,
					failedVideos,
					totalViews,
					totalLikes,
					totalDislikes,
					totalComments,
				},
				growth: {
					usersThisWeek,
					usersThisMonth,
					videosThisWeek,
					videosThisMonth,
				},
				// Expose every known status so the frontend can render whatever
				// statuses the model currently supports.
				contentPipeline: {
					draft: draftVideos,
					processing: processingVideos,
					ready: readyVideos,
					published: publishedVideos,
					archived: archivedVideos,
					failed: failedVideos,
				},
			},
	}
}

export const getDashboardMetrics = async () => {
	try {
		return await collectDashboardMetrics()
	} catch (error) {
		console.error('Error fetching dashboard metrics:', error)
		return {
			success: false,
			message: 'Failed to fetch dashboard metrics',
		}
	}
}

export const getDashboardActivity = async ({ role } = {}) => {
	const type = role === 'user' ? 'user' : role === 'admin' ? 'admin' : 'all'
	const result = await listActivities({ type, page: 1, limit: 10 })
	// Combine users and admins into a single array for dashboard display
	return [...(result.users || []), ...(result.admins || [])]
}

export const getDashboardData = async () => ({
	metrics: await getDashboardMetrics(),
	activities: await getDashboardActivity(),
	updatedAt: new Date().toISOString(),
})
