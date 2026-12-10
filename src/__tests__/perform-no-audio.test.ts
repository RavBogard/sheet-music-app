/**
 * Recordings 2026-11: never during performance (DESIGN.md anti-goal). A stray
 * tap during a service must never make sound, so nothing reachable from
 * /perform may import the recordings player or library, create an audio
 * element, or call new Audio(). This walks the STATIC import graph (static
 * imports, re-exports, dynamic import() and require) from every shipped file
 * under src/app/perform, so a deep transitive import is caught too.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '..')
const PERFORM = path.join(SRC, 'app', 'perform')
const FORBIDDEN_DIRS = [
    path.join(SRC, 'components', 'recordings'),
    path.join(SRC, 'lib', 'recordings'),
    // Service recording A2b: the recorders page, Record button and nav badge never reach Perform.
    path.join(SRC, 'components', 'service-recordings'),
    path.join(SRC, 'lib', 'service-recordings'),
    // Service recording D1: the Archive (player, pages, readers) never reaches Perform.
    path.join(SRC, 'components', 'archive'),
    path.join(SRC, 'lib', 'archive'),
]
/**
 * Service recording A2b: the app shell (which Perform renders inside) carries a
 * warning dot for recorder alerts. These four files are that dot: a component
 * that renders nothing on /perform and makes no request there, its poll hook,
 * and the pure strings and formatting. The Record button, the recorders page
 * and every server module stay forbidden.
 */
const NAV_ALERT_FILES = [
    'components/service-recordings/RecorderNavAlert.tsx',
    'components/service-recordings/useRecorders.ts',
    'lib/service-recordings/ui-strings.ts',
    'lib/service-recordings/ui-format.ts',
]
const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs']

const norm = (p: string) => p.split(path.sep).join('/')

function isTestFile(p: string): boolean {
    const n = norm(p)
    return n.includes('/__tests__/') || /\.(test|vitest|spec)\.[tj]sx?$/.test(n)
}

function listFiles(dir: string): string[] {
    const out: string[] = []
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) out.push(...listFiles(full))
        else if (EXTS.includes(path.extname(e.name))) out.push(full)
    }
    return out
}

function resolveFile(base: string): string | null {
    if (fs.existsSync(base) && fs.statSync(base).isFile()) return base
    for (const ext of EXTS) if (fs.existsSync(base + ext)) return base + ext
    for (const ext of EXTS) {
        const idx = path.join(base, 'index' + ext)
        if (fs.existsSync(idx)) return idx
    }
    return null
}

const SPEC_RE =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g

function specifiersOf(source: string): string[] {
    const out: string[] = []
    for (const m of source.matchAll(SPEC_RE)) out.push(m[2])
    return out
}

function resolveSpecifier(spec: string, from: string): string | null {
    if (spec.startsWith('@/')) return resolveFile(path.join(SRC, spec.slice(2)))
    if (spec.startsWith('.')) return resolveFile(path.resolve(path.dirname(from), spec))
    return null // a package
}

/** Every file reachable from the shipped (non-test) files under src/app/perform. */
function performGraph(): Set<string> {
    const seen = new Set<string>()
    // Roots: every shipped Perform file, plus what wraps it (the root layout and
    // any template), since those render around Perform too.
    const roots = [
        ...listFiles(PERFORM),
        path.join(SRC, 'app', 'layout.tsx'),
        ...listFiles(path.join(SRC, 'app')).filter((f) => path.basename(f).startsWith('template.')),
    ]
    const stack = roots.filter((f) => fs.existsSync(f) && !isTestFile(f))
    while (stack.length) {
        const file = stack.pop()!
        if (seen.has(file)) continue
        seen.add(file)
        const source = fs.readFileSync(file, 'utf8')
        for (const spec of specifiersOf(source)) {
            const target = resolveSpecifier(spec, file)
            if (target && !seen.has(target)) stack.push(target)
        }
    }
    return seen
}

const AUDIO_PATTERNS = [
    '<audio',
    '<video',
    'new Audio(',
    "createElement('audio'",
    'createElement("audio"',
    'AudioContext',
]

/**
 * Found while writing this guard: Perform already reaches ONE audio element,
 * components/music/AudioViewer.tsx, the lazy viewer (perform-chart-loaders) for
 * a row whose bonded chart FILE is itself an audio file (legacy mp3 charts).
 * It is the chart the leader bonded and the musician opened, not the recordings
 * feature, and it predates it. Allowed by name; any other file, and any file
 * from the recordings modules, still fails. Remove this entry if audio charts
 * are ever retired.
 */
const PRE_EXISTING_AUDIO_CHART_VIEWER = ['components/music/AudioViewer.tsx']

/**
 * 2026-11-02 (Daniel asked for a Listen button musicians can find; they only see
 * Perform): the Perform setlist head shows a plain LINK to /rehearse (inside the
 * Rehearse / Perform / Edit mode switch) when the setlist is not today's service. These files read which songs have a take
 * (data only, no player) and render that link. They are allowed by name; the
 * player, now-playing and any audio element stay forbidden, and the audio check
 * above still runs over these files.
 */
const LISTEN_LINK_FILES = [
    'components/recordings/useFeaturedBySong.ts',
    'lib/recordings/featured-client.ts',
    'lib/recordings/featured.ts',
]

describe('Perform stays silent', () => {
    const graph = performGraph()
    const files = [...graph]

    it('the walker does reach src/app/perform/setlist/[id]/SetlistPerformClient.tsx', () => {
        expect(graph.has(path.join(PERFORM, 'setlist', '[id]', 'SetlistPerformClient.tsx'))).toBe(true)
        expect(graph.size).toBeGreaterThan(20)
    })

    it('the walker resolves the @/ alias and relative imports', () => {
        expect(resolveSpecifier('@/lib/utils', path.join(PERFORM, 'page.tsx'))).toBeTruthy()
        expect(resolveSpecifier('./PerformClientLayout', path.join(PERFORM, 'layout.tsx'))).toBeTruthy()
        expect(specifiersOf('import x from "@/a"; export * from "./b"; await import("./c"); require("d")')).toEqual([
            '@/a',
            './b',
            './c',
            'd',
        ])
    })

    it('perform graph reaches no recordings module', () => {
        const hits = files.filter((f) => FORBIDDEN_DIRS.some((d) => norm(f).startsWith(norm(d) + '/')))
        const rel = hits.map((f) => norm(path.relative(SRC, f))).filter((f) => !LISTEN_LINK_FILES.includes(f) && !NAV_ALERT_FILES.includes(f))
        expect(rel).toEqual([])
    })

    it('perform graph has no audio element', () => {
        const hits = files.filter((f) => {
            const s = fs.readFileSync(f, 'utf8')
            return AUDIO_PATTERNS.some((p) => s.includes(p))
        })
        const rel = hits.map((f) => norm(path.relative(SRC, f))).filter((f) => !PRE_EXISTING_AUDIO_CHART_VIEWER.includes(f))
        expect(rel).toEqual([])
    })

    it('nothing reachable from /perform links to /rehearse', () => {
        const hits = files.filter((f) => /['\"`]\/(?:listen|rehearse)(?![A-Za-z])/.test(fs.readFileSync(f, 'utf8')))
        expect(hits.map((f) => norm(path.relative(SRC, f))).sort()).toEqual([
            // Only highlights the Setlist tab on /rehearse/* (a pathname test, not a link).
            'components/nav/MobileTabBar.tsx',
            'components/setlist/SetlistModeSwitch.tsx',
        ])
    })
})
