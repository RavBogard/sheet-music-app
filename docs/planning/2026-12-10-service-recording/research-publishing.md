# Research: publishing service recordings (serving, podcast, chapters, player, search, teachings)

Date: 2026-12-10. Research only: no code was changed. Builds on `docs/planning/2026-12-06-stage-maps/research-recording.md` (sections 0, 1.5, 1.7, B to F); nothing solid there is repeated.

Labels:

- **[sourced]**: read on a primary page this session; the URL follows.
- **[sourced, secondary]**: from a vendor blog, forum or search snippet, not a primary page.
- **[inference]**: my reasoning or arithmetic. Check before relying on it.
- **UNVERIFIED**: could not confirm. Several Google Cloud pages (pricing, CDN) are scripted and came back empty, so prices from them are marked.

Rights are not covered here beyond one short paragraph of facts in section 2.

## 1. Serving long public audio from the bucket

### 1.1 Public objects, not signed URLs, for anything published

- **[sourced]** A bucket or object is made public by granting `allUsers` the Storage Object Viewer role; it cannot be under public access prevention; removal takes about a minute. Public objects expose data and metadata to anyone. https://docs.cloud.google.com/storage/docs/access-control/making-data-public
- **[sourced]** Public URL form: `https://storage.googleapis.com/BUCKET/OBJECT` (HTTPS, path style). `storage.cloud.google.com` always demands a Google sign-in, even for public objects. https://docs.cloud.google.com/storage/docs/request-endpoints
- **[sourced, secondary]** Firebase "download URLs" carry a token stored as object metadata; they are long-lived, and revocable only in the console. https://sentinelstand.netlify.app/article/guide-to-firebase-storage-download-urls-tokens
- **[sourced]** A V4 signed URL lasts at most 7 days. https://docs.cloud.google.com/storage/docs/access-control/signing-urls-manually
- **[inference]** Why public for the published set: a podcast enclosure, an embed and a shared link must keep working for years; a signed URL expires, and a URL that differs per visitor cannot be shared by any cache. Use signed URLs only for stems and downloads, which are leader-only.
- **[inference]** Two consequences for the design:
  - Held clips (the "unsure" ones) must not sit in the public bucket. Keep them in a private bucket or prefix and copy to the public bucket on release. Otherwise any guessable URL reaches an unreviewed clip.
  - The public bucket gets only released items. A takedown is "delete the object" plus the cache caveat in 1.3.

### 1.2 Range requests and seeking

- **[sourced]** Cloud Storage accepts a single `Range` header and answers 206 Partial Content; multiple ranges are not accepted. https://docs.cloud.google.com/storage/docs/xml-api/reference-headers
- **[sourced]** Apple requires the host to allow HEAD and byte-range requests. https://podcasters.apple.com/support/823-podcast-requirements
- **[sourced, secondary]** iOS and macOS Safari need a valid 206 with a well-formed `Content-Range`, and fail on servers without range support. https://bugs.webkit.org/show_bug.cgi?id=277621 https://auto-bugs.webkit.org/show_bug.cgi?id=211323
- **UNVERIFIED** that the bucket sends `Accept-Ranges: bytes` and answers HEAD with `Content-Length`. Test once with `curl -I` and `curl -r 0-1`, and on a real iPad, before building on it.
- **[inference]** Set `Content-Type: audio/mpeg` (or `audio/mp4`) at upload; the app already signs uploads bound to Content-Type. For MP4/M4A put the index at the front (`-movflags +faststart`); an iOS write-up blames a trailing `moov` for silent failures. https://dev.to/dexterlung/audio-plays-on-desktop-but-not-on-iphone-ipad-the-culprit-is-the-mp4-moov-atom-1j01 MP3 has no such issue, which is a point for MP3.
- **[inference]** Constant bit rate MP3 makes a byte offset map to a time reliably, so seeking in a 2-hour file is a single small range request.

### 1.3 Cache-Control

- **[sourced]** With no `Cache-Control`, an object not encrypted with a customer-managed key gets `public, max-age=3600`. https://docs.cloud.google.com/storage/docs/metadata
- **[inference]** Recommended settings, set at upload:
  - Audio under a content-versioned name (`.../<id>-<hash8>.mp3`): `public, max-age=31536000, immutable`. A corrected boundary or a remix gets a new name, so a stale copy is never served.
  - Chapters JSON, WebVTT, peaks and the search index: `public, max-age=300`, or versioned names.
  - Takedown limit: an immutable copy stays in browsers and any shared cache that already holds it. For items that might be pulled, use `max-age=86400` instead. The bucket itself has no shared cache unless a CDN is added.

### 1.4 Custom domain or redirect route

- **[sourced]** A CNAME to `c.storage.googleapis.com` serves HTTP only, subdomains only, and the hostname must equal the bucket name. HTTPS on a custom domain needs an A record plus a load balancer and certificate. https://docs.cloud.google.com/storage/docs/request-endpoints
- **[inference]** So do not put a vanity hostname on the bucket. Use a small Vercel route, `centralreform.live/media/<id>.mp3`, that answers `302` to the bucket URL, with `s-maxage` on the redirect so Vercel's cache answers it without running the function. Bytes still flow from the bucket, not Vercel.
  - The `.mp3` extension in the URL matters: Apple wants the full URL including extension, ASCII only (section 2).
  - The redirect is the escape hatch: if egress ever grows, the files can move to Cloudflare R2 or Backblaze B2 (free or low egress, see the earlier research, section B.2) without changing one feed or embed URL.
  - **UNVERIFIED**: that Apple and Spotify crawlers follow a redirect on the enclosure URL. Podcast hosts routinely use redirects for download counting (general knowledge), but test with a real submission before committing.
