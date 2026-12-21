import lockfile from 'proper-lockfile'

// Keep the default stale threshold. A healthy writer refreshes well before it,
// and a cold start can outwait even a just-created orphan (15+ seconds of retries).
export function lockFederationPath(path: string, realpath = true) {
  return lockfile.lock(path, {
    realpath, stale: 10_000, update: 3_000,
    retries: { retries: 80, minTimeout: 10, maxTimeout: 200 },
  })
}
