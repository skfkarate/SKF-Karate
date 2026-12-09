import type { Metadata } from 'next'

import { CONTACT, SOCIAL_LINKS } from './contact'
import { absoluteMediaUrl, absoluteSiteUrl, DEFAULT_OG_IMAGE, generateCanonicalUrl, SITE_CONFIG } from './siteConfig'

/* ══════════════════════════════════════════════════════════════
   SEO CONSTANTS — V2 Enhanced (Digital USP + All-Area Targeting)
   ══════════════════════════════════════════════════════════════ */

export const SEO_TITLE =
  "SKF Karate | Wado Ryu Karate-Do in Karnataka | Student Records, Rankings & Tournaments"

export const SEO_TITLE_SHORT = 'SKF Karate'

export const SEO_KEYWORDS =
  'SKF, SKF Karate, Sports Karate Do Fitness and Self-Defense Association, Wado Ryu karate, karate Karnataka, karate Bangalore, karate Bengaluru, karate Kunigal, karate Herohalli, karate M P Sports Club, karate Mallathahalli, karate training Bangalore, karate tournament Karnataka, self-defense Karnataka, martial arts Bangalore, karate student records, karate student ranking, karate belt grading, karate for kids Bangalore, karate for adults, kumite, kata, kihon, bunkai, black belt grading, karate dojo Karnataka, karate association Karnataka'

export const SEO_ROBOTS =
  'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1'

export const SEO_IMAGE_ALT =
  "SKF Karate – Wado Ryu Karate-Do in Karnataka | Student Records & Rankings"

/* ══════════════════════════════════════════════════════════════
   HELPER UTILITIES
   ══════════════════════════════════════════════════════════════ */

type SeoMetadataOptions = {
  image?: string
  imageAlt?: string
  /** Override the default SEO_TITLE for this page */
  title?: string
  /** Add additional keywords specific to this page */
  keywords?: string[]
}

function cleanDescription(description: string) {
  return description.replace(/\s+/g, ' ').trim()
}

export function normalizeMetaDescription(description: string, fallback = '') {
  const clean = cleanDescription(description || fallback)

  if (clean.length <= 160) return clean

  const shortened = clean.slice(0, 157).replace(/\s+\S*$/, '')
  return `${shortened}...`
}

/* ══════════════════════════════════════════════════════════════
   buildSeoMetadata — Central metadata builder for all pages
   ══════════════════════════════════════════════════════════════ */

