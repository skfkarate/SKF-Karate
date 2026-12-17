export default function robots() {
    return {
        rules: [
            {
                userAgent: '*',
                // Approved public athlete profiles are intentionally discoverable.
                // Non-public profiles send noindex metadata and are never listed
                // in the sitemap. Certificate document endpoints and the portal
                // remain private; verification pages are registry-only but are
                // not advertised for indexing.
                allow: ['/', '/athlete/'],
                disallow: ['/portal', '/api', '/verify'],
            },
        ],
        sitemap: 'https://www.skfkarate.org/sitemap.xml',
    }
}
