/**
 * Service recording D1: every user-visible string of the Archive (the list,
 * the service page, a song's takes, the player and the past-setlist links), in
 * one place. Words fixed by the owner: the section is "Archive"; one recorded
 * performance of a song is a "take"; spoken items are "teachings".
 * Pure (no server-only): client components import it.
 */
export const S = {
    title: "Archive",
    pageMeta: (n: number) => (n === 1 ? "1 service" : `${n} services`),
    searchLabel: "Search the archive",
    searchPlaceholder: "Service, date or song",
    yearLabel: "Year",
    kindLabel: "Kind",
    allYears: "All years",
    allKinds: "All kinds",
    noMatches: "Nothing matches. Try fewer words or a different spelling.",
    empty: "No services have been released yet.",
    loading: "Loading the archive",
    loadFailed: "Could not load the archive. Try again in a moment.",
    retry: "Try again",
    back: "Back to the archive",

    ledBy: (name: string) => `Led by ${name}`,
    takesCount: (n: number) => (n === 1 ? "1 take" : `${n} takes`),
    songsHeading: "Songs",
    teachingsHeading: "Teachings",
    chaptersHeading: "Chapters",
    noSongs: "No songs are released for this service yet.",
    noTeachings: "No teachings are released for this service.",
    wholeService: "The whole service",
    noAudio: "Audio for this service is not available yet.",
    otherTakes: "Other takes",
    allTakesOf: (title: string) => `All takes of ${title}`,
    takesHeading: "Takes",
    featured: "Featured",
    noTakes: "No takes of this song are released yet.",
    fromService: (name: string) => `From ${name}`,
    openService: "Open the service",

    play: (title: string) => `Play ${title}`,
    pause: (title: string) => `Pause ${title}`,
    seek: (title: string) => `Seek in ${title}`,
    playFailed: "This audio could not be played.",
    nowPlaying: "Now playing",
    player: "Archive player",
    download: "Download",
    downloadItem: (title: string) => `Download ${title}`,
    jumpTo: (title: string) => `Jump to ${title}`,

    // A past setlist's row (Rehearse): that service's own take.
    ownTake: "From that service",
    serviceLink: "Open that service in the Archive",

    untitledTake: "Untitled take",
    untitledTeaching: "Untitled teaching",

    kindWords: {
        sermon: "Sermon",
        bnei_mitzvah: "B'nei Mitzvah",
        short: "Short teaching",
    } as Record<string, string>,

    // Slice D2: the leaders' review screen (band leaders and admins only).
    review: "Review",
    reviewMeta: (date: string) => `${date} · Review`,
    toReviewHeading: "To review",
    releaseAuto: "Released takes and teachings are public.",
    releaseMembers: "Released takes and teachings are for signed-in members only.",
    ruleOff: "Release is switched off: a released item is approved, and appears once release is switched on.",
    waveform: "Whole service waveform",
    waveformLoading: "Loading the waveform",
    waveformMissing: "No waveform for this service.",
    noMixAudio: "No whole-service audio to play.",
    playService: "Play the service",
    pauseService: "Pause the service",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    boundsHint: "Drag an edge, or use the arrow keys: 1 second, or 10 with Shift.",
    itemsHeading: "Takes and teachings",
    noItems: "Nothing was cut from this service.",
    /**
     * The word for an item's state (stored as live / held / hidden; those values never change).
     * A released item is "Public" where releases are public and "Members" where they are for
     * signed-in members only, so the word stays true on both tenants.
     */
    statusWords: (release: "auto" | "members"): Record<"live" | "held" | "hidden", string> => ({
        live: release === "members" ? "Members" : "Public",
        held: "Needs review",
        hidden: "Hidden",
    }),
    take: "Take",
    teaching: "Teaching",
    sure: (pct: number) => `${pct}% sure`,
    select: (title: string) => `Select ${title}`,
    playFrom: (title: string) => `Play ${title}`,
    release: "Release",
    hide: "Hide",
    rename: "Rename",
    renameTo: "Rename to",
    teachingTitle: "Teaching title",
    takeTitle: "Title",
    unmatchedHint: "This matched no row of the setlist. Give it a title, or rename it to a row.",
    startOf: (title: string) => `Start of ${title}`,
    endOf: (title: string) => `End of ${title}`,
    start: "Start",
    end: "End",
    saveBounds: "Save boundaries",
    undoBounds: "Undo",
    recutPending: "Waiting for the recorder to cut this again. It can be released after that.",
    recutFailed: "The recorder couldn't cut this again. Change the start or end to try again.",
    releasedNotPublic: "Released, but the public copy is not ready yet. Try Release again in a moment.",
    approvedRuleOff: "Approved. It appears once release is switched on.",
    actionFailed: "That did not work. Try again.",

    // Slice D2: stems (the separately recorded channels) on the service page (band leaders, admins and sound engineers).
    stemsHeading: "Stems",
    stemsNote: "Some stems are in cold storage: a download can take a while to start.",
    noStems: "No stems are stored for this service.",
    stemPart: (n: number) => `part ${n}`,
    stemPeak: (db: number) => `peak ${db} dB`,
    downloadStem: (name: string) => `Download ${name}`,

    // Slice D2: changing the featured take (band leaders and admins).
    makeFeatured: "Make featured",
    makeFeaturedOf: (when: string) => `Make the take from ${when} the featured take`,
    featureFailed: "Could not change the featured take. Try again.",

    // Slice E: feeds, embeds and the embed snippet.
    feedServiceDescription: (name: string, date: string) => `${name}, ${date}. The whole service.`,
    feedSermonDescription: (title: string, service: string, date: string) => `${title}. From ${service}, ${date}.`,
    feedLinkTitle: (name: string) => `${name} (podcast feed)`,
    oembedLinkTitle: (name: string) => `${name} (embed)`,
    embedTitle: (name: string) => `${name} (from the archive)`,
    embedCodeButton: "Copy embed code",
    embedCodeCopied: "Embed code copied",
    embedCodeFailed: "Could not copy. Select the code and copy it.",
    embedCodeLabel: "Embed code",
    embedOpenArchive: "Open in the archive",
    embedNoAudio: "This audio is not available.",
} as const
