import { countUsers } from '../../repositories/userRepository.js'
import { countVideos, videoStatusBuckets, videoAggregateStats } from '../../repositories/videoRepository.js'
import { listActivities } from './activity.service.js'
import { postDashboardMetrics, postStatusBuckets } from '../../repositories/adminDashboardRepository.js'

const dhakaBoundary = (year, month, day) => {
	const utcGuess = new Date(Date.UTC(year, month - 1, day))
	const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(utcGuess).map(({ type, value }) => [type, value]))
	const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second))
	return new Date(utcGuess.getTime() - (asUtc - utcGuess.getTime()))
}
export const getDhakaCalendarRanges = (now = new Date()) => {
	const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(now).map(({ type, value }) => [type, value]))
	const year = Number(parts.year), month = Number(parts.month), day = Number(parts.day)
	const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
	const daysSinceMonday = (weekday + 6) % 7
	const monday = new Date(Date.UTC(year, month - 1, day - daysSinceMonday))
	const nextMonday = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 7))
	return {
		weekStart: dhakaBoundary(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate()),
		nextWeekStart: dhakaBoundary(nextMonday.getUTCFullYear(), nextMonday.getUTCMonth() + 1, nextMonday.getUTCDate()),
		monthStart: dhakaBoundary(year, month, 1),
		nextMonthStart: dhakaBoundary(new Date(Date.UTC(year, month, 1)).getUTCFullYear(), new Date(Date.UTC(year, month, 1)).getUTCMonth() + 1, 1),
	}
}

export const collectDashboardMetrics = async ({
	countUsers: countUsersQuery = countUsers,
	countVideos: countVideosQuery = countVideos,
	videoStatusBuckets: videoStatusBucketsQuery = videoStatusBuckets,
	videoAggregateStats: videoAggregateStatsQuery = videoAggregateStats,
	postDashboardMetrics: postDashboardMetricsQuery = postDashboardMetrics,
	postStatusBuckets: postStatusBucketsQuery = postStatusBuckets,
	now = new Date(),
} = {}) => {
	const startOfWeek = new Date(now)
	startOfWeek.setDate(now.getDate() - 7)
	const startOfMonth = new Date(now)
	startOfMonth.setMonth(now.getMonth() - 1)
	const dhakaRanges = getDhakaCalendarRanges(now)

	// All counts and aggregates are independent read queries. Run them together
	// so a dashboard request pays one pool/round-trip wave instead of a series
	// of sequential PostgreSQL round trips.
	const [totalUsers, usersThisWeek, usersThisMonth, totalVideos, statusRows, videosThisWeek, videosThisMonth, stats, postStats, postStatusRows] = await Promise.all([
		countUsersQuery({ active: true }),
		countUsersQuery({ createdAfter: startOfWeek }),
		countUsersQuery({ createdAfter: startOfMonth }),
		countVideosQuery(),
		videoStatusBucketsQuery(),
		countVideosQuery({ createdAfter: startOfWeek }),
		countVideosQuery({ createdAfter: startOfMonth }),
		videoAggregateStatsQuery(),
		postDashboardMetricsQuery(dhakaRanges),
		postStatusBucketsQuery(),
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
		const postStatusMap = Object.fromEntries(postStatusRows.map((row) => [String(row.status), Number(row.count)]))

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
					posts: { total: Number(postStats?.total_posts || 0), totalReads: Number(postStats?.total_reads || 0), totalLikes: Number(postStats?.total_likes || 0), totalComments: Number(postStats?.total_comments || 0), thisWeek: Number(postStats?.this_week || 0), thisMonth: Number(postStats?.this_month || 0) },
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
					posts: { draft: postStatusMap.draft || 0, review: postStatusMap.review || 0, published: postStatusMap.published || 0, retracted: postStatusMap.retracted || 0 },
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
