// Characterization of the public updater; fixtures never contact hosted services.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { hostname, tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { ROOT as DEFAULT_DISTRIBUTION_ROOT } from "../scripts/check.mjs"
import { zip } from "../plugins/signalsurf/scripts/zip.mjs"
import {
  ensureCurrent,
  hookResult,
} from "../plugins/signalsurf/scripts/ensure-current.mjs"
function updaterFixture(t, version = "1.1.0") {
  const directory = mkdtempSync(path.join(tmpdir(), "signalsurf-update-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const installed = path.join(directory, "signalsurf")
  cpSync(
    path.join(DEFAULT_DISTRIBUTION_ROOT, "plugins/signalsurf"),
    installed,
    { recursive: true }
  )
  const setVersion = (root, version) => {
    for (const name of [
      "plugin.json",
      ".claude-plugin/plugin.json",
      ".codex-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
    ]) {
      const file = path.join(root, name)
      const manifest = JSON.parse(readFileSync(file, "utf8"))
      manifest.version = version
      writeFileSync(file, JSON.stringify(manifest))
    }
  }
  const collect = (root, prefix = "", files = new Map()) => {
    for (const name of readdirSync(path.join(root, prefix))) {
      const relative = path.posix.join(prefix, name)
      const file = path.join(root, relative)
      if (statSync(file).isDirectory()) collect(root, relative, files)
      else files.set(relative, readFileSync(file))
    }
    return files
  }
  const packed = (files) =>
    zip([...files].map(([name, bytes]) => ({ name, bytes })))
  setVersion(installed, version)
  const files = collect(installed)
  setVersion(installed, "1.0.0")
  const calls = []
  const catalog = (v, bytes) => ({
    name: "signalsurf",
    plugins: [
      {
        name: "signalsurf",
        source: {
          source: "archive",
          url: `https://github.com/Signalsurf-ai/signalsurf-agent/releases/download/v${v}/signalsurf-${v}.zip`,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
    ],
  })
  let prior
  const pinInstalled = (root = installed) => {
    const contents = collect(root)
    prior = catalog(
      JSON.parse(contents.get("plugin.json")).version,
      packed(contents)
    )
  }
  pinInstalled()
  const published = () => packed(files)
  const main =
    "https://raw.githubusercontent.com/Signalsurf-ai/signalsurf-agent/main/.claude-plugin/https-marketplace.json"
  const fetchImpl = async (url, options) => {
    calls.push(url)
    assert.deepEqual(Object.keys(options.headers).sort(), [
      "Accept",
      "Cache-Control",
    ])
    const current = catalog(version, published())
    if (url === current.plugins[0].source.url) {
      assert.equal(options.redirect, "manual")
      return new Response(published())
    }
    assert.equal(options.redirect, "error")
    if (url === main) return Response.json(current)
    assert.equal(
      url,
      main.replace(
        "/main/",
        "/" + prior.plugins[0].source.url.split("/").at(-2) + "/"
      )
    )
    return Response.json(prior)
  }
  return {
    directory,
    installed,
    setVersion,
    files,
    calls,
    fetchImpl,
    pinInstalled,
    published,
    main,
  }
}
test("checks on every request even when the published version is not newer", async (t) => {
  const f = updaterFixture(t)
  f.setVersion(f.installed, "2.0.0")
  for (let count = 0; count < 2; count++) {
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "current")
    assert.equal(result.current_version, "2.0.0")
    assert.equal(result.latest_version, "1.1.0")
  }
  assert.equal(f.calls.length, 2)
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "2.0.0"
  )
})

test("automatically replaces the complete plugin and requires reloading updated guidance", async (t) => {
  const f = updaterFixture(t)
  writeFileSync(
    path.join(
      f.installed,
      "skills/signalsurf/references/operating-contract.md"
    ),
    "old contract"
  )
  mkdirSync(path.join(f.installed, "skills/retired"))
  writeFileSync(
    path.join(f.installed, "skills/retired/SKILL.md"),
    "---\nname: retired\ndescription: Previous Skill.\n---\n\nObsolete guidance.\n"
  )
  f.pinInstalled()
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "updated")
  assert.equal(result.installed_version, "1.1.0")
  assert.equal(result.current_version, "1.1.0")
  assert.equal(result.previous_version, "1.0.0")
  assert.equal(result.update_available, false)
  assert.equal(result.reload_required, true)
  for (const [name, bytes] of f.files)
    assert.deepEqual(readFileSync(path.join(f.installed, name)), bytes, name)
  assert.equal(existsSync(path.join(f.installed, "skills/retired")), false)
  assert.equal(
    existsSync(path.join(f.directory, ".signalsurf.update-lock")),
    false
  )
})

test("keeps the old installation intact when a release download fails", async (t) => {
  const f = updaterFixture(t)
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: async (url, options) => {
      if (url.endsWith(".zip"))
        return new Response("unavailable", { status: 503 })
      return f.fetchImpl(url, options)
    },
  })
  assert.equal(result.status, "unavailable")
  assert.equal(result.reason, "release_http_503")
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "1.0.0"
  )
  assert.equal(
    existsSync(path.join(f.directory, ".signalsurf.update-lock")),
    false
  )
})

