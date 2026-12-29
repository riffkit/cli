import { parseArgs } from '../args.js'
import { CliError, EXIT, usage } from '../errors.js'
import { forgetToken, readToken, usesTokenVariable } from '../files.js'
import { forgetKey, revokeKey, savedKey } from '../key.js'
import { NoAnswer, call } from '../request.js'
import { forgetWaiting } from './login-xcmo.js'

export default {
  usage: 'logout',
  summary: 'Sign out and remove the saved session',
  async run(ctx, argv) {
    const { positionals } = parseArgs(argv, {})
    if (positionals.length) throw usage(`Unexpected argument: ${positionals[0]}`)
    const { site } = ctx
    const token = usable(() => readToken(site, ctx.env))
    // RIFFKIT_TOKEN is not this CLI's to remove: what is saved here stays as it is.
    const fromVariable = Boolean(token) && usesTokenVariable(site, ctx.env)
    const key = fromVariable ? null : savedKey(site)

    // End each at the server first; the files go whatever the answers.
    const failures = []
    if (key) failures.push(await failureOf(() => revokeKey(ctx, key)))
    if (token) failures.push(await failureOf(async () => call(site, await ctx.capability('sign_out'), {}, token)))
    let removed = false
    if (!fromVariable) {
      forgetWaiting(site)   // a page still open in the browser signs nobody in any more
      const hadKey = forgetKey(site)
      removed = forgetToken(site) || hadKey
    }
    const failure = failures.find(Boolean)
    if (!failure) {
      ctx.say(fromVariable ? 'Signed out the session in RIFFKIT_TOKEN: unset it. The saved session file was left as it is.'
        : failures.length ? 'Signed out.'
          : removed ? 'Removed the saved session.' : 'Not signed in.')
      return EXIT.OK
    }
    throw new CliError(
      failure.code,
      (fromVariable
        ? `Riffkit did not confirm the sign-out (${failure.message}), so the session in RIFFKIT_TOKEN may still be live. `
        : `Removed the session here, but Riffkit did not confirm the sign-out (${failure.message}), so it may still be live. `) +
      'To end it, use "Sign out other devices" in the Riffkit settings.',
    )
  },
}

/** What `read` finds; null for an unusable file, where there is nothing to end, only a file to remove. */
function usable(read) {
  try {
    return read()
  } catch {
    return null
  }
}

/** Why `end` did not end a sign-in, or null. */
async function failureOf(end) {
  try {
    const { status } = await end()
    // 401: the server had already ended it.
    if ((status >= 200 && status < 300) || status === 401) return null
    return new CliError(status < 500 ? EXIT.REFUSED : EXIT.NO_ANSWER_WRITE, `HTTP ${status}`)
  } catch (err) {
    return new CliError(err instanceof CliError ? err.code : EXIT.NO_ANSWER_WRITE, err instanceof NoAnswer ? err.message : 'no answer')
  }
}
