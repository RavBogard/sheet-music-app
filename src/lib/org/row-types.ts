/** Row types a band is not offered. Rows that already have one still show. */
const LITURGICAL_ROW_TYPES: ReadonlySet<string> = new Set(["prayer", "reading"])

export function isLiturgicalRowType(type: string): boolean {
    return LITURGICAL_ROW_TYPES.has(type)
}
