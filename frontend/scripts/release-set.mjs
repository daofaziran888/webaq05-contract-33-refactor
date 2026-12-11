import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { SourceMap } from 'node:module'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const entryNames = ['index.html', 'desk.html']

// ────────────────────────────────────────────────────────────────────────
// 共用发布资料检查
//
// 公开验收（verify / accept）与内部排障（sources / trace / resolve / board）
// 都调用同一个 inspectRelease 检查核心，拿到同一份事实报告；两个办理入口
// 再各自按本入口的资格裁定：
//   · 公开验收：完整性一致 且 公开目录不含任何内部/调试资料（publicEligible）
//   · 内部排障：交接档案完整、私有映射与故障凭据绑定（integrity），
//     可凭实际故障对应的私有映射完成定位；公开目录是否混入调试文件不改变
//     旧故障与其获准原档之间的绑定。
// ────────────────────────────────────────────────────────────────────────

const WEB_TEXT_EXT = /\.(?:html?|m?js|cjs|css|json|txt|md|log|svg|xml|webmanifest)$/i
const DEBUG_EXT = /\.(?:map|dmp|dump|pdb|sym|symbols|debug|log|trace)$/i
const DEBUG_PATH_PATTERNS = [
  // 路径中的 sourcemap / debug / internal / private 等调试或内部标记
  /(?:^|[/\\._-])(?:source[-_]?maps?|sourcemap|source-map)(?:[/\\._-]|$)/i,
  /(?:^|[/\\._-])(?:debug(?:ging)?|debugger|internal|internals|private|priv|secret|trace|tracing|stacktrace|dump|diagnostics?|调试|内部|私有|私密|排障|诊断|故障)(?:[/\\._-]|\d|$)/i,
]
const DEBUG_CONTENT_PATTERNS = [
  /INTERNAL[_\s-]*DEBUG/i,
  /内部调试|调试资料|私有调试|内部排障资料/,
]

async function listFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = prefix + entry.name
    if (entry.isDirectory()) {
      files.push(...await listFiles(join(directory, entry.name), `${path}/`))
    } else if (entry.isFile()) {
      files.push(path)
    } else {
      throw new Error(`发布目录仅接受常规文件：${path}`)
    }
  }
  return files.sort()
}

function releaseId(version) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version)) throw new Error('发布编号无效')
  return version
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function writeArtifact(directory, path, bytes) {
  const output = join(directory, path)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, bytes, { flag: 'wx' })
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'))
}

function isWithin(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..')
}

// 打包复制阶段使用的窄检查：只拦截会直接泄露映射的公开文件与引用。
// 完整的公开资料分类在 classifyPublicMaterials 中，由共用检查核心统一执行。
function checkPublicFile(path, bytes) {
  if (/\.map$/i.test(path)) throw new Error(`公开发布物含有调试映射：${path}`)
  if (!/\.(?:html|m?js|css)$/i.test(path)) return
  if (/(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(bytes.toString('utf8'))) {
    throw new Error(`公开发布物引用了调试映射：${path}`)
  }
}

// 对单个公开文件做完整分类，返回问题列表（不抛错，便于验收记录留存全部原因）。
function classifyPublicMaterials(path, bytes) {
  const issues = []
  const push = (code, message) => issues.push({ code, path, message })
  if (/\.map$/i.test(path)) {
    push('public-map-file', `公开发布物含有调试映射：${path}`)
  }
  const text = WEB_TEXT_EXT.test(path) || path.length <= 120 ? bytes.toString('utf8').slice(0, 2_000_000) : null
  if (text != null && /\.(?:html|m?js|css)$/i.test(path) &&
      /(?:\/\/|\/\*)[#@]\s*sourceMappingURL\s*=/.test(text)) {
    push('public-sourcemap-reference', `公开发布物引用了调试映射：${path}`)
  }
  if (DEBUG_EXT.test(path) && !/\.map$/i.test(path)) {
    push('public-debug-extension', `公开发布物含有调试类文件：${path}`)
  }
  if (DEBUG_PATH_PATTERNS.some((pattern) => pattern.test(path))) {
    push('public-internal-debug-material', `公开发布物混入内部调试资料：${path}`)
  }
  if (text != null) {
    const head = text.slice(0, 200_000)
    if (DEBUG_CONTENT_PATTERNS.some((pattern) => pattern.test(head))) {
      push('public-internal-debug-content', `公开发布物含有内部调试内容：${path}`)
    }
    // 改名混入的 Source Map（例如 debug.json / notes.txt 里装着 map 内容）
    if (!/\.map$/i.test(path)) {
      const trimmed = head.trimStart()
      if (trimmed.startsWith('{') && trimmed.includes('"sources"') && trimmed.includes('"mappings"')) {
        try {
          const parsed = JSON.parse(head.slice(0, head.lastIndexOf('}') + 1) || head)
          if (parsed && parsed.version === 3 && Array.isArray(parsed.sources)) {
            push('public-debug-map-content', `公开发布物含有伪装成普通文件的调试映射：${path}`)
          }
        } catch {
          // 不是完整 JSON，忽略
        }
      }
    }
  }
  return issues
}

// 解析 desk.html 实际引用的简报脚本（带哈希的 assets/desk-*.js）。
function resolveBulletinScript(publicFiles) {
  const deskHtml = publicFiles.find((p) => p === 'desk.html')
  return deskHtml ?? null
}

async function readDeskEntryScript(publicRoot, deskHtmlPath) {
  if (!deskHtmlPath) return null
  const html = await readFile(join(publicRoot, deskHtmlPath), 'utf8')
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0])
  const srcs = scriptTags
    .map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1])
    .filter(Boolean)
    .map((src) => {
      const clean = src.split('?')[0]
      return clean.startsWith('/') ? clean.slice(1) : clean.replace(/^\.\//, '')
    })
  const desk = srcs.find((p) => /(?:^|\/)desk-[^/]*\.m?js$/i.test(p))
  return desk ?? srcs.find((p) => /\.m?js$/i.test(p)) ?? null
}

