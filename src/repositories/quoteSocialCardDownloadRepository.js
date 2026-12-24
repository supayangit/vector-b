import { query } from '../config/pg.js'
import { socialCardSourceIsCurrentSql } from './quoteVisualSourceSql.js'

export const getPublishedReadySocialCardDownload = async (quoteId, assetId) => {
  const { rows } = await query(`
    SELECT q.slug,sc.template_id AS "templateId",i.r2_key AS key,i.mime_type AS "mimeType"
    FROM quotes q
    JOIN speakers s ON s.id=q.speaker_id
    JOIN quote_social_cards sc ON sc.quote_id=q.id
    JOIN images i ON i.id=sc.image_id
    WHERE q.id=$1::uuid AND q.status='published'
      AND sc.id=$2::uuid AND sc.status='ready'
      AND sc.template_id IN ('editorial-photograph','signature-design','layered-portrait')
      AND ${socialCardSourceIsCurrentSql('sc', 'q', 's')}
    LIMIT 1
  `, [quoteId, assetId])
  return rows[0] || null
}
