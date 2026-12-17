/**
 * Pure, read-only storage reconciliation.
 *
 * The report distinguishes referenced objects, orphan candidates, missing
 * references and duplicate references. It never deletes anything and never
 * changes a hosted bucket's visibility. Cleanup remains a separate, explicit,
 * reviewed operation after the report has been verified against backups.
 */
export type StorageObjectRef = {
  bucket: string
  path: string
  size: number
  updatedAt?: string | null
}

export type StorageReference = {
  bucket: string
  path: string
  source: string
}

export type BucketReconciliation = {
  bucket: string
  objects: number
  referencedObjects: number
  orphanCandidates: number
  missingReferences: number
  duplicateReferences: number
  totalBytes: number
  referencedBytes: number
  orphanCandidateBytes: number
  prefixes: Array<{ prefix: string; objects: number; bytes: number }>
}

export type StorageReconciliation = {
  generatedAt: string
  dryRun: true
  buckets: BucketReconciliation[]
  totals: {
    objects: number
    referencedObjects: number
    orphanCandidates: number
    missingReferences: number
    duplicateReferences: number
    totalBytes: number
    referencedBytes: number
    orphanCandidateBytes: number
  }
  orphanCandidates: StorageObjectRef[]
  missingReferences: StorageReference[]
  duplicateReferences: Array<StorageReference & { count: number }>
}

function normalisePath(path: string) {
  return String(path || '').replace(/^\/+/, '')
}

function firstSegment(path: string) {
  const [segment] = normalisePath(path).split('/')
  return segment || '(root)'
}

export function reconcileStorage(
  objects: StorageObjectRef[],
  references: StorageReference[],
  generatedAt = new Date().toISOString()
): StorageReconciliation {
  const objectMap = new Map<string, StorageObjectRef>()
  for (const object of objects) {
    objectMap.set(`${object.bucket}/${normalisePath(object.path)}`, {
      ...object,
      path: normalisePath(object.path),
    })
  }

  const referenceCounts = new Map<string, number>()
  for (const reference of references) {
    const key = `${reference.bucket}/${normalisePath(reference.path)}`
    referenceCounts.set(key, (referenceCounts.get(key) || 0) + 1)
  }

  const bucketNames = Array.from(new Set([
    ...objects.map((object) => object.bucket),
    ...references.map((reference) => reference.bucket),
  ])).sort()

  const orphanCandidates: StorageObjectRef[] = []
  const missingReferences: StorageReference[] = []
  const duplicateReferences: Array<StorageReference & { count: number }> = []

  for (const reference of references) {
    const key = `${reference.bucket}/${normalisePath(reference.path)}`
    const count = referenceCounts.get(key) || 0
    if (count > 1 && !duplicateReferences.some((entry) => `${entry.bucket}/${entry.path}` === key)) {
      duplicateReferences.push({ ...reference, path: normalisePath(reference.path), count })
    }
    if (!objectMap.has(key)) {
      if (!missingReferences.some((entry) => `${entry.bucket}/${normalisePath(entry.path)}` === key)) {
        missingReferences.push({ ...reference, path: normalisePath(reference.path) })
      }
    }
  }

  for (const [key, object] of objectMap) {
    if (!referenceCounts.has(key)) orphanCandidates.push(object)
  }

  const buckets: BucketReconciliation[] = bucketNames.map((bucket) => {
    const bucketObjects = objects.filter((object) => object.bucket === bucket)
    const bucketOrphans = orphanCandidates.filter((object) => object.bucket === bucket)
    const bucketMissing = missingReferences.filter((reference) => reference.bucket === bucket)
    const bucketDuplicates = duplicateReferences.filter((reference) => reference.bucket === bucket)
    const prefixMap = new Map<string, { objects: number; bytes: number }>()
    for (const object of bucketObjects) {
      const prefix = firstSegment(object.path)
      const current = prefixMap.get(prefix) || { objects: 0, bytes: 0 }
      current.objects += 1
      current.bytes += object.size
      prefixMap.set(prefix, current)
    }
    const referencedBytes = bucketObjects
      .filter((object) => referenceCounts.has(`${bucket}/${object.path}`))
      .reduce((sum, object) => sum + object.size, 0)
    return {
      bucket,
      objects: bucketObjects.length,
      referencedObjects: bucketObjects.length - bucketOrphans.length,
      orphanCandidates: bucketOrphans.length,
      missingReferences: bucketMissing.length,
      duplicateReferences: bucketDuplicates.length,
      totalBytes: bucketObjects.reduce((sum, object) => sum + object.size, 0),
      referencedBytes,
      orphanCandidateBytes: bucketOrphans.reduce((sum, object) => sum + object.size, 0),
      prefixes: Array.from(prefixMap.entries())
        .map(([prefix, stats]) => ({ prefix, ...stats }))
        .sort((a, b) => b.bytes - a.bytes),
    }
  })

  const totals = buckets.reduce(
    (sum, bucket) => ({
      objects: sum.objects + bucket.objects,
      referencedObjects: sum.referencedObjects + bucket.referencedObjects,
      orphanCandidates: sum.orphanCandidates + bucket.orphanCandidates,
      missingReferences: sum.missingReferences + bucket.missingReferences,
      duplicateReferences: sum.duplicateReferences + bucket.duplicateReferences,
      totalBytes: sum.totalBytes + bucket.totalBytes,
      referencedBytes: sum.referencedBytes + bucket.referencedBytes,
      orphanCandidateBytes: sum.orphanCandidateBytes + bucket.orphanCandidateBytes,
    }),
    {
      objects: 0,
      referencedObjects: 0,
      orphanCandidates: 0,
      missingReferences: 0,
      duplicateReferences: 0,
      totalBytes: 0,
      referencedBytes: 0,
      orphanCandidateBytes: 0,
    }
  )

  return {
    generatedAt,
    dryRun: true,
    buckets,
    totals,
    orphanCandidates,
    missingReferences,
    duplicateReferences,
  }
}
