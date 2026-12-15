import { createAdminActivity, listAdminActivities } from '../repositories/adminActivityRepository.js'

export const recordActivity = async ({
  actorId,
  actorType,
  action,
  entityType,
  entityId,
  metadata = {},
}) => {
  try {
    const activity = await createAdminActivity({
      actorId,
      actorType,
      action,
      entityType,
      entityId,
      metadata,
    })

    return activity
  } catch (error) {
    console.error('[ActivityService] Error recording activity:', error)
    // Don't throw - logging activity should never break the main flow
    return null
  }
}

// Helper function to format activity message
const formatActivityMessage = (action, entityType, metadata, actorName) => {
  const messages = {
    video_uploaded: `${actorName} uploaded a new video: '${metadata?.title || 'Untitled'}'`,
    video_updated: `${actorName} updated the video: '${metadata?.title || 'Video'}'`,
    video_published: `${actorName} published the video: '${metadata?.title || 'Video'}'`,
    video_deleted: `${actorName} deleted the video: '${metadata?.title || 'Video'}'`,
    category_created: `${actorName} created a new category: '${metadata?.name || 'Category'}'`,
    category_updated: `${actorName} updated the category: '${metadata?.name || 'Category'}'`,
    category_deleted: `${actorName} deleted the category: '${metadata?.name || 'Category'}'`,
    tag_created: `${actorName} created a new tag: '${metadata?.name || 'Tag'}'`,
    tag_updated: `${actorName} updated the tag: '${metadata?.name || 'Tag'}'`,
    tag_deleted: `${actorName} deleted the tag: '${metadata?.name || 'Tag'}'`,
    user_registered: `${metadata?.email || actorName} created a new account`,
    user_role_changed: `${actorName} changed user role to ${metadata?.role || 'User'}`,
    user_deactivated: `${actorName} deactivated user account: ${metadata?.email || 'User'}`,
    user_deleted: `${actorName} deleted user account: ${metadata?.email || 'User'}`,
  }

  return messages[action] || `${actorName} performed action: ${action}`
}

export const getActivities = async ({
  type = 'all',
  page = 1,
  limit = 20,
} = {}) => {
  try {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20))
    const safePage = Math.max(1, Number(page) || 1)
    const { activities, total } = await listAdminActivities({ type, page: safePage, limit: safeLimit })

    return {
      activities: activities.map((activity) => ({
        id: activity._id.toString(),
        actor: {
          name: activity.actor?.name || 'System',
          email: activity.actor?.email,
          role: activity.actor?.role || activity.actorType,
          image: activity.actor?.image,
        },
        actorType: activity.actorType,
        action: activity.action,
        entityType: activity.entityType,
        entityId: activity.entityId,
        metadata: activity.metadata,
        message: formatActivityMessage(activity.action, activity.entityType, activity.metadata, activity.actor?.name || 'System'),
        createdAt: activity.createdAt,
      })),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
        hasMore: safePage < Math.ceil(total / safeLimit),
      },
    }
  } catch (error) {
    console.error('[ActivityService] Error fetching activities:', error)
    throw error
  }
}
