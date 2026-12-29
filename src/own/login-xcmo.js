// riffkit login --xcmo: the browser goes to xcmo and comes back to an address
// on this computer with a code (OAuth's flow for apps on a computer, with PKCE).
//
// Two processes. The person may have to open an xcmo account first and wait for
// an email, longer than an AI agent's command may run, and a browser that comes
// back to a closed address ends on an error page. So a process of its own (the
// listener) waits for the browser and saves the key, and the command waits for
// the listener as long as it can. The next riffkit login --xcmo waits for the
// same one.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { CliError, EXIT } from '../errors.js'
import { isKey, writePrivate } from '../files.js'
import { AGAIN, addressesOf, newKey, savedKey, startLink } from '../key.js'
import { NoAnswer, REQUEST_MS, post, reasonOf, send } from '../request.js'
import { USER_AGENT } from '../site.js'
import { openBrowser } from './browser.js'

// As long as Riffkit keeps a sign-in from xcmo open.
const LISTEN_MS = 30 * 60_000
// The listener has registered with Riffkit and has its link by then, or never.
const START_MS = 30_000
const LOOK_MS = 250
const SEND_MS = 2_000
const KNOCK_MS = 1_000
const CALLBACK = '/callback'

const random = (bytes) => randomBytes(bytes).toString('base64url')

// ─── The command ─────────────────────────────────────────────────────────────

/** Whether Riffkit takes sign-ins from xcmo now: the start link leads to xcmo, not straight to Riffkit's own page. */
export async function xcmoIsOpen(ctx, addresses, run) {
  let answer
  try {
    answer = await send({
      url: new URL(startLink(ctx.site, addresses, '/app/')),
      init: { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_MS) },
    })
  } catch (err) {
    if (!(err instanceof NoAnswer)) throw err
    throw new CliError(EXIT.NO_ANSWER_READ, `Riffkit did not answer the sign-in (${err.message}). Run ${run.again} again.`)
  }
  const location = answer.headers.get('location')
  return answer.status === 302 && Boolean(location) && new URL(location, ctx.site.base).origin !== ctx.site.base
}

/** Sign in through the browser; returns the key, which the listener has saved. */
export async function browserSignIn(ctx, run) {
  const { site } = ctx
  const before = savedKey(site)?.access
  let waiting = await stillWaiting(site)
  const fresh = !waiting
  if (fresh) {
    const listener = startListener(ctx)
    const until = Date.now() + START_MS
    while (!(waiting = readPending(site)) && Date.now() < until && listener.alive()) await sleep(LOOK_MS / 5)
    waiting ??= readPending(site)   // written just before it ended, or another run's listener came first
    if (!waiting) throw new CliError(EXIT.REFUSED, 'The sign-in with xcmo could not start on this computer. Run riffkit login to sign in with a link instead.')
  }
  if (!waiting.ended) show(ctx, run, waiting, fresh)

  for (;;) {
    const access = savedKey(site)?.access
    if (access && access !== before) return access
    waiting = readPending(site)
    if (!waiting) {
      // Saved between the two looks, or the listener is gone.
      const saved = savedKey(site)?.access
      if (saved && saved !== before) return saved
      throw new CliError(EXIT.REFUSED, `The sign-in was not finished. Run ${run.again} again.`)
    }
    if (waiting.ended) {
      forgetWaiting(site)
      throw new CliError(waiting.code, waiting.ended)
    }
    const left = run.stopAt - Date.now()
    if (left <= 0) throw notFinishedYet(run, waiting)
    await sleep(Math.min(LOOK_MS, left))
  }
}

function show(ctx, run, waiting, fresh) {
  // A later run of an agent's waits for the page the person already has open.
  const open = fresh || !run.agent
  ctx.say(`${open ? 'Opening the browser to sign in with xcmo. If it does not open, open' : 'Sign in with xcmo in the browser. If the page is gone, open'} this link on this computer:\n\n  ${waiting.link}\n`)
  if (open) (ctx.io.openBrowser ?? openBrowser)(waiting.link)   // io.openBrowser: tests only
  ctx.say('Waiting for the sign-in...')
}

