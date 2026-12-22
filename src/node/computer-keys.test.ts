import { describe, expect, it } from 'bun:test'

import { findComputerKeys, type RunCommand } from './index'

const ID = '2f148595-b64f-481f-8944-ef0f9d4d6211'
const key = new Uint8Array(32).map((_, index) => index)
const done = { exitCode: 0, stdout: '', stderr: '' }

/** Stands in for the programs that macOS and Linux keep secrets with. */
function createKeyring() {
  const secrets = new Map<string, string>()
  const seen: string[] = []
  const missing = { ...done, exitCode: 1 }
  const run: RunCommand = async (program, args, input) => {
    seen.push([program, ...args].join(' '))
    const id = args.at(-1) === '-w' ? args.at(-2)! : args.at(-1)!
    switch (args[0]) {
      case '-i': {
        const [, name, secret] = / -a (\S+) -w (\S+)\n$/.exec(input)!
        secrets.set(name!, secret!)
        return done
      }
      case 'store':
        secrets.set(id, input)
        return done
      case 'lookup':
      case 'find-generic-password':
        return secrets.has(id)
          ? { ...done, stdout: `${secrets.get(id)!}\n` }
          : missing
      default:
        secrets.delete(id)
        return done
    }
  }
  return { run, seen }
}

describe('the keys that a computer keeps', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    it(`are kept out of the arguments on ${platform}`, async () => {
      const { run, seen } = createKeyring()
      const keys = (await findComputerKeys({ platform, run }))!
      expect(await keys.read(ID)).toBeNull()
      await keys.keep(ID, key)
      expect(await keys.read(ID)).toEqual(key)
      await keys.forget(ID)
      expect(await keys.read(ID)).toBeNull()
      expect(seen.join('\n')).not.toContain('AAECAw')
    })

    it(`are not taken to be kept if ${platform} refuses`, async () => {
      const { run } = createKeyring()
      const keys = (await findComputerKeys({
        platform,
        run: async (program, args, input) =>
          args[0] === 'store' || args[0] === '-i'
            ? { exitCode: 1, stdout: '', stderr: 'It is locked.' }
            : run(program, args, input),
      }))!
      await expect(keys.keep(ID, key)).rejects.toThrow('It is locked.')
    })
  }

  it('have nowhere to go without a keyring', async () => {
    for (const result of [
      { exitCode: null, stdout: '', stderr: '' },
      { exitCode: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus' },
    ]) {
      const found = await findComputerKeys({
        platform: 'linux',
        run: async () => result,
      })
      expect(found).toBeNull()
    }
  })

  // Writes to the real keyring, so only where that is asked for. CI does, on
  // each system.
  it.if(process.env.STET_TEST_KEYS === '1')(
    'are kept for real',
    async () => {
      const id = crypto.randomUUID()
      const other = key.map((byte) => byte + 1)
      const keys = (await findComputerKeys())!
      expect(await keys.read(id)).toBeNull()
      await keys.keep(id, key)
      await keys.keep(id, other)
      expect(await keys.read(id)).toEqual(other)
      await keys.forget(id)
      expect(await keys.read(id)).toBeNull()
    },
    60_000,
  )
})
