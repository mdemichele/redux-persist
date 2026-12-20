/* eslint-disable @typescript-eslint/no-explicit-any */

// Storage engines report a full disk or an exhausted quota in different ways:
// - browsers throw a DOMException named QuotaExceededError (legacy code 22);
//   older Firefox used NS_ERROR_DOM_QUOTA_REACHED (code 1014)
// - SQLite-backed engines (React Native AsyncStorage on Android, Expo) report
//   SQLITE_FULL, "database or disk is full"
// - Node and file-based engines fail with ENOSPC
const QUOTA_NAMES = ['QuotaExceededError', 'NS_ERROR_DOM_QUOTA_REACHED']
const QUOTA_MESSAGE = /SQLITE_FULL|database or disk is full|ENOSPC|no space left on device/i

/**
 * Whether an error from a storage engine's setItem means storage is full.
 * Use it in `writeFailHandler`, or read `quotaExceeded` from
 * `persistor.getState().writeErrors`.
 */
export default function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const { name, code, message } = err as any
  if (QUOTA_NAMES.indexOf(name) !== -1) return true
  if (code === 'ENOSPC') return true
  // other errors use these numbers too, so they only count from a DOMException
  if ((code === 22 || code === 1014) && typeof DOMException !== 'undefined' && err instanceof DOMException)
    return true
  return typeof message === 'string' && QUOTA_MESSAGE.test(message)
}
