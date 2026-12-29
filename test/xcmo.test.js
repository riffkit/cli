// riffkit login --xcmo: the sign-in through the browser of this computer, the
// key it saves, and how that key is sent, renewed and ended.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { FIXTURE, POSIX, SENTINEL, runCli, saveSession, startStub, tempDir } from './helpers.js'
import { siteFrom } from '../src/site.js'

const ACCOUNT = { id: 'u1', email: 'maker@example.com', role: 'owner', is_active: true }
const DEVICE = {
  device_code: 'device-code-secret', user_code: 'ABCD-EFGH', expires_in: 30, interval: 0.05,
  verification_uri_complete: 'https://riffkit.ai/skill/device?code=ABCD-EFGH&skill=cli',
}

/**
 * Riffkit, as far as this sign-in goes, and the person's browser. Keys are
 * rkc_n / rkr_n; only the newest pair works.
 */
async function xcmoStub({ open = true, manifest, answer = () => undefined } = {}) {
  const codes = new Map()
  const s = { n: 0, revoked: [], open, grants: 0 }
  const pair = () => {
    s.n += 1
    return { access_token: `rkc_${s.n}`, refresh_token: `rkr_${s.n}`, token_type: 'Bearer', expires_in: 3600 }
  }
  const stub = await startStub({
    manifest,
    handler(record) {
      const own = answer(record, s)
      if (own) return own
      const url = new URL(record.url, 'http://stub')
      const form = Object.fromEntries(new URLSearchParams(record.body.toString()))
      if (url.pathname === '/api/auth/xcmo/start') {
        return { status: 302, headers: { Location: s.open ? 'https://xcmo.example/oauth/authorize' : url.searchParams.get('target_link_uri') } }
      }
      if (url.pathname === '/api/oauth/register') return { status: 201, json: { client_id: 'client-1' } }
      if (url.pathname === '/api/oauth/token' && form.grant_type === 'authorization_code') {
        const asked = codes.get(form.code)
        codes.delete(form.code)
        const proof = createHash('sha256').update(form.code_verifier ?? '').digest('base64url')
        if (!asked || asked.challenge !== proof || asked.redirectUri !== form.redirect_uri || form.client_id !== 'client-1') {
          return { status: 400, json: { error: 'invalid_grant' } }
        }
        s.grants += 1
        return { json: pair() }
      }
      if (url.pathname === '/api/oauth/token') {
        return form.refresh_token === `rkr_${s.n}` && !s.revoked.length ? { json: pair() } : { status: 400, json: { error: 'invalid_grant' } }
      }
      if (url.pathname === '/api/oauth/revoke') {
        s.revoked.push(form.token)
        return { json: {} }
      }
      if (url.pathname === '/api/skill/device/authorize') return { json: DEVICE }
      if (url.pathname === '/api/skill/device/token') return { json: { status: 'approved', token: SENTINEL } }
      const signedIn = (s.n && !s.revoked.length && record.headers.authorization === `Bearer rkc_${s.n}`) || record.headers.cookie === `vee_session=${SENTINEL}`
      if (!signedIn) return { status: 401, json: { detail: 'Not signed in' } }
      if (url.pathname === '/api/auth/me') return { json: ACCOUNT }
      return { json: { ok: true } }
    },
  })
  /** The person's browser: opens the link, agrees (or not) and comes back; resolves where the tab ends up. */
  const browser = async (link, { agree = true, error = 'access_denied' } = {}) => {
    const start = new URL(link)
    assert.equal(start.origin + start.pathname, `${stub.base}/api/auth/xcmo/start`)
    const asked = new URL(start.searchParams.get('target_link_uri'), stub.base).searchParams
    assert.equal(asked.get('response_type'), 'code')
    assert.equal(asked.get('code_challenge_method'), 'S256')
    assert.equal(asked.get('client_id'), 'client-1')
    const back = new URL(asked.get('redirect_uri'))
    assert.equal(back.hostname, '127.0.0.1')
    if (agree) {
      codes.set('code-1', { challenge: asked.get('code_challenge'), redirectUri: asked.get('redirect_uri') })
      back.searchParams.set('code', 'code-1')
    } else {
      back.searchParams.set('error', error)
    }
    back.searchParams.set('state', asked.get('state'))
    const answered = await fetch(back, { redirect: 'manual' })
    assert.equal(answered.status, 302)
    return answered.headers.get('location')
  }
  return Object.assign(stub, { state: s, browser })
}

