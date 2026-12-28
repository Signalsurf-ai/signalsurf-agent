import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ROOT, SEMVER, walk } from "./check.mjs"

const SEARCH_FILTER_FIELDS = new Set(["contact_query", "participant_query"])

export const CONTRACT_URL = "https://www.signalsurf.ai/.well-known/signalsurf-agent-contract.json"

export function contractDigest(snapshot) {
  assert.equal(snapshot.version, 1)
  const digest = createHash("sha256").update(JSON.stringify({ version: snapshot.version, tools: snapshot.tools, retired: snapshot.retired })).digest("hex")
  assert.equal(snapshot.digest, digest, "Public snapshot digest mismatch")
  assert(Array.isArray(snapshot.tools) && snapshot.tools.length > 0, "Missing canonical tools")
  assert(snapshot.retired && typeof snapshot.retired === "object" && !Array.isArray(snapshot.retired), "Missing retired tools")
  return digest
}

function checkServedTools(tools, observed) {
  const names = new Set()
  for (const tool of tools) {
    if (!Object.hasOwn(tool, "servedAs")) continue
    assert(Array.isArray(tool.servedAs) && tool.servedAs.length, `Invalid served tools for ${tool.name}`)
    for (const { name, actions } of tool.servedAs) {
      assert(!names.has(name), `Duplicate served tool ${name}`)
      names.add(name)
      const record = observed[name]
      assert.equal(record?.canonical, tool.name, `Missing or mismatched served tool ${name}`)
      assert.deepEqual(actions.toSorted(), record.actions.toSorted(), `Mismatched served actions for ${name}`)
    }
  }
  assert.deepEqual(names, new Set(Object.keys(observed)), "Unexpected served tools in discovery")
}

export function contractIndex(snapshot, source, { historical = false } = {}) {
  const digest = contractDigest(snapshot)
  assert.equal(source.url, CONTRACT_URL, "Unexpected product contract URL")
  assert.equal(source.digest, digest, "Pinned source digest mismatch")
  const index = new Map(snapshot.tools.map(tool => [tool.name, (tool.actions ?? []).map(action => action.name)]))
  assert.equal(index.size, snapshot.tools.length, "Duplicate canonical tool")
  if (!historical || snapshot.tools.some(tool => Object.hasOwn(tool, "servedAs"))) {
    checkServedTools(snapshot.tools, source.servedTools)
  }
  const partitions = new Map()
  for (const [name, served] of Object.entries(source.servedTools)) {
    assert(index.has(served.canonical), `Unknown canonical tool ${served.canonical}`)
    assert(!index.has(name), `Duplicate served tool ${name}`)
    assert(served.actions.length > 0, `Empty served tool ${name}`)
    const prefix = served.canonical === "sender_manage" ? "sender" : served.canonical
    assert([`${prefix}_read`, `${prefix}_write`].includes(name), `Unexpected served name ${name}`)
    for (const action of served.actions) {
      const canonical = snapshot.tools.find(tool => tool.name === served.canonical).actions.find(candidate => candidate.name === action)
      assert(canonical, `Unknown served action ${name}.${action}`)
      const readOnly = canonical.policy.sideEffect === "none" && !canonical.policy.readOnlyWhen
      assert.equal(name.endsWith("_read"), readOnly, `Served access disagrees with canonical policy for ${name}.${action}`)
    }
    index.set(name, served.actions)
    partitions.set(served.canonical, [...(partitions.get(served.canonical) ?? []), ...served.actions])
  }
  for (const [canonical, actions] of partitions) {
    assert.equal(new Set(actions).size, actions.length, `Overlapping served actions for ${canonical}`)
    assert.deepEqual([...actions].sort(), [...index.get(canonical)].sort(), `Incomplete served actions for ${canonical}`)
  }
  return index
}

export function capabilityProjection(index) {
  return Object.fromEntries([...index].map(([name, actions]) => [name, { actions }]))
}

export function guidanceIssues(text, index, snapshot, source) {
  const issues = []
  const normalized = text.replace(/[`"']/g, "")
  const actionPattern = /\b([a-z][a-z0-9_]+)(?:\.([a-z][a-z0-9_]+)|\s+action\s+([a-z][a-z0-9_]+))\b/g
  const references = [...normalized.matchAll(actionPattern)]
  const toolReferences = normalized.replace(actionPattern, (reference, tool, dotted, named) =>
    index.get(tool)?.includes(dotted ?? named) ? tool : reference)
  const tokens = new Set(toolReferences.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)*\b/g) ?? [])
  const splitCanonicals = new Set(Object.values(source.servedTools).map(tool => tool.canonical))
  for (const token of tokens) {
    if (Object.hasOwn(snapshot.retired, token)) issues.push(`Retired tool ${token}`)
    else if (splitCanonicals.has(token)) issues.push(`Use a served read/write tool instead of ${token}`)
    else if (!SEARCH_FILTER_FIELDS.has(token) && /_(?:query|manage|read|write|run|templates|views|preferences)$/.test(token) && !index.has(token)) issues.push(`Unknown tool-shaped reference ${token}`)
  }
  for (const match of references) {
    const [, tool, dotted, named] = match
    if (!index.has(tool)) continue
    const action = dotted ?? named
    if (Object.hasOwn(snapshot.retired, `${tool}.${action}`)) issues.push(`Retired action ${tool}.${action}`)
    else if (!index.get(tool).includes(action)) issues.push(`Unknown action ${tool}.${action}`)
  }
  return issues
}

export function checkAgentContract(root = ROOT) {
  const read = file => JSON.parse(readFileSync(resolve(root, file), "utf8"))
  const snapshot = read("docs/contracts/agent-contract.json")
  const source = read("docs/contracts/source.json")
  assert(SEMVER.test(source.productVersion), "Missing or invalid pinned product version")
  const index = contractIndex(snapshot, source)
  const fixture = read("evals/capability-fixture.json")
  assert.equal(fixture.provenance.kind, "published-agent-contract")
  assert.equal(fixture.provenance.url, source.url)
  assert.equal(fixture.provenance.observedAt, source.observedAt)
  assert.equal(fixture.provenance.snapshotDigest, source.digest)
  assert.deepEqual(fixture.capabilities, capabilityProjection(index), "Capability fixture drifted from the public snapshot")
  const issues = walk(root, "plugins/signalsurf/skills")
    .filter(file => file.endsWith(".md"))
    .flatMap(file => guidanceIssues(readFileSync(resolve(root, file), "utf8"), index, snapshot, source).map(issue => `${file}: ${issue}`))
  assert.deepEqual(issues, [], issues.join("\n"))
  return { digest: source.digest, canonicalTools: snapshot.tools.length, servedTools: Object.keys(source.servedTools).length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(checkAgentContract()))
