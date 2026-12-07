"use client"

import { useCallback, useEffect } from "react"
import { useAuth } from "@/lib/auth-context"
import { useMonitorAccess } from "@/hooks/use-monitor-access"
import { useMonitorConnection } from "@/hooks/use-monitor-connection"
import { useMonitorStore } from "@/lib/monitor-store"
import { hasAssignedBus } from "@/lib/monitor/bus-index"
import { ConnectionIndicator, isMixerOffline } from "@/components/monitor/ConnectionIndicator"
import { MonitorTabs } from "@/components/monitor/MonitorTabs"
import { WedgeBar } from "@/components/monitor/WedgeBar"
import { MatrixPanel } from "@/components/monitor/MatrixPanel"
import { BusAssignmentPanel } from "@/components/monitor/BusAssignmentPanel"
import { DefaultChannelPicker } from "@/components/monitor/DefaultChannelPicker"
import { LimitsPanel } from "@/components/monitor/LimitsPanel"
import Link from "next/link"
import { useT } from "@/i18n/client"
import { doc, getDoc, setDoc } from "firebase/firestore"
import { getDb } from "@/lib/firebase"
import { Loader2, Radio } from "lucide-react"
import { logger } from "@/lib/logger"
import { toast } from "sonner"

export default function MonitorClient() {
    const { user, loading: authLoading, isAdmin } = useAuth()
    const { hasAccess, isSoundEngineer, loading: accessLoading } = useMonitorAccess()
    const t = useT()

    // Persistent connection -- shared with QuickMonitorPanel
    const { client } = useMonitorConnection()

    // Granular selectors — only re-render when the specific data changes
    const status = useMonitorStore(s => s.status)
    const error = useMonitorStore(s => s.error)
    const channels = useMonitorStore(s => s.channels)
    const buses = useMonitorStore(s => s.buses)
    const matrices = useMonitorStore(s => s.matrices)
    const config = useMonitorStore(s => s.config)
    // C-6: bridge health read once (before any `!config` narrowing) so it can
    // feed ConnectionIndicator in every branch, incl. the no-config error view.
    const bridge = config?.bridge
    const myBusIndex = useMonitorStore(s => s.myBusIndex)
    // C-2: monotonic authoritative-snapshot counter — drives the fader
    // confirmation machine's "real reflection vs optimistic echo" gate.
    const snapshotSeq = useMonitorStore(s => s.snapshotCount)
    const starredChannels = useMonitorStore(s => s.starredChannels)
    const defaultChannels = useMonitorStore(s => s.defaultChannels)
    const updateBusFader = useMonitorStore(s => s.updateBusFader)
    const updateBusOn = useMonitorStore(s => s.updateBusOn)
    const updateSendLevel = useMonitorStore(s => s.updateSendLevel)
    const updateSendOn = useMonitorStore(s => s.updateSendOn)
    const updateMatrixFader = useMonitorStore(s => s.updateMatrixFader)
    const updateMatrixOn = useMonitorStore(s => s.updateMatrixOn)
    const setStarredChannels = useMonitorStore(s => s.setStarredChannels)
    const setDefaultChannels = useMonitorStore(s => s.setDefaultChannels)

    // Admins or sound engineers get full controls
    const hasEngineerAccess = isSoundEngineer || isAdmin

    // Load starred channels (pinnedChannels in Firestore) and default channels on mount
    useEffect(() => {
        if (!user) return
        let cancelled = false
        void (async () => {
            const db = await getDb()
            if (cancelled) return
            // Load starred channels from user preferences
            getDoc(doc(db, "users", user.uid, "preferences", "monitor")).then(snap => {
                if (cancelled) return
                if (snap.exists()) {
                    const data = snap.data()
                    setStarredChannels(data.pinnedChannels || [])
                }
            }).catch(() => { /* ignore */ })

            // Load default channels from config
            getDoc(doc(db, "config", "monitor")).then(snap => {
                if (cancelled) return
                if (snap.exists()) {
                    const data = snap.data()
                    setDefaultChannels(data.defaultChannels || [])
                }
            }).catch(() => { /* ignore */ })
        })()
        return () => { cancelled = true }
    }, [user, setStarredChannels, setDefaultChannels])

    // Toggle star on a channel
    const toggleStar = useCallback(async (channelIndex: number) => {
        if (!user) return
        const next = starredChannels.includes(channelIndex)
            ? starredChannels.filter(c => c !== channelIndex)
            : [...starredChannels, channelIndex]
        setStarredChannels(next)
        // Persist to Firestore using existing pinnedChannels field name.
        // v4.4 E-005: was silent; surface failures so the user knows their
        // starred channels won't survive a reload.
        try {
            const db = await getDb()
            await setDoc(
                doc(db, "users", user.uid, "preferences", "monitor"),
                { pinnedChannels: next },
                { merge: true }
            )
        } catch (err) {
            logger.warn("[MonitorClient] pinnedChannels save failed", err)
            toast.error("Couldn't save starred channels — try again")
        }
    }, [user, starredChannels, setStarredChannels])

    // Fader handlers -- own bus. C-11: bus index 0 is a VALID bus — gate on
    // `hasAssignedBus` (== null), never `!myBusIndex` truthiness.
    const handleBusMaster = useCallback((value: number) => {
        if (!hasAssignedBus(myBusIndex)) return
        updateBusFader(myBusIndex, value)
        client?.setBusMaster(myBusIndex, value)
    }, [myBusIndex, updateBusFader, client])

    const handleBusOn = useCallback((on: boolean) => {
        // Master-mute toggle — mirrors handleSendOn / handleMatrixOn shape;
        // routes to `setBusOn` → Firestore `set_bus_on` → bridge OSC `/bus/MM/mix/on`.
        if (!hasAssignedBus(myBusIndex)) return
        updateBusOn(myBusIndex, on)
        client?.setBusOn(myBusIndex, on)
    }, [myBusIndex, updateBusOn, client])

    const handleSendLevel = useCallback((channelIndex: number, value: number) => {
        if (!hasAssignedBus(myBusIndex)) return
        updateSendLevel(myBusIndex, channelIndex, value)
        client?.setSendLevel(myBusIndex, channelIndex, value)
    }, [myBusIndex, updateSendLevel, client])

    const handleSendOn = useCallback((channelIndex: number, on: boolean) => {
        if (!hasAssignedBus(myBusIndex)) return
        updateSendOn(myBusIndex, channelIndex, on)
        client?.setSendOn(myBusIndex, channelIndex, on)
    }, [myBusIndex, updateSendOn, client])

    // Matrix handlers -- engineers only
    const handleMatrixFader = useCallback((matrixIndex: number, value: number) => {
        updateMatrixFader(matrixIndex, value)
        client?.setMatrixFader(matrixIndex, value)
    }, [updateMatrixFader, client])

    const handleMatrixOn = useCallback((matrixIndex: number, on: boolean) => {
        updateMatrixOn(matrixIndex, on)
        client?.setMatrixOn(matrixIndex, on)
    }, [updateMatrixOn, client])

    // -- Loading --
    if (authLoading || accessLoading) {
        return (
            <div className="flex items-center justify-center h-[60vh]">
                <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            </div>
        )
    }

    if (!user) {
        return (
            <div className="flex items-center justify-center h-[60vh] text-muted-foreground">
                Sign in to access monitor controls.
            </div>
        )
    }

    if (!hasAccess) {
        return (
            <div className="flex items-center justify-center h-[60vh] text-muted-foreground">
                You don&apos;t have monitor access. Ask a sound engineer or admin to assign you a bus.
            </div>
        )
    }

    // -- Connecting / Error --
    if (status === "disconnected" || status === "connecting") {
        return (
            <div className="flex flex-col items-center justify-center h-[60vh] gap-4">
                <Radio className="w-8 h-8 text-brand animate-pulse" />
                <p className="text-muted-foreground">Connecting to mixer...</p>
                <ConnectionIndicator status={status} bridgeStatus={bridge} error={error} />
            </div>
        )
    }

    if (status === "error" && !config) {
        return (
            <div className="flex flex-col items-center justify-center h-[60vh] gap-4">
                <ConnectionIndicator status={status} bridgeStatus={bridge} error={error} />
                <p className="text-sm text-muted-foreground mt-2">
                    Make sure the bridge server is running on the production PC.
                </p>
            </div>
        )
    }

    // -- Engineer without a bus: engineer dashboard --
    if (config && myBusIndex === null && hasEngineerAccess) {
        return (
            <div className="max-w-lg mx-auto p-4 space-y-6">
                <div className="flex items-center justify-between mb-2">
                    <h1 className="text-base font-extrabold leading-tight">Sound Engineer</h1>
                    <div className="flex items-center gap-2">
                        <Link
                            href="/monitor/engineer"
                            data-testid="engineer-console-link"
                            className="inline-flex items-center min-h-[44px] px-3 rounded-lg border border-border text-sm font-semibold hover:bg-muted/60 transition-colors duration-150"
                        >
                            {t("monitor.engineerLink")}
                        </Link>
                        <ConnectionIndicator status={status} bridgeStatus={bridge} error={error} />
                    </div>
                </div>

                <p className="text-sm text-muted-foreground">
                    You do not have a personal monitor bus assigned to you.
                    Use the tools below to manage the monitor system for the band.
                </p>

                <BusAssignmentPanel config={config} />
                <LimitsPanel />
                <DefaultChannelPicker />

                {matrices.length > 0 && (
                    <MatrixPanel
                        matrices={matrices}
                        onFaderChange={handleMatrixFader}
                        onToggle={handleMatrixOn}
                    />
                )}
            </div>
        )
    }

    // -- Main mixer view (Tabbed mode) --
    const myBus = buses.find(b => b.index === myBusIndex)
    if (!myBus) {
        // Only show loading on initial load — not when we had data and it temporarily disappeared
        if (buses.length === 0) {
            return (
                <div className="flex items-center justify-center h-[60vh] text-muted-foreground">
                    Waiting for mixer data...
                </div>
            )
        }
        // Bus index mismatch (stale state during config update) — show spinner briefly
        return (
            <div className="flex items-center justify-center h-[60vh]">
                <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            </div>
        )
    }

    const allSends = Array.isArray(myBus.sends) ? myBus.sends : []

    return (
        <>
        {hasAssignedBus(myBusIndex) && (
            <div className="max-w-lg mx-auto px-4 pt-4">
                <WedgeBar busIndex={myBusIndex} disabled={isMixerOffline(status, bridge)} />
            </div>
        )}
        <MonitorTabs
            myBus={myBus}
            channels={Array.isArray(channels) ? channels : []}
            allSends={allSends}
            starredChannels={starredChannels}
            defaultChannels={defaultChannels}
            hasEngineerAccess={hasEngineerAccess}
            config={config}
            matrices={matrices}
            status={status}
            error={error}
            snapshotSeq={snapshotSeq}
            onBusMaster={handleBusMaster}
            onBusOn={handleBusOn}
            onSendLevel={handleSendLevel}
            onSendOn={handleSendOn}
            onMatrixFader={handleMatrixFader}
            onMatrixOn={handleMatrixOn}
            onToggleStar={toggleStar}
        />
        </>
    )
}
