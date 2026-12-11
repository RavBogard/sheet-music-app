/**
 * The release-signing PUBLIC keys this agent trusts: Ed25519, each the base64
 * of the raw 32-byte key, as `node scripts/sign-release.mjs gen-release-key`
 * prints it. An update is installed only when its release manifest carries a
 * valid signature by one of these keys.
 *
 * Two slots so a key can be rotated: ship a version that pins both the old
 * and the new key, sign releases with the new one, then drop the old one.
 *
 * An empty slot is ignored. With no usable key the agent never updates (it
 * fails closed): set the first slot before the first signed release. The
 * private halves are kept offline by the owner, never in this repo, on the
 * box or in Vercel.
 */
export const RELEASE_PUBLIC_KEYS: readonly [string, string] = [
    "", // primary: paste the public key printed by gen-release-key here
    "", // next (rotation)
]
