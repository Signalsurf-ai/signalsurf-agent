import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs"
import { hostname } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { zip } from "./zip.mjs"

const REPOSITORY = "Signalsurf-ai/signalsurf-agent"
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const MANIFESTS = [
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
]
const REQUIRED = [
  ...MANIFESTS,
  "LICENSE",
  ".mcp.json",
  "mcp.json",
  "scripts/ensure-current.mjs",
  "scripts/zip.mjs",
  "skills/signalsurf/SKILL.md",
  "skills/signalsurf/references/operating-contract.md",
  "skills/signalsurf/references/freshness.md",
]

function manifestVersion(contents) {
  const manifest = JSON.parse(contents)
  if (
    manifest.name !== "signalsurf" ||
    typeof manifest.version !== "string" ||
    !VERSION.test(manifest.version)
  )
    throw new Error("invalid_plugin_manifest")
  return manifest.version
}

function newer(candidate, current) {
  const left = candidate.split(".").map(Number)
  const right = current.split(".").map(Number)
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index]
  }
  return false
}

function sourceCheckout(root) {
  for (let current = root; ; current = path.dirname(current)) {
    if (existsSync(path.join(current, ".git"))) return true
    if (path.dirname(current) === current) return false
  }
}

const raw = `https://raw.githubusercontent.com/${REPOSITORY}`
const catalogPath = ".claude-plugin/https-marketplace.json"
const releaseRoot = `https://github.com/${REPOSITORY}/releases/download/`
const HOST_STATE = ".in_use"
const MAX_FILES = 200
const MAX_FILE = 524288
const MAX_TOTAL = 8388608
const MAX_ARCHIVE = MAX_TOTAL + 262144
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

function catalogSource(bytes) {
  const catalog = JSON.parse(bytes)
  const entry = catalog.plugins?.[0]
  const source = entry?.source
  const url = source?.url
  const version =
    typeof url === "string" && url.startsWith(releaseRoot)
      ? url.slice(releaseRoot.length).split("/")[0].slice(1)
      : ""
  if (
    catalog.name !== "signalsurf" ||
    catalog.plugins?.length !== 1 ||
    entry?.name !== "signalsurf" ||
    source?.source !== "archive" ||
    !VERSION.test(version) ||
    url !== `${releaseRoot}v${version}/signalsurf-${version}.zip` ||
    !/^[a-f0-9]{64}$/.test(source.sha256)
  )
    throw new Error("invalid_release_catalog")
  return { version, url, digest: source.sha256 }
}

function installedFiles(root) {
  const files = []
  let total = 0
  function walk(prefix) {
    const dir = path.join(root, prefix)
    const names = readdirSync(dir)
    if (!names.length || names.length > MAX_FILES || prefix.length > 512)
      throw new Error("unsupported_installed_file")
    for (const part of names) {
      const name = path.posix.join(prefix, part)
      const file = path.join(root, name)
      const stats = lstatSync(file)
      if (stats.isSymbolicLink()) throw new Error("symlink_in_installation")
      if (stats.isDirectory()) {
        if (name === HOST_STATE) continue
        walk(name)
        continue
      }
      total += stats.size
      if (
        !stats.isFile() ||
        stats.size > MAX_FILE ||
        total > MAX_TOTAL ||
        files.length >= MAX_FILES
      )
        throw new Error("unsupported_installed_file")
      files.push({ name, bytes: readFileSync(file) })
    }
  }
  walk("")
  return files
}

function releaseFiles(bytes) {
  const files = []
  const names = new Set()
  let at = 0,
    total = 0
  while (at + 30 <= bytes.length && bytes.readUInt32LE(at) === 0x04034b50) {
    const size = bytes.readUInt32LE(at + 18)
    const length = bytes.readUInt16LE(at + 26)
    const start = at + 30 + length
    const end = start + size
    const name = bytes.toString("utf8", at + 30, start)
    total += size
    if (
      files.length >= MAX_FILES ||
      length > 512 ||
      size > MAX_FILE ||
      total > MAX_TOTAL ||
      end > bytes.length ||
      bytes.readUInt16LE(at + 8) !== 0 ||
      !/^[a-zA-Z0-9._/-]+$/.test(name) ||
      name
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part.toLowerCase() === ".git"
        ) ||
      names.has(name.toLowerCase())
    )
      throw new Error("invalid_release_file")
    names.add(name.toLowerCase())
    files.push({ name, bytes: bytes.subarray(start, end) })
    at = end
  }
  if (REQUIRED.some((name) => !files.some((file) => file.name === name)))
    throw new Error("incomplete_release_package")
  if (!zip(files).equals(bytes)) throw new Error("invalid_release_archive")
  return files
}