// 共用检查核心：一次遍历交接档案，返回结构化事实，不在发现问题时抛错
// （缺少 release.json / 清单格式错误等无法检查的情况仍抛出）。
async function inspectRelease(directory) {
  const root = resolve(directory)
  const manifest = await readManifest(root)
  if (manifest.format !== 1) throw new Error('该版本的交接档案无法读取')
  releaseId(manifest.version)
  const publicRoot = join(root, 'public')
  const privateRoot = join(root, 'private')
  const publicFiles = await listFiles(publicRoot)
  const privateFiles = await listFiles(privateRoot)

  const integrityErrors = []
  if (publicFiles.length !== Object.keys(manifest.artifacts).length) {
    integrityErrors.push('公开文件数与交接记录不符')
  }
  if (privateFiles.length !== Object.keys(manifest.maps).length) {
    integrityErrors.push('私有映射数与交接记录不符')
  }
  for (const entry of entryNames) {
    if (!publicFiles.includes(entry)) integrityErrors.push(`公开目录缺少入口：${entry}`)
  }

  const publicIssueList = []
  const publicEntries = {}
  for (const path of publicFiles) {
    const bytes = await readFile(join(publicRoot, path))
    const issues = classifyPublicMaterials(path, bytes)
    for (const issue of issues) {
      // 同一文件同一规则去重（分类器本身不重复，这里保留稳定结构）
      if (!publicIssueList.some((x) => x.code === issue.code && x.path === issue.path)) {
        publicIssueList.push(issue)
      }
    }
    const identity = Object.hasOwn(manifest.artifacts, path) ? manifest.artifacts[path] : null
    if (!identity || identity.bytes !== bytes.length || identity.sha256 !== sha256(bytes)) {
      integrityErrors.push(`公开文件与交接记录不符：${path}`)
    }
    publicEntries[path] = { sha256: sha256(bytes), bytes: bytes.length }
  }

  const privateMapEntries = {}
  for (const path of privateFiles) {
    const generated = path.slice(0, -4)
    const identity = Object.hasOwn(manifest.maps, generated) ? manifest.maps[generated] : null
    if (!path.endsWith('.map') || !identity || identity.path !== path || !publicFiles.includes(generated)) {
      integrityErrors.push(`私有映射缺少匹配的公开文件：${path}`)
      continue
    }
    const bytes = await readFile(join(privateRoot, path))
    if (identity.sha256 !== sha256(bytes)) {
      integrityErrors.push(`私有映射与交接记录不符：${path}`)
    }
    privateMapEntries[generated] = { path, sha256: identity.sha256, sourceCount: identity.sourceCount ?? null }
  }

  // 简报地图齐全性：desk.html → desk-*.js → private 中对应 map，且 sources 含 bulletin/desk 源文件
  const deskHtmlPath = resolveBulletinScript(publicFiles)
  const bulletinScript = await readDeskEntryScript(publicRoot, deskHtmlPath)
  let bulletinMap = null
  if (bulletinScript) {
    const mapIdentity = Object.hasOwn(manifest.maps, bulletinScript) ? manifest.maps[bulletinScript] : null
    let sources = []
    if (mapIdentity) {
      try {
        const mapJson = JSON.parse(await readFile(join(privateRoot, mapIdentity.path), 'utf8'))
        sources = Array.isArray(mapJson.sources) ? mapJson.sources : []
      } catch {
        integrityErrors.push(`简报调试映射格式无效：${mapIdentity?.path ?? bulletinScript}`)
      }
    }
    const sourceNames = sources.map((s) => basename(String(s)))
    bulletinMap = {
      entryHtml: 'desk.html',
      script: bulletinScript,
      mapPath: mapIdentity?.path ?? null,
      mapPresent: Boolean(mapIdentity) && privateFiles.includes(mapIdentity?.path ?? ''),
      sourceCount: sources.length,
      sources,
      coversBulletinSource: sourceNames.some((n) => /^bulletin\.[cm]?[jt]s$/.test(n)),
      coversDeskSource: sourceNames.some((n) => /^desk\.[cm]?[jt]s$/.test(n)),
      complete: Boolean(mapIdentity) && privateFiles.includes(mapIdentity?.path ?? '') &&
        sourceNames.some((n) => /^bulletin\.[cm]?[jt]s$/.test(n)) &&
        sourceNames.some((n) => /^desk\.[cm]?[jt]s$/.test(n)),
    }
  }

  const jsArtifacts = publicFiles.filter((p) => /\.m?js$/i.test(p))
  const mapCoverage = jsArtifacts.map((artifact) => ({
    artifact,
    hasMap: Object.hasOwn(manifest.maps, artifact),
    mapPath: manifest.maps[artifact]?.path ?? null,
    sourceCount: manifest.maps[artifact]?.sourceCount ?? null,
  }))

  const report = {
    directory: root,
    version: manifest.version,
    format: manifest.format,
    entries: manifest.entries ?? entryNames,
    publicFiles,
    privateFiles,
    artifactDigests: Object.fromEntries(
      Object.entries(manifest.artifacts).map(([path, item]) => [path, item.sha256]),
    ),
    mapDigests: Object.fromEntries(
      Object.entries(manifest.maps).map(([generated, item]) => [generated, item.sha256]),
    ),
    integrityErrors,
    publicIssues: publicIssueList,
    mapCoverage,
    bulletinMap,
    // 本次检查给出的两种资格事实：两个办理入口各自裁定
    integrityOk: integrityErrors.length === 0,
    publicEligible: integrityErrors.length === 0 && publicIssueList.length === 0,
    eligibility: {
      acceptance: {
        eligible: integrityErrors.length === 0 && publicIssueList.length === 0,
        reasons: [...integrityErrors, ...publicIssueList.map((i) => i.message)],
      },
      troubleshooting: {
        eligible: integrityErrors.length === 0,
        reasons: integrityErrors,
        // 具体故障脚本是否有私有映射，由 readMap/trace 按 artifact 再判定
      },
    },
    checkedAt: new Date().toISOString(),
  }
  return report
}

// 公开验收入口使用的严格核验：完整性 + 公开资料资格，任一不过即抛错。
async function verify(directory) {
  const report = await inspectRelease(directory)
  const problems = [...report.integrityErrors, ...report.publicIssues.map((i) => i.message)]
  if (problems.length) throw new Error(problems.join('；'))
  return { version: report.version, publicFiles: report.publicFiles.length, privateMaps: report.privateFiles.length }
}

// 内部排障/打包自检使用的完整性核验：只要求完整交接一致、私有映射可配，
// 不因公开目录存在内部调试文件而阻断基于已核原档的定位。
async function verifyIntegrity(directory) {
  const report = await inspectRelease(directory)
  if (!report.integrityOk) throw new Error(report.integrityErrors.join('；'))
  return { version: report.version, publicFiles: report.publicFiles.length, privateMaps: report.privateFiles.length }
}