export function buildSeoMetadata(
  path: string,
  description: string,
  options: SeoMetadataOptions = {}
): Metadata {
  const canonicalUrl = generateCanonicalUrl(path)
  const imageUrl = options.image ? absoluteMediaUrl(options.image) : absoluteMediaUrl(DEFAULT_OG_IMAGE)
  const imageAlt = options.imageAlt || SEO_IMAGE_ALT
  const metaDescription = normalizeMetaDescription(description)
  const title = options.title || SEO_TITLE
  
  const mergedKeywords = options.keywords 
    ? `${options.keywords.join(', ')}, ${SEO_KEYWORDS}` 
    : SEO_KEYWORDS

  return {
    title,
    description: metaDescription,
    keywords: mergedKeywords,
    authors: [{ name: 'Sports Karate Do Fitness and Self-Defense Association (SKF)' }],
    publisher: 'SKF – Sports Karate Do Fitness and Self-Defense Association',
    robots: SEO_ROBOTS,
    alternates: {
      canonical: canonicalUrl,
      languages: {
        'en-IN': canonicalUrl,
        'en': canonicalUrl,
        'x-default': canonicalUrl,
      },
    },
    other: {
      'geo.region': 'IN-KA',
      'geo.placename': 'Kunigal, Bangalore, Karnataka, India',
      'geo.position': '12.9716;77.5186',
      ICBM: '12.9716, 77.5186',
      'revisit-after': '7 days',
      category: 'Sports, Martial Arts, Karate, Self-Defense, Fitness',
      classification: 'Sports Organization, Martial Arts Association, Karate Federation',
      coverage: 'India, Karnataka, Bangalore, Kunigal',
      distribution: 'Global',
      'copyright': '© SKF Sports Karate Do Fitness and Self-Defense Association, India',
    },
    openGraph: {
      type: 'website',
      siteName: 'SKF – Sports Karate Do Fitness and Self-Defense Association',
      title: "SKF | Wado Ryu Karate-Do, Karnataka | Student Records, Rankings & Tournaments",
      description:
        "SKF (Sports Karate Do Fitness and Self-Defense Association) — Wado Ryu Karate-Do training in Bengaluru and Kunigal, Karnataka. Every student keeps a digital record of belt gradings, tournament results and achievements. Karate classes for children, adults and families.",
      url: canonicalUrl,
      locale: 'en_IN',
      images: [
        {
          url: imageUrl,
          width: 1200,
          height: 630,
          alt: imageAlt,
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: "SKF | Wado Ryu Karate-Do, Karnataka | Student Records & Belt Grading",
      description:
        "SKF — Wado Ryu Karate-Do in Karnataka. Student records, belt grading history and tournament results, plus training for all ages at our Bengaluru and Kunigal centres.",
      images: [
        {
          url: imageUrl,
          alt: imageAlt,
        },
      ],
    },
  }
}

export function buildNoIndexMetadata(path: string, description: string): Metadata {
  return {
    ...buildSeoMetadata(path, description),
    robots: 'noindex, nofollow',
  }
}

/* ══════════════════════════════════════════════════════════════
   JSON-LD — Homepage (V2 Enhanced with Digital USP)
   ══════════════════════════════════════════════════════════════ */

export function buildHomeJsonLd() {
  const homepageUrl = absoluteSiteUrl('/')
  const logoUrl = absoluteMediaUrl(SITE_CONFIG.LOGO_PATH)
  const imageUrl = absoluteMediaUrl(DEFAULT_OG_IMAGE)

  return {
    '@context': 'https://schema.org',
    '@graph': [
      /* ── 1. Organization + SportsOrganization ── */
      {
        '@type': ['SportsOrganization', 'Organization', 'LocalBusiness'],
        '@id': `${homepageUrl}#organization`,
        name: 'Sports Karate Do Fitness and Self-Defense Association',
        alternateName: ['SKF', 'SKF Karate', 'SKF India', 'SKF Karnataka', 'SKF Bangalore', 'SKF Kunigal', 'Sports Karate Fitness Association', 'SKF Karate Association', 'SKF Karate Federation'],
        url: homepageUrl,
        logo: {
          '@type': 'ImageObject',
          url: logoUrl,
          width: 512,
          height: 512,
        },
        image: imageUrl,
        description:
          "Sports Karate Do Fitness and Self-Defense Association (SKF) is a Wado Ryu Karate-Do association based in Karnataka. Every enrolled student has a digital profile recording belt gradings, tournament participation and achievements, so a student's progress can be reviewed at any time. SKF offers karate-do training, belt grading, self-defence and fitness classes at its Bengaluru and Kunigal training centres.",
        sport: 'Karate',
        foundingDate: String(SITE_CONFIG.FOUNDED_YEAR),
        foundingLocation: {
          '@type': 'Place',
          name: 'Karnataka, India',
        },
        areaServed: [
          { '@type': 'Country', name: 'India' },
          { '@type': 'State', name: 'Karnataka' },
          { '@type': 'City', name: 'Bangalore' },
          { '@type': 'City', name: 'Bengaluru' },
          { '@type': 'City', name: 'Kunigal' },
          { '@type': 'City', name: 'Tumkur' },
          { '@type': 'City', name: 'Hassan' },
        ],
        address: {
          '@type': 'PostalAddress',
          streetAddress: CONTACT.ADDRESS.full,
          addressLocality: 'Bengaluru',
          addressRegion: SITE_CONFIG.STATE,
          postalCode: '560091',
          addressCountry: 'IN',
        },
        geo: {
          '@type': 'GeoCoordinates',
          latitude: '12.9716',
          longitude: '77.5186',
        },
        telephone: CONTACT.PHONE,
        email: CONTACT.EMAIL,
        sameAs: [SOCIAL_LINKS.FACEBOOK, SOCIAL_LINKS.INSTAGRAM, SOCIAL_LINKS.YOUTUBE],
        knowsAbout: [
          'Karate', 'Karate-Do', 'Shotokan Karate', 'Kumite', 'Kata', 'Kihon',
          'Self-Defense', 'Martial Arts', 'Sports Fitness', 'Karate Tournaments',
          'Combat Sports', 'Karate for Kids', 'Karate Training', 'Karate Federation',
          'Belt Grading', 'Black Belt', 'Kobudo', 'Bunkai', 'WKF Karate',
        ],
        keywords:
          'SKF karate, karate Karnataka, karate Bangalore, karate Kunigal, karate Herohalli, karate M P Sports Club, karate Mallathahalli, Wado Ryu karate, student karate records, karate belt grading, karate tournament Karnataka, self-defence Karnataka, martial arts Bangalore',
        slogan: 'Wado Ryu Karate-Do — The Way of Peace',
        hasOfferCatalog: {
          '@type': 'OfferCatalog',
          name: 'SKF Karate Programs & Benefits',
          itemListElement: [
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Student Records & Association Ranking',
                description: "Every SKF student has a digital profile holding their belt grading history, tournament records and achievement archive, together with their standing in the association ranking.",
              },
            },
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Professional Karate Training',
                description: 'Karate-do training for all levels — white belt to black belt. Kata, kumite, kihon and practical application training under SKF instructors.',
              },
            },
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Karate Tournaments',
                description: 'SKF students take part in district, state and national karate competitions, and SKF organises competitions for its members.',
              },
            },
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Self-Defense Training',
                description: 'Practical, effective self-defense classes for women, children, and adults. Karate-based techniques for real-world safety.',
              },
            },
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Karate for Kids & Juniors',
                description: 'Specialized junior karate programs building discipline, confidence, focus, and fitness in children aged 5 and above. White belt to black belt junior track.',
              },
            },
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Karate Fitness Program',
                description: 'Martial arts-based fitness for strength, agility, flexibility, and cardiovascular health. Combat sports conditioning for all age groups.',
              },
            },
            {
              '@type': 'Offer',
              itemOffered: {
                '@type': 'Service',
                name: 'Belt Grading & Digital Certification',
                description: "Official belt grading from white belt through the coloured belts to black belt (dan grades). Certifications and grading history are recorded in the student's profile.",
              },
            },
          ],
        },
        openingHoursSpecification: [
          {
            '@type': 'OpeningHoursSpecification',
            dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
            opens: '06:00',
            closes: '21:00',
          },
        ],
        priceRange: '₹₹',
        hasMap: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(CONTACT.ADDRESS.full)}`,
      },

      /* ── 2. WebSite + SearchAction + Speakable ── */
      {
        '@type': 'WebSite',
        '@id': `${homepageUrl}#website`,
        name: 'SKF – Sports Karate Do Fitness and Self-Defense Association',
        alternateName: 'SKF Karate India',
        url: homepageUrl,
        description:
          'SKF – Sports Karate Do Fitness and Self-Defense Association. Wado Ryu Karate-Do training, belt grading, student records and tournaments in Bengaluru and Kunigal, Karnataka.',
        potentialAction: {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `${homepageUrl.replace(/\/$/, '')}/search?q={search_term_string}`,
          },
          'query-input': 'required name=search_term_string',
        },
        inLanguage: 'en-IN',
        publisher: {
          '@id': `${homepageUrl}#organization`,
        },
        speakable: {
          '@type': 'SpeakableSpecification',
          cssSelector: ['.abt-hero__title', '.abt-hero__subtitle', '.home-hero-text']
        }
      },

      /* ── 3. FAQ Schema (V2 Enhanced) ── */
      {
        '@type': 'FAQPage',
        mainEntity: [
          {
            '@type': 'Question',
            name: "How does SKF record a student's progress?",
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Every student enrolled at SKF has a digital profile holding their belt grading history, tournament participation records and a permanent archive of past achievements. Students and parents can review the complete journey from white belt to black belt at any time.',
            },
          },
          {
            '@type': 'Question',
            name: 'Does SKF track student rankings and achievements digitally?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Yes. Every student has a digital profile with their standing in the association ranking and a complete digital history of gradings, belt levels, tournament results and achievements. Students and parents can always access a clear, up-to-date record of progress.',
            },
          },
          {
            '@type': 'Question',
            name: 'What style of karate does SKF teach?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'SKF teaches Wado Ryu Karate-Do. Training covers kihon (basics), kata (forms) and kumite (sparring), with belt grading from white belt to black belt and preparation for district, state and national competition.',
            },
          },
          {
            '@type': 'Question',
            name: 'Where does SKF train?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'SKF trains at its M P Sports Club and Herohalli centres in Bengaluru and at its Kunigal centre in Karnataka. Contact SKF to confirm current batch timings at each centre.',
            },
          },
          {
            '@type': 'Question',
            name: 'Does SKF conduct karate tournaments?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Yes. SKF organizes and participates in karate tournaments at multiple levels including district championships, state-level competitions, and national karate championships. Students enrolled at SKF have a clear competitive pathway from local tournaments to the highest levels of Indian karate competition. SKF also hosts open karate championships and inter-school tournaments across Karnataka.',
            },
          },
          {
            '@type': 'Question',
            name: 'What is SKF Karate?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'SKF stands for Sports Karate Do Fitness and Self-Defense Association, a Wado Ryu Karate-Do association in Karnataka. SKF provides karate-do training, belt grading, tournament participation, self-defence and fitness classes for children and adults.',
            },
          },
          {
            '@type': 'Question',
            name: 'How can I join karate classes at SKF?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: "You can join SKF karate classes by visiting the official SKF website at skfkarate.org, calling the nearest SKF branch, or walking into any SKF dojo in Bangalore or Kunigal. SKF offers beginner to advanced karate training for all age groups.",
            },
          },
          {
            '@type': 'Question',
            name: 'Does SKF offer karate classes for kids in Bangalore?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Yes. SKF runs junior karate programmes for children. The programme builds discipline, confidence, focus and physical fitness, taking students through a structured curriculum from white belt to black belt. Classes for children are held at the SKF Bengaluru centres.',
            },
          },
          {
            '@type': 'Question',
            name: 'Does SKF offer self-defense classes?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Yes. SKF provides practical self-defence training for women, children and adults as a core part of its programs. The self-defence classes are based on karate-do techniques and are taught at SKF training centres.',
            },
          },
          {
            '@type': 'Question',
            name: 'Where is SKF karate located?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'SKF – Sports Karate Do Fitness and Self-Defense Association trains at M P Sports Club and Herohalli in Bengaluru, and at Kunigal in Karnataka. Contact SKF to find the nearest centre and current timings.',
            },
          },
          {
            '@type': 'Question',
            name: 'Which is the best karate class in Herohalli Bangalore?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'SKF – Sports Karate Do Fitness and Self-Defense Association offers karate training at its Herohalli centre in Bengaluru, serving Herohalli and nearby areas of West Bengaluru. Contact the centre for current batch timings.',
            },
          },
          {
            '@type': 'Question',
            name: "How does SKF's student ranking system work?",
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'Every student enrolled at SKF is assigned a rank within the association based on their belt level, grading performance and tournament achievements. The rank is updated as results are published. The full history — every belt grading and every published tournament result — is recorded in the student\'s digital profile.',
            },
          },
          {
            '@type': 'Question',
            name: 'What are the benefits of joining SKF karate?',
            acceptedAnswer: {
              '@type': 'Answer',
              text: 'SKF membership includes: (1) a digital student profile with the student\'s standing in the association ranking, (2) a complete digital record of gradings, tournaments and achievements, (3) karate training from white belt to black belt under SKF instructors, (4) the opportunity to take part in district, state and national karate tournaments, (5) practical self-defence training, (6) junior programmes for children, (7) fitness and conditioning, and (8) official belt grading and certification.',
            },
          },
        ],
      },

      /* ── 4. Branch LocalBusiness — Herohalli ── */
      {
        '@type': ['SportsActivityLocation', 'LocalBusiness'],
        name: 'SKF Karate — Herohalli, Bengaluru',
        description:
          'SKF Sports Karate Do Fitness and Self-Defense Association — Herohalli, Bengaluru. Karate-do training, belt grading, self-defence classes and junior programmes at the Herohalli centre.',
        url: absoluteSiteUrl('/classes/bangalore/herohalli'),
        telephone: CONTACT.PHONE,
        address: {
          '@type': 'PostalAddress',
          streetAddress: CONTACT.ADDRESS.full,
          addressLocality: 'Herohalli',
          addressRegion: 'Karnataka',
          postalCode: '560091',
          addressCountry: 'IN',
        },
        geo: {
          '@type': 'GeoCoordinates',
          latitude: '12.9716',
          longitude: '77.5186',
        },
        openingHoursSpecification: [
          {
            '@type': 'OpeningHoursSpecification',
            dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
            opens: '06:00',
            closes: '21:00',
          },
        ],
        priceRange: '₹₹',
        parentOrganization: { '@id': `${homepageUrl}#organization` },
        keywords: 'karate Herohalli, karate classes Herohalli, martial arts Herohalli, self-defence Herohalli Bengaluru, SKF Herohalli, Wado Ryu Herohalli',
      },

      /* ── 5. Branch LocalBusiness — MPSC / Ullal ── */
      {
        '@type': ['SportsActivityLocation', 'LocalBusiness'],
        name: 'SKF Karate — M P Sports Club Branch, Bangalore',
        description:
          'SKF Sports Karate Do Fitness and Self-Defense Association — M P Sports Club, Bengaluru. Karate-do training, kumite and kata coaching, self-defence classes and junior programmes in Mallathahalli and surrounding areas of Bengaluru.',
        url: absoluteSiteUrl('/classes/bangalore/mp-sports-club'),
        telephone: CONTACT.PHONE,
        address: {
          '@type': 'PostalAddress',
          streetAddress: CONTACT.HQ_ADDRESS,
          addressLocality: 'Mallathahalli',
          addressRegion: 'Karnataka',
          postalCode: '560056',
          addressCountry: 'IN',
        },
        priceRange: '₹₹',
        parentOrganization: { '@id': `${homepageUrl}#organization` },
        keywords: 'karate Mallathahalli, karate classes M P Sports Club, martial arts Mallathahalli Bengaluru, self-defence Mallathahalli, SKF M P Sports Club',
      },

      /* ── 6. Branch LocalBusiness — Kunigal ── */
      {
        '@type': ['SportsActivityLocation', 'LocalBusiness'],
        name: 'SKF Karate — Kunigal',
        description:
          'SKF Sports Karate Do Fitness and Self-Defense Association training centre in Kunigal, Karnataka, serving Kunigal and the surrounding Tumkur district.',
        url: absoluteSiteUrl('/classes/kunigal/kunigal'),
        telephone: CONTACT.PHONE,
        address: {
          '@type': 'PostalAddress',
          streetAddress: 'Kunigal Main',
          addressLocality: 'Kunigal',
          addressRegion: 'Karnataka',
          postalCode: '572130',
          addressCountry: 'IN',
        },
        priceRange: '₹₹',
        parentOrganization: { '@id': `${homepageUrl}#organization` },
        keywords: 'karate Kunigal, best karate Kunigal, martial arts Kunigal, SKF Kunigal HQ',
      },
    ],
  }
}