const files = (home, base) => {
  const site = siteFrom({ RIFFKIT_BASE_URL: base })
  const at = (file) => path.join(home, '.riffkit', path.basename(file))
  return { key: at(site.xcmoFile), pending: at(site.xcmoPendingFile), session: at(site.sessionFile) }
}

/** Keep a key as `riffkit login --xcmo` would have, good for `minutes` more. */
function saveKey(home, base, n, minutes) {
  const file = files(home, base).key
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify({
    client_id: 'client-1', access_token: `rkc_${n}`, refresh_token: `rkr_${n}`, expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
    addresses: { token: FIXTURE.xcmo_signin.token, revoke: FIXTURE.xcmo_signin.revoke },
  }), { mode: 0o600 })
  return file
}
const keptKey = (home, base) => JSON.parse(fs.readFileSync(files(home, base).key, 'utf8'))

/** Run main in this process, with a browser that `openBrowser` stands in for; the listener is a real process. */
async function here(argv, { home, base, env = {}, openBrowser = () => {}, ...io }) {
  const { main } = await import('../src/main.js')
  const out = { text: '', isTTY: false, write(chunk) { this.text += chunk } }
  const err = { text: '', isTTY: false, write(chunk) { this.text += chunk } }
  const was = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  Object.assign(process.env, { HOME: home, USERPROFILE: home })
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RIFFKIT_') && !name.startsWith('SSH_')))
  try {
    const code = await main(argv, {
      stdout: out, stderr: err, stdin: null, openBrowser, loginMinPollMs: 0, ...io,
      env: { ...inherited, DISPLAY: ':0', RIFFKIT_BASE_URL: base, RIFFKIT_NO_UPDATE_CHECK: '1', ...env },
    })
    return { code, stdout: out.text, stderr: err.text }
  } finally {
    for (const [name, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

const quiet = ({ stdout, stderr }) => assert.doesNotMatch(stdout + stderr, /rkc_|rkr_|code-1|never-printed/)

test('the browser comes back with a code: the key is saved, sent as a bearer token, and never printed', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  const session = saveSession(home, stub.base, SENTINEL)
  let tab
  try {
    const result = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser: (link) => { tab = stub.browser(link) } })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), ACCOUNT)
    assert.match(result.stderr, /Signed in .* as maker@example\.com/)
    quiet(result)
    assert.equal(await tab, `${stub.base}/api/auth/xcmo/done`)

    const kept = files(home, stub.base)
    assert.equal(keptKey(home, stub.base).access_token, 'rkc_1')
    assert.deepEqual(Object.keys(keptKey(home, stub.base).addresses), ['token', 'revoke'])
    if (POSIX) assert.equal(fs.statSync(kept.key).mode & 0o777, 0o600)
    assert.equal(fs.existsSync(kept.pending), false)
    // The session file is other tools' too: left alone.
    assert.equal(fs.readFileSync(session, 'utf8'), SENTINEL)
    const me = stub.api().filter((r) => r.url === '/api/auth/me').at(-1)
    assert.equal(me.headers.authorization, 'Bearer rkc_1')
    assert.equal(me.headers.cookie, undefined)
    assert.deepEqual(JSON.parse(stub.api().find((r) => r.url === '/api/oauth/register').body), {
      client_name: 'Riffkit CLI', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none',
    })

    // Signed in now: either login says so and opens nothing.
    for (const argv of [['login', '--xcmo'], ['login']]) {
      const again = await here(argv, { home, base: stub.base, openBrowser: () => assert.fail('opened') })
      assert.equal(again.code, 0, again.stderr)
      assert.match(again.stderr, /Signed in/)
    }
    assert.equal(stub.state.grants, 1)
  } finally {
    await stub.close()
  }
})

test('the user says no: exit 1 at once, and the tab says it is not connected', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  let tab
  try {
    const result = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser: (link) => { tab = stub.browser(link, { agree: false }) } })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /the user chose not to connect Riffkit/)
    assert.equal(await tab, `${stub.base}/api/auth/xcmo/done?undone=1`)
    assert.equal(fs.existsSync(files(home, stub.base).key), false)
    assert.equal(fs.existsSync(files(home, stub.base).pending), false)
  } finally {
    await stub.close()
  }
})