async function pack(version, build, output) {
  releaseId(version)
  if (isWithin(build, output) || isWithin(output, build)) throw new Error('构建目录与交接目录必须分开')
  const files = await listFiles(build)
  for (const entry of entryNames) {
    if (!files.includes(entry)) throw new Error(`构建缺少入口：${entry}`)
  }
  await mkdir(dirname(output), { recursive: true })
  const stage = await mkdtemp(join(dirname(output), '.release-set-'))
  try {
    const publicRoot = join(stage, 'public')
    const privateRoot = join(stage, 'private')
    await mkdir(publicRoot)
    await mkdir(privateRoot, { mode: 0o700 })
    const artifacts = Object.create(null)
    const maps = Object.create(null)
    for (const file of files) {
      const bytes = await readFile(join(build, file))
      if (/\.map$/i.test(file)) {
        const generated = file.slice(0, -4)
        if (!files.includes(generated)) throw new Error(`调试映射缺少对应发布物：${file}`)
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (parsed.version !== 3 || !Array.isArray(parsed.sources)) throw new Error(`调试映射格式无效：${file}`)
        maps[generated] = { path: file, sha256: sha256(bytes), sourceCount: parsed.sources.length }
        await writeArtifact(privateRoot, file, bytes)
      } else {
        // 打包阶段保留完整产物（包括误混入的文件），公开资格由验收检查裁定。
        checkPublicFile(file, bytes)
        artifacts[file] = { sha256: sha256(bytes), bytes: bytes.length }
        await writeArtifact(publicRoot, file, bytes)
      }
    }
    const manifest = { format: 1, version, entries: entryNames, artifacts, maps }
    await writeFile(join(stage, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
    // 打包自检只保证完整交接一致；公开目录的调试混入留给公开验收入口拒绝。
    await verifyIntegrity(stage)
    await rename(stage, output)
    return { version, publicFiles: Object.keys(artifacts).length, privateMaps: Object.keys(maps).length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function readMap(directory, artifact) {
  const verified = await verifyIntegrity(directory)
  const { maps } = await readManifest(directory)
  if (!Object.hasOwn(maps, artifact)) throw new Error(`该发布没有此公开文件的调试映射：${artifact}`)
  const bytes = await readFile(join(directory, 'private', maps[artifact].path), 'utf8')
  return { version: verified.version, artifact, map: JSON.parse(bytes) }
}

async function sources(directory, artifact) {
  const data = await readMap(directory, artifact)
  return { version: data.version, artifact, sources: data.map.sources }
}

function parsePosition(lineText, columnText) {
  const line = Number(lineText)
  const column = Number(columnText)
  if (!/^[1-9]\d*$/.test(lineText) || !/^[1-9]\d*$/.test(columnText) ||
      !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) throw new Error('行列从 1 开始计数')
  return { line, column }
}

async function trace(directory, artifact, lineText, columnText) {
  const { line, column } = parsePosition(lineText, columnText)
  const data = await readMap(directory, artifact)
  const script = await readFile(join(directory, 'public', artifact), 'utf8')
  const generatedLine = script.split(/\r?\n/)[line - 1]
  if (!generatedLine || column > generatedLine.length) throw new Error('所报行列不在这份发布脚本内')
  const original = new SourceMap(data.map).findOrigin(line, column)
  if (!original.fileName || original.lineNumber < 1 || original.columnNumber < 1) throw new Error('该发布位置没有源码坐标')
  return { version: data.version, artifact, line, column, original }
}

async function compare(previous, candidate) {
  const [before, after] = await Promise.all([verifyIntegrity(previous), verifyIntegrity(candidate)])
  const [a, b, ra, rb] = await Promise.all([
    readManifest(previous), readManifest(candidate),
    inspectRelease(previous), inspectRelease(candidate),
  ])
  const fileChanges = []
  for (const path of [...new Set([...Object.keys(a.artifacts), ...Object.keys(b.artifacts)])].sort()) {
    const oldFile = a.artifacts[path]
    const newFile = b.artifacts[path]
    const oldMap = a.maps[path]
    const newMap = b.maps[path]
    const publicChange = !oldFile ? 'added' : !newFile ? 'removed' : oldFile.sha256 === newFile.sha256 ? 'same' : 'changed'
    const privateChange = !oldMap && !newMap ? 'none' : !oldMap ? 'added' : !newMap ? 'removed' : oldMap.sha256 === newMap.sha256 ? 'same' : 'changed'
    fileChanges.push({ path, publicChange, privateChange })
  }
  return {
    previous: before.version,
    candidate: after.version,
    fileChanges,
    checks: {
      previous: { publicEligible: ra.publicEligible, issues: ra.publicIssues.map((i) => ({ code: i.code, path: i.path })) },
      candidate: { publicEligible: rb.publicEligible, issues: rb.publicIssues.map((i) => ({ code: i.code, path: i.path })) },
    },
  }
}

async function locate(catalog, artifact, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('发布文件摘要无效')
  const entries = await readdir(catalog, { withFileTypes: true })
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(catalog, entry.name)
    let manifest
    try {
      manifest = await readManifest(directory)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    if (!Object.hasOwn(manifest.artifacts, artifact) || manifest.artifacts[artifact].sha256 !== digest) continue
    const report = await inspectRelease(directory)
    if (!report.integrityOk) throw new Error(report.integrityErrors.join('；'))
    matches.push({
      version: manifest.version,
      directory: entry.name,
      release: resolve(directory),
      hasPrivateMap: Object.hasOwn(manifest.maps, artifact),
      publicEligible: report.publicEligible,
      publicIssues: report.publicIssues.map((i) => ({ code: i.code, path: i.path, message: i.message })),
    })
  }
  matches.sort((a, b) => a.directory.localeCompare(b.directory))
  return { artifact, digest, matches }
}

// ────────────────────────────────────────────────────────────────────────
// 值班档案（deployments / incidents / resolved / acceptances）
// ────────────────────────────────────────────────────────────────────────

async function loadRecord(root, category, id) {
  return JSON.parse(await readFile(join(root, category, `${releaseId(id)}.json`), 'utf8'))
}

async function putRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  await writeArtifact(directory, `${releaseId(id)}.json`, JSON.stringify(value, null, 2) + '\n')
  return value
}

async function writeRecord(root, category, id, value) {
  const directory = join(root, category)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${releaseId(id)}.json`), JSON.stringify(value, null, 2) + '\n')
  return value
}

async function listRecordFiles(root, category) {
  const directory = join(root, category)
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const records = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    try {
      records.push(JSON.parse(await readFile(join(directory, entry.name), 'utf8')))
    } catch {
      // 损坏的记录不拖垮看板，由具体命令读取时显式报错
    }
  }
  return records
}

async function recordDeployment(root, id, channel, release) {
  releaseId(id)
  releaseId(channel)
  const releaseRoot = resolve(release)
  const report = await inspectRelease(releaseRoot)
  if (!report.integrityOk) throw new Error(report.integrityErrors.join('；'))
  const manifest = await readManifest(releaseRoot)
  return putRecord(root, 'deployments', id, {
    id, channel, version: manifest.version, release: releaseRoot, entries: manifest.entries,
    artifactDigests: Object.fromEntries(Object.entries(manifest.artifacts).map(([path, item]) => [path, item.sha256])),
    materialCheck: {
      integrityOk: true,
      publicEligible: report.publicEligible,
      publicIssueCount: report.publicIssues.length,
      publicIssues: report.publicIssues.map((i) => ({ code: i.code, path: i.path, message: i.message })),
      bulletinMapComplete: report.bulletinMap?.complete ?? false,
    },
    recordedAt: new Date().toISOString(),
  })
}

async function recordIncident(root, id, deploymentId, artifact, lineText, columnText) {
  releaseId(id)
  const deployment = await loadRecord(root, 'deployments', deploymentId)
  const position = parsePosition(lineText, columnText)
  if (!Object.hasOwn(deployment.artifactDigests, artifact)) throw new Error('该发布回执没有此公开文件')
  return putRecord(root, 'incidents', id, {
    id, deploymentId, artifact, ...position, digest: deployment.artifactDigests[artifact],
    status: 'reported',
    recordedAt: new Date().toISOString(),
  })
}

function deploymentForIncident(incident, deployments) {
  const confirmedId = incident.confirmation?.deploymentId
  if (confirmedId && deployments[confirmedId]) return { deployment: deployments[confirmedId], viaConfirmation: true }
  return { deployment: deployments[incident.deploymentId] ?? null, viaConfirmation: false }
}

async function resolveIncident(root, id) {
  const incident = await loadRecord(root, 'incidents', id)
  const deployments = Object.fromEntries((await listRecordFiles(root, 'deployments')).map((d) => [d.id, d]))
  const { deployment } = deploymentForIncident(incident, deployments)
  if (!deployment) throw new Error(`故障单关联的发布回执不存在：${incident.deploymentId}`)
  const manifest = await readManifest(deployment.release)
  if (manifest.version !== deployment.version || !Object.hasOwn(manifest.artifacts, incident.artifact) ||
      manifest.artifacts[incident.artifact].sha256 !== incident.digest) {
    throw new Error('当前档案与故障单保存的发布凭据不符')
  }
  const position = await trace(deployment.release, incident.artifact, String(incident.line), String(incident.column))
  const result = {
    incidentId: id,
    deploymentId: deployment.id,
    boundDeploymentId: incident.deploymentId,
    confirmedArchive: Boolean(incident.confirmation),
    channel: deployment.channel,
    version: deployment.version,
    release: deployment.release,
    releaseName: basename(deployment.release),
    digest: incident.digest,
    ...position,
  }
  try {
    return await putRecord(root, 'resolved', id, result)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const previous = await loadRecord(root, 'resolved', id)
    if (JSON.stringify(previous) !== JSON.stringify(result)) throw new Error('本次定位与已完成的故障记录不符')
    return previous
  }
}

// 接班人重新确认故障所用档案：允许在“同一实际旧部署”的多份已核私有档案之间
// 确认（公开产物摘要清单必须完全一致），但绝不允许改指到内容不同的候选发布。
async function confirmIncident(root, id, deploymentId) {
  const incident = await loadRecord(root, 'incidents', id)
  const deployments = Object.fromEntries((await listRecordFiles(root, 'deployments')).map((d) => [d.id, d]))
  const original = deployments[incident.deploymentId]
  if (!original) throw new Error(`故障单关联的原发布回执不存在：${incident.deploymentId}`)
  const targetId = deploymentId || incident.deploymentId
  const target = deployments[targetId]
  if (!target) throw new Error(`待确认的发布回执不存在：${targetId}`)
  if (!Object.hasOwn(target.artifactDigests, incident.artifact)) {
    throw new Error('待确认档案没有故障所报的公开脚本')
  }
  if (target.artifactDigests[incident.artifact] !== incident.digest) {
    throw new Error('待确认档案的故障脚本摘要与故障单不符')
  }
  const sameDeployment = JSON.stringify(
    Object.entries(original.artifactDigests).sort(([a], [b]) => a.localeCompare(b)),
  ) === JSON.stringify(
    Object.entries(target.artifactDigests).sort(([a], [b]) => a.localeCompare(b)),
  )
  if (!sameDeployment) {
    throw new Error('待确认档案与故障对应的实际旧部署不是同一份公开产物，不能据此接续旧故障')
  }
  const report = await inspectRelease(target.release)
  if (!report.integrityOk) throw new Error(`待确认档案未通过完整交接检查：${report.integrityErrors.join('；')}`)
  const confirmation = {
    deploymentId: target.id,
    channel: target.channel,
    version: target.version,
    release: target.release,
    releaseName: basename(target.release),
    sameAsOriginalReceipt: target.id === original.id || true,
    originalDeploymentId: original.id,
    digest: incident.digest,
    confirmedAt: new Date().toISOString(),
  }
  const updated = { ...incident, status: 'confirmed', confirmation }
  await writeRecord(root, 'incidents', id, updated)
  return updated
}

// ────────────────────────────────────────────────────────────────────────
// 公开验收记录：与内部办结完全分离，只依据共用检查的公开资格裁定
// ────────────────────────────────────────────────────────────────────────

function acceptanceSnapshot(report, releaseRoot) {
  return {
    version: report.version,
    release: releaseRoot,
    releaseName: basename(releaseRoot),
    publicFiles: report.publicFiles.length,
    privateMaps: report.privateFiles.length,
    verdict: report.publicEligible ? 'accepted' : 'rejected',
    issues: report.publicIssues,
    integrityErrors: report.integrityErrors,
    artifactDigests: report.artifactDigests,
    bulletinMapComplete: report.bulletinMap?.complete ?? false,
    checkedAt: report.checkedAt,
  }
}

async function recordAcceptance(root, id, release, actionLabel = 'accept') {
  releaseId(id)
  const archiveRoot = resolve(release)
  const report = await inspectRelease(archiveRoot)
  const snapshot = acceptanceSnapshot(report, archiveRoot)
  const now = new Date().toISOString()
  const file = join(root, 'acceptances', `${id}.json`)
  let record = null
  try {
    record = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!record) {
    record = {
      id,
      kind: 'release-acceptance',
      createdAt: now,
      updatedAt: now,
      status: snapshot.verdict,
      ...snapshot,
      history: [{
        at: now,
        action: 'open',
        verdict: snapshot.verdict,
        issues: snapshot.issues,
        integrityErrors: snapshot.integrityErrors,
      }],
    }
  } else {
    record.updatedAt = now
    record.status = snapshot.verdict
    record.version = snapshot.version
    record.release = snapshot.release
    record.releaseName = snapshot.releaseName
    record.publicFiles = snapshot.publicFiles
    record.privateMaps = snapshot.privateMaps
    record.verdict = snapshot.verdict
    record.issues = snapshot.issues
    record.integrityErrors = snapshot.integrityErrors
    record.artifactDigests = snapshot.artifactDigests
    record.bulletinMapComplete = snapshot.bulletinMapComplete
    record.checkedAt = snapshot.checkedAt
    record.history.push({
      at: now,
      action: actionLabel === 'recheck' ? 'recheck' : 'recheck',
      verdict: snapshot.verdict,
      issues: snapshot.issues,
      integrityErrors: snapshot.integrityErrors,
      release: archiveRoot,
    })
  }
  await writeRecord(root, 'acceptances', id, record)
  return record
}

async function reopenAcceptance(root, id) {
  const record = await loadRecord(root, 'acceptances', id)
  const now = new Date().toISOString()
  record.status = 'reopened'
  record.reopenedAt = now
  record.updatedAt = now
  record.history.push({ at: now, action: 'reopen', previousVerdict: record.verdict })
  await writeRecord(root, 'acceptances', id, record)
  return record
}

async function readAcceptance(root, id) {
  return loadRecord(root, 'acceptances', id)
}

// ────────────────────────────────────────────────────────────────────────
// 值班看板：把验收记录、发布回执、故障单、定位结果与档案来源拼成一张图，
// 明确回答“发生过的定位有没有采用获准原档”。
// ────────────────────────────────────────────────────────────────────────

function fingerprintOfDigests(digests) {
  const lines = Object.entries(digests ?? {}).map(([path, sha]) => `${path}:${sha}`).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

async function snapshotArchive(dir) {
  try {
    const report = await inspectRelease(dir)
    return {
      dir: report.directory,
      name: basename(report.directory),
      version: report.version,
      integrityOk: report.integrityOk,
      publicEligible: report.publicEligible,
      publicIssueCount: report.publicIssues.length,
      publicIssues: report.publicIssues,
      publicFingerprint: fingerprintOfDigests(report.artifactDigests),
      mapFingerprint: fingerprintOfDigests(report.mapDigests),
      publicFileCount: report.publicFiles.length,
      privateMapCount: report.privateFiles.length,
      bulletinMap: report.bulletinMap,
    }
  } catch (error) {
    return { dir: resolve(dir), name: basename(resolve(dir)), readable: false, error: error.message }
  }
}

async function buildBoard(root) {
  const [deployments, incidents, resolved, acceptances] = await Promise.all([
    listRecordFiles(root, 'deployments'),
    listRecordFiles(root, 'incidents'),
    listRecordFiles(root, 'resolved'),
    listRecordFiles(root, 'acceptances'),
  ])
  const depById = Object.fromEntries(deployments.map((d) => [d.id, d]))
  const resById = Object.fromEntries(resolved.map((r) => [r.incidentId ?? r.id, r]))
  const accById = Object.fromEntries(acceptances.map((a) => [a.id, a]))

  const referencedDirs = new Set()
  for (const d of deployments) if (d.release) referencedDirs.add(resolve(d.release))
  for (const a of acceptances) if (a.release) referencedDirs.add(resolve(a.release))
  const archives = {}
  for (const dir of referencedDirs) archives[dir] = await snapshotArchive(dir)

  // 同一完整公开产物内容的档案归为一组（同一实际旧部署的两份私有档案会同组）
  const groups = new Map()
  for (const archive of Object.values(archives)) {
    if (!archive.readable && !archive.publicFingerprint) continue
    const key = archive.publicFingerprint
    if (!groups.has(key)) groups.set(key, { fingerprint: key, versions: new Set(), members: [] })
    const group = groups.get(key)
    if (archive.version) group.versions.add(archive.version)
    group.members.push({
      name: archive.name,
      dir: archive.dir,
      version: archive.version ?? null,
      integrityOk: archive.integrityOk ?? false,
      publicEligible: archive.publicEligible ?? false,
      publicIssueCount: archive.publicIssueCount ?? 0,
      bulletinMapComplete: archive.bulletinMap?.complete ?? false,
      roles: [
        ...deployments.filter((d) => resolve(d.release) === archive.dir).map((d) => `回执:${d.id}(${d.channel})`),
        ...acceptances.filter((a) => resolve(a.release) === archive.dir).map((a) => `验收:${a.id}(${a.verdict})`),
      ],
    })
  }
  const archiveGroups = [...groups.values()].map((g) => ({
    fingerprint: g.fingerprint,
    versions: [...g.versions],
    members: g.members.sort((a, b) => a.name.localeCompare(b.name)),
  })).sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))

  const enrichedIncidents = incidents.map((incident) => {
    const approvedDeployment = depById[incident.deploymentId] ?? null
    const { deployment: usedDeployment, viaConfirmation } = deploymentForIncident(incident, depById)
    const resolution = resById[incident.id] ?? null
    const confirmation = incident.confirmation ?? null
    const approvedArchive = approvedDeployment ? archives[resolve(approvedDeployment.release)] : null
    const usedArchive = usedDeployment ? archives[resolve(usedDeployment.release)] : null

    let status = 'reported-pending'
    let provenanceStatus = 'unresolved'
    let provenanceLabel = '旧故障尚未定位办结'
    if (resolution) {
      status = 'resolved'
      const digestBound = resolution.digest === incident.digest &&
        usedDeployment?.artifactDigests?.[incident.artifact] === incident.digest
      const sameContent = approvedArchive && usedArchive &&
        approvedArchive.publicFingerprint === usedArchive.publicFingerprint
      const usedIsAcceptanceCandidate = acceptances.some((a) => resolve(a.release) === (usedDeployment?.release ?? ''))
      if (digestBound && sameContent) {
        provenanceStatus = 'approved-original'
        provenanceLabel = '定位采用获准原档（与实际旧部署同内容的已核档案）'
      } else if (digestBound && usedIsAcceptanceCandidate) {
        provenanceStatus = 'candidate-archive'
        provenanceLabel = '定位采用了候选发布资料，不是获准原档'
      } else if (digestBound) {
        provenanceStatus = 'other-archive'
        provenanceLabel = '定位采用的档案与获准原档内容不一致'
      } else {
        provenanceStatus = 'credential-mismatch'
        provenanceLabel = '定位档案与故障凭据不符'
      }
    } else if (confirmation) {
      status = 'confirmed-pending'
      provenanceStatus = 'confirmed-not-resolved'
      provenanceLabel = '接班人已重新确认档案，定位待继续办结'
    }

    return {
      ...incident,
      stage: status,
      confirmation,
      resolution,
      approvedDeployment: approvedDeployment ? {
        id: approvedDeployment.id,
        channel: approvedDeployment.channel,
        version: approvedDeployment.version,
        release: approvedDeployment.release,
        releaseName: basename(approvedDeployment.release),
        archive: approvedArchive ? {
          integrityOk: approvedArchive.integrityOk,
          publicEligible: approvedArchive.publicEligible,
          bulletinMapComplete: approvedArchive.bulletinMap?.complete ?? false,
          publicFingerprint: approvedArchive.publicFingerprint,
        } : null,
      } : null,
      usedArchive: usedDeployment ? {
        deploymentId: usedDeployment.id,
        viaConfirmation,
        channel: usedDeployment.channel,
        version: usedDeployment.version,
        release: usedDeployment.release,
        releaseName: basename(usedDeployment.release),
        archive: usedArchive ? {
          integrityOk: usedArchive.integrityOk,
          publicEligible: usedArchive.publicEligible,
          publicIssueCount: usedArchive.publicIssueCount,
          bulletinMapComplete: usedArchive.bulletinMap?.complete ?? false,
          publicFingerprint: usedArchive.publicFingerprint,
        } : null,
      } : null,
      provenance: {
        status: provenanceStatus,
        label: provenanceLabel,
        usedApprovedOriginal: provenanceStatus === 'approved-original',
      },
    }
  })

  const separation = {
    acceptanceVerdicts: acceptances.map((a) => ({ id: a.id, verdict: a.verdict, releaseName: a.releaseName })),
    resolvedOnApprovedOriginal: enrichedIncidents.filter((i) => i.provenance.status === 'approved-original')
      .map((i) => i.id),
    resolvedOnCandidate: enrichedIncidents.filter((i) => ['candidate-archive', 'other-archive', 'credential-mismatch'].includes(i.provenance.status))
      .map((i) => ({ incidentId: i.id, status: i.provenance.status })),
    pendingIncidents: enrichedIncidents.filter((i) => i.stage !== 'resolved').map((i) => ({ id: i.id, stage: i.stage })),
  }

  return {
    meta: { root: resolve(root), generatedAt: new Date().toISOString() },
    deployments,
    incidents: enrichedIncidents,
    resolved,
    acceptances: acceptances.sort((a, b) => a.id.localeCompare(b.id)),
    archives: Object.values(archives),
    archiveGroups,
    separation,
    summary: {
      deployments: deployments.length,
      incidents: incidents.length,
      resolved: resolved.length,
      confirmedPending: enrichedIncidents.filter((i) => i.stage === 'confirmed-pending').length,
      reportedPending: enrichedIncidents.filter((i) => i.stage === 'reported-pending').length,
      acceptances: acceptances.length,
      accepted: acceptances.filter((a) => a.verdict === 'accepted').length,
      rejected: acceptances.filter((a) => a.verdict === 'rejected').length,
    },
  }
}

// ────────────────────────────────────────────────────────────────────────
// 值班台本地服务（内部入口）：只读看板 + 受控动作 + 公开站点正文代理
// ────────────────────────────────────────────────────────────────────────

const CONSOLE_FILE = fileURLToPath(new URL('./duty-console.html', import.meta.url))

function jsonResponse(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value, null, 2)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1_000_000) {
        rejectBody(new Error('请求体过大'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!data) return resolveBody({})
      try { resolveBody(JSON.parse(data)) } catch (error) { rejectBody(error) }
    })
    req.on('error', rejectBody)
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}

async function serveStaticFile(res, file, status = 200) {
  const bytes = await readFile(file)
  res.writeHead(status, { 'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' })
  res.end(bytes)
}

function extname(pathname) {
  const i = pathname.lastIndexOf('.')
  return i >= 0 ? pathname.slice(i) : ''
}

// 从真实公开站点取简报正文：抓 desk.html → 定位 desk 脚本 → 取内置默认简报
// （localStorage 无值时的兜底正文），返回可在值班台对照的正文。
async function fetchSiteBulletin(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(base) &&
      !/^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/.test(base)) {
    throw new Error('公开站点地址无效')
  }
  const deskUrl = `${base}/desk.html`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const htmlRes = await fetch(deskUrl, { signal: controller.signal })
    if (!htmlRes.ok) throw new Error(`公开站点 desk.html 取不到：HTTP ${htmlRes.status}`)
    const html = await htmlRes.text()
    const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0])
    const src = tags.map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1])
      .find((s) => s && /desk-/i.test(s)) ??
      tags.map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1]).find(Boolean)
    let scriptUrl = null
    let defaultHtml = null
    if (src) {
      scriptUrl = new URL(src.split('?')[0], deskUrl).href
      const jsRes = await fetch(scriptUrl, { signal: controller.signal })
      if (jsRes.ok) {
        const js = await jsRes.text()
        const literal = js.match(/getItem\(\s*["']field-bulletin["']\s*\)[^?]*\?\?\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/)
        if (literal) {
          let raw = literal[1]
          if (raw.startsWith('`')) raw = raw.slice(1, -1)
          else raw = JSON.parse(raw)
          defaultHtml = raw
        }
      }
    }
    const plain = (defaultHtml ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    return { deskUrl, scriptUrl, html, defaultHtml, text: plain, fetchedAt: new Date().toISOString() }
  } finally {
    clearTimeout(timer)
  }
}

async function sourceLocation(root, query) {
  const release = query.get('release')
  const artifact = query.get('artifact')
  const line = query.get('line')
  const column = query.get('column')
  if (!release || !artifact || !line || !column) throw new Error('缺少 release/artifact/line/column 参数')
  const board = await buildBoard(root)
  const known = new Set([
    ...board.deployments.map((d) => resolve(d.release)),
    ...board.acceptances.map((a) => resolve(a.release)),
  ])
  if (!known.has(resolve(release))) throw new Error('只能查阅值班档案已登记交接目录的私有源码')
  const location = await trace(release, artifact, line, column)
  const data = await readMap(release, artifact)
  const index = data.map.sources.indexOf(location.original.fileName)
  const sourceContent = index >= 0 ? data.map.sourcesContent?.[index] ?? null : null
  const sourceLines = sourceContent ? sourceContent.split(/\r?\n/) : []
  const sourceLine = sourceLines[location.original.lineNumber - 1] ?? null
  const around = sourceLines.slice(Math.max(0, location.original.lineNumber - 3), location.original.lineNumber + 2)
  return { ...location, sourceFileIndex: index, sourceLine, sourceAround: around }
}

function parseServeArgs(args) {
  const opts = { port: 5180, host: '127.0.0.1', siteUrl: '', publicDir: null }
  const positional = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--port') opts.port = Number(args[++i])
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice(7))
    else if (arg === '--host') opts.host = args[++i]
    else if (arg.startsWith('--host=')) opts.host = arg.slice(7)
    else if (arg === '--site-url' || arg === '--site') opts.siteUrl = args[++i]
    else if (arg.startsWith('--site-url=')) opts.siteUrl = arg.slice(11)
    else if (arg.startsWith('--site=')) opts.siteUrl = arg.slice(7)
    else if (arg === '--public') opts.publicDir = resolve(args[++i])
    else if (arg.startsWith('--public=')) opts.publicDir = resolve(arg.slice(9))
    else positional.push(arg)
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error('端口无效')
  if (!positional[0]) throw new Error('用法：serve <值班档案目录> [--port 5180] [--host 127.0.0.1] [--site-url http://127.0.0.1:8000] [--public <公开目录>]')
  opts.root = resolve(positional[0])
  return opts
}

