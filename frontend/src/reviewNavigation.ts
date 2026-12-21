export const reviewLeave = 'leader-review-navigation'

export function navigateReview(continueTo: () => void) {
  const event = new CustomEvent(reviewLeave, { cancelable: true, detail: continueTo })
  if (window.dispatchEvent(event)) continueTo()
}

export function reviewTarget<T extends { id: string }>(items: readonly T[], matches: readonly T[], selected: string, editing?: string) {
  const page = editing ? items.find(item => item.id === editing)
    : matches.find(item => item.id === selected) ?? matches[0]
  return { page, visible: !!page && matches.some(item => item.id === page.id) }
}