- **[inference]** Downloads: a cross-origin `<a download>` is ignored by browsers, so a "download" button needs either a redirect to a signed URL that forces `Content-Disposition: attachment`, or a second object stored with that header. **UNVERIFIED** that a V4 signed URL accepts a `response-content-disposition` override; the signing page I read does not mention it. Test.
- **[inference]** CORS: playing in an `<audio>` element needs none. Fetching peaks, chapter JSON or WebVTT from the page does. Set bucket CORS for `centralreform.live` and `centralreform.org`.

### 1.5 Egress cost at small scale

- **[sourced, secondary]** Premium-tier internet egress from North America to North America or Europe: $0.12/GB for the first TiB, $0.11 to 10 TiB (Feb 2024 announcement). https://cloud.google.com/vpc/pricing-announce https://cloud.google.com/storage/pricing-examples A 100 GB/month free allowance is mentioned for an older announcement; current figure **UNVERIFIED**. The pricing page itself would not load.
- **[inference]** File sizes (arithmetic): 128 kbps MP3 is 16,000 bytes a second. A 2-hour service is 115 MB; 90 minutes is 86 MB; a 4-minute clip is 3.8 MB; a 20-minute teaching at mono 64 kbps is 9.6 MB.
- **[inference]** Costs at $0.12/GB: 100 plays of a 2-hour file is 11.5 GB, about $1.40. The case that matters is a podcast app auto-downloading: 150 subscribers x 8.6 services a month x 115 MB is about 148 GB, about $18 a month. That is cheap, and it is also the reason for the two-feed advice in section 2.
- **[inference]** Add a billing budget alert and `Cache-Control` as above. Crawlers and scrapers will cost more than listeners.

### 1.6 Is Cloud CDN worth it

- **[sourced, secondary]** Cloud CDN cache egress in North America is about $0.08 per GiB below 10 TiB, cache fill $0.01 per GiB, lookups $0.0075 per 10,000 requests. https://cloud.google.com/cdn/pricing A bucket behind it needs an external Application Load Balancer (see https://docs.cloud.google.com/storage/docs/request-endpoints on A-record and load balancer setup).
- **[inference]** Saving is about $0.04/GB against direct egress; at 150 GB a month that is $6, before the load balancer's own monthly charge (**UNVERIFIED**, from memory about $18 or more). Not worth it at this scale. Revisit only if monthly egress passes several TB.

### 1.7 Formats and bitrates

- **[sourced]** Apple, RSS feed audio: MP3 or AAC; stereo at 44.1/48 kHz 128 to 256 kbps; mono 64 to 128 kbps; AAC is better at the same rate, MP4 container preferred over ADTS. https://podcasters.apple.com/support/audio-requirements
- **[sourced]** Opus in the `<audio>` element is only partially supported in iOS and desktop Safari until iOS 18.4. https://caniuse.com/opus So do not use Opus for anything the band's iPads must play.

| Output | Recommendation | Size |
|---|---|---|
| (a) Whole service, web and podcast | One file: MP3, 128 kbps CBR, 44.1 kHz stereo, ID3 chapters inside, -16 LUFS | 115 MB for 2 h |
| (b) Song clips | MP3 128 kbps as today; 192 kbps is an option for the band's comparison use (about 5.8 MB for 4 min) | 3.8 MB |
| (c) Podcast, services feed | The same file as (a) | 115 MB |
| (c) Podcast, teachings feed | MP3 mono 64 kbps, -16 LUFS, one file per teaching | about 29 MB an hour |

- **[inference]** One file for web and feed means one thing to store, chapter and test. MP3 over AAC because iOS never needs a `moov` workaround, chapters in ID3 are widely read (section 3), and 128 kbps is Apple's stated lower bound for stereo.
- **[inference]** Make every public file from the FLAC master, so the bitrate choice is reversible and costs one batch re-encode.

### 1.8 Store a lossless master of the stereo mix

- **[inference]** Yes. A 90-minute stereo mix is about 1.56 GB as 48 kHz 24-bit WAV (earlier research B.1); FLAC at about half is 0.8 GB. At 130 services a year that is about 100 to 120 GB, which is under $1 a month in Coldline or Archive. Keep the un-normalised FLAC and record the measured loudness; derive every MP3 from it. Re-run it when the template remix replaces a board mix.
- **[inference]** Stems are kept forever per the owner. If the console's stereo main is recorded as a channel, the board mix is derivable from stems, but not the published remix, so keep the master anyway.

## 2. The podcast feed

### 2.1 What Apple requires (2026)