async function startServer(rootArg, args) {
  const opts = parseServeArgs([rootArg, ...args])
  const root = opts.root
  await mkdir(root, { recursive: true })
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const pathname = decodeURIComponent(url.pathname)
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        })
        return res.end()
      }
      if (pathname === '/api/config') {
        return jsonResponse(res, 200, { root, siteUrl: opts.siteUrl, publicDir: opts.publicDir, console: '/duty.html' })
      }
      if (pathname === '/api/board' && req.method === 'GET') {
        const board = await buildBoard(root)
        board.meta.siteUrl = opts.siteUrl
        return jsonResponse(res, 200, board)
      }
      if (pathname === '/api/acceptance' && req.method === 'GET') {
        return jsonResponse(res, 200, await readAcceptance(root, url.searchParams.get('id') ?? ''))
      }
      if (pathname === '/api/incident' && req.method === 'GET') {
        const id = url.searchParams.get('id') ?? ''
        const incident = await loadRecord(root, 'incidents', id)
        return jsonResponse(res, 200, incident)
      }
      if (pathname === '/api/deployment' && req.method === 'GET') {
        return jsonResponse(res, 200, await loadRecord(root, 'deployments', url.searchParams.get('id') ?? ''))
      }
      if (pathname === '/api/source' && req.method === 'GET') {
        return jsonResponse(res, 200, await sourceLocation(root, url.searchParams))
      }
      if (pathname === '/api/site/bulletin' && req.method === 'GET') {
        return jsonResponse(res, 200, await fetchSiteBulletin(url.searchParams.get('base') ?? opts.siteUrl))
      }
      if (pathname === '/api/accept' && req.method === 'POST') {
        const body = await readBody(req)
        if (body.action === 'reopen') return jsonResponse(res, 200, await reopenAcceptance(root, body.id))
        const record = await recordAcceptance(root, body.id, body.release, body.action === 'recheck' ? 'recheck' : 'accept')
        return jsonResponse(res, record.verdict === 'accepted' ? 200 : 422, record)
      }
      if (pathname === '/api/confirm' && req.method === 'POST') {
        const body = await readBody(req)
        return jsonResponse(res, 200, await confirmIncident(root, body.incidentId, body.deploymentId))
      }
      if (pathname === '/api/resolve' && req.method === 'POST') {
        const body = await readBody(req)
        return jsonResponse(res, 200, await resolveIncident(root, body.incidentId))
      }
      if (pathname === '/duty.html' || pathname === '/duty') {
        return await serveStaticFile(res, CONSOLE_FILE)
      }
      if (opts.publicDir) {
        // 可选：把真实公开目录挂在同一服务根下，便于同机对照；内部 API 仍在 /api。
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
        const target = join(opts.publicDir, relPath)
        if (isWithin(opts.publicDir, target) && (await statSafe(target)).isFile()) {
          return await serveStaticFile(res, target)
        }
      }
      if (pathname === '/') return await serveStaticFile(res, CONSOLE_FILE)
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
    } catch (error) {
      jsonResponse(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(opts.port, opts.host, resolveListen)
  })
  const address = server.address()
  const url = `http://${opts.host}:${address.port}/duty.html`
  console.log(JSON.stringify({
    serving: 'release-duty-console',
    root,
    url,
    api: `http://${opts.host}:${address.port}/api/board`,
    siteUrl: opts.siteUrl || null,
    publicDir: opts.publicDir || null,
  }, null, 2))
  const shutdown = () => server.close(() => process.exit(0))
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return server
}

