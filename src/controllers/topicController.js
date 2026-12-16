import { listTopicSections } from '../repositories/topicRepository.js'

export const getTopics = async (_req, res) => {
  try {
    const sections = await listTopicSections()
    res.status(200).json({ success: true, data: sections })
  } catch (error) {
    res.status(500).json({ success: false, message: error.message || 'Server error while fetching topics' })
  }
}