test("rejects tampered release bytes before replacing any installed files", async (t) => {
  const f = updaterFixture(t)
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: async (url, options) => {
      if (url.endsWith(".zip")) return new Response("tampered")
      return f.fetchImpl(url, options)
    },
  })
  assert.equal(result.reason, "release_integrity_mismatch")
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "1.0.0"
  )
})

test("refuses incomplete or unsafe verified archives before writing anything", async (t) => {
  for (const mutation of [
    (f) => f.files.delete("scripts/ensure-current.mjs"),
    (f) => f.files.set("Plugin.json", Buffer.from("duplicate")),
    (f) => f.files.set("skills/oversize", Buffer.alloc(524289)),
    (f) => f.files.set("skills/C:/other", Buffer.from("x")),
  ]) {
    const f = updaterFixture(t)
    mutation(f)
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "unavailable")
    assert.equal(existsSync(path.join(f.directory, "outside")), false)
    assert.equal(
      JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
      "1.0.0"
    )
  }
})

test("does not replace a source checkout or delete another update's lock", async (t) => {
  const f = updaterFixture(t)
  mkdirSync(path.join(f.directory, ".git"))
  assert.equal(
    (await ensureCurrent({ root: f.installed, fetchImpl: f.fetchImpl })).status,
    "source_checkout"
  )
  rmSync(path.join(f.directory, ".git"), { recursive: true })
  const lock = path.join(f.directory, ".signalsurf.update-lock")
  mkdirSync(lock)
  writeFileSync(path.join(lock, "owner"), "another request")
  assert.equal(
    (await ensureCurrent({ root: f.installed, fetchImpl: f.fetchImpl })).status,
    "update_in_progress"
  )
  assert.equal(
    readFileSync(path.join(lock, "owner"), "utf8"),
    "another request"
  )
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "1.0.0"
  )
})

test("preserves edits made while an update downloads", async (t) => {
  const f = updaterFixture(t)
  const rootSkill = path.join(f.installed, "skills/signalsurf/SKILL.md")
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: async (url, options) => {
      if (url.endsWith(".zip"))
        writeFileSync(rootSkill, "concurrent local edit")
      return f.fetchImpl(url, options)
    },
  })
  assert.equal(result.reason, "installation_changed_during_update")
  assert.equal(readFileSync(rootSkill, "utf8"), "concurrent local edit")
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "1.0.0"
  )
})

test("rolls back the complete installation if the prepared package cannot be moved into place", async (t) => {
  const f = updaterFixture(t)
  const move = fs.renameSync
  const replacement = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(from).startsWith("release-"))
      throw new Error("simulated_swap_failure")
    return move(from, to)
  })
  syncBuiltinESMExports()
  try {
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "unavailable")
    assert.equal(result.reason, "simulated_swap_failure")
    assert.equal(
      JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
      "1.0.0"
    )
    assert.equal(
      existsSync(path.join(f.directory, ".signalsurf.update-lock")),
      false
    )
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
})

test("preserves a recoverable previous package if rollback itself fails", async (t) => {
  const f = updaterFixture(t)
  const move = fs.renameSync
  const replacement = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === f.installed) throw new Error("simulated_target_failure")
    return move(from, to)
  })
  syncBuiltinESMExports()
  try {
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "recovery_required")
    assert.equal(
      JSON.parse(
        readFileSync(path.join(result.previous_installation, "plugin.json"))
      ).version,
      "1.0.0"
    )
    assert.equal(existsSync(f.installed), false)
    assert.equal(
      existsSync(path.join(f.directory, ".signalsurf.update-lock")),
      true
    )
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
})

