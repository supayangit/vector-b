// Category Controller
// - getAllCategories
// - createCategory
// - getCategoryById
// - updateCategory
// - deleteCategory

// src/controllers/categoryController.js
import { getAllCategories, getCategoryById, getCategoryByIdOrSlug, getCategoryBySlug, getCategoryVideos } from '../services/categoryService.js';
import { getPaginationParams, getPaginationMetadata } from '../utils/pagination.js';

export const getCategories = async (req, res) => {
  try {
    const categories = await getAllCategories();

    res.status(200).json({
      success: true,
      data: categories
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while fetching categories'
    });
  }
};

/**
 * Get a single category by ID or slug
 * Accepts both legacy 24-character IDs and slugs in the :id parameter
 */
export const getSingleCategory = async (req, res) => {
  try {
    const includeTags = Boolean(req.query.tags)
    const category = await getCategoryByIdOrSlug(req.params.id, { includeTags })

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    res.status(200).json({
      success: true,
      data: category
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while fetching category'
    });
  }
};

export const getCategoryVideosBySlug = async (req, res) => {
  try {
    const { page, limit, skip } = getPaginationParams(req.query);
    const { search, tag } = req.query;
    const { slug } = req.params;

    const category = await getCategoryBySlug(slug);
    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    const { videos, totalItems } = await getCategoryVideos({
      categoryInput: slug,
      page,
      limit,
      skip,
      search,
      tag
    });

    const pagination = getPaginationMetadata(page, limit, totalItems);

    res.status(200).json({
      success: true,
      message: 'Category videos fetched successfully',
      data: videos,
      pagination
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'SERVER_ERROR',
      message: error.message
    });
  }
};