test('it did not work at xcmo or at Riffkit: exit 1 at once, and the next run opens the browser again', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  let tab
  try {
    const failed = await here(['login', '--xcmo', '--agent'], {
      home, base: stub.base, openBrowser: (link) => { tab = stub.browser(link, { agree: false, error: 'temporarily_unavailable' }) },
    })
    assert.equal(failed.code, 1)
    assert.match(failed.stderr, /did not work this time\. Run riffkit login --xcmo again, or riffkit login/)
    assert.equal(await tab, `${stub.base}/api/auth/xcmo/done?undone=1`)
    const again = await here(['login', '--xcmo', '--agent'], { home, base: stub.base, openBrowser: (link) => { stub.browser(link) } })
    assert.equal(again.code, 0, again.stderr)
  } finally {
    await stub.close()
  }
})

test('longer than an agent may wait: exit 12, the page keeps working, and the next run picks it up', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  const opened = []
  const openBrowser = (link) => opened.push(link)
  try {
    const first = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser, loginWaitMs: 1500 })
    assert.equal(first.code, 12, first.stderr)
    assert.match(first.stderr, /run riffkit login --xcmo again \(the page works for about \d+ more minutes\)/)
    // Still waiting: the same page, not opened a second time.
    const second = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser, loginWaitMs: 300 })
    assert.equal(second.code, 12, second.stderr)
    assert.equal(opened.length, 1)
    assert.ok(second.stderr.includes(opened[0]))
    quiet(second)

    // The first command is long gone; the browser still finds someone at home.
    assert.equal(await stub.browser(opened[0]), `${stub.base}/api/auth/xcmo/done`)
    const third = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser })
    assert.equal(third.code, 0, third.stderr)
    assert.equal(opened.length, 1)
    assert.equal(stub.api().filter((r) => r.url === '/api/oauth/register').length, 1)
  } finally {
    await stub.close()
  }
})

test('the waiting address answers nothing but the browser that has our state', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  try {
    const result = await here(['login', '--xcmo'], {
      home,
      base: stub.base,
      openBrowser: async (link) => {
        const asked = new URL(new URL(link).searchParams.get('target_link_uri'), stub.base).searchParams
        const port = new URL(asked.get('redirect_uri')).port
        for (const at of ['/', '//', '/callback', '/callback?code=other&state=guess', '/other?state=' + asked.get('state')]) {
          assert.equal((await fetch(`http://127.0.0.1:${port}${at}`)).status, 404, at)
        }
        await stub.browser(link)
      },
    })
    assert.equal(result.code, 0, result.stderr)
  } finally {
    await stub.close()
  }
})

test('disconnected with time left on the key: the browser again, not a link', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  saveKey(home, stub.base, 7, 50)   // not one the server knows
  try {
    const result = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser: (link) => { stub.browser(link) } })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(keptKey(home, stub.base).access_token, 'rkc_1')
    assert.ok(!stub.api().some((r) => r.url === '/api/skill/device/authorize'))
  } finally {
    await stub.close()
  }
})

test('what the key cannot do is said in words', async () => {
  const stub = await xcmoStub({ answer: (record) => (record.url === '/api/billing/cancel' ? { status: 403, json: { detail: 'connector_scope' } } : undefined) })
  stub.state.n = 1
  const home = tempDir()
  saveKey(home, stub.base, 1, 50)
  try {
    const result = await runCli(['cancel_plan'], { home, base: stub.base })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /cancel_plan was refused \(HTTP 403\): the sign-in with xcmo cannot do this\. The user does it in the Riffkit web app\./)
  } finally {
    await stub.close()
  }
})

test('no browser on this computer, or Riffkit does not take xcmo now: the sign-in with a link', async () => {
  for (const how of [{ env: { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' } }, { closed: true }]) {
    const stub = await xcmoStub({ open: !how.closed })
    const home = tempDir()
    saveKey(home, stub.base, 9, -60)   // an old key that has ended
    try {
      const result = await here(['login', '--xcmo'], { home, base: stub.base, env: how.env, openBrowser: () => assert.fail('opened') })
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stderr, /ABCD-EFGH/)
      const kept = files(home, stub.base)
      assert.equal(fs.readFileSync(kept.session, 'utf8'), SENTINEL)
      assert.equal(fs.existsSync(kept.key), false, 'an ended key must not be used before the new session')
    } finally {
      await stub.close()
    }
  }
})

test('a server without this sign-in: a plain sentence', async () => {
  const { xcmo_signin: _, ...older } = FIXTURE
  const stub = await xcmoStub({ manifest: older })
  try {
    const result = await here(['login', '--xcmo'], { home: tempDir(), base: stub.base })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /does not offer the sign-in with xcmo\. Run riffkit login\./)
  } finally {
    await stub.close()
  }
})

test('a key that cannot do the work is ended and not kept', async () => {
  const stub = await xcmoStub({
    answer: (record) => (record.url === '/api/auth/me' ? { status: 403, json: { detail: { code: 'connector_scope' } } } : undefined),
  })
  const home = tempDir()
  try {
    const result = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser: (link) => { stub.browser(link) } })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /did not work \(HTTP 403\).*Run riffkit login\./)
    assert.deepEqual(stub.state.revoked, ['rkr_1'])
    assert.equal(fs.existsSync(files(home, stub.base).key), false)
  } finally {
    await stub.close()
  }
})

