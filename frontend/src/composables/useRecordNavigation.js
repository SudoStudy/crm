// Remembers the order of the last list view opened for a doctype, so a record
// page can step to the previous/next record of that list without going back.
const storageKey = (doctype) => `crm-record-navigation:${doctype}`

export function saveRecordOrder(doctype, names) {
  try {
    sessionStorage.setItem(storageKey(doctype), JSON.stringify(names))
  } catch {
    // storage unavailable (private mode, quota): navigation is just hidden
  }
}

export function useRecordNavigation(doctype, name) {
  let names
  try {
    names = JSON.parse(sessionStorage.getItem(storageKey(doctype)) || '[]')
  } catch {
    names = []
  }
  if (!Array.isArray(names)) names = []
  const index = names.indexOf(name)
  return {
    inList: index >= 0,
    previous: index > 0 ? names[index - 1] : null,
    next: index >= 0 && index < names.length - 1 ? names[index + 1] : null,
  }
}
