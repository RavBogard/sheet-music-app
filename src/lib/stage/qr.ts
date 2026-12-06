/**
 * Stage maps — a small QR encoder for the printed sheet's link back to the
 * share page. Pure (no DOM, no React), so it runs inside the server's HTML
 * for the PDF, where the app's `qrcode.react` component cannot (route
 * handlers resolve `react-dom/server` to a stub that throws).
 *
 * A trimmed port of Project Nayuki's QR Code generator, the same encoder
 * `qrcode.react` bundles: byte mode only, versions 1–10, error correction
 * level M, automatic mask choice. The test compares its modules with
 * qrcode.react's for the same text.
 *
 * QR Code generator library (TypeScript), Copyright (c) Project Nayuki.
 * SPDX-License-Identifier: MIT
 */

const MAX_VERSION = 10
// Error correction level M, versions 0..10 (index 0 unused).
const ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
const NUM_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]
const FORMAT_BITS_M = 0

function rawDataModules(ver: number): number {
    let result = (16 * ver + 128) * ver + 64
    if (ver >= 2) {
        const numAlign = Math.floor(ver / 7) + 2
        result -= (25 * numAlign - 10) * numAlign - 55
        if (ver >= 7) result -= 36
    }
    return result
}

function dataCodewords(ver: number): number {
    return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK[ver] * NUM_BLOCKS[ver]
}

function rsMultiply(x: number, y: number): number {
    let z = 0
    for (let i = 7; i >= 0; i--) {
        z = (z << 1) ^ ((z >>> 7) * 0x11d)
        z ^= ((y >>> i) & 1) * x
    }
    return z & 0xff
}

function rsDivisor(degree: number): number[] {
    const result: number[] = new Array(degree - 1).fill(0)
    result.push(1)
    let root = 1
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < result.length; j++) {
            result[j] = rsMultiply(result[j], root)
            if (j + 1 < result.length) result[j] ^= result[j + 1]
        }
        root = rsMultiply(root, 2)
    }
    return result
}

function rsRemainder(data: number[], divisor: number[]): number[] {
    const result = divisor.map(() => 0)
    for (const b of data) {
        const factor = b ^ (result.shift() as number)
        result.push(0)
        divisor.forEach((coef, i) => (result[i] ^= rsMultiply(coef, factor)))
    }
    return result
}

const bit = (x: number, i: number) => ((x >>> i) & 1) !== 0

class Matrix {
    readonly size: number
    readonly modules: boolean[][]
    readonly fn: boolean[][]
    constructor(readonly version: number) {
        this.size = version * 4 + 17
        this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false))
        this.fn = Array.from({ length: this.size }, () => new Array(this.size).fill(false))
    }
    set(x: number, y: number, dark: boolean) {
        this.modules[y][x] = dark
        this.fn[y][x] = true
    }
    alignmentPositions(): number[] {
        if (this.version === 1) return []
        const numAlign = Math.floor(this.version / 7) + 2
        const step = Math.ceil((this.version * 4 + 4) / (numAlign * 2 - 2)) * 2
        const result = [6]
        for (let pos = this.size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos)
        return result
    }
    drawFunctionPatterns() {
        for (let i = 0; i < this.size; i++) {
            this.set(6, i, i % 2 === 0)
            this.set(i, 6, i % 2 === 0)
        }
        this.finder(3, 3)
        this.finder(this.size - 4, 3)
        this.finder(3, this.size - 4)
        const pos = this.alignmentPositions()
        const n = pos.length
        for (let i = 0; i < n; i++)
            for (let j = 0; j < n; j++)
                if (!((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0))) this.alignment(pos[i], pos[j])
        this.formatBits(0)
        this.versionBits()
    }
    finder(x: number, y: number) {
        for (let dy = -4; dy <= 4; dy++)
            for (let dx = -4; dx <= 4; dx++) {
                const dist = Math.max(Math.abs(dx), Math.abs(dy))
                const xx = x + dx
                const yy = y + dy
                if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) this.set(xx, yy, dist !== 2 && dist !== 4)
            }
    }
    alignment(x: number, y: number) {
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) this.set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }
    formatBits(mask: number) {
        const data = (FORMAT_BITS_M << 3) | mask
        let rem = data
        for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
        const bits = ((data << 10) | rem) ^ 0x5412
        for (let i = 0; i <= 5; i++) this.set(8, i, bit(bits, i))
        this.set(8, 7, bit(bits, 6))
        this.set(8, 8, bit(bits, 7))
        this.set(7, 8, bit(bits, 8))
        for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(bits, i))
        for (let i = 0; i < 8; i++) this.set(this.size - 1 - i, 8, bit(bits, i))
        for (let i = 8; i < 15; i++) this.set(8, this.size - 15 + i, bit(bits, i))
        this.set(8, this.size - 8, true)
    }
    versionBits() {
        if (this.version < 7) return
        let rem = this.version
        for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
        const bits = (this.version << 12) | rem
        for (let i = 0; i < 18; i++) {
            const a = this.size - 11 + (i % 3)
            const b = Math.floor(i / 3)
            this.set(a, b, bit(bits, i))
            this.set(b, a, bit(bits, i))
        }
    }
    drawCodewords(data: number[]) {
        let i = 0
        for (let right = this.size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5
            for (let vert = 0; vert < this.size; vert++)
                for (let j = 0; j < 2; j++) {
                    const x = right - j
                    const upward = ((right + 1) & 2) === 0
                    const y = upward ? this.size - 1 - vert : vert
                    if (!this.fn[y][x] && i < data.length * 8) {
                        this.modules[y][x] = bit(data[i >>> 3], 7 - (i & 7))
                        i++
                    }
                }
        }
    }
    applyMask(mask: number) {
        for (let y = 0; y < this.size; y++)
            for (let x = 0; x < this.size; x++) {
                let invert: boolean
                switch (mask) {
                    case 0: invert = (x + y) % 2 === 0; break
                    case 1: invert = y % 2 === 0; break
                    case 2: invert = x % 3 === 0; break
                    case 3: invert = (x + y) % 3 === 0; break
                    case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break
                    case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break
                    case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break
                    default: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
                }
                if (!this.fn[y][x] && invert) this.modules[y][x] = !this.modules[y][x]
            }
    }
    private addHistory(len: number, hist: number[]) {
        if (hist[0] === 0) len += this.size
        hist.pop()
        hist.unshift(len)
    }
    private countPatterns(hist: number[]): number {
        const n = hist[1]
        const core = n > 0 && hist[2] === n && hist[3] === n * 3 && hist[4] === n && hist[5] === n
        return (core && hist[0] >= n * 4 && hist[6] >= n ? 1 : 0) + (core && hist[6] >= n * 4 && hist[0] >= n ? 1 : 0)
    }
    private terminate(color: boolean, len: number, hist: number[]): number {
        if (color) {
            this.addHistory(len, hist)
            len = 0
        }
        len += this.size
        this.addHistory(len, hist)
        return this.countPatterns(hist)
    }
    penalty(): number {
        let result = 0
        const at = (a: number, b: number, vertical: boolean) => (vertical ? this.modules[b][a] : this.modules[a][b])
        for (const vertical of [false, true]) {
            for (let a = 0; a < this.size; a++) {
                let runColor = false
                let run = 0
                const hist = [0, 0, 0, 0, 0, 0, 0]
                for (let b = 0; b < this.size; b++) {
                    if (at(a, b, vertical) === runColor) {
                        run++
                        if (run === 5) result += 3
                        else if (run > 5) result++
                    } else {
                        this.addHistory(run, hist)
                        if (!runColor) result += this.countPatterns(hist) * 40
                        runColor = at(a, b, vertical)
                        run = 1
                    }
                }
                result += this.terminate(runColor, run, hist) * 40
            }
        }
        for (let y = 0; y < this.size - 1; y++)
            for (let x = 0; x < this.size - 1; x++) {
                const c = this.modules[y][x]
                if (c === this.modules[y][x + 1] && c === this.modules[y + 1][x] && c === this.modules[y + 1][x + 1]) result += 3
            }
        let dark = 0
        for (const row of this.modules) for (const c of row) if (c) dark++
        const total = this.size * this.size
        result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10
        return result
    }
}