test('a key about to run out is renewed first, and the new one is kept', async () => {
  const stub = await xcmoStub()
  stub.state.n = 1
  const home = tempDir()
  saveKey(home, stub.base, 1, 2)
  try {
    const result = await runCli(['get_credits'], { home, base: stub.base })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(stub.api().at(-1).headers.authorization, 'Bearer rkc_2')
    assert.equal(keptKey(home, stub.base).refresh_token, 'rkr_2')
    quiet(result)
    // Fresh now: nothing to renew.
    const before = stub.api().length
    assert.equal((await runCli(['get_credits'], { home, base: stub.base })).code, 0)
    assert.equal(stub.api().length, before + 1)
  } finally {
    await stub.close()
  }
})

test('a refused key is renewed and the command sent once more', async () => {
  let refusals = 0
  const stub = await xcmoStub({
    answer: (record) => (record.url.startsWith('/api/usage/credits') && record.headers.authorization === 'Bearer rkc_1' && ++refusals
      ? { status: 401, json: { detail: 'Not signed in' } } : undefined),
  })
  stub.state.n = 1
  const home = tempDir()
  saveKey(home, stub.base, 1, 50)
  try {
    const result = await runCli(['get_credits'], { home, base: stub.base })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(refusals, 1)
    assert.equal(keptKey(home, stub.base).access_token, 'rkc_2')
  } finally {
    await stub.close()
  }
})

test('a sign-in that was ended says so, and another account\'s session is never used in its place', async () => {
  const stub = await xcmoStub()
  stub.state.n = 1
  stub.state.revoked.push('rkr_1')   // disconnected in the settings, say
  const home = tempDir()
  saveSession(home, stub.base, SENTINEL)
  try {
    for (const minutes of [50, 1]) {
      saveKey(home, stub.base, 1, minutes)
      const result = await runCli(['create_video', '--content-anchor', 'x', '--yes'], { home, base: stub.base })
      assert.equal(result.code, 4, result.stderr)
      assert.match(result.stderr, /has ended: run riffkit login --xcmo/)
      // Asked and refused: the refusal, as for any command. About to run out: not asked at all.
      assert.equal(result.stdout && JSON.parse(result.stdout).status, minutes === 50 ? 401 : '')
    }
    assert.ok(stub.api().every((r) => r.headers.cookie === undefined))
  } finally {
    await stub.close()
  }
})

test('two runs renew at once: the one that comes second uses what the first one kept', async () => {
  const home = tempDir()
  const stub = await xcmoStub({
    answer(record, s) {
      if (record.url !== '/api/oauth/token') return undefined
      s.n = 5   // the other run was given the fifth pair, and kept it
      saveKey(home, stub.base, 5, 60)
      return { status: 400, json: { error: 'invalid_grant' } }
    },
  })
  saveKey(home, stub.base, 1, 1)
  try {
    const result = await runCli(['get_credits'], { home, base: stub.base })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(stub.api().at(-1).headers.authorization, 'Bearer rkc_5')
  } finally {
    await stub.close()
  }
})

test('no answer to a renewal: asked once more, then exit 5 with nothing sent and the key kept', async () => {
  let asked = 0
  let drop = 1
  const stub = await xcmoStub({ answer: (record) => (record.url === '/api/oauth/token' && ++asked <= drop ? 'reset' : undefined) })
  stub.state.n = 1
  const home = tempDir()
  saveKey(home, stub.base, 1, 1)
  try {
    assert.equal((await runCli(['get_credits'], { home, base: stub.base })).code, 0)
    assert.equal(asked, 2)

    asked = 0
    drop = 9
    saveKey(home, stub.base, 2, 1)
    const before = stub.api().length
    const result = await runCli(['create_video', '--content-anchor', 'x', '--yes'], { home, base: stub.base })
    assert.equal(result.code, 5, result.stderr)
    assert.match(result.stderr, /Nothing was sent/)
    assert.equal(stub.api().length, before + 2)
    assert.equal(keptKey(home, stub.base).refresh_token, 'rkr_2')
  } finally {
    await stub.close()
  }
})