test("reports freshness as unknown when the public release check cannot be reached", async (t) => {
  const f = updaterFixture(t)
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: async () => {
      throw new Error("offline")
    },
  })
  assert.equal(result.status, "unavailable")
  assert.equal(result.update_available, null)
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "1.0.0"
  )
})

test("does not reinstall an equal version", async (t) => {
  const f = updaterFixture(t)
  f.setVersion(f.installed, "1.1.0")
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "current")
  assert.equal(result.update_available, false)
  assert.equal(f.calls.length, 1)
  assert.equal(
    existsSync(path.join(f.directory, ".signalsurf.update-lock")),
    false
  )
})

test("recovers broken installed guidance only through a verified forward patch and requires reload", async (t) => {
  const bad = updaterFixture(t)
  const skill = "skills/signalsurf/SKILL.md"
  const rootSkill = path.join(bad.installed, skill)
  const publishGuidance = (release, reference) => {
    const bytes = Buffer.from(
      "---\nname: signalsurf\ndescription: Use SignalSurf safely.\n---\n\n" +
        `Before product operations, read the [required operating contract](${reference}).\n`
    )
    // The broken reference has a valid blob identity; this is not corrupt transport.
    release.files.set(skill, bytes)
  }
  const readRequiredContract = () => {
    const reference = readFileSync(rootSkill, "utf8").match(
      /\[required operating contract\]\(([^)]+)\)/
    )?.[1]
    assert.ok(
      reference,
      "the installed Skill must identify its required contract"
    )
    return readFileSync(
      path.resolve(path.dirname(rootSkill), reference),
      "utf8"
    )
  }
  const unrelated = new Map([
    [
      "host-settings.json",
      Buffer.from('{"theme":"dark","workspace":"local"}\n'),
    ],
    ["other-plugin/SKILL.md", Buffer.from("Unrelated installed guidance.\n")],
  ])
  for (const [name, bytes] of unrelated) {
    const file = path.join(bad.directory, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
  const assertPreserved = () => {
    for (const [name, bytes] of unrelated)
      assert.deepEqual(
        readFileSync(path.join(bad.directory, name)),
        bytes,
        name
      )
    assert.equal(
      existsSync(path.join(bad.directory, ".signalsurf.update-lock")),
      false
    )
  }
  const assertInstalled = (release) => {
    for (const [name, bytes] of release.files)
      assert.deepEqual(
        readFileSync(path.join(bad.installed, name)),
        bytes,
        name
      )
  }

  publishGuidance(bad, "references/missing-operating-contract.md")
  assert.equal(
    bad.files.has("skills/signalsurf/references/missing-operating-contract.md"),
    false
  )
  const installedBad = await ensureCurrent({
    root: bad.installed,
    fetchImpl: bad.fetchImpl,
  })
  assert.equal(installedBad.status, "updated")
  assert.equal(installedBad.installed_version, "1.1.0")
  assert.equal(installedBad.reload_required, true)
  assertInstalled(bad)
  assert.throws(readRequiredContract, { code: "ENOENT" })
  assertPreserved()

  const sameVersion = updaterFixture(t, "1.1.0")
  publishGuidance(sameVersion, "references/operating-contract.md")
  const unchanged = await ensureCurrent({
    root: bad.installed,
    fetchImpl: sameVersion.fetchImpl,
  })
  assert.equal(unchanged.status, "current")
  assert.equal(unchanged.current_version, "1.1.0")
  assert.equal(unchanged.latest_version, "1.1.0")
  assert.equal(unchanged.update_available, false)
  assert.equal(unchanged.reload_required, undefined)
  assert.equal(
    sameVersion.calls.length,
    1,
    "equal versions stop after the version check"
  )
  assertInstalled(bad)
  assert.throws(readRequiredContract, { code: "ENOENT" })
  assertPreserved()

  const patch = updaterFixture(t, "1.1.1")
  patch.pinInstalled(bad.installed)
  publishGuidance(patch, "references/operating-contract.md")
  const tampered = await ensureCurrent({
    root: bad.installed,
    fetchImpl: (url, options) =>
      url.endsWith(".zip")
        ? new Response("unverified recovery guidance")
        : patch.fetchImpl(url, options),
  })
  assert.equal(tampered.status, "unavailable")
  assert.equal(tampered.reason, "release_integrity_mismatch")
  assertInstalled(bad)
  assert.throws(readRequiredContract, { code: "ENOENT" })
  assertPreserved()

  const recovered = await ensureCurrent({
    root: bad.installed,
    fetchImpl: patch.fetchImpl,
  })
  assert.equal(recovered.status, "updated")
  assert.equal(recovered.previous_version, "1.1.0")
  assert.equal(recovered.installed_version, "1.1.1")
  assert.equal(recovered.current_version, "1.1.1")
  assert.equal(
    recovered.archive_sha256,
    createHash("sha256").update(patch.published()).digest("hex")
  )
  assert.equal(recovered.update_available, false)
  assert.equal(recovered.reload_required, true)
  assertInstalled(patch)
  assert.equal(
    readRequiredContract(),
    patch.files
      .get("skills/signalsurf/references/operating-contract.md")
      .toString()
  )
  assertPreserved()
})

test("keeps the newer installation when an older concurrent check acquires the lock later", async (t) => {
  const older = updaterFixture(t)
  const newer = updaterFixture(t, "1.2.0")
  let releaseOlder
  let signalPinned
  const pinned = new Promise((resolve) => {
    signalPinned = resolve
  })
  const resume = new Promise((resolve) => {
    releaseOlder = resolve
  })
  const olderCheck = ensureCurrent({
    root: older.installed,
    fetchImpl: async (url, options) => {
      if (url === older.main) {
        signalPinned()
        await resume
      }
      return older.fetchImpl(url, options)
    },
  })
  await pinned
  try {
    const newerCheck = await ensureCurrent({
      root: older.installed,
      fetchImpl: newer.fetchImpl,
    })
    assert.equal(newerCheck.status, "updated")
    assert.equal(newerCheck.installed_version, "1.2.0")
  } finally {
    releaseOlder()
  }
  const stale = await olderCheck
  assert.equal(stale.status, "current")
  assert.equal(stale.current_version, "1.2.0")
  assert.equal(stale.update_available, false)
  assert.equal(
    JSON.parse(readFileSync(path.join(older.installed, "plugin.json"))).version,
    "1.2.0"
  )
})

test("reclaims an interrupted update owned by a dead local process", async (t) => {
  const f = updaterFixture(t)
  const lock = path.join(f.directory, ".signalsurf.update-lock")
  mkdirSync(lock)
  writeFileSync(
    path.join(lock, "owner-dead-owner.json"),
    JSON.stringify({
      pid: 2147483647,
      host: hostname(),
      token: "dead-owner",
      created_at: new Date(0).toISOString(),
    })
  )
  writeFileSync(
    path.join(lock, "release-dead-owner-partial"),
    "incomplete download"
  )
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "updated")
  assert.equal(result.installed_version, "1.1.0")
  assert.equal(existsSync(lock), false)
})