function interleave(data: number[], ver: number): number[] {
    const numBlocks = NUM_BLOCKS[ver]
    const eccLen = ECC_PER_BLOCK[ver]
    const raw = Math.floor(rawDataModules(ver) / 8)
    const numShort = numBlocks - (raw % numBlocks)
    const shortLen = Math.floor(raw / numBlocks)
    const div = rsDivisor(eccLen)
    const blocks: number[][] = []
    for (let i = 0, k = 0; i < numBlocks; i++) {
        const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1))
        k += dat.length
        const ecc = rsRemainder(dat, div)
        if (i < numShort) dat.push(0)
        blocks.push(dat.concat(ecc))
    }
    const result: number[] = []
    for (let i = 0; i < blocks[0].length; i++)
        blocks.forEach((block, j) => {
            if (i !== shortLen - eccLen || j >= numShort) result.push(block[i])
        })
    return result
}

/** The QR modules (true = dark) for `text`, byte mode, level M. Throws past version 10 (about 210 bytes). */
export function qrModules(text: string): boolean[][] {
    const bytes = [...new TextEncoder().encode(text)]
    let version = 1
    for (; ; version++) {
        if (version > MAX_VERSION) throw new RangeError("Text too long for the stage sheet QR code.")
        const countBits = version < 10 ? 8 : 16
        if (4 + countBits + bytes.length * 8 <= dataCodewords(version) * 8) break
    }
    const bits: number[] = []
    const push = (val: number, len: number) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
    }
    push(4, 4)
    push(bytes.length, version < 10 ? 8 : 16)
    for (const b of bytes) push(b, 8)
    const capacity = dataCodewords(version) * 8
    push(0, Math.min(4, capacity - bits.length))
    push(0, (8 - (bits.length % 8)) % 8)
    for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8)
    const codewords: number[] = new Array(bits.length / 8).fill(0)
    bits.forEach((b, i) => (codewords[i >>> 3] |= b << (7 - (i & 7))))

    const m = new Matrix(version)
    m.drawFunctionPatterns()
    m.drawCodewords(interleave(codewords, version))
    let best = 0
    let min = Infinity
    for (let mask = 0; mask < 8; mask++) {
        m.applyMask(mask)
        m.formatBits(mask)
        const p = m.penalty()
        if (p < min) {
            min = p
            best = mask
        }
        m.applyMask(mask)
    }
    m.applyMask(best)
    m.formatBits(best)
    return m.modules
}

/** An SVG of the QR code with a 4-module quiet zone, `px` pixels square. */
export function qrSvg(text: string, px = 120): string {
    const mods = qrModules(text)
    const margin = 4
    const n = mods.length + margin * 2
    let d = ""
    mods.forEach((row, y) => {
        let x = 0
        while (x < row.length) {
            if (!row[x]) {
                x++
                continue
            }
            const start = x
            while (x < row.length && row[x]) x++
            d += `M${start + margin} ${y + margin}h${x - start}v1H${start + margin}z`
        }
    })
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
}
