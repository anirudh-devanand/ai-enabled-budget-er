import Link from "next/link";

export function Wordmark({ href = "/" }: {href?: string}) {
  return <Link href={href} className="wordmark" aria-label="Woney home">
    <svg viewBox="0 0 44 36" width="39" height="32" aria-hidden="true">
      <path d="M1 6c8-5 13 2 17 10L23 6l7 13L37 3h6L30 32l-8-14-7 14L1 6Z" fill="currentColor"/>
      <path d="M2 11c8-6 12 7 18 10s9-1 12-3l7-4" stroke="var(--mark-line,var(--surface))" strokeWidth="1.7" fill="none"/>
    </svg>Woney
  </Link>;
}