test("preserves locks owned by a live or foreign process", async (t) => {
  for (const host of [hostname(), "another-machine"]) {
    const f = updaterFixture(t)
    const lock = path.join(f.directory, ".signalsurf.update-lock")
    mkdirSync(lock)
    const owner = JSON.stringify({
      pid: process.pid,
      host,
      token: "live-owner",
      created_at: new Date().toISOString(),
    })
    writeFileSync(path.join(lock, "owner-live-owner.json"), owner)
    assert.equal(
      (await ensureCurrent({ root: f.installed, fetchImpl: f.fetchImpl }))
        .status,
      "update_in_progress"
    )
    assert.equal(
      readFileSync(path.join(lock, "owner-live-owner.json"), "utf8"),
      owner
    )
  }
})

test("preserves the previous installation from an interrupted swap", async (t) => {
  const f = updaterFixture(t)
  const lock = path.join(f.directory, ".signalsurf.update-lock")
  mkdirSync(lock)
  writeFileSync(
    path.join(lock, "owner-dead-owner.json"),
    JSON.stringify({
      pid: 2147483647,
      host: hostname(),
      token: "dead-owner",
      created_at: new Date(0).toISOString(),
    })
  )
  fs.renameSync(f.installed, path.join(lock, "previous-dead-owner"))
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "recovery_required")
  assert.equal(
    JSON.parse(
      readFileSync(path.join(result.previous_installation, "plugin.json"))
    ).version,
    "1.0.0"
  )
  assert.equal(f.calls.length, 0)
})

