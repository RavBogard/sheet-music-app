"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { useAuth } from "@/lib/auth-context"
import { Button } from "@/components/ui/button"
import { Loader2, Smartphone, ChevronDown } from "lucide-react"
import dynamic from "next/dynamic"
import { useT } from "@/i18n/client"
import { safeNextPath } from "./safe-next"

/** Inline Google logo — avoids DNS+TLS to svgrepo.com. Used in the SSR'd
 * button shell AND the live hydrated button, so it must produce identical
 * markup in both renders. */
function GoogleIcon({ className }: { className?: string }) {
    return (
        <svg className={className} viewBox="0 0 48 48" fill="none">
            <path d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z" fill="#FFC107" />
            <path d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" fill="#FF3D00" />
            <path d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0124 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z" fill="#4CAF50" />
            <path d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 01-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z" fill="#1976D2" />
        </svg>
    )
}

// The QR sign-in panel (and the qrcode.react encoder it pulls in) shows only
// after the person opts in, so it loads on that click, not on first paint.
// An iPad left on /login across a deploy asks for a chunk that no longer
// exists: reload once to pick up the new build (the session flag stops a
// loop if the chunk is truly unreachable, e.g. offline).
const QR_RELOAD_KEY = "crc:login-qr-chunk-reload"
function loadQRSignIn() {
    return import("@/components/auth/QRSignIn")
        .then((m) => {
            try { sessionStorage.removeItem(QR_RELOAD_KEY) } catch { /* storage blocked */ }
            return m.QRSignIn
        })
        .catch((err: unknown) => {
            // Storage blocked → no flag to stop a loop, so never reload.
            let reloaded = true
            try { reloaded = sessionStorage.getItem(QR_RELOAD_KEY) === "1" } catch { /* storage blocked */ }
            if (!reloaded) {
                // Reload only once the flag is provably stored (a full or
                // blocked store would otherwise reload forever).
                let flagged = false
                try {
                    sessionStorage.setItem(QR_RELOAD_KEY, "1")
                    flagged = sessionStorage.getItem(QR_RELOAD_KEY) === "1"
                } catch { /* storage full or blocked */ }
                if (flagged) {
                    window.location.reload()
                    return new Promise<never>(() => {})
                }
            }
            throw err
        })
}
const QRSignIn = dynamic(
    loadQRSignIn,
    { ssr: false, loading: () => <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" /> },
)

export default function LoginClient() {
    const { user, loading, signIn } = useAuth()
    const t = useT()
    const router = useRouter()
    const [signInState, setSignInState] = useState<"idle" | "loading">("idle")
    const [error, setError] = useState<string | null>(null)
    // fix-onboarding-qr: shared-device (iPad) sign-in. The dashboard QR at `/`
    // is unreachable (proxy redirects sessionless `/`→`/perform`), so the band
    // could never onboard the iPads. /login is the reachable public surface.
    // Mounted lazily on opt-in so a Google-only sign-in never registers a
    // throwaway qr-session.
    const [showQr, setShowQr] = useState(false)

    useEffect(() => {
        if (!loading && user) {
            // Honor ?next= (e.g. the MCP OAuth /authorize bounce). Only a path
            // on this site: safeNextPath refuses absolute, protocol-relative
            // and backslash forms (`/\evil.example`) and control characters.
            const next = new URLSearchParams(window.location.search).get("next")
            router.replace(safeNextPath(next, window.location.origin))
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user?.uid, loading, router])

    // v4.3 P10-02: when loading flips back to false without a user populated,
    // the sign-in attempt failed or was cancelled. Reset UI + surface error.
    useEffect(() => {
        if (signInState === "loading" && !loading && !user) {
            setSignInState("idle")
            setError(t("auth.signInIncomplete"))
        }
    }, [signInState, loading, user, t])

    const handleGoogleSignIn = async () => {
        setError(null)
        setSignInState("loading")
        try {
            await signIn()
            // onAuthStateChanged drives the rest (useEffect above redirects to /setlists).
            // The follow-up effect handles popup-cancelled / session-POST-failed cases.
        } catch {
            setSignInState("idle")
            setError(t("auth.signInFailed"))
        }
    }

    // Show the click-in-flight spinner ONLY when the user explicitly clicked.
    // We deliberately do NOT swap to "Signing in..." during the initial
    // auth-context resolve (`loading === true` on first render) — the SSR
    // skeleton renders the steady "Sign in with Google" affordance, and the
    // hydrated render must match it for CLS = 0.
    //
    // C5B-008: only disable on the in-flight click — NOT on `loading` from
    // `useAuth` (true on first render before the auth-context resolves).
    // Disabling during initial load presented unauth visitors (including
    // pre-hydration) with an unclickable button, which axe-core flagged
    // and which a no-JS user can't recover from. The button now SSRs and
    // hydrates as an enabled affordance; if a user clicks the millisecond
    // before useAuth resolves, `signIn` is a stable function reference on
    // the auth context and will fire normally.
    const inFlight = signInState === "loading"

    return (
        <>
            <Button
                size="lg"
                className="w-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors h-12 text-base font-bold rounded-md"
                onClick={handleGoogleSignIn}
                disabled={inFlight}
            >
                {inFlight ? (
                    <Loader2 className="h-5 w-5 me-3 animate-spin" />
                ) : (
                    <GoogleIcon className="h-5 w-5 me-3" />
                )}
                {inFlight ? t("auth.signingInClick") : t("auth.signInWithGoogle")}
            </Button>

            {error && (
                <p className="text-xs text-destructive" role="alert">{error}</p>
            )}

            {/* fix-onboarding-qr: shared-device QR sign-in for the band's iPads.
                Scan the code with a signed-in phone to sign this device in — no
                Google popup, no per-device account. */}
            <div className="pt-1">
                <div className="flex items-center gap-3 pb-1" aria-hidden="true">
                    <div className="h-px flex-1 bg-rule" />
                    <span className="text-xs font-semibold text-muted-foreground">{t("auth.or")}</span>
                    <div className="h-px flex-1 bg-rule" />
                </div>

                {!showQr ? (
                    <button
                        type="button"
                        onClick={() => setShowQr(true)}
                        aria-expanded={false}
                        className="flex w-full min-h-12 items-center justify-center gap-2 rounded-md border border-border bg-card px-4 py-3 text-sm font-semibold text-foreground transition-colors hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        <Smartphone className="h-4 w-4" />
                        {t("auth.setUpDevice")}
                        <ChevronDown className="h-4 w-4 text-muted-foreground" />
                    </button>
                ) : (
                    <div className="rounded-md border border-rule p-4">
                        <QRSignIn />
                        <button
                            type="button"
                            onClick={() => setShowQr(false)}
                            className="mt-3 w-full text-center text-xs text-muted-foreground hover:text-foreground focus-visible:underline focus-visible:outline-none"
                        >
                            {t("auth.hide")}
                        </button>
                    </div>
                )}
            </div>
        </>
    )
}