export function passiveSkillFile(name, text) {
  const entry = /^skills\/([a-z-]+)\/SKILL\.md$/.exec(name)
  if (/!\s*\x60|(?:\x60{3}|~{3})[ \t]*!/.test(text)) return false
  if (!entry)
    return /^skills\/[a-z-]+\/references\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.md$/.test(
      name
    )
  const header =
    /^---\r?\nname: ([a-z-]+)\r?\ndescription: [A-Za-z][^\r\n\u0085\u2028\u2029]*\r?\n---(?:\r?\n|$)/.exec(
      text
    )
  return header?.[1] === entry[1]
}

function runtimeFiles(files) {
  return new Map(
    files
      .filter(({ name, bytes }) => {
        if (
          ["LICENSE", "NOTICE", "README.md", "assets/icon.png"].includes(name)
        )
          return false
        if (/^skills\/[a-z-]+\/assets\/icon\.png$/.test(name)) return false
        return (
          !name.endsWith(".md") ||
          !passiveSkillFile(name, bytes.toString("utf8"))
        )
      })
      .map(({ name, bytes }) => {
        if (!MANIFESTS.includes(name)) return [name, sha256(bytes)]
        const manifest = JSON.parse(bytes)
        delete manifest.version
        return [name, sha256(JSON.stringify(manifest))]
      })
  )
}

function cachePath(cacheDir) {
  if (!cacheDir || !path.isAbsolute(cacheDir)) return
  try {
    if (!existsSync(cacheDir))
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    if (lstatSync(cacheDir).isDirectory())
      return path.join(cacheDir, "signalsurf-version-check.json")
  } catch {}
}

function recentlyChecked(file, version) {
  if (!file) return false
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 256) return false
    const last = JSON.parse(readFileSync(file, "utf8"))
    const age = Date.now() - last.time
    return (
      last.version === version &&
      age >= 0 &&
      age < (last.failed ? 60_000 : 300_000)
    )
  } catch {
    return false
  }
}

function rememberCheck(file, version, failed = false) {
  if (!file) return
  const temp = `${file}.${randomUUID()}`
  try {
    writeFileSync(temp, JSON.stringify({ version, time: Date.now(), failed }), {
      flag: "wx",
      mode: 0o600,
    })
    renameSync(temp, file)
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {}
  }
}

function removeGeneration(lock, token) {
  for (const name of readdirSync(lock)) {
    if (name === `previous-${token}` || name.startsWith(`release-${token}-`))
      rmSync(path.join(lock, name), { recursive: true, force: true })
  }
  rmSync(path.join(lock, `owner-${token}.json`), { force: true })
  try {
    rmdirSync(lock)
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error
  }
}

