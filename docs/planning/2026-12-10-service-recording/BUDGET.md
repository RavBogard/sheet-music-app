# Service recording: budget

2026-12-10. Prices were seen in December 2026 and are in US dollars. Sources and the ones not
confirmed on a seller's own page are in `research-capture.md` (shopping list) and
`research-publishing.md` (section 1.5). Memory and drive prices rose sharply this year, so
check each price on the day of purchase.

Assumptions: 130 recorded services a year (2.5 a week), 90 minutes to 2 hours each, about 20
channels carrying signal, stems kept for good.

## 0. Working assumption: a repurposed laptop (Daniel, 2026-12-10)

Daniel asked for the plan to assume a spare business laptop from the synagogue in place of a
new PC. Section 1 below is the bought-PC version, kept as the fallback.

| Item | Price | Note |
|---|---|---|
| The laptop | $0 | Must pass the list in `DESIGN.md` section 3. |
| Dante Virtual Soundcard | $50 | $0 if the booth computer's licence transfers (booth check 3). |
| Reaper, discounted licence | $60 | |
| Two network cables, one USB stick | $25 | |
| **Total** | **about $135** | |
| Only if the drive is under 500 GB: 1 TB external SSD | about $80 | Estimate, not a checked price. |
| Only if it has Windows Home: upgrade to Pro | about $100 | Estimate. |

No UPS: the laptop's battery carries it through a cut. No replacement reserve while spare
laptops exist; a new mini PC when one is needed is about $865. Yearly costs in section 2 are
unchanged.

## 1. One-time (bought-PC fallback)

| Item | Price | Note |
|---|---|---|
| Recorder PC: Lenovo ThinkCentre M70q Gen 5 Tiny (i5, 16 GB, 512 GB, Windows 11 Pro) | $865 | Sale price seen in a search result at CDW; another page showed far more. Any business mini PC with an Intel network port and Windows 11 Pro at or under $900 will do (Dell OptiPlex Micro, HP Elite Mini). |
| Dante Virtual Soundcard, Standard, one machine | $50 | $0 if the existing Dante computer holds a transferable licence it no longer needs (booth check 3). |
| Reaper, discounted licence | $60 | Nonprofits qualify. Covers two major versions. |
| UPS: APC Back-UPS 600VA | $80 | Carries the box and the Dante switch through a short cut. |
| Two network cables, one USB stick for the console's stereo safety copy | $25 | |
| **Total** | **about $1,080** | |
| Optional: second 1 TB drive | $190 | Only if the PC has a second slot. Without it the box still holds about 5 weeks of raw recordings. Not recommended at this price. |

This is about $80 over the $1,000 he set. It comes back under if the Dante licence transfers,
or if the PC is found for $800 or less. Nothing is bought until Daniel buys it.

Not needed: a NAS, a hardware backup recorder, a graphics card, a second computer.

**David's studio (added 2026-12-10): not priced yet.** If his own computer and interface run
the recorder, the cost is a Reaper licence at most ($60, nothing if he has one). If the studio
needs its own always-on box, add about the price of the PC above. Brothers Lazaroff's storage
adds a few dollars a year per recorded hour a week, and no traffic cost while it is band-only.

## 2. Yearly running cost

| Item | Year 1 | Note |
|---|---|---|
| Stems in cold storage (about 1.1 TB added a year) | $26 | Written straight to Coldline ($4 per TB a month); the bill grows through the year as services add up. |
| Public audio and stereo masters (about 35 GB hot, 105 GB cold added a year) | $10 | |
| Listening and download traffic from the bucket | $30 to $220 | The one real unknown. $30 is the band and a few visitors. $220 is 150 podcast subscribers whose apps download every whole service. $0.12 per GB. |
| Tailscale, two admins at the nonprofit rate | $96 | $0 if the congregation qualifies for the free plan; not confirmed. |
| Transcription | $0 to $100 | $0 if the small model on the box is good enough. A hosted service on the lectern and vocal channels only is about $0.30 to $0.75 a service. |
| Electricity for the box and UPS (about 15 to 20 W, always on) | $20 | |
| Vercel, Firestore, podcast listings, RustDesk | $0 | Inside what the app already uses; directories are free. |
| **Cash total, year 1** | **about $180 to $470** | Most likely near $200 until a podcast audience grows. |

How it changes:

- Each further year adds about $16 a year for the older stems (they move to Archive after a
  year at $1.20 per TB a month) and about $10 for the public audio. Year 5 storage is about
  $110 a year in all.
- If nothing is pruned (all 32 channels kept even when silent), stem storage is about 45%
  higher.
- The back catalogue, when imported (about 1,950 services, stereo only, about 200 GB): about
  $50 a year more in storage.
- A billing alert at $25 a month is set on day one. If traffic passes that for good, the
  public files move to storage with free egress and the bill drops to about $20 a year;
  links do not change.

## 3. Replacement reserve (not cash this year)

| Item | Life | Per year |
|---|---|---|
| The PC | 5 to 6 years | $160 |
| UPS battery | 3 to 4 years, $40 | $12 |
| **Reserve** | | **about $170** |

## 4. People's time

| Task | Who | Time |
|---|---|---|
| Review the held clips of a service | A leader | About 5 minutes a service, about 11 hours a year. Skipping it loses nothing: the whole service and the sure clips are already out. |
| Glance at the recorder status before a service | Leader or engineer | Seconds; the badge does the work. |
| Windows and software upkeep, a look at the box by remote screen | Claude, with Daniel's go-ahead | About monthly. |
| Hands on the box (power, cables) | Whoever is in the booth | A few times a year. |
| Booth checks before the build | To be decided | Checks 1 to 8: about an hour. Checks 9 to 15: about 3 hours over two visits. |

No paid staff time is assumed.

## 5. In one line

About **$1,080 once**, then about **$200 a year** in cash to run (up to about $470 with a
real podcast audience and hosted transcription), plus about $170 a year set aside for
replacing the hardware.
