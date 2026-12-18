import Image from "next/image";
import type { ReactNode } from "react";
import AddressSearch from "./address-search";

const icons = {
  pin: <><path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></>,
  noise: <path d="M3 10v4h4l5 4V6l-5 4H3Zm13-1a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10"/>,
  home: <><path d="m3 11 9-8 9 8M5 10v10h14V10"/><path d="M10 20v-6h4v6"/></>,
  maintenance: <path d="M21 7a5 5 0 0 1-6.6 4.7l-8 8a2.1 2.1 0 0 1-3-3l8-8A5 5 0 0 1 17 3l-3 3 4 4 3-3Z"/>,
  management: <path d="M4 5h16v12h-8l-5 4v-4H4V5Zm4 5h8m-8 3h5"/>,
  shield: <><path d="M12 22s7-3.5 7-10V6l-7-3-7 3v6c0 6.5 7 10 7 10Z"/><path d="m9 12 2 2 4-4"/></>,
  clean: <path d="m12 2 1.9 6.1L20 10l-6.1 1.9L12 18l-1.9-6.1L4 10l6.1-1.9L12 2Zm7 13v6m-3-3h6M5 3v4M3 5h4"/>,
  records: <><path d="m3 9 9-5 9 5H3Zm1 11h16M6 12v5m6-5v5m6-5v5"/></>,
} satisfies Record<string, ReactNode>;

function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round"
      strokeLinejoin="round">
      {icons[name]}
    </svg>
  );
}

const categories = [
  { icon: "noise", title: "Noise", text: "Street noise, neighbors, and sound insulation." },
  { icon: "home", title: "Apartment condition", text: "Finishes, heat, water, ventilation, and pests." },
  { icon: "maintenance", title: "Maintenance", text: "Repairs and elevator reliability." },
  { icon: "shield", title: "Safety", text: "How residents feel in entrances and common areas." },
  { icon: "clean", title: "Cleanliness", text: "Shared spaces, garbage collection, and upkeep." },
  { icon: "management", title: "Management", text: "How management treats renters and responds to complaints." },
] as const;