- **[sourced]** Feed must be RSS 2.0, public, no password; host must answer HEAD and byte-range requests. Each episode needs one unique `<enclosure>` with `url`, `length` (bytes) and `type`; Apple ignores duplicate enclosure URLs. Each episode needs a `guid` that never changes. Use ASCII in filenames and URLs; dates in RFC 2822. https://podcasters.apple.com/support/823-podcast-requirements
- **[sourced]** Required show tags: `title`, `description` (at most 4,000 bytes), `itunes:image`, `language`, `itunes:category`, `itunes:explicit`. Required episode tags: `title`, `enclosure`, `guid`. `itunes:explicit` takes `true` or `false`; any other value does nothing. Apple reads only the first category and subcategory. Enclosure formats: M4A, MP3, MOV, MP4, M4V, PDF. The page states no maximum file size. `itunes:type` is `episodic` (default) or `serial`. https://help.apple.com/itc/podcasts_connect/en.lproj/itcb54353390.html
- **[sourced]** Artwork 1400 to 3000 px square, JPEG or PNG, RGB, extension matching format, host must allow HEAD; also `atom:link rel="self"` and `link` in the common standard. Apple may skip an image update unless the URL changes, so version the filename. https://github.com/Podcast-Standards-Project/PSP-1-Podcast-RSS-Specification https://podcasters.apple.com/support/artwork-requirements
- **[sourced]** `podcast:guid` is a UUIDv5 seeded from the feed URL; it survives a feed-URL change, so a new host should import it. PSP-1 link above.
- **Category name** for this show, "Religion & Spirituality" with subcategory "Judaism", is from memory: **UNVERIFIED**. Check Apple's category list. Set `itunes:explicit` to `false` unless the owner says otherwise.
- **Spotify:** its feed spec is "Podcast Delivery Specification 1.10", a PDF I could not open. https://providersupport.spotify.com/article/podcast-delivery-specification-1-9 Spotify does not distribute automatically; you enable the feed and submit it yourself. https://support.spotify.com/creators/article/your-rss-feed/ Spotify's episode size limit and artwork rules are **UNVERIFIED**; a 200 MB episode limit is sometimes quoted, and I found no primary page for it. 115 MB is under it either way.

### 2.2 Podcasting 2.0 tags worth emitting

- **[sourced]** `podcast:chapters`: attributes `url` and `type`, JSON preferred, `type="application/json+chapters"`; once per episode. https://raw.githubusercontent.com/Podcastindex-org/podcast-namespace/main/docs/tags/chapters.md Apple reads this tag too, with chapter titles of 45 characters or fewer. https://podcasters.apple.com/support/823-podcast-requirements
- **[sourced]** `podcast:person`: `role` (default host), `group`, `img`, `href`; at item level it replaces the channel-level list. https://raw.githubusercontent.com/Podcastindex-org/podcast-namespace/main/docs/tags/person.md Use it for the rabbi and the cantor; for a B'nai Mitzvah child it is a naming choice for the owner, not a technical one.
- **[sourced]** `podcast:transcript`: `url`, `type` (VTT preferred; Apple accepts text/vtt, application/srt, application/x-subrip), optional `language`, `rel="captions"`. https://raw.githubusercontent.com/Podcastindex-org/podcast-namespace/main/docs/tags/transcript.md Emit only if transcripts exist. Spoken-word search was not asked for, but Apple generates automatic chapters only for English episodes that have a transcript (section 3).
- The namespaces must be declared on `<rss>`: `xmlns:itunes` and `xmlns:podcast="https://podcastindex.org/namespace/1.0"`. [sourced, Apple page above]
- JSON chapter file fields (`version`, `chapters[]` with `startTime`, `title`, `img`, `url`, `toc`, `endTime`): from memory, **UNVERIFIED**; the spec page would not load. Read https://github.com/Podcastindex-org/podcast-namespace before coding.

### 2.3 One feed or two

- **[sourced]** Each Apple show is one feed URL. https://podcasters.apple.com/support/submit-a-show Church platforms treat this as normal: Planning Center gives each sermon "channel" its own feed (https://help.planningcenter.com/en/create-or-edit-a-channel.html); Ekklesia 360 lets you make several podcasts and choose per sermon (https://help.ekklesia360.com/article/setting-up-multiple-podcasts); Church Themes keeps one feed with an exclude checkbox (https://churchthemes.com/?p=31642919). **[sourced, secondary]**: all vendor help pages.
- **[inference]** Two feeds: "Services" (whole services with chapters) and "Teachings" (sermons, speeches, short teachings). Reasons: a subscriber who wants the d'var Torah should not auto-download two hours and about 115 MB a week; a teaching is a natural podcast episode; the two audiences differ; and the Teachings feed is the smaller, cheaper one to defend. Songs and clips stay out of any feed; they live on the site, which is where the take comparison is.
- **[inference]** Feeds are views over one list of published items: an item has a `kind` (service, teaching, song take) and a `feeds` set; the feed route filters. GUID = a fixed id minted once per item and never recomputed.
- **[inference]** A remix of an already-published service: keep the `guid`, change the enclosure URL (new versioned name) and `length`. Whether apps re-download on that is **UNVERIFIED**.

### 2.4 Submission

- **[sourced]** Apple: Podcasts Connect, add a New Show with an RSS feed, enter the URL, validation runs, fix warnings, confirm content rights and contact details, set availability, save and publish; the show then passes technical validation and review, with no time stated. https://podcasters.apple.com/support/submit-a-show
- **[sourced]** Spotify: you submit the feed yourself; your email in the feed becomes public. https://support.spotify.com/creators/article/your-rss-feed/ Exact steps **UNVERIFIED**.
- **[inference]** A feed served from the app counts as "hosted by a third party" for Apple. Validate with a public checker first (e.g. Podbase or Cast Feed Validator; not tested).

### 2.5 Music in podcasts: facts only

