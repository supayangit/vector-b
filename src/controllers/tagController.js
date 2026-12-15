// Public Tag Controller
// - getTags
// - getSingleTag

import { getAllTags, getTagById, getTagBySlug, getTagVideos, getRelatedTagsBySlug } from '../services/tagService.js'
import { getPaginationParams, getPaginationMetadata } from '../utils/pagination.js'

export const getTags = async (req, res) => {
  try {
    const tags = await getAllTags()

    res.status(200).json({
      success: true,
      data: tags
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while fetching tags'
    })
  }
}

export const getSingleTag = async (req, res) => {
  try {
    const idOrSlug = req.params.id
    // try by ID first, then by slug
    let tag = null
    if (idOrSlug) {
      tag = await getTagById(idOrSlug)
      if (!tag) tag = await getTagBySlug(idOrSlug)
    }

    if (!tag) {
      return res.status(404).json({
        success: false,
        message: 'Tag not found'
      })
    }

    res.status(200).json({
      success: true,
      data: tag
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while fetching tag'
    })
  }
}

export const getTagVideosBySlug = async (req, res) => {
  try {
    const { page, limit, skip } = getPaginationParams(req.query)
    const { search } = req.query
    const { slug } = req.params

    const tag = await getTagBySlug(slug)
    if (!tag) {
      return res.status(404).json({ success: false, message: 'Tag not found' })
    }

    const { videos, totalItems } = await getTagVideos({
      tagInput: slug,
      page,
      limit,
      skip,
      search,
    })

    const pagination = getPaginationMetadata(page, limit, totalItems)

    res.status(200).json({
      success: true,
      message: 'Tag videos fetched successfully',
      data: videos,
      pagination,
    })
  } catch (error) {
    res.status(500).json({ success: false, error: 'SERVER_ERROR', message: error.message })
  }
}

export const getTagRelatedBySlug = async (req, res) => {
  try {
    const { slug } = req.params
    const related = await getRelatedTagsBySlug(slug, 17)
    res.status(200).json({ success: true, data: related })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message || 'Failed to fetch related tags' })
  }
}
