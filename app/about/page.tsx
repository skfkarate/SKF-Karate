import type { Metadata } from 'next'
import Link from 'next/link'
import Image from 'next/image'
import { FaCheckCircle, FaTrophy, FaBuilding, FaUsers, FaShieldAlt, FaCertificate, FaMapMarkerAlt } from 'react-icons/fa'
import { getPublicExecutiveCommitteeLive } from '@/lib/server/repositories/senseis-live'
import { getAllCitiesLive } from '@/lib/server/repositories/classes-live'
import type { SenseiBranchAssignment, SenseiProfile } from '@/lib/types/sensei'
import JsonLdScript from '@/components/JsonLdScript'
import { buildBreadcrumbJsonLd, buildSeoMetadata } from '@/data/constants/seo'
import { absoluteSiteUrl } from '@/data/constants/siteConfig'

export const metadata: Metadata = buildSeoMetadata(
    '/about',
    'Learn about SKF Karate, a Karnataka karate association training students in traditional karate, self-defense, kata, kumite, and black belt discipline.'
)

import { buildOrgJsonLd, LEGACY_HIGHLIGHTS, AFFILIATIONS, SITE_CONFIG } from '@/data/constants/siteConfig'
import './about.css'

function formatAssignmentLabel(assignments: SenseiBranchAssignment[] = []) {
    const branchNames = Array.from(
        new Set(assignments.map((assignment) => assignment.branchName.trim()).filter(Boolean))
    )

    return branchNames.join(', ')
}

function hasDisplayRank(instructor: SenseiProfile) {
    const rank = String(instructor.dan || '').trim()
    if (!rank) return false

    return rank !== 'Lead Instructor' || instructor.isFounder || /^sensei\b/i.test(instructor.name)
}

