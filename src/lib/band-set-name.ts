/**
 * The name of a band's cloned set: the source's own name with the new date,
 * "River Room — Dec 12". A date already at the end of the name is replaced,
 * so cloning a clone never stacks dates. No service type, no calendar lookup.
 */

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?"
const WEEKDAY = "(?:(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?\\.?,?\\s+)?"
const DAY = "(?:0?[1-9]|[12]\\d|3[01])"
const DATE = [
    // Dec 12 · December 12th, 2026
    `${MONTH}\\s+${DAY}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?`,
    // 12 Dec 2026
    `${DAY}\\s+${MONTH}(?:,?\\s+\\d{4})?`,
    // 2026-12-12
    `\\d{4}-(?:0?[1-9]|1[0-2])-${DAY}`,
    // 12/12 · 12/12/26 · 12.12.2026 (dots need a year, so "Set 1.2" is not a date)
    `(?:0?[1-9]|1[0-2])/${DAY}(?:/(?:\\d{4}|\\d{2}))?`,
    `(?:0?[1-9]|1[0-2])\\.${DAY}\\.(?:\\d{4}|\\d{2})`,
].join("|")

/** A trailing date with whatever joins it to the name (dash, comma, bracket, space). */
const TRAILING_DATE = new RegExp(`(?:^|[\\s—–\\-,|·:(]+)${WEEKDAY}(?:${DATE})\\)?\\s*$`, "i")

export function bandCloneName(sourceName: string, date: Date): string {
    const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
    const base = sourceName.replace(TRAILING_DATE, "").trim()
    return base ? `${base} — ${day}` : day
}