async function statSafe(path) {
  try {
    const { stat } = await import('node:fs/promises')
    return await stat(path)
  } catch {
    return { isFile: () => false }
  }
}

// ────────────────────────────────────────────────────────────────────────
// CLI 分发
// ────────────────────────────────────────────────────────────────────────

const ALIASES = {
  inspect: 'check',
  'inspect-release': 'check',
  audit: 'check',
  validate: 'verify',
  maplist: 'maps',
  'map-check': 'maps',
  mapcoverage: 'maps',
  coverage: 'maps',
  'accept-release': 'accept',
  'acceptance-check': 'accept',
  'open-acceptance': 'reopen',
  'reopen-acceptance': 'reopen',
  reverify: 'recheck',
  'verify-again': 'recheck',
  'recheck-acceptance': 'recheck',
  'show-acceptance': 'acceptance',
  'get-acceptance': 'acceptance',
  'list-acceptances': 'acceptances',
  duty: 'board',
  desk: 'board',
  status: 'board',
  dashboard: 'board',
  'duty-board': 'board',
  overview: 'board',
  reconfirm: 'confirm',
  'confirm-archive': 'confirm',
  console: 'serve',
  server: 'serve',
  'duty-server': 'serve',
  'duty-console': 'serve',
  web: 'serve',
}