function reclaimAbandonedLock(lock) {
  if (!existsSync(lock)) return null
  const owners = readdirSync(lock).filter((name) =>
    /^owner-[a-zA-Z0-9-]+\.json$/.test(name)
  )
  if (owners.length !== 1) return null
  let owner
  try {
    owner = JSON.parse(readFileSync(path.join(lock, owners[0]), "utf8"))
  } catch {
    return null
  }
  if (
    owner.host !== hostname() ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    owners[0] !== `owner-${owner.token}.json` ||
    !Number.isFinite(Date.parse(owner.created_at))
  )
    return null
  try {
    process.kill(owner.pid, 0)
    return null
  } catch (error) {
    if (error.code !== "ESRCH") return null
  }
  const recovery = mkdtempSync(`${lock}.recovered-`)
  const previous = `previous-${owner.token}`
  const children = readdirSync(lock).filter(
    (name) => name === previous || name.startsWith(`release-${owner.token}-`)
  )
  for (const name of [...children, owners[0]]) {
    try {
      renameSync(path.join(lock, name), path.join(recovery, name))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  try {
    rmdirSync(lock)
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error
  }
  if (existsSync(path.join(recovery, previous)))
    return path.join(recovery, previous)
  rmSync(recovery, { recursive: true, force: true })
  return null
}

function acquireLock(lock, token) {
  if (existsSync(lock)) return false
  const prepared = mkdtempSync(`${lock}.prepared-`)
  try {
    writeFileSync(
      path.join(prepared, `owner-${token}.json`),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token,
        created_at: new Date().toISOString(),
      }),
      { flag: "wx" }
    )
    try {
      renameSync(prepared, lock)
      return true
    } catch (error) {
      if (["EEXIST", "ENOTEMPTY"].includes(error.code)) return false
      throw error
    }
  } finally {
    rmSync(prepared, { recursive: true, force: true })
  }
}

