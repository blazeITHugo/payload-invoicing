import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
function pnpm(...args) {
  return execFileSync('pnpm', args, { encoding: 'utf8' }).trim()
}

const overrides = pnpm('config', 'get', 'overrides', '--json')
for (const source of [overrides, manifest.pnpm?.overrides, manifest.overrides, manifest.devDependencies]) {
  if (/(?:file:|link:|workspace:|\.\.\/)/.test(JSON.stringify(source))) {
    throw new Error('Remove local sibling overrides and refresh the lockfile before publishing.')
  }
}

for (const [peer, range] of Object.entries(manifest.peerDependencies)) {
  const versions = JSON.parse(pnpm('view', peer + '@' + range, 'version', '--json', '--registry=https://registry.npmjs.org/'))
  if (![versions].flat().some(version => typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version))) {
    throw new Error(`No published version of ${peer} satisfies ${range}.`)
  }
}
