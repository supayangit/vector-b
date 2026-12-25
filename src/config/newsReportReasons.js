export const NEWS_REPORT_REASONS = [
  { code: 'misinformation', label: 'False or misleading information' },
  { code: 'misattribution', label: 'Misattributed quote' },
  { code: 'unreliable_source', label: 'Missing or unreliable source' },
  { code: 'fabricated_content', label: 'Manipulated or fabricated content' },
  { code: 'inappropriate_content', label: 'Harmful or inappropriate content' },
  { code: 'other_violation', label: 'Other policy violation' },
]

export const NEWS_REPORT_REASON_SET = new Set(NEWS_REPORT_REASONS.map(({ code }) => code))