test('links to the web app open signed in for someone from xcmo, and only for them', async () => {
  let base
  const body = () => ({
    topup_url: `${base}/app/settings?tab=billing`,
    detail: { subscribe_url: `${base}/app/settings?tab=billing` },
    items: [`${base}/app/tasks/t1`, 'https://example.com/app/x', `${base}/data/file.mp4`],
    n: 3,
    none: null,
  })
  const stub = await xcmoStub({ answer: (record) => (record.url.startsWith('/api/usage/credits') ? { status: 402, json: body() } : undefined) })
  base = stub.base
  stub.state.n = 1
  const home = tempDir()
  const opens = (page) => `${base}/api/auth/xcmo/start?${new URLSearchParams({ target_link_uri: page })}`
  try {
    saveKey(home, base, 1, 50)
    const mine = await runCli(['get_credits'], { home, base })
    assert.equal(mine.code, 1)
    assert.deepEqual(JSON.parse(mine.stdout), {
      status: 402,
      topup_url: opens(`${base}/app/settings?tab=billing`),
      detail: { subscribe_url: opens(`${base}/app/settings?tab=billing`) },
      items: [opens(`${base}/app/tasks/t1`), 'https://example.com/app/x', `${base}/data/file.mp4`],
      n: 3,
      none: null,
    })
    const theirs = await runCli(['get_credits'], { home: tempDir(), base, token: SENTINEL })
    assert.deepEqual(JSON.parse(theirs.stdout), { status: 402, ...body() })
  } finally {
    await stub.close()
  }
})

test('logout ends the key and the session, and removes both files', async () => {
  const stub = await xcmoStub()
  stub.state.n = 1
  const home = tempDir()
  const session = saveSession(home, stub.base, SENTINEL)
  const key = saveKey(home, stub.base, 1, 50)
  try {
    const result = await runCli(['logout'], { home, base: stub.base })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /Signed out\./)
    assert.deepEqual(stub.state.revoked, ['rkr_1'])
    assert.equal(stub.api().find((r) => r.url === '/api/auth/logout').headers.cookie, `vee_session=${SENTINEL}`)
    assert.equal(fs.existsSync(session) || fs.existsSync(key), false)
  } finally {
    await stub.close()
  }
})

test('logout without an answer still removes the key and says it may be live', async () => {
  const stub = await xcmoStub({ answer: (record) => (record.url === '/api/oauth/revoke' ? 'reset' : undefined) })
  const home = tempDir()
  const key = saveKey(home, stub.base, 1, 50)
  try {
    const result = await runCli(['logout'], { home, base: stub.base })
    assert.equal(result.code, 6)
    assert.match(result.stderr, /may still be live/)
    assert.equal(fs.existsSync(key), false)
  } finally {
    await stub.close()
  }
})

test('a key file that cannot be read asks for the sign-in again', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  fs.writeFileSync(saveKey(home, stub.base, 1, 50), '{"access_token": "rkc_1"')
  try {
    const result = await runCli(['get_credits'], { home, base: stub.base })
    assert.equal(result.code, 4)
    assert.match(result.stderr, /run riffkit login --xcmo/)
    quiet(result)
  } finally {
    await stub.close()
  }
})

test('what Riffkit did is reported even by a server that no longer offers this sign-in', async () => {
  const { xcmo_signin: _, ...older } = FIXTURE
  let did
  const stub = await xcmoStub({ manifest: older, answer: (record) => (record.method === 'POST' ? { json: did } : undefined) })
  did = { batch_id: 'b1', topup_url: `${stub.base}/app/settings?tab=billing` }
  const home = tempDir()
  stub.state.n = 1
  saveKey(home, stub.base, 1, 60)
  try {
    const result = await here(['create_video', '--content-anchor', 'x', '--yes'], { home, base: stub.base })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), did)
  } finally {
    await stub.close()
  }
})