export default function Home() {
  return (
    <main id="main-content" tabIndex={-1}>
      <section aria-labelledby="hero-heading" className="bg-[#f6f5ed]">
        <div className="frame grid items-center gap-5 py-6 sm:gap-7 sm:py-8 lg:grid-cols-2 lg:gap-10">
          <div className="min-w-0">
            <p className="mb-3 flex items-center gap-2 text-xs font-bold tracking-[0.16em] text-pine uppercase"><Icon name="pin" /> New York City rentals</p>
            <h1 id="hero-heading" className="display max-w-[18ch] text-[clamp(2.35rem,4.45vw,4.1rem)] leading-[1.02] tracking-[-0.055em]">
              Know the building before you sign the lease.
            </h1>
            <p className="mt-3 max-w-md text-base leading-relaxed text-muted">
              A clearer picture of NYC apartment buildings, informed by verified renters and official city records.
            </p>
            <AddressSearch />
          </div>
          <div className="relative aspect-[1.65] overflow-hidden rounded-[23px] bg-[#d5ddcd] sm:max-lg:max-h-80 lg:aspect-[1.55]">
            <Image
              src="/nyc-brownstones.webp"
              alt="Tree-lined street with brick brownstones and iron-railed stoops"
              fill
              sizes="(min-width: 1280px) 588px, (min-width: 1024px) 46vw, 94vw"
              loading="eager"
              className="object-cover"
            />
          </div>
        </div>
      </section>

      <section id="categories" aria-labelledby="categories-heading" className="frame scroll-mt-6 py-7 sm:py-9">
        <h2 id="categories-heading" className="display text-[clamp(1.85rem,3.4vw,2.65rem)] leading-tight tracking-[-0.045em]">What renters review</h2>
        <ul className="mt-4 grid grid-cols-2 gap-2.5 md:grid-cols-3 lg:grid-cols-6">
          {categories.map(({ icon, title, text }) => (
            <li key={title} className="rounded-xl border border-line bg-white p-3 lg:p-3.5">
              <span className="mb-2 grid size-8 place-items-center rounded-lg [&>svg]:size-5 bg-mint text-pine"><Icon name={icon} /></span>
              <h3 className="text-sm font-bold sm:text-base">{title}</h3>
              <p className="mt-1 text-[13px] leading-snug text-muted">{text}</p>
            </li>
          ))}
        </ul>
      </section>

      <section id="how-it-works" aria-labelledby="how-heading" className="frame scroll-mt-6 pb-8 sm:pb-10">
        <div className="grid gap-5 rounded-[24px] bg-pine p-5 text-white sm:p-7 lg:grid-cols-[0.85fr_1fr_1fr] lg:gap-7">
          <div>
            <h2 id="how-heading" className="display text-4xl leading-[1.05] tracking-[-0.045em]">How it works</h2>
            <p className="mt-3 max-w-[24ch] text-sm leading-relaxed text-[#e4efe8]">Start with an address to learn about a building.</p>
          </div>
          <div className="border-t border-white/25 pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-7">
            <span className="text-[#bbdfc6]"><Icon name="shield" /></span>
            <h3 className="mt-3 font-bold">Verified renter reviews</h3>
            <p className="mt-2 text-sm leading-relaxed text-[#e4efe8]">RentInside verifies residency before publication and omits author names from published reviews. An overall rating requires five independent verified reviews.</p>
          </div>
          <div className="border-t border-white/25 pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-7">
            <span className="text-[#bbdfc6]"><Icon name="records" /></span>
            <h3 className="mt-3 font-bold">Official city records</h3>
            <p className="mt-2 text-sm leading-relaxed text-[#e4efe8]">Building pages show available NYC Open Data records alongside resident reviews. Each source is listed with its update date when available.</p>
          </div>
        </div>
      </section>

      <section id="mission" aria-labelledby="mission-heading" className="frame scroll-mt-6 pt-2 pb-10 sm:pt-4 sm:pb-14">
        <article className="mx-auto max-w-[42rem] text-[1.0625rem] leading-[1.75] text-ink sm:text-lg sm:leading-[1.8]">
          <h2 id="mission-heading" className="display text-[clamp(1.85rem,3.4vw,2.65rem)] leading-tight tracking-[-0.045em]">Know Before You Move In</h2>
          <p className="mt-5 font-medium text-pine">Our mission is to make the rental housing market more transparent by giving renters access to real information about living conditions and helping them make informed decisions about their future homes.</p>
          <p className="mt-5 text-muted">When searching for an apartment, we see beautiful photos, freshly painted walls, and attractive descriptions. But behind them may be problems that are difficult to discover during a short viewing: poor sound insulation, excessive noise, heating issues, pests, unreliable elevators, or unresponsive property management.</p>
          <p className="mt-5 text-muted">Too often, renters discover these problems only after signing a lease.</p>
          <p className="mt-5 font-bold text-pine">RentInside was created to change that.</p>
          <p className="mt-5 text-muted">Our platform allows current and former residents to share their experiences and evaluate buildings based on living conditions, maintenance, comfort, safety, and property management.</p>
          <p className="mt-5 text-muted">We believe transparency benefits both renters and responsible property owners. A strong reputation should be an advantage for those who genuinely care about their buildings and the well-being of their residents.</p>
          <p className="mt-5 text-muted">Our goal is not to create conflict between tenants and landlords, but to help build a more accountable, fair, and transparent rental housing market.</p>
          <p className="mt-5 text-muted">We are starting in New York City, where millions of people call rental housing their home.</p>
          <p className="mt-5 text-muted">Share your experience. Your review could help someone avoid a costly mistake and find a place they can truly call home.</p>
          <p className="mt-6 border-t border-line pt-5 font-bold text-pine">RentInside — Know before you move in.</p>
        </article>
      </section>
    </main>
  );
}
