// The key `riffkit login --xcmo` gets: it makes videos with the account's
// credits, and cannot pay, change the plan or change settings. Kept apart from
// the session file, which other tools read as a full sign-in, and used in its
// place while it is there. It works for an hour at a time and is renewed here.
import fs from 'node:fs'
import { CliError, EXIT } from './errors.js'
import { TOKEN, canWriteBeside, writePrivate } from './files.js'
import { NoAnswer, post } from './request.js'

export const AGAIN = 'riffkit login --xcmo'

// Renewed this long before it runs out, so that a long upload does not outlive it.
const EARLY_MS = 5 * 60_000

export const ended = () => new CliError(EXIT.SIGNED_OUT, `The sign-in with xcmo has ended: run ${AGAIN}.`)
const unanswered = (why) => new CliError(EXIT.NO_ANSWER_READ, `Riffkit did not renew the sign-in (${why}). Nothing was sent. Try again in a moment.`)

/** The kept key { clientId, access, refresh, expiresAt, addresses }, or null. */
export function readKey(site) {
  let kept
  try {
    kept = JSON.parse(fs.readFileSync(site.xcmoFile, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return null
  }
  const key = {
    clientId: kept?.client_id, access: kept?.access_token, refresh: kept?.refresh_token, expiresAt: Date.parse(kept?.expires_at),
    addresses: kept?.addresses,
  }
  if (![key.clientId, key.access, key.refresh].every((part) => typeof part === 'string' && TOKEN.test(part)) || Number.isNaN(key.expiresAt)) {
    throw new CliError(EXIT.SIGNED_OUT, `${site.xcmoFile} does not hold a sign-in: run ${AGAIN}.`)
  }
  return key
}

/** The kept key, or null when there is none or the file does not hold one. */
export function savedKey(site) {
  try {
    return readKey(site)
  } catch {
    return null
  }
}

/** The key in an answer from the token address: { access } to send, { text } to keep, with the `addresses` that renew and end it. */
export function newKey(clientId, tokens, { token, revoke }) {
  const { access_token: access, refresh_token: refresh, expires_in: seconds } = tokens ?? {}
  if (![clientId, access, refresh].every((part) => typeof part === 'string' && TOKEN.test(part)) || !(seconds > 0)) {
    throw new CliError(EXIT.REFUSED, 'Riffkit sent a sign-in this CLI cannot use.')
  }
  return {
    access,
    text: JSON.stringify({
      client_id: clientId,
      access_token: access,
      refresh_token: refresh,
      expires_at: new Date(Date.now() + seconds * 1000).toISOString(),
      addresses: { token, revoke },
    }),
  }
}

/** Remove the kept key; true when there was one. */
export function forgetKey(site) {
  const had = fs.existsSync(site.xcmoFile)
  fs.rmSync(site.xcmoFile, { force: true })
  return had
}

/**
 * The key to send, renewed when it is about to run out or is `not`, one that
 * Riffkit has just refused; null when there is none. A key that cannot be
 * renewed ends the run. The session file is never used in its place: it can be
 * another account's, and the credits would be too.
 */
export async function currentKey(ctx, { not } = {}) {
  const kept = readKey(ctx.site)
  if (!kept) return null
  const works = kept.access !== not && Date.now() < kept.expiresAt
  if (works && Date.now() < kept.expiresAt - EARLY_MS) return kept.access
  if (!canWriteBeside(ctx.site.xcmoFile)) {
    // Renewing ends the kept key, and the new one could not be kept: an agent's
    // sandbox often lets commands write in the project folder only.
    if (works) return kept.access
    throw new CliError(EXIT.REFUSED, `The sign-in has to be renewed, and ${ctx.site.dir} cannot be written to from here. Nothing was sent. Run the command where it can be.`)
  }

  const addresses = await keyAddresses(ctx, kept)
  const fields = { grant_type: 'refresh_token', refresh_token: kept.refresh, client_id: kept.clientId }
  let answer
  try {
    // Once more when no answer came: for a minute Riffkit gives the same new
    // key again, and without it this one would be lost.
    answer = await post(ctx.site, addresses.token, fields).catch((err) => {
      if (err instanceof NoAnswer) return post(ctx.site, addresses.token, fields)
      throw err
    })
  } catch (err) {
    if (err instanceof NoAnswer) throw unanswered(err.message)
    throw err
  }
  if (answer.status === 200) {
    const key = newKey(kept.clientId, answer.body, addresses)
    // Kept only in place of the one it renews: the user may have signed out or
    // in again meanwhile, and another riffkit may have kept this same key.
    if (savedKey(ctx.site)?.refresh === kept.refresh) {
      try {
        writePrivate(ctx.site.xcmoFile, key.text)
      } catch (err) {
        ctx.say(`The renewed sign-in could not be saved (${err.code ?? 'unknown error'}): the next command may ask for ${AGAIN}.`)
      }
    }
    return key.access
  }
  if (answer.status !== 400) throw unanswered(`HTTP ${answer.status}`)
  // Another riffkit on this computer may have renewed it meanwhile.
  const now = readKey(ctx.site)
  if (now && now.refresh !== kept.refresh && now.access !== not) return now.access
  throw ended()
}

/** End the kept key at Riffkit. */
export async function revokeKey(ctx, key) {
  const { revoke } = await keyAddresses(ctx, key)
  return post(ctx.site, revoke, { token: key.refresh, client_id: key.clientId })
}

// Where `key` is renewed and ended. An earlier version of Riffkit, put back for
// a while, does not offer the sign-in, but still takes the keys there are where
// they came from.
async function keyAddresses(ctx, key) {
  const named = (await ctx.manifest()).xcmo_signin
  if (named) return named
  const own = key.addresses
  return [own?.token, own?.revoke].every((at) => typeof at === 'string' && at.startsWith('/')) ? own : addressesOf(ctx)
}

/** Where the sign-in happens, from the list of commands. */
export async function addressesOf(ctx) {
  const addresses = (await ctx.manifest()).xcmo_signin
  if (!addresses) throw new CliError(EXIT.REFUSED, `${ctx.site.base} does not offer the sign-in with xcmo. Run riffkit login.`)
  return addresses
}

/** A page of Riffkit's, opened already signed in for someone who comes from xcmo. */
export const startLink = (site, addresses, page) =>
  `${site.base}${addresses.start}?${new URLSearchParams({ target_link_uri: page })}`

/** `value` with every link to a page of the web app (buy credits, watch a film) made one that opens signed in. */
export function signedInLinks(site, addresses, value) {
  if (typeof value === 'string') return value.startsWith(`${site.base}/app/`) ? startLink(site, addresses, value) : value
  if (Array.isArray(value)) return value.map((item) => signedInLinks(site, addresses, item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, signedInLinks(site, addresses, item)]))
  }
  return value
}
