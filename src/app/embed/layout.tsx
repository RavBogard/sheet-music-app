import type { Metadata } from "next"

/**
 * The embed pages (service recording E): bare pages for an iframe on the
 * congregation's own site. Not indexed. Who may frame them is decided in the
 * proxy (frame-ancestors, per tenant); each page asks embedContext() itself.
 */
export const metadata: Metadata = { robots: { index: false, follow: false } }

export default function EmbedLayout({ children }: { children: React.ReactNode }) {
    return <>{children}</>
}