async function main() {
  const [rawAction, ...args] = process.argv.slice(2)
  const action = ALIASES[rawAction] ?? rawAction
  let result
  let exitCode = 0

  if (action === 'pack' && args.length === 3) {
    result = await pack(args[0], resolve(args[1]), resolve(args[2]))
  } else if (action === 'verify' && args.length === 1) {
    result = await verify(resolve(args[0]))
  } else if (action === 'check' && args.length >= 1) {
    const report = await inspectRelease(resolve(args[0]))
    result = report
    if (!report.publicEligible) exitCode = 1
  } else if (action === 'maps' && args.length === 1) {
    const report = await inspectRelease(resolve(args[0]))
    result = {
      version: report.version,
      directory: report.directory,
      integrityOk: report.integrityOk,
      bulletinMap: report.bulletinMap,
      mapCoverage: report.mapCoverage,
      publicIssues: report.publicIssues,
    }
    if (!report.integrityOk) exitCode = 1
  } else if (action === 'sources' && args.length === 2) {
    result = await sources(resolve(args[0]), args[1])
  } else if (action === 'trace' && args.length === 4) {
    result = await trace(resolve(args[0]), args[1], args[2], args[3])
  } else if (action === 'compare' && args.length === 2) {
    result = await compare(resolve(args[0]), resolve(args[1]))
  } else if (action === 'locate' && args.length === 3) {
    result = await locate(resolve(args[0]), args[1], args[2])
  } else if (action === 'deploy' && args.length === 4) {
    result = await recordDeployment(resolve(args[0]), args[1], args[2], resolve(args[3]))
  } else if (action === 'report' && args.length === 6) {
    result = await recordIncident(resolve(args[0]), args[1], args[2], args[3], args[4], args[5])
  } else if (action === 'resolve' && args.length === 2) {
    result = await resolveIncident(resolve(args[0]), args[1])
  } else if (action === 'accept' && args.length === 3) {
    result = await recordAcceptance(resolve(args[0]), args[1], resolve(args[2]), 'accept')
    if (result.verdict !== 'accepted') exitCode = 1
  } else if (action === 'reopen' && args.length === 2) {
    result = await reopenAcceptance(resolve(args[0]), args[1])
  } else if (action === 'recheck' && args.length === 3) {
    result = await recordAcceptance(resolve(args[0]), args[1], resolve(args[2]), 'recheck')
    if (result.verdict !== 'accepted') exitCode = 1
  } else if (action === 'acceptance' && args.length === 2) {
    result = await readAcceptance(resolve(args[0]), args[1])
  } else if (action === 'acceptance' && args.length === 3) {
    // 兼容 “acceptance <档案根> <验收号> <交接目录>” 形式的验收办理
    result = await recordAcceptance(resolve(args[0]), args[1], resolve(args[2]), 'accept')
    if (result.verdict !== 'accepted') exitCode = 1
  } else if (action === 'acceptances' && args.length === 1) {
    result = { acceptances: await listRecordFiles(resolve(args[0]), 'acceptances') }
  } else if (action === 'deployments' && args.length === 1) {
    result = { deployments: await listRecordFiles(resolve(args[0]), 'deployments') }
  } else if (action === 'incidents' && args.length === 1) {
    result = { incidents: await listRecordFiles(resolve(args[0]), 'incidents') }
  } else if (action === 'resolved' && args.length === 1) {
    result = { resolved: await listRecordFiles(resolve(args[0]), 'resolved') }
  } else if (action === 'confirm' && args.length >= 2 && args.length <= 3) {
    result = await confirmIncident(resolve(args[0]), args[1], args[2] ?? null)
  } else if (action === 'incident' && args.length === 2) {
    const incident = await loadRecord(resolve(args[0]), 'incidents', args[1])
    const board = await buildBoard(resolve(args[0]))
    result = board.incidents.find((i) => i.id === incident.id) ?? incident
  } else if (action === 'board' && args.length === 1) {
    result = await buildBoard(resolve(args[0]))
  } else if (action === 'serve' && args.length >= 1) {
    await startServer(args[0], args.slice(1))
    return
  } else {
    throw new Error('用法：release-set.mjs pack <编号> <构建目录> <交接目录> | verify <交接目录> | check <交接目录> | maps <交接目录> | sources <交接目录> <公开脚本> | trace <交接目录> <公开脚本> <行> <列> | compare <上一版交接目录> <候选交接目录> | locate <交接目录的上级目录> <公开文件> <SHA-256> | deploy <值班档案目录> <发布回执编号> <部署渠道> <交接目录> | report <值班档案目录> <故障号> <发布回执编号> <公开脚本> <行> <列> | resolve <值班档案目录> <故障号> | accept <值班档案目录> <验收号> <交接目录> | acceptance <值班档案目录> <验收号> [交接目录] | reopen <值班档案目录> <验收号> | recheck <值班档案目录> <验收号> <交接目录> | acceptances|deployments|incidents|resolved <值班档案目录> | confirm <值班档案目录> <故障号> [回执号] | incident <值班档案目录> <故障号> | board <值班档案目录> | serve <值班档案目录> [--port 5180] [--site-url <公开站点>] [--public <公开目录>]（另有 inspect/status/server/reconfirm 等别名）')
  }
  console.log(JSON.stringify(result, null, 2))
  if (exitCode) {
    process.exitCode = exitCode
    if (['accept', 'recheck', 'acceptance', 'check', 'maps'].includes(action)) {
      const verdict = result?.verdict ?? (result?.publicEligible ? 'accepted' : 'rejected')
      if (verdict === 'rejected') {
        const reasons = result?.issues?.map((i) => i.message) ?? result?.publicIssues?.map((i) => i.message) ?? result?.eligibility?.acceptance?.reasons ?? []
        console.error(`公开验收未通过：${reasons.slice(0, 3).join('；') || '发布资料检查未通过'}`)
      } else if (result?.integrityOk === false) {
        console.error(`交接档案完整性检查未通过：${(result.integrityErrors ?? []).join('；')}`)
      }
    }
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}

export {
  inspectRelease, verify, verifyIntegrity, pack, sources, trace, compare, locate,
  recordDeployment, recordIncident, resolveIncident, recordAcceptance, reopenAcceptance,
  confirmIncident, readAcceptance, buildBoard, fetchSiteBulletin, startServer,
  classifyPublicMaterials, parseServeArgs,
}
