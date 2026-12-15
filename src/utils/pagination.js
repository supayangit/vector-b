// utils/pagination.js
export const getPaginationParams = (query) => {
    const page = Math.max(1, Number(query.page) || 1)

    const limit = Math.min(
        48,
        Math.max(1, Number(query.limit) || 48)
    )

    const skip = (page - 1) * limit

    return {
        page,
        limit,
        skip
    }
}

export const getPaginationMetadata = (
    page,
    limit,
    total
) => {
   const totalPages = Math.ceil(total / limit)

   return {
    page,
    limit,
    totalItems: total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1
   }
}