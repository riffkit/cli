import { spawn } from 'node:child_process'
import path from 'node:path'

/**
 * The program that opens `url` in the default browser, and its arguments. The
 * URL goes as one argument to a program, never through a shell (on Windows
 * rundll32 rather than `cmd /c start`, whose parser would read & and % in a
 * URL). rundll32 is named by its full path: Windows looks for a bare name in
 * the current directory first, where anyone could have left one.
 */
export function browserCommand(url, platform = process.platform, env = process.env) {
  if (platform === 'darwin') return ['open', [url]]
  if (platform === 'win32') {
    return [path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
  }
  return ['xdg-open', [url]]
}

/** Open a page in the default browser, best effort. */
export function openBrowser(url) {
  if (!/^https?:\/\/[^\s"]+$/.test(url)) return
  const [program, args] = browserCommand(url)
  try {
    const child = spawn(program, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch {
    // No browser here: the link on stderr is enough.
  }
}

/**
 * Whether a page opened from here shows on the screen of whoever ran the
 * command, on this very computer: not over SSH, and not on a Linux machine
 * with no display (a server, a container).
 */
export function hasBrowser(env, platform = process.platform) {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false
  return platform === 'darwin' || platform === 'win32' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
}