function notFinishedYet(run, waiting) {
  const minutes = Math.max(1, Math.floor((waiting.expiresAt - Date.now()) / 60_000))
  return new CliError(EXIT.LOGIN_PENDING,
    `Not signed in yet: after the user finishes in the browser, run ${run.again} again (the page works for about ${minutes} more minute${minutes === 1 ? '' : 's'}).`)
}

// ─── What the two tell each other ────────────────────────────────────────────

function inFile(site) {
  try {
    return JSON.parse(fs.readFileSync(site.xcmoPendingFile, 'utf8'))
  } catch {
    return null
  }
}

/** The sign-in a listener waits for ({ link, port, expiresAt }), or how it ended without a key ({ ended, code }); null when there is none. */
function readPending(site) {
  const kept = inFile(site)
  const expiresAt = Date.parse(kept?.expires_at)
  if (!(expiresAt > Date.now())) return null
  if (typeof kept.ended === 'string') return { ended: kept.ended, code: kept.code === EXIT.NO_ANSWER_READ ? kept.code : EXIT.REFUSED }
  if (typeof kept.link !== 'string' || !running(kept.pid)) return null
  return { link: kept.link, port: kept.port, expiresAt }
}

/**
 * readPending, for a sign-in this run did not start. Its listener may be gone
 * and its process id another program's by now: then the file goes too.
 */
async function stillWaiting(site) {
  const waiting = readPending(site)
  if (!waiting || waiting.ended || await listening(waiting.port)) return waiting
  if (inFile(site)?.link === waiting.link) forgetWaiting(site)
  return null
}

/** Whether anything takes connections at `port` of this computer. Where that cannot be tried, yes. */
function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const answer = (yes) => {
      socket.destroy()
      resolve(yes)
    }
    socket.setTimeout(KNOCK_MS, () => answer(true))
    socket.once('connect', () => answer(true))
    socket.once('error', (err) => answer(err.code !== 'ECONNREFUSED'))
  })
}

function running(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)   // signal 0: only asks
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/** Stop waiting for a sign-in with xcmo: its listener saves no key once the file no longer names its link. */
export function forgetWaiting(site) {
  try {
    fs.rmSync(site.xcmoPendingFile, { force: true })
  } catch {
    // not removable here
  }
}

/** Put `said` in the pending file, unless another listener's sign-in is waiting there; then false. */
async function claimPending(site, said) {
  const text = JSON.stringify(said)
  if (writePrivate(site.xcmoPendingFile, text, { exclusive: true })) return true
  if (await stillWaiting(site)) return false
  forgetWaiting(site)
  return writePrivate(site.xcmoPendingFile, text, { exclusive: true })
}

// ─── The listener ────────────────────────────────────────────────────────────

function startListener(ctx) {
  let child
  try {
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../../bin/riffkit.js', import.meta.url)), 'login', '--xcmo', '--listen'],
      // Its own process group and no shared terminal: it stays when the command ends.
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir(), env: { ...ctx.env, RIFFKIT_NO_UPDATE_CHECK: '1' } },
    )
  } catch {
    return { alive: () => false }   // a sandbox that lets a command start no other
  }
  let alive = true
  const gone = () => { alive = false }
  child.on('exit', gone)
  child.on('error', gone)
  child.unref()
  return { alive: () => alive }
}