test('a server put back to an earlier version still renews the key, and ends it', async () => {
  const { xcmo_signin: _, ...older } = FIXTURE
  const stub = await xcmoStub({ manifest: older })
  const home = tempDir()
  stub.state.n = 1
  const key = saveKey(home, stub.base, 1, -1)
  try {
    const used = await here(['get_credits'], { home, base: stub.base })
    assert.equal(used.code, 0, used.stderr)
    assert.equal(keptKey(home, stub.base).access_token, 'rkc_2')
    const out = await here(['logout'], { home, base: stub.base })
    assert.equal(out.code, 0, out.stderr)
    assert.deepEqual(stub.state.revoked, ['rkr_2'])
    assert.equal(fs.existsSync(key), false)
  } finally {
    await stub.close()
  }
})

/** Run `act` with fs.renameSync failing as `fails(file, nth time)` says, for each file it moves something to. */
async function renaming(fails, act) {
  const real = fs.renameSync
  const times = {}
  fs.renameSync = (from, to) => {
    times[to] = (times[to] ?? 0) + 1
    if (fails(to, times[to])) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    return real(from, to)
  }
  try {
    return await act()
  } finally {
    fs.renameSync = real
  }
}

test('a folder that cannot be written: the key is not renewed, and is used while it works', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  stub.state.n = 1
  try {
    saveKey(home, stub.base, 1, 3)
    const used = await renaming(() => true, () => here(['get_credits'], { home, base: stub.base }))
    assert.equal(used.code, 0, used.stderr)
    saveKey(home, stub.base, 1, -1)
    const stuck = await renaming(() => true, () => here(['get_credits'], { home, base: stub.base }))
    assert.equal(stuck.code, 1)
    assert.match(stuck.stderr, /cannot be written to from here\. Nothing was sent/)
    assert.equal(stub.state.n, 1)   // never renewed: the kept key is still the live one
    assert.deepEqual(fs.readdirSync(path.join(home, '.riffkit')).filter((name) => /tmp|trial/.test(name)), [])
  } finally {
    await stub.close()
  }
})

test('a folder that cannot be written: signing in says so before it starts', async () => {
  for (const argv of [['login', '--xcmo', '--agent'], ['login', '--agent']]) {
    const stub = await xcmoStub()
    try {
      const result = await renaming(() => true, () => here(argv, {
        home: tempDir(), base: stub.base, openBrowser: () => assert.fail('no page to open'),
      }))
      assert.equal(result.code, 1)
      assert.match(result.stderr, new RegExp(`cannot be written to from here\\. Run riffkit ${argv.join(' ')} where it can be`))
      assert.equal(stub.requests.some((r) => /register|authorize/.test(r.url.split('?')[0])), false)
    } finally {
      await stub.close()
    }
  }
})

test('a renewed key that cannot be saved after all: tried again, then used for this run', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  stub.state.n = 1
  try {
    const file = saveKey(home, stub.base, 1, 3)
    const second = await renaming((to, n) => to === file && n === 1, () => here(['get_credits'], { home, base: stub.base }))
    assert.equal(second.code, 0, second.stderr)
    assert.equal(keptKey(home, stub.base).access_token, 'rkc_2')
    saveKey(home, stub.base, 2, 3)
    const never = await renaming((to) => to === file, () => here(['get_credits'], { home, base: stub.base }))
    assert.equal(never.code, 0, never.stderr)
    assert.match(never.stderr, /could not be saved \(EPERM\)/)
    quiet(never)
  } finally {
    await stub.close()
  }
})

test('a renewal that comes back after a logout does not bring the key back', async () => {
  const home = tempDir()
  let file
  const stub = await xcmoStub({ answer: (record) => { if (record.url === '/api/oauth/token') fs.rmSync(file) } })
  stub.state.n = 1
  file = saveKey(home, stub.base, 1, 3)
  try {
    assert.equal((await here(['get_credits'], { home, base: stub.base })).code, 0)
    assert.equal(fs.existsSync(file), false)
  } finally {
    await stub.close()
  }
})

