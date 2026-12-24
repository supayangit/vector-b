export const socialCardSourceIsCurrentSql = (assetAlias = 'sc', quoteAlias = 'q', speakerAlias = 's') => `
  to_jsonb(${assetAlias})->>'source_status' IS NOT NULL
  AND to_jsonb(${assetAlias})->>'source_quote' IS NOT DISTINCT FROM ${quoteAlias}.quote_original
  AND to_jsonb(${assetAlias})->>'source_speaker_id' IS NOT DISTINCT FROM ${quoteAlias}.speaker_id::text
  AND to_jsonb(${assetAlias})->>'source_speaker_name' IS NOT DISTINCT FROM ${speakerAlias}.name
  AND to_jsonb(${assetAlias})->>'source_speaker_role' IS NOT DISTINCT FROM ${quoteAlias}.speaker_role
  AND to_jsonb(${assetAlias})->>'source_context_image_id' IS NOT DISTINCT FROM ${quoteAlias}.context_image_id::text
  AND to_jsonb(${assetAlias})->>'source_speaker_photo_id' IS NOT DISTINCT FROM ${quoteAlias}.speaker_photo_id::text
  AND NULLIF(to_jsonb(${assetAlias})->>'source_said_at','')::timestamptz IS NOT DISTINCT FROM ${quoteAlias}.said_at
  AND to_jsonb(${assetAlias})->>'source_said_where' IS NOT DISTINCT FROM ${quoteAlias}.said_where
  AND to_jsonb(${assetAlias})->>'source_verification' IS NOT DISTINCT FROM ${quoteAlias}.verification
  AND ((to_jsonb(${assetAlias})->>'source_status') = 'retracted') IS NOT DISTINCT FROM (${quoteAlias}.status = 'retracted')
`

export const feedThumbnailSourceIsCurrentSql = socialCardSourceIsCurrentSql
