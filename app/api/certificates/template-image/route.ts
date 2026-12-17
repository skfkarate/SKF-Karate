// Blank signature-bearing masters are never delivered through a URL proxy.
// Staff template tooling uses private, scoped asset reads on the server.
export async function GET() {
  return Response.json({ error: 'Blank certificate masters are not available through this endpoint.' }, { status: 403, headers: { 'Cache-Control': 'private, no-store', 'Vary': 'Cookie, Authorization' } })
}