test('riffkit login signs in over a key that cannot be renewed or is good for nothing', async () => {
  const { xcmo_signin: _, ...older } = FIXTURE
  const narrow = (record) => (record.headers.authorization ? { status: 403, json: { detail: 'connector_scope' } } : undefined)
  for (const [what, minutes, options] of [
    ['renewals not answered', 3, { answer: (record) => (record.url === '/api/oauth/token' ? { status: 404, json: { detail: 'Not Found' } } : undefined) }],
    ['an earlier version, about to run out', 3, { manifest: older, answer: narrow }],
    ['an earlier version', 60, { manifest: older, answer: narrow }],
  ]) {
    const stub = await xcmoStub(options)
    const home = tempDir()
    stub.state.n = 1
    const key = saveKey(home, stub.base, 1, minutes)
    try {
      const result = await here(['login'], { home, base: stub.base })
      assert.equal(result.code, 0, `${what}: ${result.stderr}`)
      assert.equal(fs.readFileSync(files(home, stub.base).session, 'utf8'), SENTINEL, what)
      assert.equal(fs.existsSync(key), false, what)
    } finally {
      await stub.close()
    }
  }
})

test('after a logout, or another sign-in, the page still open in the browser signs nobody in', async () => {
  for (const next of ['logout', 'login']) {
    const stub = await xcmoStub()
    const home = tempDir()
    let link
    try {
      const first = await here(['login', '--xcmo'], { home, base: stub.base, loginWaitMs: 500, openBrowser: (opened) => { link = opened } })
      assert.equal(first.code, 12, first.stderr)
      assert.equal((await here([next], { home, base: stub.base })).code, 0)
      assert.equal(await stub.browser(link), `${stub.base}/api/auth/xcmo/done?undone=1`)
      assert.equal(stub.state.grants, 0)
      assert.equal(fs.existsSync(files(home, stub.base).key), false)
      assert.equal(fs.existsSync(files(home, stub.base).pending), false)
    } finally {
      await stub.close()
    }
  }
})

test('two sign-ins started at once wait for the same page', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  const opened = []
  let tab
  const openBrowser = (link) => {
    opened.push(link)
    if (opened.length === 2) tab = stub.browser(link)
  }
  try {
    const both = await Promise.all([1, 2].map(() => here(['login', '--xcmo'], { home, base: stub.base, openBrowser })))
    assert.deepEqual(both.map((result) => result.code), [0, 0], both.map((result) => result.stderr).join())
    assert.equal(opened[0], opened[1])
    assert.equal(await tab, `${stub.base}/api/auth/xcmo/done`)
    assert.equal(stub.state.grants, 1)
  } finally {
    await stub.close()
  }
})

test('a listener that comes second gives way to the one whose page is open', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  let link
  try {
    const first = await here(['login', '--xcmo'], { home, base: stub.base, loginWaitMs: 500, openBrowser: (opened) => { link = opened } })
    assert.equal(first.code, 12, first.stderr)
    // Killed when it waits for a browser after all.
    const onSpawn = (child) => setTimeout(() => child.kill(), 10_000).unref()
    const second = await runCli(['login', '--xcmo', '--listen'], { home, base: stub.base, onSpawn })
    assert.equal(second.code, 12)
    assert.equal(JSON.parse(fs.readFileSync(files(home, stub.base).pending, 'utf8')).link, link)
    assert.equal(await stub.browser(link), `${stub.base}/api/auth/xcmo/done`)
  } finally {
    await stub.close()
  }
})

test('a listener that is gone is not waited for, whoever has its process id now', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  const { pending } = files(home, stub.base)
  fs.mkdirSync(path.dirname(pending), { recursive: true, mode: 0o700 })
  const gone = await startStub({ handler: () => ({ json: {} }) })
  const { port } = new URL(gone.base)
  await gone.close()
  fs.writeFileSync(pending, JSON.stringify({
    link: 'http://old.example/', port: Number(port), pid: process.pid, expires_at: new Date(Date.now() + 60_000).toISOString(),
  }))
  let tab
  try {
    const result = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser: (link) => { tab = stub.browser(link) } })
    assert.equal(result.code, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /old\.example/)
    await tab
  } finally {
    await stub.close()
  }
})

test('no answer while the browser signs in: exit 5, as everywhere', async () => {
  for (const address of ['/api/oauth/register', '/api/oauth/token']) {
    const stub = await xcmoStub({ answer: (record) => (record.url === address ? { status: 503, json: {} } : undefined) })
    const home = tempDir()
    let tab
    try {
      const result = await here(['login', '--xcmo'], { home, base: stub.base, openBrowser: (link) => { tab = stub.browser(link) } })
      assert.equal(result.code, 5, result.stderr)
      assert.match(result.stderr, /did not answer the sign-in \(HTTP 503\)/)
      await tab
      assert.equal(fs.existsSync(files(home, stub.base).pending), false)
    } finally {
      await stub.close()
    }
  }
})

