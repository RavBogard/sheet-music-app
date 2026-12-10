/**
 * A path-keyed in-memory Firestore stand-in for the service-recording route
 * tests: nested collections, doc get / set (merge) / update / create / delete,
 * `where` (==, <, in and array-contains) + `orderBy` + `limit`, and transactions that buffer writes until the
 * callback returns (like the real one). Not a test file itself.
 */
type Data = Record<string, unknown>

export class PathFirestore {
    readonly docs = new Map<string, Data>()

    seed(path: string, data: Data): this {
        this.docs.set(path, structuredClone(data))
        return this
    }

    read(path: string): Data | undefined {
        const d = this.docs.get(path)
        return d ? structuredClone(d) : undefined
    }

    collection(name: string) {
        return new FakeCollection(this, name)
    }

    /** Batch read, like Firestore's getAll; `getAllCalls` counts batches. */
    getAllCalls = 0
    async getAll(...refs: Array<{ get: () => Promise<unknown> }>) {
        this.getAllCalls++
        return Promise.all(refs.map((r) => r.get())) as Promise<never[]>
    }

    async runTransaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> {
        const tx = new FakeTx()
        const out = await fn(tx)
        for (const w of tx.writes) await w()
        return out
    }
}

class FakeCollection {
    constructor(
        private db: PathFirestore,
        readonly path: string,
        private filters: Array<[string, string, unknown]> = [],
        private lim: number | null = null,
        private order: [string, "asc" | "desc"] | null = null,
    ) {}
    doc(id: string) {
        return new FakeDoc(this.db, `${this.path}/${id}`)
    }
    where(field: string, op: string, value: unknown) {
        if (op !== "==" && op !== "<" && op !== "array-contains" && op !== "in") throw new Error(`fake: op ${op}`)
        return new FakeCollection(this.db, this.path, [...this.filters, [field, op, value]], this.lim, this.order)
    }
    limit(n: number) {
        return new FakeCollection(this.db, this.path, this.filters, n, this.order)
    }
    orderBy(field: string, dir: "asc" | "desc" = "asc") {
        return new FakeCollection(this.db, this.path, this.filters, this.lim, [field, dir])
    }
    async get() {
        const depth = this.path.split("/").length + 1
        let hits = [...this.db.docs.entries()].filter(
            ([p, d]) =>
                p.startsWith(`${this.path}/`) &&
                p.split("/").length === depth &&
                this.filters.every(([f, op, v]) =>
                    op === "==" ? d[f] === v : op === "in" ? Array.isArray(v) && v.includes(d[f]) : op === "array-contains" ? Array.isArray(d[f]) && (d[f] as unknown[]).includes(v) : (d[f] as string) < (v as string),
                ),
        )
        if (this.order) {
            const [f, dir] = this.order
            hits.sort(([, a], [, b]) => (String(a[f]) < String(b[f]) ? -1 : String(a[f]) > String(b[f]) ? 1 : 0) * (dir === "desc" ? -1 : 1))
        }
        if (this.lim !== null) hits = hits.slice(0, this.lim)
        const docs = hits.map(([p, d]) => ({ id: p.split("/").pop()!, exists: true, data: () => structuredClone(d), ref: new FakeDoc(this.db, p) }))
        return { docs, empty: docs.length === 0, size: docs.length }
    }
}

export class FakeDoc {
    constructor(
        private db: PathFirestore,
        readonly path: string,
    ) {}
    get id() {
        return this.path.split("/").pop()!
    }
    collection(name: string) {
        return new FakeCollection(this.db, `${this.path}/${name}`)
    }
    async get() {
        const d = this.db.docs.get(this.path)
        return { id: this.id, exists: d !== undefined, data: () => (d ? structuredClone(d) : undefined), ref: this }
    }
    async set(data: Data, opts?: { merge?: boolean }) {
        const prev = opts?.merge ? (this.db.docs.get(this.path) ?? {}) : {}
        this.db.docs.set(this.path, { ...prev, ...structuredClone(data) })
    }
    async update(data: Data) {
        const prev = this.db.docs.get(this.path)
        if (!prev) throw Object.assign(new Error(`no doc ${this.path}`), { code: 5 })
        this.db.docs.set(this.path, { ...prev, ...structuredClone(data) })
    }
    async create(data: Data) {
        if (this.db.docs.has(this.path)) throw Object.assign(new Error(`exists ${this.path}`), { code: 6 })
        this.db.docs.set(this.path, structuredClone(data))
    }
    async delete() {
        this.db.docs.delete(this.path)
    }
}

class FakeTx {
    readonly writes: Array<() => Promise<void>> = []
    get(ref: { get: () => Promise<unknown> }) {
        return ref.get() as Promise<never>
    }
    set(ref: FakeDoc, data: Data, opts?: { merge?: boolean }) {
        this.writes.push(() => ref.set(data, opts))
    }
    update(ref: FakeDoc, data: Data) {
        this.writes.push(() => ref.update(data))
    }
    create(ref: FakeDoc, data: Data) {
        this.writes.push(() => ref.create(data))
    }
    delete(ref: FakeDoc) {
        this.writes.push(() => ref.delete())
    }
}