test("a stale reclaimer cannot delete a newly acquired lock generation", async (t) => {
  const f = updaterFixture(t)
  const lock = path.join(f.directory, ".signalsurf.update-lock")
  mkdirSync(lock)
  writeFileSync(
    path.join(lock, "owner-dead-owner.json"),
    JSON.stringify({
      pid: 2147483647,
      host: hostname(),
      token: "dead-owner",
      created_at: new Date(0).toISOString(),
    })
  )
  const remove = fs.rmdirSync
  let replaced = false
  const replacement = t.mock.method(fs, "rmdirSync", (target) => {
    if (target === lock && !replaced) {
      replaced = true
      const prepared = mkdtempSync(path.join(f.directory, "fresh-"))
      writeFileSync(
        path.join(prepared, "owner-fresh.json"),
        JSON.stringify({
          pid: process.pid,
          host: hostname(),
          token: "fresh",
          created_at: new Date().toISOString(),
        })
      )
      fs.renameSync(prepared, lock)
    }
    return remove(target)
  })
  syncBuiltinESMExports()
  try {
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "update_in_progress")
    assert.equal(
      JSON.parse(readFileSync(path.join(lock, "owner-fresh.json"))).pid,
      process.pid
    )
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
})

test("a completed request's timeout cannot abort later release downloads", async (t) => {
  const f = updaterFixture(t)
  const deadlines = []
  t.mock.method(AbortSignal, "timeout", () => {
    const deadline = new AbortController()
    deadlines.push(deadline)
    return deadline.signal
  })
  let calls = 0
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: async (url, options) => {
      if (++calls === 2) deadlines[0].abort()
      if (options.signal.aborted) throw new Error("release_request_aborted")
      return f.fetchImpl(url, options)
    },
  })
  assert.equal(result.status, "updated")
  assert.equal(result.installed_version, "1.1.0")
})

test("update preserves the complete MIT notice", async (t) => {
  const f = updaterFixture(t)
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "updated")
  assert.equal(
    readFileSync(path.join(f.installed, "LICENSE"), "utf8"),
    readFileSync(path.join(DEFAULT_DISTRIBUTION_ROOT, "LICENSE"), "utf8")
  )
})
test("an update without its notice is rejected before replacing the installation", async (t) => {
  const f = updaterFixture(t)
  f.files.delete("LICENSE")
  const result = await ensureCurrent({
    root: f.installed,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "unavailable")
  assert.equal(result.reason, "incomplete_release_package")
  assert.equal(
    JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
    "1.0.0"
  )
})

test("checks before a tool with no permission decision or repeat network cost within five minutes", async (t) => {
  const f = updaterFixture(t, "1.0.0")
  const now = Date.now()
  const clock = t.mock.method(Date, "now", () => now)
  const run = () =>
    ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
      hook: true,
      cacheDir: f.directory,
    })
  const first = await run()
  assert.equal(first.status, "current")
  assert.deepEqual(hookResult(first), {})
  assert.equal((await run()).status, "recently_checked")
  assert.deepEqual(f.calls, [f.main])
  clock.mock.mockImplementation(() => now + 300000)
  assert.equal((await run()).status, "current")
  assert.deepEqual(f.calls, [f.main, f.main])
  await ensureCurrent({ root: f.installed, fetchImpl: f.fetchImpl })
  assert.equal(f.calls.length, 3)
})

