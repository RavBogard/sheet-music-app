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
} as const
