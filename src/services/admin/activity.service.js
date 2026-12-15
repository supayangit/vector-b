import { createAdminActivity, deleteAdminActivities, listAdminActivities } from '../../repositories/adminActivityRepository.js'
import { getPaginationParams, getPaginationMetadata } from '../../utils/pagination.js'

export const recordActivity = async (payload = {}) => {
  if (!payload || !payload.actorId || !payload.actorType || !payload.action || !payload.entityType || !payload.entityId) {
    throw new Error('Invalid activity payload')
  }

  return createAdminActivity({
    actorId: payload.actorId,
    actorType: payload.actorType,
    action: payload.action,
    entityType: payload.entityType,
    entityId: payload.entityId,
    metadata: payload.metadata || {},
    createdAt: payload.createdAt || new Date(),
  })
}

export const deleteActivities = async (ids = []) => {
  if (!Array.isArray(ids) || ids.length === 0) return { deletedCount: 0 }
  return deleteAdminActivities(ids)
}

// Helper to build entity object from activity
const buildEntity = (activity) => {
  const entity = {
    type: activity.entityType,
    id: activity.entityId.toString(),
  }

  // Add entity name based on type
  if (activity.entityType === 'video' && activity.metadata?.title) {
    entity.title = activity.metadata.title
  } else if (activity.entityType === 'category' && activity.metadata?.name) {
    entity.name = activity.metadata.name
  } else if (activity.entityType === 'tag' && activity.metadata?.name) {
    entity.name = activity.metadata.name
  } else if (activity.entityType === 'comment' && activity.metadata?.text) {
    entity.text = activity.metadata.text
  }

  return entity
}

// Build activity response item
const buildActivityItem = (activity, actor) => ({
  id: activity._id.toString(),
  [activity.actorType]: {
    id: String(activity.actor?.id || activity.actorId),
    name: actor?.name || 'System',
    image: actor?.image,
    ...(activity.actorType === 'admin' && { role: actor?.role || 'admin' }),
  },
  action: activity.action,
  entity: buildEntity(activity),
  ...(activity.metadata && Object.keys(activity.metadata).length > 0 && { metadata: activity.metadata }),
  createdAt: activity.createdAt.toISOString(),
})

export const listActivities = async ({ type = 'all', page = 1, limit = 20, search = '', month = '' } = {}) => {
  const { page: safePage, limit: safeLimit } = getPaginationParams({ page, limit })

  const { activities, total } = await listAdminActivities({ type, page: safePage, limit: safeLimit, search, month })

  const userActivities = []
  const adminActivities = []
  activities.forEach((activity) => {
    const actor = activity.actor
    const item = buildActivityItem(activity, actor)

    if (activity.actorType === 'user') userActivities.push(item)
    else if (activity.actorType === 'admin') adminActivities.push(item)
  })

  return {
    users: userActivities,
    admins: adminActivities,
    pagination: getPaginationMetadata(safePage, safeLimit, total),
  }
}

export default { recordActivity, listActivities }
