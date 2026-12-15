export const serializeComments = (comments, likedIds, topLevelIds = null) => {
  const byParent = new Map()
  comments.forEach((comment) => {
    const parent = comment.parentId ? String(comment.parentId) : null
    if (!byParent.has(parent)) byParent.set(parent, [])
    byParent.get(parent).push({
      ...comment,
      id: String(comment._id),
      date: comment.createdAt,
      user: comment.userId ? {
        id: String(comment.userId._id),
        name: comment.userId.name,
        image: comment.userId.image,
      } : null,
      userId: comment.userId?._id || comment.userId,
      liked: likedIds.has(String(comment._id)),
      replies: [],
    })
  })

  const topLevel = (byParent.get(null) || []).filter((comment) => (
    !topLevelIds || topLevelIds.has(String(comment._id))
  ))
  topLevel.forEach((comment) => {
    comment.replies = byParent.get(String(comment._id)) || []
  })

  return topLevel
}

export default { serializeComments }