export async function ensureCurrent({
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  fetchImpl = fetch,
  hook = false,
  cacheDir,
} = {}) {
  const token = randomUUID()
  let recoveredPrevious
  let currentVersion
  let cache
  let latestVersion
  let lock
  let ownedLock = false
  let staging
  let backup
  const result = (status, extra = {}) => ({
    status,
    current_version: currentVersion,
    latest_version: latestVersion,
    update_available:
      currentVersion && latestVersion
        ? newer(latestVersion, currentVersion)
        : null,
    ...(recoveredPrevious
      ? { recovered_previous_installation: recoveredPrevious }
      : {}),
    ...extra,
  })
  const request = async (url, limit, archive = false) => {
    const options = {
      signal: AbortSignal.timeout(hook ? (archive ? 5000 : 2000) : 15000),
      redirect: archive ? "manual" : "error",
      headers: {
        Accept: archive ? "application/octet-stream" : "application/json",
        "Cache-Control": "no-cache",
      },
    }
    let response = await fetchImpl(url, options)
    if (archive && response.status === 302) {
      await response.body?.cancel()
      const target = new URL(response.headers.get("location"))
      if (
        target.origin !== "https://release-assets.githubusercontent.com" ||
        target.username ||
        target.password
      )
        throw new Error("invalid_release_redirect")
      response = await fetchImpl(target.href, { ...options, redirect: "error" })
    }
    if (!response.ok) throw new Error(`release_http_${response.status}`)
    const reader = response.body?.getReader()
    if (!reader) throw new Error("empty_release_response")
    const chunks = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) {
        await reader.cancel()
        throw new Error("release_response_too_large")
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
  const catalog = async (ref) =>
    catalogSource(await request(`${raw}/${ref}/${catalogPath}`, 65536))
  try {
    root = path.resolve(root)
    lock = path.join(path.dirname(root), `.${path.basename(root)}.update-lock`)
    if (existsSync(lock) && !lstatSync(lock).isDirectory())
      return result("update_in_progress")
    recoveredPrevious = reclaimAbandonedLock(lock)
    if (!existsSync(root) && recoveredPrevious)
      return result("recovery_required", {
        previous_installation: recoveredPrevious,
      })
    if (lstatSync(root).isSymbolicLink())
      throw new Error("symlink_install_root")
    const installedVersion = () =>
      manifestVersion(readFileSync(path.join(root, "plugin.json")))
    currentVersion = installedVersion()
    cache = hook ? cachePath(cacheDir) : undefined
    if (recentlyChecked(cache, currentVersion))
      return result("recently_checked")
    const latest = await catalog("main")
    latestVersion = latest.version
    if (!newer(latestVersion, currentVersion)) {
      rememberCheck(cache, currentVersion)
      return result("current")
    }
    const preserve = (status) => {
      rememberCheck(cache, currentVersion)
      return result(status)
    }
    if (sourceCheckout(root) || sourceCheckout(realpathSync(root)))
      return preserve("source_checkout")
    ownedLock = acquireLock(lock, token)
    if (!ownedLock) return result("update_in_progress")
    currentVersion = installedVersion()
    if (!newer(latestVersion, currentVersion)) return result("current")
    const previous = await catalog(`v${currentVersion}`)
    const files = installedFiles(root)
    if (
      previous.version !== currentVersion ||
      sha256(zip(files)) !== previous.digest
    )
      return preserve("modified_installation")
    const bytes = await request(latest.url, MAX_ARCHIVE, true)
    if (sha256(bytes) !== latest.digest)
      throw new Error("release_integrity_mismatch")
    const next = releaseFiles(bytes)
    for (const name of MANIFESTS) {
      if (
        manifestVersion(next.find((file) => file.name === name).bytes) !==
        latestVersion
      )
        throw new Error("release_version_mismatch")
    }
    const before = runtimeFiles(files)
    const after = runtimeFiles(next)
    if (
      before.size !== after.size ||
      [...before].some(([name, digest]) => after.get(name) !== digest)
    )
      return preserve("host_update_required")
    staging = mkdtempSync(path.join(lock, `release-${token}-`))
    for (const { name, bytes } of next) {
      const target = path.join(staging, name)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, bytes, { flag: "wx", mode: 0o644 })
    }
    if (sha256(zip(installedFiles(root))) !== previous.digest)
      throw new Error("installation_changed_during_update")
    backup = path.join(lock, `previous-${token}`)
    renameSync(root, backup)
    renameSync(staging, root)
    const state = path.join(backup, HOST_STATE)
    const hostState = lstatSync(state, { throwIfNoEntry: false })
    if (hostState) {
      const target = path.join(root, HOST_STATE)
      if (
        !hostState.isDirectory() ||
        lstatSync(target, { throwIfNoEntry: false })
      )
        throw new Error("host_state_conflict")
      renameSync(state, target)
    }
    rememberCheck(cache, latestVersion)
    return result("updated", {
      previous_version: currentVersion,
      current_version: latestVersion,
      installed_version: latestVersion,
      update_available: false,
      archive_sha256: latest.digest,
      reload_required: true,
    })
  } catch (error) {
    if (backup && existsSync(backup) && existsSync(root)) {
      ownedLock = false
      return result("recovery_required", { previous_installation: backup })
    }
    if (backup && existsSync(backup) && !existsSync(root)) {
      try {
        renameSync(backup, root)
      } catch {
        ownedLock = false
        return result("recovery_required", { previous_installation: backup })
      }
    }
    const message = error instanceof Error ? error.message : ""
    const reason = /^[a-z_]+(?:_\d+)?$/.test(message)
      ? message
      : "update_unavailable"
    if (currentVersion) rememberCheck(cache, currentVersion, true)
    return result("unavailable", { reason })
  } finally {
    if (ownedLock) removeGeneration(lock, token)
  }
}

export function hookResult(result) {
  if (
    ["current", "recently_checked", "update_in_progress"].includes(
      result.status
    )
  )
    return {}
  const additionalContext =
    result.status === "updated"
      ? `SignalSurf Skills updated to ${result.installed_version}. Re-read the installed guidance for subsequent work. Never repeat a call just because guidance changed.`
      : result.status === "host_update_required"
        ? "SignalSurf has a new integration version. Use your host's plugin update for changed code or settings. Existing permissions are unchanged."
        : result.status === "recovery_required"
          ? "SignalSurf local package recovery is required. Preserve the previous installation and use live tool discovery."
          : "SignalSurf could not automatically refresh its Skills. Use live tool discovery. Keep any existing source checkout or local edits."
  return {
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext },
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const hook = process.argv[2] === "--before-tool"
  const result = await ensureCurrent({
    root: path.resolve(path.dirname(process.argv[1]), ".."),
    hook,
    cacheDir: process.env.CLAUDE_PLUGIN_DATA,
  })
  process.stdout.write(
    `${JSON.stringify(hook ? hookResult(result) : result)}\n`
  )
  if (!hook && !["current", "updated"].includes(result.status))
    process.exitCode = 1
}
