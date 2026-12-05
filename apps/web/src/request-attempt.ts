export interface Attempt { key: string; hash: string }

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

export function readAttempt(storageKey: string): Attempt | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(storageKey) ?? 'null') as Partial<Attempt> | null
    return typeof value?.key === 'string' && uuid.test(value.key) && typeof value.hash === 'string' && /^[a-f0-9]{64}$/.test(value.hash)
      ? { key: value.key, hash: value.hash }
      : null
  } catch {
    return null
  }
}

export function writeAttempt(storageKey: string, attempt: Attempt | null) {
  try {
    if (attempt) window.sessionStorage.setItem(storageKey, JSON.stringify(attempt))
    else window.sessionStorage.removeItem(storageKey)
  } catch {
    // The mounted form still retains its latest attempt in memory.
  }
}

export async function payloadHash(payload: unknown) {
  const encoded = new TextEncoder().encode(JSON.stringify(payload))
  const digest = await crypto.subtle.digest('SHA-256', encoded)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
