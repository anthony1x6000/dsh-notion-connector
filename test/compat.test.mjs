import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

/*
 * peerDependencies decide whether the DSH profile loader accepts the installed bundle. A DSH release that the
 * peers do not name is skipped outright, so each supported release needs an explicit range check here.
 */
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const peers = pkg.peerDependencies ?? {}

const DSH_VERSION = '0.3.0-rc.2'
const DSH_PEERS = [
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools',
]
const REACT_19_VERSIONS = ['19.0.0', '19.1.0']

// Minimal subset of node-semver: enough to evaluate the comparator ranges package.json is allowed to use.
function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(text)
  if (!match) throw new Error(`unsupported version: ${text}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

function compareVersions(leftText, rightText) {
  const left = parseVersion(leftText)
  const right = parseVersion(rightText)
  for (const part of ['major', 'minor', 'patch']) {
    if (left[part] !== right[part]) return left[part] - right[part]
  }
  // A release sorts after its prereleases.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return right.prerelease.length - left.prerelease.length
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      if (Number(a) !== Number(b)) return Number(a) - Number(b)
    } else if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

function caretUpperBound(text) {
  const { major, minor, patch } = parseVersion(text)
  if (major > 0) return `${major + 1}.0.0`
  if (minor > 0) return `0.${minor + 1}.0`
  return `0.0.${patch + 1}`
}

function tildeUpperBound(text) {
  const { major, minor } = parseVersion(text)
  return `${major}.${minor + 1}.0`
}

function clauseAccepts(clause, versionText) {
  const tokens = clause.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return false
  const target = parseVersion(versionText)
  // A prerelease only satisfies a comparator set that itself names a prerelease on the same major.minor.patch.
  let prereleaseAllowed = target.prerelease.length === 0
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)
    const operator = match[1] ?? '='
    const boundText = match[2]
    const bound = parseVersion(boundText)
    if (
      target.prerelease.length > 0 &&
      bound.prerelease.length > 0 &&
      bound.major === target.major &&
      bound.minor === target.minor &&
      bound.patch === target.patch
    ) {
      prereleaseAllowed = true
    }
    const comparison = compareVersions(versionText, boundText)
    let accepted
    switch (operator) {
      case '=':
        accepted = comparison === 0
        break
      case '>=':
      case '^':
      case '~':
        accepted = comparison >= 0
        break
      case '>':
        accepted = comparison > 0
        break
      case '<=':
        accepted = comparison <= 0
        break
      case '<':
        accepted = comparison < 0
        break
    }
    if (operator === '^') accepted &&= compareVersions(versionText, caretUpperBound(boundText)) < 0
    if (operator === '~') accepted &&= compareVersions(versionText, tildeUpperBound(boundText)) < 0
    if (!accepted) return false
  }
  return prereleaseAllowed
}

function accepts(range, versionText) {
  return range.split('||').some(clause => clauseAccepts(clause, versionText))
}

describe('peer ranges', () => {
  it('covers every DSH peer', () => {
    const declared = Object.keys(peers)
      .filter(name => name.startsWith('@deepseek-ai/dsh-'))
      .sort()
    assert.deepEqual(declared, [...DSH_PEERS].sort())
  })

  it('accepts DSH 0.3.0-rc.2 from every DSH peer', () => {
    for (const name of DSH_PEERS) {
      assert.equal(typeof peers[name], 'string', `${name} must declare a peer range`)
      assert.ok(accepts(peers[name], DSH_VERSION), `${name} ${peers[name]} must accept DSH ${DSH_VERSION}`)
    }
  })

  it('accepts DSH 0.3.0-rc.2 through engines.dsh', () => {
    const dsh = pkg.engines?.dsh
    assert.equal(typeof dsh, 'string', 'engines.dsh must declare a range')
    assert.ok(accepts(dsh, DSH_VERSION), `engines.dsh ${dsh} must accept DSH ${DSH_VERSION}`)
  })

  it('accepts React 19', () => {
    assert.equal(typeof peers.react, 'string', 'react must declare a peer range')
    for (const version of REACT_19_VERSIONS) {
      assert.ok(accepts(peers.react, version), `react ${peers.react} must accept React ${version}`)
    }
  })
})
