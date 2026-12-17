import type { FrozenSnapshot } from './model'

/**
 * A historical certificate may carry two kinds of frozen evidence:
 *
 * - `issued_snapshot` is the evidence that existed when the certificate was
 *   issued. It is immutable and is never replaced by recovery.
 * - `reconstruction_snapshot` is reviewed digital evidence attached later by
 *   migration 140. It lives beside the original evidence, not on top of it.
 *
 * Normal issuance stores only `issued_snapshot` and `render_hash`. Recovery
 * stores only `reconstruction_snapshot` and `reconstruction_hash`, leaving the
 * historical row's number, date, grade, snapshot and render hash untouched.
 */
export type CertificateEvidenceRow = {
  issued_snapshot?: unknown
  reconstruction_snapshot?: unknown
  render_hash?: string | null
  reconstruction_hash?: string | null
  template_version_id?: string | null
}

export type CertificateRenderEvidence = {
  snapshot: FrozenSnapshot | null
  hash: string | null
  templateVersionId: string | null
  reconstructed: boolean
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function textValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function certificateRenderEvidence(row: CertificateEvidenceRow): CertificateRenderEvidence {
  const reconstructed = objectValue(row.reconstruction_snapshot)
  if (reconstructed) {
    const snapshot = reconstructed as unknown as FrozenSnapshot
    return {
      snapshot,
      hash: textValue(row.reconstruction_hash) || textValue(reconstructed.compositionHash),
      templateVersionId: textValue(reconstructed.templateVersionId) || textValue(row.template_version_id),
      reconstructed: true,
    }
  }

  const issued = objectValue(row.issued_snapshot)
  return {
    snapshot: issued ? issued as unknown as FrozenSnapshot : null,
    hash: textValue(row.render_hash),
    templateVersionId: textValue(row.template_version_id),
    reconstructed: false,
  }
}

/**
 * Public registry display prefers the evidence that was present at issuance.
 * When a legacy snapshot has no usable field values, reviewed reconstruction
 * fills only the missing display fields; the original object stays untouched.
 */
export function certificateDisplaySnapshot(row: CertificateEvidenceRow): Record<string, unknown> {
  const issued = objectValue(row.issued_snapshot)
  const reconstructed = objectValue(row.reconstruction_snapshot)
  if (!issued || Object.keys(issued).length === 0) return reconstructed || {}
  return issued
}

export function certificateDisplayValues(row: CertificateEvidenceRow): Record<string, unknown> {
  const issued = objectValue(row.issued_snapshot)
  const reconstruction = objectValue(row.reconstruction_snapshot)
  const issuedValues = objectValue(issued?.fieldValues)
  const reconstructionValues = objectValue(reconstruction?.fieldValues)
  if (issuedValues && Object.keys(issuedValues).length > 0) return issuedValues
  return reconstructionValues || {}
}
