"use client"

import { useEffect, useState } from "react"
import { doc, type DocumentReference } from "firebase/firestore"
import { getDb } from "@/lib/firebase"
import { useAuth } from "@/lib/auth-context"
import { useSafeFirestoreSync } from "@/hooks/use-safe-firestore-sync"

/**
 * Live read of the desk plan (what the console should show; the server writes
 * it) and the desk sync (how far the bridge got; the bridge writes it). Read
 * only: the rules deny every client write to `monitor-live/*`.
 */
export function useDeskSync(): {
    plan: Record<string, unknown> | null
    sync: Record<string, unknown> | null
    loading: boolean
} {
    const { user } = useAuth()
    const [refs, setRefs] = useState<{ plan: DocumentReference; sync: DocumentReference } | null>(null)
    useEffect(() => {
        if (!user) {
            setRefs(null)
            return
        }
        let cancelled = false
        void getDb().then((d) => {
            if (!cancelled) setRefs({ plan: doc(d, "monitor-live", "desk-plan"), sync: doc(d, "monitor-live", "desk-sync") })
        })
        return () => {
            cancelled = true
        }
    }, [user])
    const plan = useSafeFirestoreSync<Record<string, unknown>>(refs?.plan)
    const sync = useSafeFirestoreSync<Record<string, unknown>>(refs?.sync)
    return { plan: plan.data, sync: sync.data, loading: plan.loading || sync.loading }
}