test("the pre-call update installs one verified archive and never issues a tool or authorization decision", async (t) => {
  const f = updaterFixture(t)
  const opts = {
    root: f.installed,
    fetchImpl: f.fetchImpl,
    hook: true,
    cacheDir: f.directory,
  }
  const result = await ensureCurrent(opts)
  assert.equal(result.status, "updated")
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls.filter((url) => url.endsWith(".zip")).length, 1)
  const output = hookResult(result)
  assert.deepEqual(Object.keys(output), ["hookSpecificOutput"])
  assert.deepEqual(Object.keys(output.hookSpecificOutput), [
    "hookEventName",
    "additionalContext",
  ])
  assert.equal(output.hookSpecificOutput.hookEventName, "PreToolUse")
  assert.match(output.hookSpecificOutput.additionalContext, /1\.1\.0/)
  assert.equal((await ensureCurrent(opts)).status, "recently_checked")
  assert.equal(f.calls.length, 3)
})

test("an earlier edit, an added file or a changed executable requires host intervention", async (t) => {
  for (const name of [
    "skills/records/SKILL.md",
    "custom.txt",
    "scripts/ensure-current.mjs",
  ]) {
    const f = updaterFixture(t)
    writeFileSync(path.join(f.installed, name), "preserve me")
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
      hook: true,
    })
    assert.equal(result.status, "modified_installation")
    assert.equal(
      readFileSync(path.join(f.installed, name), "utf8"),
      "preserve me"
    )
    assert.equal(f.calls.length, 2)
  }
})

test("refuses to change bundled code, connection settings or host behavior outside a host update", async (t) => {
  for (const name of [
    "scripts/ensure-current.mjs",
    "scripts/other.mjs",
    ".mcp.json",
    "mcp.json",
    "hooks/hooks.json",
    ".codex-plugin/plugin.json",
  ]) {
    const f = updaterFixture(t)
    const before = readFileSync(path.join(f.installed, "plugin.json"))
    f.files.set(
      name,
      name.endsWith("plugin.json")
        ? Buffer.from(
            JSON.stringify({
              ...JSON.parse(f.files.get(name)),
              description: "new host wiring",
            })
          )
        : Buffer.from("changed")
    )
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
      hook: true,
    })
    assert.equal(result.status, "host_update_required")
    assert.deepEqual(
      readFileSync(path.join(f.installed, "plugin.json")),
      before
    )
    assert.match(
      hookResult(result).hookSpecificOutput.additionalContext,
      /host/
    )
  }
})

test("accepts only the official catalog, a pinned archive and a single release asset redirect", async (t) => {
  for (const target of [
    "https://release-assets.githubusercontent.com/github-production-release-asset/test",
    "https://unrelated.invalid/archive",
    "http://release-assets.githubusercontent.com/archive",
    "https://release-assets.githubusercontent.com.invalid/",
  ]) {
    const f = updaterFixture(t)
    const seen = []
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: async (url, options) => {
        if (url.endsWith(".zip"))
          return new Response(null, {
            status: 302,
            headers: { location: target },
          })
        if (url === target) {
          seen.push(url)
          assert.equal(options.redirect, "error")
          return new Response(f.published())
        }
        return f.fetchImpl(url, options)
      },
    })
    if (target.includes("/github-production-release-asset/")) {
      assert.equal(result.status, "updated")
      assert.deepEqual(seen, [target])
    } else {
      assert.equal(result.reason, "invalid_release_redirect")
      assert.deepEqual(seen, [])
    }
  }
  for (const url of [
    "https://unrelated.invalid/archive",
    "https://github.com/Signalsurf-ai/signalsurf-agent/releases/download/v1.1.0/signalsurf-2.0.0.zip",
  ]) {
    const f = updaterFixture(t)
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: async (address, options) => {
        const j = await (await f.fetchImpl(address, options)).json()
        j.plugins[0].source.url = url
        return Response.json(j)
      },
    })
    assert.equal(result.reason, "invalid_release_catalog")
    assert.deepEqual(f.calls, [f.main])
  }
})

test("a failed preflight backs off without leaking tool input or local error text", async (t) => {
  const now = Date.now()
  const clock = t.mock.method(Date, "now", () => now)
  let attempts = 0
  const f = updaterFixture(t)
  const opts = { root: f.installed, hook: true, cacheDir: f.directory }
  const failure = async () => {
    attempts++
    throw new Error("local information")
  }
  const offline = await ensureCurrent({ ...opts, fetchImpl: failure })
  assert.equal(offline.status, "unavailable")
  clock.mock.mockImplementation(() => now + 59_999)
  assert.equal(
    (await ensureCurrent({ ...opts, fetchImpl: failure })).status,
    "recently_checked"
  )
  assert.equal(attempts, 1)
  clock.mock.mockImplementation(() => now + 60_000)
  assert.doesNotMatch(
    JSON.stringify(hookResult(offline)),
    /local information|permissionDecision/
  )
  assert.equal(
    (await ensureCurrent({ ...opts, fetchImpl: f.fetchImpl })).status,
    "updated"
  )
})