/** The listener's whole run (riffkit login --xcmo --listen, started by the command, never by a person). */
export async function listen(ctx) {
  const { site } = ctx
  const state = random(16)
  const verifier = random(32)
  const browser = await openPort(state)
  const until = new Date(Date.now() + LISTEN_MS).toISOString()
  let link
  // Whether this sign-in is still the one waited for: not since a logout, or another way of signing in.
  const wanted = () => inFile(site)?.link === link
  try {
    const addresses = await addressesOf(ctx)
    const redirectUri = `http://127.0.0.1:${browser.port}${CALLBACK}`
    const registered = await post(site, addresses.register, {
      client_name: 'Riffkit CLI', redirect_uris: [`http://127.0.0.1${CALLBACK}`], token_endpoint_auth_method: 'none',
    }, { json: true })
    if (registered.status !== 201 && registered.status !== 200) throw refusal(registered)
    const clientId = registered.body?.client_id
    link = startLink(site, addresses, `${addresses.authorize}?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })}`)
    if (!await claimPending(site, { link, port: browser.port, pid: process.pid, expires_at: until })) return EXIT.LOGIN_PENDING

    const answer = await browser.answer(LISTEN_MS)
    if (!answer) return EXIT.LOGIN_PENDING   // nobody came back
    if (!wanted()) {
      await answer.send(`${site.base}${addresses.done}?undone=1`)
      return EXIT.REFUSED
    }
    try {
      if (!answer.params.get('code')) {
        throw new CliError(EXIT.REFUSED, answer.params.get('error') === 'access_denied'
          ? 'Not signed in: the user chose not to connect Riffkit in the browser.'
          : `The sign-in did not work this time. Run ${AGAIN} again, or riffkit login to sign in with a link instead.`)
      }
      const traded = await post(site, addresses.token, {
        grant_type: 'authorization_code',
        code: answer.params.get('code'),
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      })
      if (traded.status !== 200) throw refusal(traded)
      if (!isKey(traded.body?.access_token)) throw new CliError(EXIT.REFUSED, 'Riffkit sent a sign-in this CLI cannot use.')
      writePrivate(site.xcmoFile, newKey(clientId, traded.body, addresses).text)
    } catch (err) {
      await answer.send(`${site.base}${addresses.done}?undone=1`)
      throw err
    }
    await answer.send(`${site.base}${addresses.done}`)
    if (wanted()) forgetWaiting(site)
    return EXIT.OK
  } catch (err) {
    const how = err instanceof CliError ? err
      : err instanceof NoAnswer ? noAnswer(err.message)
        : new CliError(EXIT.REFUSED, 'The sign-in failed on this computer.')
    const said = { ended: how.message, code: how.code, expires_at: until }
    if (!link) await claimPending(site, said)
    else if (wanted()) writePrivate(site.xcmoPendingFile, JSON.stringify(said))
    return how.code
  } finally {
    browser.close()
  }
}

const noAnswer = (why) => new CliError(EXIT.NO_ANSWER_READ, `Riffkit did not answer the sign-in (${why}). Try again in a moment.`)
const refusal = (answer) => (answer.status >= 500 ? noAnswer(`HTTP ${answer.status}`)
  : new CliError(EXIT.REFUSED, `The sign-in was refused (HTTP ${answer.status}): ${reasonOf(answer)}`))

/** An address on this computer that takes one answer: the browser's, with our state. */
async function openPort(state) {
  let arrived
  const answer = new Promise((resolve) => { arrived = resolve })
  const server = http.createServer((req, res) => {
    const [address, query] = req.url.split('?', 2)
    const params = new URLSearchParams(query)
    if (req.method !== 'GET' || address !== CALLBACK || params.get('state') !== state) {
      res.writeHead(404, { Connection: 'close' }).end()
      return
    }
    arrived({
      params,
      // The tab goes on to a page of Riffkit's that says how it went; one that is closed by now is not waited for.
      send: (page) => {
        const sent = new Promise((resolve) => { res.on('close', resolve) })
        res.writeHead(302, { Location: page, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' }).end()
        return Promise.race([sent, sleep(SEND_MS, null, { ref: false })])
      },
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    answer: (ms) => Promise.race([answer, sleep(ms, null, { ref: false })]),
    close: () => {
      server.close()
      server.closeAllConnections()
    },
  }
}