test('a sandbox that lets a command start no other: the way out is named', async () => {
  const stub = await xcmoStub()
  const real = childProcess.spawn
  childProcess.spawn = () => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }) }
  syncBuiltinESMExports()
  try {
    const result = await here(['login', '--xcmo'], { home: tempDir(), base: stub.base })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /could not start on this computer\. Run riffkit login/)
  } finally {
    childProcess.spawn = real
    syncBuiltinESMExports()
    await stub.close()
  }
})

/** What main gives a command, at the stub but as if it were riffkit.ai, where RIFFKIT_TOKEN counts. */
async function asRiffkit(command, { home, base, env, openBrowser }) {
  const { default: run } = await import(`../src/own/${command}.js`)
  const { currentKey } = await import('../src/key.js')
  const { capability, loadManifest } = await import('../src/manifest.js')
  const { readToken, usesTokenVariable } = await import('../src/files.js')
  const { key, pending, session } = files(home, base)
  const site = { ...siteFrom({ RIFFKIT_BASE_URL: base }), isDefault: true, dir: path.dirname(key), xcmoFile: key, xcmoPendingFile: pending, sessionFile: session }
  const out = { stdout: '', stderr: '' }
  const ctx = {
    site, env: { DISPLAY: ':0', ...env }, own: {},
    io: { stdout: { write: (text) => { out.stdout += text } }, stderr: { isTTY: false }, openBrowser },
    say: (line) => { out.stderr += `${line}\n` },
    manifest: () => loadManifest(site),
    token: async () => (usesTokenVariable(site, ctx.env) ? null : await currentKey(ctx)) ?? readToken(site, ctx.env),
    capability: async (name) => capability(await ctx.manifest(), name, site),
  }
  return { code: await run.run(ctx, command === 'login' ? ['--xcmo'] : []), ...out }
}

test('RIFFKIT_TOKEN does not hide the key a sign-in has just saved', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  stub.state.n = 1
  saveKey(home, stub.base, 1, 60)
  try {
    const result = await asRiffkit('login', { home, base: stub.base, env: { RIFFKIT_TOKEN: SENTINEL }, openBrowser: () => assert.fail('already signed in') })
    assert.equal(result.code, 0)
    assert.match(result.stderr, /RIFFKIT_TOKEN is set and is used instead/)
  } finally {
    await stub.close()
  }
})

test('logout with a RIFFKIT_TOKEN that is no session removes what is saved here', async () => {
  const stub = await xcmoStub()
  const home = tempDir()
  const session = saveSession(home, stub.base, SENTINEL)
  try {
    const result = await asRiffkit('logout', { home, base: stub.base, env: { RIFFKIT_TOKEN: 'no session' } })
    assert.equal(result.code, 0)
    assert.equal(fs.existsSync(session), false)
  } finally {
    await stub.close()
  }
})

test('wait keeps the session it began with', async () => {
  const home = tempDir()
  let checks = 0
  let session
  const stub = await xcmoStub({ answer: (record) => {
    if (!record.url.startsWith('/api/tasks/batch/')) return undefined
    assert.equal(record.headers.cookie, `vee_session=${SENTINEL}`)
    checks += 1
    fs.writeFileSync(session, 'another-account')   // signed in to another account meanwhile
    return { json: { total: 1, completed: checks - 1, running: 2 - checks, queued: 0, tasks: [] } }
  } })
  session = saveSession(home, stub.base, SENTINEL)
  try {
    const result = await here(['wait', 'batch-1', '--timeout', '0.2'], { home, base: stub.base })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(checks, 2)
  } finally {
    await stub.close()
  }
})

test('--listen is not an option of a person\'s', async () => {
  const stub = await xcmoStub()
  try {
    assert.equal((await runCli(['login', '--listen'], { home: tempDir(), base: stub.base })).code, 2)
  } finally {
    await stub.close()
  }
})

test('where a browser shows', async () => {
  const { hasBrowser } = await import('../src/own/browser.js')
  assert.equal(hasBrowser({}, 'darwin'), true)
  assert.equal(hasBrowser({}, 'win32'), true)
  assert.equal(hasBrowser({}, 'linux'), false)
  assert.equal(hasBrowser({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true)
  assert.equal(hasBrowser({ SSH_TTY: '/dev/pts/0', DISPLAY: ':0' }, 'linux'), false)
  assert.equal(hasBrowser({ SSH_CONNECTION: 'x' }, 'darwin'), false)
})