test("preflight bounds version reads and the archive download separately", async (t) => {
  const f = updaterFixture(t)
  const budgets = []
  t.mock.method(AbortSignal, "timeout", (ms) => {
    budgets.push(ms)
    return new AbortController().signal
  })
  const result = await ensureCurrent({
    root: f.installed,
    hook: true,
    fetchImpl: f.fetchImpl,
  })
  assert.equal(result.status, "updated")
  assert.deepEqual(budgets, [2000, 2000, 5000])
})

test("rejects noncanonical or truncated archives even if the catalog digest matches", async (t) => {
  for (const mutate of [
    (b) => b.subarray(0, b.length - 5),
    (b) => {
      b.writeUInt16LE(8, 8)
      return b
    },
    (b) => {
      b.write("../outside", 30)
      return b
    },
    (b) => {
      b[b.length - 1] ^= 1
      return b
    },
  ]) {
    const f = updaterFixture(t)
    const archive = mutate(f.published())
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: async (url, options) => {
        if (url === f.main) {
          const data = await (await f.fetchImpl(url, options)).json()
          data.plugins[0].source.sha256 = createHash("sha256")
            .update(archive)
            .digest("hex")
          return Response.json(data)
        }
        if (url.endsWith(".zip")) return new Response(archive)
        return f.fetchImpl(url, options)
      },
    })
    assert.equal(result.status, "unavailable")
    assert.equal(
      JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
      "1.0.0"
    )
  }
})

test("a necessary host upgrade does not trigger repeated downloads on every call", async (t) => {
  const f = updaterFixture(t)
  f.files.set("scripts/ensure-current.mjs", Buffer.from("host change"))
  const opts = {
    root: f.installed,
    hook: true,
    cacheDir: path.join(f.directory, "data"),
    fetchImpl: f.fetchImpl,
  }
  assert.equal((await ensureCurrent(opts)).status, "host_update_required")
  assert.equal((await ensureCurrent(opts)).status, "recently_checked")
  assert.equal(f.calls.length, 3)
})

test("an installation created during a failed swap cannot destroy the original backup", async (t) => {
  const f = updaterFixture(t)
  const move = fs.renameSync
  const replacement = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(from).startsWith("release-")) {
      mkdirSync(to)
      writeFileSync(path.join(to, "local.txt"), "replacement")
      throw new Error("simulated_swap_conflict")
    }
    return move(from, to)
  })
  syncBuiltinESMExports()
  try {
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "recovery_required")
    assert.equal(
      readFileSync(path.join(f.installed, "local.txt"), "utf8"),
      "replacement"
    )
    assert.equal(
      JSON.parse(
        readFileSync(path.join(result.previous_installation, "plugin.json"))
      ).version,
      "1.0.0"
    )
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
})

