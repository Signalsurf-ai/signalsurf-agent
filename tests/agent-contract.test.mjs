import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import test from "node:test"
import { ROOT } from "../scripts/check.mjs"
import { checkAgentContract, contractIndex, guidanceIssues } from "../scripts/check-agent-contract.mjs"

const read = file => JSON.parse(readFileSync(resolve(ROOT, file), "utf8"))
const snapshot = read("docs/contracts/agent-contract.json")
const source = read("docs/contracts/source.json")

function revisedContract(change) {
  const copy = structuredClone(snapshot)
  change(copy.tools)
  const { version, tools, retired } = copy
  copy.digest = createHash("sha256").update(JSON.stringify({ version, tools, retired })).digest("hex")
  return [copy, { ...source, digest: copy.digest }]
}

test("customer guidance and synthetic procedure names use the pinned public contract", () => {
  assert(snapshot.tools.some(tool => tool.servedAs?.length), "Current contracts must declare their served tools")
  assert.equal(checkAgentContract().digest, snapshot.digest)
})

test("altered canonical schemas and stale source identities fail closed", () => {
  const changed = structuredClone(snapshot)
  changed.tools[0].description += " changed"
  assert.throws(() => contractIndex(changed, source), /digest mismatch/)
  assert.throws(() => contractIndex(snapshot, { ...source, digest: "0".repeat(64) }), /digest mismatch/)
})

test("served aliases cannot invent, omit or overlap canonical actions", () => {
  for (const mutate of [
    value => value.servedTools.phone_read = { canonical: "missing_query", actions: ["get"] },
    value => value.servedTools.workflow_templates_read.actions.push("invented_action"),
    value => value.servedTools.workflow_templates_read.actions.pop(),
    value => value.servedTools.workflow_templates_write.actions.push("search"),
    value => {
      value.servedTools.workflow_templates_read.actions = ["apply"]
      value.servedTools.workflow_templates_write.actions = ["describe", "search", "get"]
    },
  ]) {
    const changed = structuredClone(source)
    mutate(changed)
    assert.throws(() => contractIndex(snapshot, changed))
  }
})

test("a whole read and write pair cannot disappear from discovery", () => {
  const changed = structuredClone(source)
  delete changed.servedTools.workflow_run_read
  delete changed.servedTools.workflow_run_write
  assert.throws(() => contractIndex(snapshot, changed), /workflow_run_read/)
})

test("the declared split must match the independently observed tools", () => {
  for (const change of [
    tool => tool.servedAs.pop(),
    tool => tool.servedAs.push(tool.servedAs[0]),
    tool => tool.servedAs[0].actions.pop(),
    tool => tool.servedAs[0].name = "another_read",
  ]) {
    const pair = revisedContract(tools => change(tools.find(tool => tool.name === "workflow_run")))
    assert.throws(() => contractIndex(...pair), /served/i)
  }
})

test("an unordered discovery response still covers the published actions", () => {
  const reversed = structuredClone(source)
  reversed.servedTools.workflow_run_read.actions.reverse()
  assert.deepEqual(contractIndex(snapshot, reversed).get("workflow_run_read"), reversed.servedTools.workflow_run_read.actions)
})

test("historical contracts without servedAs retain their checked partitions", async () => {
  const { compareProduct } = await import("../scripts/check-upstream.mjs")
  const [pinnedSnapshot, pin] = revisedContract(tools => tools.forEach(tool => delete tool.servedAs))
  assert.deepEqual(contractIndex(pinnedSnapshot, pin), contractIndex(snapshot, source))
  const pair = { plugin: { version: "0.13.1" }, pin, pinnedSnapshot, snapshot, productVersion: source.productVersion }
  assert.deepEqual(compareProduct(pair).differences, ["contract-changed"])
  const incomplete = structuredClone(pin)
  incomplete.servedTools.workflow_run_read.actions.pop()
  assert.throws(() => compareProduct({ ...pair, pin: incomplete }), /Incomplete served actions/)
})

test("retired readers, retired actions and invalid served actions are rejected", () => {
  const index = contractIndex(snapshot, source)
  for (const text of [
    "Use `conversations_query` for history.",
    "Use `message_send` action `new_call`.",
    "Use message_send.start_call.",
    "Use `meeting_preferences_read` action `get_object_sync`.",
    "Use `workflow_templates_read` action `apply`.",
    "Use `workflow_templates` to search.",
    "Use `invented_query` for results.",
  ]) assert(guidanceIssues(text, index, snapshot, source).length > 0, text)
  assert.deepEqual(guidanceIssues("Use `phone_manage` action `prepare`, then `phone_query` action `get`. Use contact_query as the search field.", index, snapshot, source), [])
})

test("product drift identifies contract, version and historical gaps independently", async () => {
  const { compareProduct } = await import("../scripts/check-upstream.mjs")
  const plugin = { version: "0.10.0", commit: "a".repeat(40) }
  const base = { plugin, pin: source, pinnedSnapshot: snapshot, snapshot, productVersion: source.productVersion }
  assert.equal(compareProduct(base).status, "baseline-match")
  assert.deepEqual(compareProduct({ ...base, productVersion: "9.0.0" }).differences, ["product-version-changed"])
  assert.deepEqual(compareProduct({ ...base, productVersion: null }).differences, ["upstream-version-unreported"])
  assert.deepEqual(compareProduct({ ...base, pin: { ...source, productVersion: undefined } }).differences, ["plugin-has-no-product-version"])
  const unbound = compareProduct({ ...base, pin: null, pinnedSnapshot: null })
  assert.deepEqual(unbound.differences, ["plugin-predates-contract-pin"])
  assert.equal(unbound.plugin.commit, plugin.commit)
  assert.equal(unbound.pinnedProduct.digest, null)
  assert.equal(unbound.changedTools, null)
  assert.throws(() => compareProduct({ ...base, pin: null }), /Incomplete pinned product contract/)
  const [changed] = revisedContract(tools => { tools[0].description += " New policy." })
  assert.throws(() => compareProduct({ ...base, snapshot: { ...changed, digest: snapshot.digest } }), /digest mismatch/)
  const report = compareProduct({ ...base, snapshot: changed })
  assert.deepEqual(report.differences, ["contract-changed"])
  assert.deepEqual(report.changedTools, [changed.tools[0].name])
})

test("qualified run actions are not mistaken for tools and do not hide unqualified references", () => {
  const index = contractIndex(snapshot, source)
  for (const text of [
    "Use `workflow_query` action `sheet_run`.",
    "Use workflow_query.sheet_run.",
  ]) assert.deepEqual(guidanceIssues(text, index, snapshot, source), [])
  for (const text of [
    "Use `workflow_query` action `invented_run`.",
    "Use `sheet_run`.",
    "Use workflow_query.sheet_run, then call `sheet_run`.",
  ]) assert(guidanceIssues(text, index, snapshot, source).length > 0, text)
})
