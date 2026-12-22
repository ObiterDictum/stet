import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { ComputerKeys } from '../library-encryption'
import { KEY_LENGTH, fromBase64, toBase64 } from '../seal'

export type CommandResult = {
  /** `null` if the program is not there or did not finish. */
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}
/** Secrets go in `input`, as other programs can see the arguments. */
export type RunCommand = (
  program: string,
  args: readonly string[],
  input: string,
) => Promise<CommandResult>

/** Long enough for someone to answer a question their computer asks. */
const TIMEOUT = 60_000

const runCommand: RunCommand = async (program, args, input) =>
  new Promise((resolve) => {
    const child = execFile(
      program,
      args,
      { timeout: TIMEOUT, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? error.code : 0
        resolve({
          exitCode: typeof code === 'number' ? code : null,
          stdout,
          stderr,
        })
      },
    )
    // A program that is not there takes no input either.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
  })

function readKey(text: string): Uint8Array | null {
  const key = fromBase64(text.trim())
  return key?.length === KEY_LENGTH ? key : null
}

function must(result: CommandResult, what: string) {
  if (result.exitCode !== 0) {
    throw new Error(
      `${what} failed: ${result.stderr.trim() || 'no reason given'}`,
    )
  }
}

/** The login keychain. */
function macKeys(run: RunCommand): ComputerKeys {
  const security = '/usr/bin/security'
  const about = (id: string) => ['-s', 'Stet library', '-a', id]
  return {
    async read(id) {
      const args = ['find-generic-password', ...about(id), '-w']
      const { exitCode, stdout } = await run(security, args, '')
      return exitCode === 0 ? readKey(stdout) : null
    },
    async keep(id, key) {
      // `-i` takes commands as input, which keeps the key out of the arguments.
      const command = `add-generic-password -U -s "Stet library" -a ${id} -w ${toBase64(key)}\n`
      must(await run(security, ['-i'], command), 'Saving to the keychain')
    },
    async forget(id) {
      await run(security, ['delete-generic-password', ...about(id)], '')
    },
  }
}

/** The desktop's keyring, through libsecret's own program. */
function linuxKeys(run: RunCommand): ComputerKeys {
  const about = (id: string) => ['application', 'stet', 'library', id]
  return {
    async read(id) {
      const args = ['lookup', ...about(id)]
      const { exitCode, stdout } = await run('secret-tool', args, '')
      return exitCode === 0 ? readKey(stdout) : null
    },
    async keep(id, key) {
      const args = ['store', '--label=Stet library', ...about(id)]
      const result = await run('secret-tool', args, toBase64(key))
      must(result, 'Saving to the keyring')
    },
    async forget(id) {
      await run('secret-tool', ['clear', ...about(id)], '')
    },
  }
}

/** Files that Windows encrypts for the person signed in (DPAPI). */
function windowsKeys(run: RunCommand, folder: string): ComputerKeys {
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  )
  const at = (id: string) => join(folder, `${id}.key`)
  const convert = async (how: 'Protect' | 'Unprotect', text: string) =>
    run(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; ` +
          `$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ` +
          `$done = [Security.Cryptography.ProtectedData]::${how}($bytes, $null, 'CurrentUser'); ` +
          `[Console]::Out.Write([Convert]::ToBase64String($done))`,
      ],
      text,
    )
  return {
    async read(id) {
      const kept = await readFile(at(id), 'utf8').catch(() => null)
      if (kept === null) return null
      const { exitCode, stdout } = await convert('Unprotect', kept)
      return exitCode === 0 ? readKey(stdout) : null
    },
    async keep(id, key) {
      const result = await convert('Protect', toBase64(key))
      must(result, 'Protecting the key')
      await mkdir(folder, { recursive: true })
      await writeFile(at(id), result.stdout)
    },
    async forget(id) {
      await rm(at(id), { force: true })
    },
  }
}

/**
 * Where this computer keeps secrets for the person signed in, or `null` if it
 * has nowhere, as on many servers. A library then needs its recovery code every
 * time it is opened.
 */
export async function findComputerKeys(
  options: {
    readonly platform?: NodeJS.Platform
    readonly run?: RunCommand
  } = {},
): Promise<ComputerKeys | null> {
  const { platform = process.platform, run = runCommand } = options
  if (platform === 'darwin') return macKeys(run)
  if (platform === 'win32') {
    const data = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    return windowsKeys(run, join(data, 'Stet', 'keys'))
  }
  // Finding nothing is a quiet failure. Having nowhere to look is not.
  const { exitCode, stderr } = await run(
    'secret-tool',
    ['lookup', 'application', 'stet', 'library', 'none'],
    '',
  )
  return exitCode !== null && stderr.trim() === '' ? linuxKeys(run) : null
}
