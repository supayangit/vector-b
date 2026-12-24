const timestampValue = (value) => value == null ? null : new Date(value).getTime()

export const socialCardSourceMatches = (asset, source) => Boolean(asset?.source_status != null
  && asset.source_quote === source.quote
  && asset.source_speaker_id === source.speakerId
  && asset.source_speaker_name === source.speakerName
  && asset.source_speaker_role === source.role
  && asset.source_context_image_id === source.contextImageId
  && asset.source_speaker_photo_id === source.speakerPhotoId
  && timestampValue(asset.source_said_at) === timestampValue(source.saidAt)
  && asset.source_said_where === source.saidWhere
  && asset.source_verification === source.verification
  && (asset.source_status === 'retracted') === (source.status === 'retracted'))

export const feedThumbnailSourceMatches = socialCardSourceMatches

export const isPublicSocialCard = (asset, source, currentVersion) => asset?.status === 'ready'
  && asset.template_version <= currentVersion && socialCardSourceMatches(asset, source)

export const isPublicFeedThumbnail = (asset, source, currentVersion) => asset?.status === 'ready'
  && asset.template_version <= currentVersion && feedThumbnailSourceMatches(asset, source)