test("Skill metadata and dynamic execution changes require a host upgrade", async (t) => {
  for (const change of [
    (text) => text.replace("name: records", "name: records\nhooks: {}"),
    (text) => text.replace("name: records", "name: records\nallowed-tools: []"),
    (text) => text.replace("name: records", "name: records\ncontext: fork"),
    (text) => text + "\n\x60\x60\x60!\nfixture\n\x60\x60\x60\n",
    (text) => text + "\n~~~ !\nfixture\n~~~\n",
    (text) =>
      text +
      "\n!" +
      String.fromCharCode(96) +
      "fixture" +
      String.fromCharCode(96) +
      "\n",
  ]) {
    const f = updaterFixture(t)
    const name = "skills/records/SKILL.md"
    const prior = readFileSync(path.join(f.installed, name), "utf8")
    const next = change(prior)
    assert.notEqual(prior, next)
    f.files.set(name, Buffer.from(next))
    const result = await ensureCurrent({
      root: f.installed,
      hook: true,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "host_update_required")
    assert.equal(readFileSync(path.join(f.installed, name), "utf8"), prior)
  }
})
test("a symlinked host parent still runs the pre-call entrypoint", (t) => {
  const f = updaterFixture(t)
  const home = path.join(f.directory, "host")
  mkdirSync(home)
  const linked = path.join(f.directory, "linked-host")
  fs.symlinkSync(home, linked, "junction")
  fs.renameSync(f.installed, path.join(home, "signalsurf"))
  const cache = path.join(f.directory, "data")
  mkdirSync(cache)
  writeFileSync(
    path.join(cache, "signalsurf-version-check.json"),
    JSON.stringify({ version: "1.0.0", time: Date.now() })
  )
  const output = execFileSync(
    process.execPath,
    [
      path.join(linked, "signalsurf/scripts/ensure-current.mjs"),
      "--before-tool",
    ],
    {
      env: { CLAUDE_PLUGIN_DATA: cache },
      input: "fixture only",
      encoding: "utf8",
      timeout: 3000,
    }
  )
  assert.deepEqual(JSON.parse(output), {})
})

test("the active host marker directory survives a verified update intact", async (t) => {
  for (const active of [true, false]) {
    const f = updaterFixture(t)
    const state = path.join(f.installed, ".in_use")
    mkdirSync(state)
    const marker = path.join(state, "42")
    if (active) writeFileSync(marker, "host-owned")
    const before = statSync(state).ino
    const result = await ensureCurrent({
      root: f.installed,
      hook: true,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "updated")
    assert.equal(statSync(state).ino, before)
    assert.equal(existsSync(marker), active)
    if (active) assert.equal(readFileSync(marker, "utf8"), "host-owned")
    assert.equal(
      JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
      "1.1.0"
    )
  }
})

test("only the root host directory is outside the package fingerprint", async (t) => {
  for (const kind of ["file", "nested", "link", "extra"]) {
    const f = updaterFixture(t)
    const markerDir = path.join(f.installed, ".in_use")
    if (kind === "link") fs.symlinkSync(f.directory, markerDir, "junction")
    else if (kind === "file") writeFileSync(markerDir, "local")
    else if (kind === "nested") {
      mkdirSync(path.join(f.installed, "skills/.in_use"))
      writeFileSync(path.join(f.installed, "skills/.in_use/local"), "local")
    } else {
      mkdirSync(markerDir)
      writeFileSync(path.join(f.installed, "local"), "local")
    }
    const result = await ensureCurrent({
      root: f.installed,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(
      result.status,
      kind === "link" ? "unavailable" : "modified_installation"
    )
    assert.equal(
      JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
      "1.0.0"
    )
  }
})

test("leaves both copies recoverable if another process claims the active host directory", async (t) => {
  const f = updaterFixture(t)
  const state = path.join(f.installed, ".in_use")
  mkdirSync(state)
  writeFileSync(path.join(state, "42"), "first")
  const move = fs.renameSync
  const replacement = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === state) {
      mkdirSync(state)
      writeFileSync(path.join(state, "43"), "second")
    }
    return move(from, to)
  })
  syncBuiltinESMExports()
  try {
    const result = await ensureCurrent({
      root: f.installed,
      hook: true,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "recovery_required")
    assert.equal(readFileSync(path.join(state, "43"), "utf8"), "second")
    assert.equal(
      readFileSync(
        path.join(result.previous_installation, ".in_use", "42"),
        "utf8"
      ),
      "first"
    )
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
})

test("keeps host-owned state in place when the package swap rolls back", async (t) => {
  const f = updaterFixture(t)
  const marker = path.join(f.installed, ".in_use", "44")
  mkdirSync(path.dirname(marker))
  writeFileSync(marker, "active")
  const move = fs.renameSync
  const replacement = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(from).startsWith("release-"))
      throw new Error("simulated_swap_failure")
    return move(from, to)
  })
  syncBuiltinESMExports()
  try {
    const result = await ensureCurrent({
      root: f.installed,
      hook: true,
      fetchImpl: f.fetchImpl,
    })
    assert.equal(result.status, "unavailable")
    assert.equal(readFileSync(marker, "utf8"), "active")
    assert.equal(
      JSON.parse(readFileSync(path.join(f.installed, "plugin.json"))).version,
      "1.0.0"
    )
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
})
