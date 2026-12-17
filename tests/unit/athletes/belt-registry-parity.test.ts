import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { BELTS } from '@/data/constants/belts'

// The administration app was renamed from SKF-FeeTrack to Team-SKF. Keep the
// parity contract against the actual sibling checkout instead of silently
// skipping when only the new folder name exists.
const feetrackRegistryCandidates = ['Team-SKF', 'SKF-FeeTrack'].map((folder) =>
  path.resolve(process.cwd(), '..', folder, 'src', 'lib', 'belt-registry.ts')
)
const feetrackRegistryPath =
  feetrackRegistryCandidates.find((candidate) => existsSync(candidate)) ||
  feetrackRegistryCandidates[0]
const registryExists = existsSync(feetrackRegistryPath)

type RegistryEntry = { key: string; label: string; kyuOrDan: string; order: number }

function readFeeTrackRegistry(): RegistryEntry[] {
  const source = readFileSync(feetrackRegistryPath, 'utf8')
  const pattern =
    /key:\s*'([^']+)',\s*label:\s*'([^']+)',\s*kyuOrDan:\s*'([^']+)',\s*order:\s*(\d+)/g

  return Array.from(source.matchAll(pattern), (match) => ({
    key: match[1],
    label: match[2],
    kyuOrDan: match[3],
    order: Number(match[4]),
  }))
}

describe('FeeTrack belt registry parity with SKF-Karate', () => {
  it.skipIf(!registryExists)('matches the canonical 11-belt registry exactly', () => {
    const feetrack = readFeeTrackRegistry()

    expect(feetrack).toHaveLength(BELTS.length)
    expect(
      feetrack.map(({ key, label, kyuOrDan, order }) => ({ key, label, kyuOrDan, order }))
    ).toEqual(
      BELTS.map(({ colour, label, kyuOrDan, order }) => ({
        key: colour,
        label,
        kyuOrDan,
        order,
      }))
    )
  })
})
