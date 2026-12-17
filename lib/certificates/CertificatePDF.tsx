import React from 'react'
import { Document, Page, Image } from '@react-pdf/renderer'
import type { CertificateData } from './CertificateRenderer'
export const mmToPoints = (mm: number) => mm * 72 / 25.4
// The high-resolution canonical composition includes measured font outlines.
// PDF embeds that same output; no second text/font layout engine is involved.
export function CertificatePDF({ data, png }: { data: CertificateData; png: Buffer }) {
  const width = mmToPoints(data.widthMm), height = mmToPoints(data.heightMm)
  return <Document title={`SKF Certificate ${data.certificateNumber}`} author="Sports Karate-Do Fitness & Self Defence Association">
    <Page size={[width, height]} wrap={false} style={{ padding: 0 }}>
      {/* eslint-disable-next-line jsx-a11y/alt-text -- react-pdf has no alt property */}
      <Image src={{ data: png, format: 'png' }} style={{ width, height }} />
    </Page>
  </Document>
}