Spotify says podcasts "should not be used to distribute music tracks, DJ mixes, or similar musical content" and reserves the right to remove episodes that do, "regardless of the licensing status of your music" (https://support.spotify.com/creators/article/policy-on-submitting-music-via-spotify-for-creators). **[sourced, secondary]** Spotify is reported to detect music automatically and to ask creators about rights (https://help.rss.com/en/support/solutions/articles/44002550519-spotify-s-music-removal-policy-what-podcasters-need-to-know), and music publishers began takedown notices against podcasts on Spotify in early 2025 (https://completemusicupdate.com/spotify-says-publishers-issuing-takedowns-against-podcasts-is-a-press-stunt-in-response-to-the-mlcs-bundling-lawsuit-being-dismissed/). I found no Apple Podcasts music policy page: **UNVERIFIED**.

## 3. Chapters

| Format | Who reads it | Writing it |
|---|---|---|
| ID3v2 `CHAP` + `CTOC` frames in the MP3 | Apple reads chapters in "file metadata: the header of an MP4, or the ID3 tags of an MP3 or AAC" (the page does not name CHAP frames); Pocket Casts reads MP3 chapters | ffmpeg or mutagen |
| `podcast:chapters` JSON in the feed | Apple (RSS source); Pocket Casts reads Podcast Index chapters | JSON file in the public bucket |
| Timestamps in the episode description | Apple (needs a first chapter at 00:00:00 and at least three) | Text |
| MP4 chapters (Nero `chpl` / QuickTime track) | Apple; Pocket Casts does not read Apple's proprietary M4A chapters | ffmpeg |
| WebVTT `kind="chapters"` | Our web player, via `<track>` | Text file |

- **[sourced]** Apple's three sources and rules: https://podcasters.apple.com/support/5482-using-chapters-on-apple-podcasts. No priority among the sources is stated. Titles at most 45 characters and fewer than five words; images only through a hosting provider. If you provide none, Apple generates "Automatically created" chapters for English full episodes on iOS 26.2 or later, only if a transcript exists.
- **[sourced, secondary]** Pocket Casts: MP3 chapters yes, Podcast Index chapters yes, Apple M4A chapters no. https://support.pocketcasts.com/knowledge-base/chapters/ Overcast shows chapters (Transistor's table, not fully read). https://support.transistor.fm/en/article/which-podcast-apps-support-chapters-1efishb/
- **[sourced]** ID3 chapter frames: `CHAP` has an element id, start and end time in milliseconds, optional byte offsets, and optional `TIT2` sub-frame for the title; `CTOC` lists child chapters. https://id3.org/id3v2-chapters-1.0
- **[sourced]** ffmpeg metadata file: `;FFMETADATA1` header, then `[CHAPTER]`, `TIMEBASE=1/1000`, `START=`, `END=`, `title=` (example on ffmpeg's Metadata page, https://ffmpeg.org/ffmpeg-formats.html).
- **[sourced, secondary]** Working pattern from ffmpeg's tracker: `ffmpeg -i in.mp3 -i meta.txt -map_metadata 1 -map_chapters 1 -codec copy out.mp3`. CTOC was once missing (ticket #7940, closed as fixed); chapter times drifted after a round trip in ticket #8728 (open). https://trac.ffmpeg.org/ticket/7940 https://trac.ffmpeg.org/ticket/8728
- **[inference]** Chapters live in Firestore as one list per service (start, end, title, kind, optional row id). Generate all four outputs from it. After writing, read the tags back with a tag reader and compare to the list; do not trust the muxer. If ffmpeg's CTOC output is poor, write the frames with a tag library instead.
- **[inference]** Titles must satisfy Apple's 45-character, short-title rule: "Lecha Dodi", "D'var Torah", not "Lecha Dodi (take 3, Randy leading)". The long title stays in our own page.

## 4. Loudness

- **[sourced]** Apple: about -16 LKFS, plus or minus 1 dB, true peak at or below -1 dBFS, measured per BS.1770-5, applied before encoding. Loudness data can be embedded in ID3 or the MP4 header for Sound Check. https://podcasters.apple.com/support/audio-requirements
- **[sourced]** Spotify normalises playback to -14 LUFS. https://support.spotify.com/artists/article/loudness-normalization/ (per the earlier research). YouTube's figure is not documented.
- **[inference]** One target for everything: -16 LUFS integrated, -1 dBTP. Spotify then turns the level up a little itself; nothing is gained by delivering -14, and a hotter file can clip after lossy encoding.
- **[sourced]** `loudnorm` parameters: `I` -70 to -5 (default -24), `LRA` 1 to 50 (default 7), `TP` -9 to 0 (default -2), `measured_*`, `linear` (default true), `print_format=json`. Linear mode needs all four `measured_*` values, a target LRA not lower than the source LRA, and no loudness change that pushes true peak above `TP`; if not met it reverts to dynamic mode. Dynamic mode upsamples to 192 kHz. https://ayosec.github.io/ffmpeg-filters-docs/8.0/Filters/Audio/loudnorm.html
- **[sourced, secondary]** One pass is dynamic and "breathes" on music and dialogue; two passes with linear gain is the usual fix; check the second pass's JSON for the mode actually used, since some files silently fall back. https://dev.to/masonwritescode/two-pass-loudness-normalization-with-ffmpeg-loudnorm-the-right-way-1nm3 `ffmpeg-normalize` automates two passes and has a `podcast` preset at -16 LUFS. https://github.com/slhck/ffmpeg-normalize

How to avoid pumping on a 2-hour service (**[inference]**):

1. The risk is the fallback. A service has a large loudness range (quiet prayer to full band), well above the default `LRA=7`, so a default two-pass run would fall back to dynamic mode, which is the pumping. Set `LRA=20` or higher so the linear conditions hold, then verify that the second-pass report says linear.
2. If linear is refused because the gain would push true peak over the limit, do not accept dynamic mode. Measure integrated loudness once (`ebur128` or the first pass), apply a fixed gain, and put a true-peak limiter (`alimiter`) last. One gain for the whole file means no pumping by construction.
3. Quiet spoken parts: the integrated figure is dominated by the band, so a reading may sit 8 to 10 LU below the songs and be hard to hear in a car. Phase one: leave it. Phase two: per-chapter gain offsets from the chapter list (speech chapters raised toward -18 LUFS short-term, limited to about 4 dB, 2-second ramps). Slow, planned moves, not a compressor.
4. Song clips: normalise each on its own to -16 (earlier research D.2). Chapters in the whole-service file use the whole-file gain, so a clip and the same song inside the service differ by a constant, which is expected.
5. Teachings: each its own file at -16 LUFS from the lectern or the mix.

## 5. Web player and dense take lists

### 5.1 Libraries

| Library | Licence | Fit |
|---|---|---|
| wavesurfer.js | BSD-3-Clause [sourced] | The README now says v8 (not v7). Plugins: Regions, Timeline, Minimap, Envelope, Record, Spectrogram, Hover. Recommends pre-decoded peaks for large files and says streaming works only with peaks plus a known duration. https://github.com/katspaugh/wavesurfer.js Regions: "select, resize and play segments" (https://wavesurfer.xyz/examples/?regions.js). Drag, a region-updated event and `minLength` are not on the pages I read: **UNVERIFIED**, check the API reference. |
| peaks.js (BBC) | LGPL-3.0 [sourced] | Reads `audiowaveform` `.dat` or JSON (use `-b 8`); zoom and scroll; point and segment markers; mouse, touch and keyboard. No Web Audio needed with pre-computed data. https://github.com/bbc/peaks.js Whether segment edges are draggable is not stated on the page: **UNVERIFIED**. LGPL on a bundled front end needs a licence check. |
| audiowaveform | GPL-3.0 [sourced] | The CLI that makes peaks: MP3, WAV, FLAC, Ogg, Opus in; `.dat` or JSON out; `-z` samples per point, `--pixels-per-second`, `-b 8`. https://github.com/bbc/audiowaveform Run it as a separate program on the recorder or worker; the output is plain data. **[inference]**, not legal advice. |

- **[inference]** Use wavesurfer (BSD, already in the earlier research) for the review screen with Regions. Peaks size: at 20 points a second in 8-bit (min and max) a 2-hour service is about 288 KB; at 100 a second about 1.4 MB.
- **[inference]** Public whole-service page: a plain `<audio>` plus our own chapter list is enough; a waveform is optional and costs the peaks file. Dense take lists: never mount a waveform per row. One shared audio element, a thin CSS progress bar per row, and load peaks only for the selected take.

### 5.2 Media Session and iPad

- **[sourced]** Media Session sets lock-screen and notification metadata (title, artist, album, artwork, chapters) and takes handlers for `play`, `pause`, `stop`, `seekbackward`, `seekforward`, `seekto`, `previoustrack`, `nexttrack`. It is not Baseline; some browsers block autoplay and need a user gesture, so start playback from a `pointerup` and then set the session. https://developer.mozilla.org/en-US/docs/Web/API/Media_Session_API `setPositionState` is not covered on that page: **UNVERIFIED**.
- **[sourced, secondary]** Safari needs range support (section 1.2). Opus only partial (section 1.7). WebKit bugs on large `decodeAudioData` loads are in the earlier research F.2, so use a media element, not Web Audio, for playback.
- **[inference]** Use one persistent `<audio>` element and change `src`, rather than creating one per row. Do not build an in-app volume slider: iOS ignores programmatic `volume` (from memory, **UNVERIFIED**).
- **[inference]** Keyboard and access: native `<audio controls>` or buttons with labels; Space play/pause, arrow keys seek, `[` `]` previous and next chapter; the chapter list as real buttons with `aria-current`; a visible focus ring; row tap targets large enough for an 11-inch iPad.

## 6. Embedding in centralreform.org

- **[sourced]** oEmbed discovery is a `<link rel="alternate" type="application/json+oembed">` in the page head or an HTTP `Link` header. Response type `rich` needs `html`, `width`, `height` and must respect `maxwidth` and `maxheight`; the spec advises putting provider HTML in an iframe on a different domain, since it is an XSS risk. https://oembed.com/
- **[sourced, secondary]** The main site looks like WordPress (`/wp-content/uploads/` paths), with a livestream page and YouTube/Facebook past recordings, and no audio or podcast page. https://centralreform.org The CMS is **UNVERIFIED**.
- **[sourced, secondary]** WordPress core has "severe limitations" on oEmbed from providers not on its allowlist; administrators and editors with `unfiltered_html` can embed from sites with discovery tags; for others the KSES filter strips `<iframe>`. https://developer.wordpress.org/advanced-administration/wordpress/oembed/
- **[sourced, secondary]** Squarespace: raw iframe code goes in a Code block, which is paid-plan only (Personal has no iframes); the Embed block works for oEmbed providers. Plan names have changed (Core, Plus and Advanced replace Business and Commerce). https://tutorials.squarespace.com/content/embed (not fully read) https://elfsight.com/tutorials/how-to-embed-code-on-squarespace/
- **[inference]** Recommendation: an iframe pointing at our own pages `centralreform.live/embed/service/<id>` and `/embed/take/<id>`, because it works the same in WordPress (Custom HTML block, administrator), Squarespace (Code block) and anywhere else, with no script injected into their pages. Add oEmbed discovery and an `/api/oembed` endpoint as a convenience for sites that support it, and for the day centralreform.org's host allows it. Skip a web component: it needs a script on their page and ties us to their CSP.
- **[inference]** Our side: the embed routes alone send `Content-Security-Policy: frame-ancestors` for `centralreform.org` and `www.centralreform.org` (and any named site); every other route keeps `frame-ancestors 'none'`. Give the embed fixed heights (one-line player about 150 px; service player with chapters about 350 px). The embed carries the "listen on centralreform.live" link back. Ask whoever runs centralreform.org which plan and role they have before promising a path.

## 7. Findability: services by date or name, every take of a song

### 7.1 Is a single JSON index enough

- **[inference]** Yes. About 100 services plus 1,500 clips a year is 16,000 records after ten years. At roughly 200 bytes a record that is 3 MB raw and well under 1 MB gzipped; a ten-year archive still loads quickly on an iPad. Include only searchable fields: title, aliases, date, service name, leader, key, kind, ids.
- **[sourced]** MiniSearch is MIT; supports prefix search, fuzzy matching, field boosting, a custom tokenizer and `processTerm`; designed for data that fits in memory, including mobile browsers. https://github.com/lucaong/minisearch Fuse.js and FlexSearch licences are **UNVERIFIED** here (believed Apache-2.0).
- **[inference]** Division of labour: structured questions go to Firestore, which is built for them: "every take of song X" is an equality query on `songId` ordered by date; "services in March 2026" is a date range; both need a composite index and no search engine. The JSON index covers typing a title with a stray apostrophe. Build it at release time into the public bucket (short cache) and load it once on the archive page.
- **[sourced, secondary]** Algolia's free plan gives 10,000 searches a month, but sources disagree on its record limit (50,000 after an August 2026 change, or 1,000,000 on older pages); Typesense is free to self-host, its cloud free-tier terms conflict. https://www.algolia.com/de/pricing/free-plan https://typesense.org/typesense-vs-algolia/ No nonprofit pricing found.
- **[inference]** Not needed at this size: Algolia or Typesense add a second system, a sync job and a bill for something a 1 MB file does. Revisit if full-text search of transcripts is ever asked for.

### 7.2 Hebrew transliteration variants

- **[sourced]** Wikipedia gives these spellings for one title alone: Lekha Dodi, Lekhah Dodi, Lecha Dodi, L'chah Dodi, Lekah Dodi, Lechah Dodi. https://en.wikipedia.org/wiki/Lekha_Dodi
- **[sourced]** Daitch-Mokotoff Soundex is a phonetic code made for Slavic and Yiddish surnames: six digits, several codes per name for ambiguous spellings, many false positives; Beider-Morse reduces false positives at the cost of some false negatives. https://en.wikipedia.org/wiki/Daitch%E2%80%93Mokotoff_Soundex It is a name algorithm, not tuned for Hebrew liturgical titles; I would not adopt it.
- **[inference]** Three layers, cheapest first:
  1. **Curated aliases** on each song record, including the Hebrew-script title ("לכה דודי"), so a search typed in Hebrew works. The alias list is the main fix and costs one MCP edit per song.
  2. **A folding function** applied to both the index and the query: lower-case; strip niqqud (U+0591 to U+05C7), accents, apostrophes, hyphens and punctuation; then map `ch`, `kh`, `ḥ`, `c` before a vowel to one symbol; `tz`/`ts` to one; `ph` to `f`; collapse doubled letters; drop a final `h`. "Lecha", "L'cha", "Lekha", "Lechah" all fold to the same key.
  3. **A consonant skeleton** as a low-rank fallback (also drop vowels), so "Lkh Dodi" still finds it. It collides more; rank it below exact and folded hits and show it as "similar".
- **[inference]** Test the fold against a fixture list of real variant spellings taken from the library and the setlists, not invented ones; a normalisation change can silently merge two different songs (repo habit: a fixture audit on any normalisation change).

## 8. Finding the teachings automatically

### 8.1 What the channels already give

- **[inference]** The recorded lectern or rabbi-headset channel is the speaker. "The sermon" is a stretch where that channel has speech and the rhythm and lead-vocal channels are below their noise floor for N minutes. Starting values to tune on real services: a main teaching is lectern speech of at least 4 minutes with no band channel active; a short teaching is 45 seconds to 4 minutes of lectern speech that is not covered by an overlay cue for a prayer or reading. Label by kind: sermon or d'var Torah (long), B'nai Mitzvah speech (the same mic, a different voice), short teaching.
- **[inference]** Bleed is the trap: a loud band leaks into the lectern mic. Gate against the band channels' levels (lectern at least 12 dB above its own bleed level) and run a voice detector on the lectern channel only; do not run music or speech models on the full mix.
- **[inference]** The overlay cue log (earlier research C.2) separates "the rabbi read a prayer" from "the rabbi taught": a lectern stretch inside a liturgy cue window is a reading; a long one outside any is a teaching candidate. The speakers' names for B'nai Mitzvah come from the service's own record, not from the audio.
- **[inference]** Review: teachings join the same review screen as clips, with a default title from the service type ("D'var Torah") and the owner's one-click correction; auto-publish only above the confidence bar, as decided.

### 8.2 Tools

| Tool | What it does | Notes |
|---|---|---|
| Silero VAD | Speech or no speech per audio chunk | **[sourced]** Under 1 ms per 30 ms chunk on one CPU thread; 8 and 16 kHz; ONNX available; says nothing about separating music from speech. Licence: page says MIT but its badge says CC BY-NC 4.0, so check the LICENSE file first. https://github.com/snakers4/silero-vad |
| pyannote-audio | Speaker diarization (who spoke when) | **[sourced]** Code MIT; the `community-1` pipeline needs a Hugging Face token and accepted conditions; `precision-2` is a paid hosted API with free credits; speed given only for an H100 (about 31 s per hour of audio), none for CPU. https://github.com/pyannote/pyannote-audio |
| WhisperX | Whisper plus VAD, word alignment, diarization via pyannote | **[sourced]** BSD-2-Clause; about 70x real time claimed on a GPU; large-v2 needs under 8 GB GPU memory; needs a language-specific alignment model and does not list Hebrew; overlapping speech handled poorly. https://github.com/m-bain/whisperX |
| faster-whisper / ivrit.ai Hebrew Whisper | Transcription | In the earlier research (C.1); good on spoken English and Hebrew, poor on singing. |

- **[inference]** Diarization is mostly unnecessary: the channel already says who is speaking. Use it only to split speeches at the lectern between different speakers (a B'nai Mitzvah child, then a parent), and expect mistakes there; the review screen fixes them.

### 8.3 Where it runs, cost

- **[inference]** Best: on the recorder, after the service. Level-based detection costs nothing and takes seconds. A VAD on one lectern channel is trivial on a CPU. Transcription, if wanted, runs overnight on the same box; a CPU-only machine will be slow with a large model (rate **UNVERIFIED**), so use a smaller or turbo model or a hosted API.
- **[sourced, secondary]** Hosted transcription list prices in 2026 (blogs, not vendor pages; check before use): OpenAI gpt-4o-transcribe about $0.006 a minute (about $0.72 for 2 hours); Deepgram Nova-3 pre-recorded $0.0043 a minute (about $0.52); AssemblyAI Universal about $0.15 an hour; Groq-hosted Whisper turbo about $0.04 an hour (unconfirmed). https://dev.to/eli_9c82b7dfe52c1bc371ffe/ai-transcription-pricing-2026-whisper-vs-deepgram-vs-assemblyai-2eec Hebrew quality of each is **UNVERIFIED**; Deepgram added Hebrew in February 2026 (earlier research C.1).
- **[sourced]** Cloud option and its prices are in the earlier research C.5 (Cloud Run jobs, an L4 GPU at about $0.67 an hour). A service costs cents.
- **[inference]** Transcribing only the lectern channel's teaching windows (30 to 40 minutes a service) cuts any per-minute bill by about two thirds compared with the whole service.

## 9. Automatic template remix from stems: feasibility

- **[sourced, secondary]** REAPER renders a project from the command line with `-renderproject file.rpp` (and `-nosplash`) and then exits. Passing a template plus a media file as two arguments is not supported (as of Oct 2021), so the usual route is to write a per-service `.rpp` from the template. If no render name is saved, the project name is used for the output. https://github.stncp.dns-dynamic.net/ReaTeam/Doc/blob/master/REAPER-CLI.md (mirror of the ReaTeam doc) https://forum.juce.com/t/automated-testing-with-reaper-on-macos/65905
- **[sourced]** An `.rpp` is plain text, so it can be generated (earlier research F.3).
- **[inference]** Realistic unattended, in order of reliability: fixed per-channel gain from the template; high-pass filters; per-channel level normalisation measured from the stem itself before the template, so gain staging does not depend on the stage level that night; a bus compressor and a limiter; stock gate and compressor plugins; a reverb send for room feel; speech over band ducking with a sidechain from the lectern channel; a final loudness pass (section 4).
- **[inference]** Not reliable unattended: balance between lead vocal and a loud acoustic band with bleed, which is exactly what a human fixes; fader rides for solos; a changed patch (a new input in the stage map) quietly breaking the template. Mitigation: the template is keyed to input names from the stage map saved with each service; the render fails loudly on an unknown channel.
- **[inference]** Expectation: better and more consistent than a rushed board mix, not equal to a human mix. Show the remix beside the board mix on the review screen and let the owner choose which to publish. Render time for a 2-hour, 30-channel project: **UNVERIFIED** (REAPER renders offline, faster than real time).
- **[inference]** On Windows the render needs a logged-in session for the GUI process (REAPER opens a window even when rendering). A headless Linux mode exists only through a third-party wrapper. Run it on the recorder machine.

## 10. Examples to learn from (new ones only)

| Name | URL | What it does well |
|---|---|---|
| Central Synagogue, New York: podcast | https://podcasts.apple.com/podcast/id1480041703 | A congregation's audio archive of sermons, music, lectures and conversations on Apple Podcasts; about 600 episodes from 2019 to 2025 per the listing [sourced, secondary]. Shows a single feed mixing teaching and music. |
| Temple Beth Am (Los Angeles) podcasts, on Fireside | https://tbalapodcasts.fireside.fm/episodes?page=2 | A synagogue podcast with a long archive (1,731 episodes by the listing's count) [sourced, secondary]. |
| Neve Shalom (nevehshalom.org) recordings | https://nevehshalom.org/category/recordings/page/11/ | Plain web archive of Shabbat service recordings and d'var Torah, with a download per speaker [sourced, secondary]. |
| SermonAudio church pages | https://sermonaudio.com/solo/bible/sermons/series/ | Archive tabs by speaker, series, year and scripture, which is the model for "by date, name, song"; transcripts on every sermon [sourced, secondary]. |
| Christ Church Riverside | https://christchurchriverside.org.uk/sermons.asp | Filters by title, book, preacher, month, year and series, plus "only with audio" [sourced, secondary]. |
| Planning Center Sermons, Ekklesia 360 | https://help.planningcenter.com/en/create-or-edit-a-channel.html | Separate feeds per kind of content; the pattern behind the two-feed advice [sourced, secondary]. |
| Podlove Web Player | https://github.com/podlove/podlove-web-player | Embeddable podcast player with chapters and transcripts, works as WordPress plugin or static script; the repository was archived in 2021 and moved to the Podlove UI monorepo [sourced, secondary]. Study, do not depend on. |

The earlier research section G already lists Relisten, Phish.net jam charts, Nugs, and Planning Center; Relisten's own page confirms it plays Archive.org and Phish.in shows on web, iOS, Android and Sonos. https://relisten.net/about Not found: a congregation that publishes whole services plus per-song takes on each song's chart. That combination appears to be new.

## Recommendations

1. **Public bucket for released items only; private bucket for held and stems.** Copy to public on release. Public objects, never signed URLs, for anything in a feed or an embed.
2. **Serve audio from the bucket; put a thin `centralreform.live/media/<id>.mp3` redirect in front.** No vanity hostname on the bucket (CNAME is HTTP only). The redirect keeps files movable to R2 or B2. Test that Apple and Spotify follow it.
3. **One MP3 per service, 128 kbps CBR stereo, -16 LUFS, -1 dBTP, with ID3 chapters inside.** It plays on iPads, goes straight into the feed, and is about 115 MB for 2 hours. Opus is out for now.
4. **Store a FLAC master of every published stereo mix** and derive every MP3 and clip from it. About $1 a month a year of services.
5. **Loudness by one gain, not a compressor.** Two-pass `loudnorm` with `LRA` raised to 20 or more, verified as linear, else a fixed gain plus a limiter. Speech-chapter offsets are a phase-two refinement.
6. **Chapters are one list in Firestore** that generates four outputs: ID3 CHAP and CTOC, `podcast:chapters` JSON, WebVTT, and description timestamps. Read the tags back to verify. Titles 45 characters or fewer.
7. **Two feeds, Services and Teachings**, as filtered views over one published-items list; songs and clips stay on the site. GUIDs minted once and never changed. Emit `podcast:chapters` and `podcast:person`; transcripts only if they exist.
8. **Player:** one persistent `<audio>` element, native range requests, Media Session, keyboard controls, no waveform per row. wavesurfer.js (BSD) with pre-computed peaks and Regions for the review screen only; run `audiowaveform` (GPL) as an external tool.
9. **Embed by iframe** to our own `/embed/...` pages with `frame-ancestors` limited to centralreform.org; add oEmbed discovery on top. WordPress needs the Custom HTML block as an administrator; Squarespace needs a paid-plan Code block.
10. **Search:** one pre-built JSON index with MiniSearch, plus Firestore queries for "all takes of this song" and "services by date". No Algolia or Typesense. Fix transliteration with curated aliases (Hebrew script included), a folding function, and a consonant-skeleton fallback, tested on real titles.
11. **Teachings by channel activity:** lectern active, band channels below noise floor, outside any liturgy cue; a VAD on the lectern channel only. Run on the recorder; diarization only for splitting speakers at the lectern.
12. **Template remix with REAPER is feasible as "better than a rushed board mix", not as a human mix.** Generate a per-service `.rpp` from the template, render with `-renderproject`, compare with the board mix on the review screen.
13. **Skip Cloud CDN** until egress is in the terabytes. Add a billing budget alert on day one.

## Still unknown

- Whether the bucket sends `Accept-Ranges`, answers HEAD correctly, and whether a V4 signed URL can force `Content-Disposition: attachment`. A 15-minute test settles all three.
- Whether Apple and Spotify crawlers follow a redirect on the enclosure URL.
- Spotify's delivery spec (a PDF I could not open): episode size and length limits, artwork rules. Apple's page states no size limit.
- Apple's exact category names for Judaism; whether apps re-download an episode when only the enclosure URL changes under the same GUID.
- Current Google Cloud egress and Cloud CDN prices and the free egress allowance (pricing pages did not load); the load balancer's fixed monthly cost.
- JSON chapters field list (read the Podcast Index spec directly); wavesurfer Regions drag and event options; peaks.js segment dragging.
- centralreform.org's actual CMS, plan and who administers it; whether its host allows a Custom HTML block or iframe.
- How well CPU-only transcription of Hebrew and English runs on the recorder machine; Hebrew accuracy of the hosted APIs.
- REAPER render time for a 2-hour, 30-channel project; whether Windows needs an interactive session.
- Whether Apple Podcasts has a published policy on music in episodes (I found only Spotify's).
- Silero VAD's actual licence (page says MIT, badge says CC BY-NC 4.0).
- Fuse.js and FlexSearch licences; MiniSearch's JSON save and load functions are not on the page I read.
- Whether to name minors from B'nai Mitzvah in `podcast:person` or episode titles (a naming choice for the owner, not a technical one).