/* ══════════════════════════════════════════════════════════════
   JSON-LD — Breadcrumb + FAQ utilities
   ══════════════════════════════════════════════════════════════ */

export function buildBreadcrumbJsonLd(name: string, path: string) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Home',
        item: absoluteSiteUrl('/'),
      },
      {
        '@type': 'ListItem',
        position: 2,
        name,
        item: absoluteSiteUrl(path),
      },
    ],
  }
}

export function buildFaqJsonLd(items: Array<{ question: string; answer: string }>) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  }
}

/* ══════════════════════════════════════════════════════════════
   JSON-LD — SportsEvent (for tournament/event pages)
   ══════════════════════════════════════════════════════════════ */

export function buildSportsEventJsonLd(event: {
  name: string
  description: string
  startDate: string
  endDate?: string
  venue: string
  city: string
  url: string
  image?: string
}) {
  return {
    '@context': 'https://schema.org',
    '@type': 'SportsEvent',
    name: event.name,
    description: event.description,
    startDate: event.startDate,
    endDate: event.endDate || event.startDate,
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    location: {
      '@type': 'Place',
      name: event.venue,
      address: {
        '@type': 'PostalAddress',
        addressLocality: event.city,
        addressRegion: 'Karnataka',
        addressCountry: 'IN',
      },
    },
    organizer: {
      '@id': `${absoluteSiteUrl('/')}#organization`,
    },
    sport: 'Karate',
    url: absoluteSiteUrl(event.url),
    image: event.image ? absoluteMediaUrl(event.image) : absoluteMediaUrl(DEFAULT_OG_IMAGE),
  }
}