export default async function AboutPage() {
    const committee = await getPublicExecutiveCommitteeLive()
    const founder = committee.find((instructor) => instructor.isFounder) || committee[0]
    const activeCommittee = committee.filter((instructor) => instructor.id !== founder.id)
    const jsonLd = buildOrgJsonLd()
    const trainingCentreCount = (await getAllCitiesLive()).reduce((sum, city) => sum + city.branches.length, 0)
    const breadcrumbJsonLd = buildBreadcrumbJsonLd('About', '/about')

    const founderSchema = {
        '@context': 'https://schema.org',
        '@type': 'Person',
        name: founder.name,
        jobTitle: founder.title,
        description: `Founder and Chief Instructor at SKF Karate. ${founder.dan} grade in traditional karate.`,
        image: absoluteSiteUrl(founder.imageUrl),
        worksFor: {
            '@type': 'Organization',
            name: 'SKF – Sports Karate Do Fitness and Self-Defense Association',
            sameAs: absoluteSiteUrl('/')
        },
        knowsAbout: ['Karate', 'Karate-Do', 'Wado Ryu', 'Self-Defence', 'Kumite', 'Kata']
    }

    return (
        <div className="abt-page">
            <JsonLdScript data={jsonLd} />
            <JsonLdScript data={breadcrumbJsonLd} />
            <JsonLdScript data={founderSchema} />
            
            {/* ── AMBIENT ORBS ── */}
            <div className="abt-orb abt-orb--1" />
            <div className="abt-orb abt-orb--2" />
            <div className="abt-orb abt-orb--3" />
            
            <div className="abt-watermark">伝統</div>

            {/* ═══════ HERO ═══════ */}
            <header className="abt-hero">
                <Image 
                    src={SITE_CONFIG.LOGO_PATH} 
                    alt="SKF Official Logo" 
                    width={100} 
                    height={100} 
                    className="abt-hero__logo"
                    priority 
                />
                
                <div className="abt-hero__badge">
                    <span className="abt-hero__badge-dot"></span>
                    Est. {SITE_CONFIG.FOUNDED_YEAR}
                </div>

                <h1 className="abt-hero__title">
                    <span className="abt-hero__title-line">Wado Ryu</span>
                    <span className="abt-hero__title-accent">Karate-Do</span>
                </h1>
                
                <p className="abt-hero__subtitle">
                    SKF Karate teaches Wado Ryu Karate-Do — the Way of Peace — at its Bengaluru and Kunigal training centres. Training covers kihon, kata and kumite, with belt grading from white belt to black belt and a digital record of every student&apos;s progress.
                </p>

                {/* ── STATS BENTO ── */}
                <div className="abt-stats-bento">
                    <div className="abt-stat-card">
                        <div className="abt-stat-val">{SITE_CONFIG.FOUNDED_YEAR}</div>
                        <div className="abt-stat-lbl"><FaBuilding style={{ color: 'var(--gold)' }}/> Established</div>
                    </div>
                    <div className="abt-stat-card">
                        <div className="abt-stat-val">{trainingCentreCount}</div>
                        <div className="abt-stat-lbl"><FaMapMarkerAlt style={{ color: 'var(--gold)' }}/> Training Centres</div>
                    </div>
                    <div className="abt-stat-card">
                        <div className="abt-stat-val">Wado&nbsp;Ryu</div>
                        <div className="abt-stat-lbl"><FaCertificate style={{ color: 'var(--gold)' }}/> Style</div>
                    </div>
                    <div className="abt-stat-card">
                        <div className="abt-stat-val">Bengaluru & Kunigal</div>
                        <div className="abt-stat-lbl"><FaUsers style={{ color: 'var(--gold)' }}/> Where We Train</div>
                    </div>
                </div>
            </header>

            {/* ═══════ THE ESTABLISHMENT ═══════ */}
            <section className="abt-section">
                <div className="abt-legacy-grid">
                    <div className="abt-legacy-text">
                        <div className="abt-section__tag">Our History</div>
                        <h2 className="abt-section__title">The Establishment</h2>
                        <h3>Founder & Technical Director: {founder.name}</h3>
                                        <p>
                            Founded in {SITE_CONFIG.FOUNDED_YEAR}, SKF Karate teaches Wado Ryu Karate-Do&nbsp;— the Way of Peace. What began as a single dojo is now taught at training centres in Bengaluru and Kunigal, with a structured syllabus from white belt to black belt.
                        </p>
                        <p>
                            Training is organised as a school of character as well as a sport: kihon, kata and kumite are taught together, and students who choose to compete are prepared for district, state and national tournaments.
                        </p>
                        
                        <div className="abt-quote">
                            <div className="abt-quote__text">
                                SKF Karate trains students to stay composed under pressure&nbsp;— on the mat, in grading and in competition.
                            </div>
                            <div className="abt-quote__author">SKF Karate</div>
                        </div>
                    </div>
                    
                    <div className="abt-focus-image">
	                        <Image
	                            src={founder.imageUrl}
	                            alt={founder.name}
	                            fill
	                            sizes="(max-width: 900px) 100vw, 50vw"
	                            style={{ objectFit: 'cover', objectPosition: founder.objectPosition || 'center' }}
	                            priority
	                        />
                        <div className="abt-focus-overlay">
                            <div style={{ textAlign: 'left' }}>
                                <div style={{ color: 'var(--gold)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '2px', fontSize: '0.75rem', marginBottom: '0.3rem' }}>{founder.title}</div>
                                <div style={{ color: '#fff', fontWeight: 800, fontSize: '1.5rem', textTransform: 'uppercase', marginBottom: '0.3rem' }}>{founder.name}</div>
                                <div style={{ color: 'rgba(255,255,255,0.7)', fontSize: '0.9rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}><FaCertificate style={{ color: 'var(--gold)' }} /> {founder.dan}</div>
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            {/* ═══════ THE LEGACY ═══════ */}
            <section className="abt-section">
                <div className="abt-legacy-grid abt-legacy-grid--reverse">
                    <div className="abt-legacy-text">
                        <div className="abt-section__tag">Results</div>
                        <h2 className="abt-section__title">The Champions&apos; Legacy</h2>
                        <p>
                            SKF students compete at district, state and national karate competitions, and sit belt gradings from white belt through the coloured belts to black belt. Results and gradings appear on the public results and rankings pages once they are published.
                        </p>
                        
                        <div className="abt-plaque-list">
                            {LEGACY_HIGHLIGHTS.map((hl, i) => (
                                <div className="abt-plaque" key={i}>
                                    <FaTrophy className="abt-plaque-icon" />
                                    <div className="abt-plaque-text">{hl}</div>
                                </div>
                            ))}
                        </div>
                    </div>
                    
                    <div className="abt-focus-image" style={{ borderColor: 'rgba(255,183,3,0.2)' }}>
	                        <Image src="/gallery/In Dojo.jpeg" alt="SKF Training" fill sizes="(max-width: 900px) 100vw, 50vw" style={{ objectPosition: 'center 40%' }} />
                    </div>
                </div>
            </section>

            {/* ═══════ EXECUTIVE COMMITTEE ═══════ */}
            <section className="abt-section">
                <div className="abt-section__header">
                    <div className="abt-section__tag">Leadership</div>
                    <h2 className="abt-section__title">Executive Committee</h2>
                    <p className="abt-section__sub">
                        The people who lead SKF Karate and set the standard of teaching at every training centre.
                    </p>
                </div>

                <div className="abt-roster-grid">
                    {activeCommittee.map((instructor, idx) => (
                        <Link key={instructor.id || idx} href={`/instructors/${instructor.slug}`} className="abt-roster-card">
                            <div className="abt-roster-card__imgwrap">
	                                <Image
	                                    src={instructor.imageUrl}
	                                    alt={instructor.name}
	                                    fill
	                                    sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 25vw"
	                                    style={{
                                        objectPosition: instructor.hidePhoto ? 'center 25%' : (instructor.objectPosition || 'center'),
                                        objectFit: instructor.hidePhoto ? 'contain' : 'cover',
                                        opacity: instructor.hidePhoto ? 0.3 : 1,
                                        inset: instructor.hidePhoto ? '2rem' : '0'
                                    }}
                                />
                            </div>
                            <div className="abt-roster-card__gradient" />
                            
                            <div className="abt-roster-card__content">
                                <div className="abt-roster-title">{instructor.title}</div>
                                <div className="abt-roster-name">{instructor.name}</div>
                                
                                <div className="abt-roster-meta">
                                    {hasDisplayRank(instructor) && (
                                        <div className="abt-roster-pill"><FaCertificate style={{ color: 'var(--gold)' }} /> {instructor.dan}</div>
                                    )}
                                    {formatAssignmentLabel(instructor.assignments) && (
                                        <div className="abt-roster-pill"><FaMapMarkerAlt style={{ color: 'var(--crimson-light)' }} /> {formatAssignmentLabel(instructor.assignments)}</div>
                                    )}
                                </div>
                            </div>
                        </Link>
                    ))}
                </div>
            </section>

            {/* ═══════ AFFILIATIONS & TRUST CENTER ═══════ */}
            <section className="abt-section" style={{ paddingTop: '2rem' }}>
                <div className="abt-trust-center">
                    <h2 className="abt-section__title" style={{ fontSize: '1.8rem', marginBottom: '3rem' }}>Affiliations</h2>
                    
                    <div className="abt-affil-grid">
                        {AFFILIATIONS.map((logo, i) => (
                            <Image key={i} src={logo.src} alt={logo.alt} width={logo.width} height={logo.height} />
                        ))}
                    </div>

                    <div className="abt-trust-badges">
                        <div className="abt-trust-badge">
                            <FaShieldAlt />
                            <div className="abt-trust-badge__title">Qualified Instruction</div>
                            <div className="abt-trust-badge__desc">Classes are led by SKF instructors and led at each centre by the branch Sensei.</div>
                        </div>
                        <div className="abt-trust-badge">
                            <FaCheckCircle />
                            <div className="abt-trust-badge__title">Recorded Progress</div>
                            <div className="abt-trust-badge__desc">Belt gradings, tournament results and achievements are recorded in each student&apos;s digital profile.</div>
                        </div>
                    </div>
                </div>
            </section>

            {/* ═══════ CALL TO ACTION ═══════ */}
            <section className="abt-section abt-cta-section">
                <div className="abt-cta-card">
                    <div className="abt-cta-glow"></div>
                    <div className="abt-cta-content">
                        <div className="abt-section__tag" style={{ marginBottom: '1rem' }}>Take Action</div>
                        <h3 className="abt-cta-title">Ready To Join The Legacy?</h3>
                        <p className="abt-cta-desc">
                            Train Wado Ryu Karate-Do at an SKF centre. Book a trial class to meet the instructors and watch a session.
                        </p>
                        <Link href="/book-trial" className="abt-cta-btn">
                            <span>Book Your Free Trial</span>
                            <span className="abt-cta-btn-icon">→</span>
                        </Link>
                    </div>
                </div>
            </section>

        </div>
    )
}
