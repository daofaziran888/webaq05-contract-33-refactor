// 发布资料检查 · 端到端情景核验（不依赖测试框架）
// 用法：node scripts/release-e2e.mjs [--no-build]
// 会在 /tmp/release-e2e 下重建 R1 原上线版本、两份同内容私有档案、
// 混入内部调试文件的 R2 候选与替换调试资料后的 R2 修正包，
// 分别走完叙事中的路径 A（先办结原档，再替换调试资料）与
// 路径 B（保持待核，接班人重新确认档案后继续），并通过值班台 API
// 核验来源裁定与真实公开站点取正文。
import { spawnSync } from 'node:child_process'
import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { SourceMap } from 'node:module'
import { startServer } from './release-set.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = join(HERE, '..')
const SCRIPT = join(HERE, 'release-set.mjs')
const WORK = '/tmp/release-e2e'
const results = []
function check(name, cond, detail) {
  results.push({ name, ok: Boolean(cond), detail })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail && !cond ? `\n      ${String(detail).slice(0, 600)}` : ''}`)
  if (!cond) process.exitCode = 1
}

function cli(args, { expectFail = false } = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: FRONTEND, encoding: 'utf8', env: process.env })
  const out = res.stdout || ''
  const err = res.stderr || ''
  let json = null
  try { json = JSON.parse(out) } catch { /* 非 JSON */ }
  if (expectFail && res.status === 0) throw new Error(`期望失败但成功：${args.join(' ')}\n${out}`)
  if (!expectFail && res.status !== 0) throw new Error(`命令失败：${args.join(' ')}\n${err}\n${out}`)
  return { status: res.status, out, err, json }
}

async function startStaticPublic(publicDir) {
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      let rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
      const target = join(publicDir, rel)
      if (!target.startsWith(publicDir)) { res.writeHead(403); return res.end() }
      const bytes = await readFile(target)
      res.writeHead(200, { 'Content-Type': mime[target.slice(target.lastIndexOf('.'))] || 'application/octet-stream' })
      res.end(bytes)
    } catch {
      res.writeHead(404); res.end('not found')
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { port, close: () => new Promise((r) => server.close(r)) }
}

async function pickBulletinPosition(r1Dir) {
  const deskHtml = await readFile(join(r1Dir, 'public', 'desk.html'), 'utf8')
  const src = [...deskHtml.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0])
    .map((t) => t.match(/\bsrc=["']([^"']+)["']/)?.[1]).find((s) => /desk-/.test(s))
  const artifact = src.replace(/^\//, '')
  const map = JSON.parse(await readFile(join(r1Dir, 'private', artifact + '.map'), 'utf8'))
  const sm = new SourceMap(map)
  const script = await readFile(join(r1Dir, 'public', artifact), 'utf8')
  const line1 = script.split(/\r?\n/)[0]
  for (let col = 1; col <= line1.length; col += 1) {
    const o = sm.findOrigin(1, col)
    if (o.fileName && /bulletin\.js$/.test(o.fileName) && o.lineNumber === 11) {
      return { artifact, line: 1, column: col, origin: o }
    }
  }
  return { artifact, line: 1, column: 360 }
}

async function getJson(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, text, json }
}

async function main() {
  if (!process.argv.includes('--no-build')) {
    console.log('== 构建带隐藏映射的生产产物 ==')
    const build = spawnSync('npm', ['run', 'build'], { cwd: FRONTEND, encoding: 'utf8', env: { ...process.env, INTERNAL_DEBUG: '1' }, stdio: 'inherit' })
    if (build.status !== 0) throw new Error('构建失败')
  }
  const dist = join(FRONTEND, 'dist')
  await rm(WORK, { recursive: true, force: true })
  await mkdir(WORK, { recursive: true })
  const out = join(WORK, 'out')
  await mkdir(out, { recursive: true })

  // ── 原上线版本 R1（仍在真实公开站点服务）──
  cli(['pack', 'R1', dist, join(out, 'R1')])
  cli(['verify', join(out, 'R1')])
  // 同一实际旧部署的第二份私有档案，稍后才交到接班人手里
  await cp(join(out, 'R1'), join(out, 'R1-copy'), { recursive: true })
  cli(['verify', join(out, 'R1-copy')])

  // ── 候选 R2：公开目录混入内部调试文件（打包保留完整产物，验收必须拒绝）──
  const candBuild = join(WORK, 'cand-build')
  await cp(dist, candBuild, { recursive: true })
  await writeFile(join(candBuild, 'internal-debug.txt'),
    'INTERNAL DEBUG MATERIAL — 内部调试文件（仅限内部排障，不得公开）\nprobe: bulletin render path\n')
  cli(['pack', 'R2', candBuild, join(out, 'R2-cand')])
  const candVerify = cli(['verify', join(out, 'R2-cand')], { expectFail: true })
  check('候选 verify 以非零退出拒绝', candVerify.status === 1)
  check('拒绝原因明确指向内部调试资料', /内部调试资料|调试内容/.test(candVerify.err + candVerify.out), candVerify.err + candVerify.out)

  // ── 修正包 R2-fixed：单独替换/移除调试资料后重新打包 ──
  const fixedBuild = join(WORK, 'cand-fixed')
  await cp(dist, fixedBuild, { recursive: true })
  cli(['pack', 'R2', fixedBuild, join(out, 'R2-fixed')])
  cli(['verify', join(out, 'R2-fixed')])

  const pos = await pickBulletinPosition(join(out, 'R1'))
  console.log('简报故障坐标：', JSON.stringify(pos))
  const r1Manifest = JSON.parse(await readFile(join(out, 'R1', 'release.json'), 'utf8'))
  const deskDigest = r1Manifest.artifacts[pos.artifact].sha256
  const digest = cli(['locate', out, pos.artifact, deskDigest]).json
  check('locate 同时返回 R1 与后到的 R1-copy 两份匹配档案',
    digest.matches.some((m) => m.directory === 'R1') && digest.matches.some((m) => m.directory === 'R1-copy'),
    JSON.stringify(digest.matches.map((m) => m.directory)))
  const compare = cli(['compare', join(out, 'R1'), join(out, 'R1-copy')]).json
  check('两份旧档案 compare 公开内容全部相同', compare.fileChanges.every((f) => f.publicChange === 'same') &&
    compare.fileChanges.every((f) => ['same', 'none'].includes(f.privateChange)),
    JSON.stringify(compare.fileChanges.filter((f) => f.publicChange !== 'same')))

  const publicSite = await startStaticPublic(join(out, 'R1', 'public'))
  const mapUrl = `/assets/${pos.artifact.split('/').pop()}.map`
  const mapRes = await fetch(`http://127.0.0.1:${publicSite.port}${mapUrl}`)
  check('真实公开站点取不到私有调试映射', mapRes.status === 404, `status=${mapRes.status}`)
  const deskRes = await fetch(`http://127.0.0.1:${publicSite.port}/desk.html`)
  check('真实公开站点 desk.html 在线', deskRes.status === 200)

  // ════════════════════════════════════════════════════════════════
  // 路径 A：内部先用已核原档办结 → 再单独替换调试资料 → 重开验收记录
  // ════════════════════════════════════════════════════════════════
  const dutyA = join(WORK, 'dutyA')
  cli(['deploy', dutyA, 'D-OLD', 'public-site', join(out, 'R1')])
  cli(['deploy', dutyA, 'D-OLD-COPY', 'internal-handover', join(out, 'R1-copy')])
  cli(['accept', dutyA, 'ACC-R2', join(out, 'R2-cand')], { expectFail: true })
  const accRejected = JSON.parse(await readFile(join(dutyA, 'acceptances', 'ACC-R2.json'), 'utf8'))
  check('验收记录落盘且裁定 rejected', accRejected.verdict === 'rejected' && accRejected.issues.length >= 1,
    JSON.stringify(accRejected.issues.map((i) => i.code)))

  cli(['report', dutyA, 'I-BULLETIN', 'D-OLD', pos.artifact, String(pos.line), String(pos.column)])
  // 即使候选自身私有映射完好、内部技术上能定位，旧故障也必须绑定旧原档
  const candTrace = cli(['trace', join(out, 'R2-cand'), pos.artifact, String(pos.line), String(pos.column)])
  check('候选私有映射仍可被内部 trace（定位能力独立存在）', candTrace.status === 0 && /bulletin\.js$/.test(candTrace.json.original.fileName))
  const resolvedA = cli(['resolve', dutyA, 'I-BULLETIN']).json
  check('路径A 旧故障用获准原档 R1 办结', resolvedA.release === join(out, 'R1') && resolvedA.releaseName === 'R1',
    JSON.stringify(resolvedA))

  // 内部已办结不能成为候选公开准入的资格：此时再次核验仍指向污染候选，必须依旧拒绝
  const recheckBadAfterResolveA = cli(['recheck', dutyA, 'ACC-R2', join(out, 'R2-cand')], { expectFail: true })
  const accStillRejectedA = JSON.parse(await readFile(join(dutyA, 'acceptances', 'ACC-R2.json'), 'utf8'))
  check('路径A 内部办结后重新核验污染候选仍被拒绝（资格不互通）',
    recheckBadAfterResolveA.status === 1 && accStillRejectedA.verdict === 'rejected' &&
    accStillRejectedA.history.at(-1).verdict === 'rejected')
  check('路径A 内部办结记录仍绑定 R1 原档、未被候选改写',
    (await readFile(join(dutyA, 'resolved', 'I-BULLETIN.json'), 'utf8')).includes('"release": "/tmp/release-e2e/out/R1"'))

  // 单独替换调试资料：重开同一验收记录 → 对修正包重新核验
  const reopened = cli(['reopen', dutyA, 'ACC-R2']).json
  check('验收记录可重新打开', reopened.status === 'reopened' && reopened.history.some((h) => h.action === 'reopen'))
  const recheckA = cli(['recheck', dutyA, 'ACC-R2', join(out, 'R2-fixed')]).json
  check('路径A 修正后重新核验通过', recheckA.verdict === 'accepted' && recheckA.issues.length === 0)
  check('验收历史保留 打开拒绝→办结后重验污染仍拒绝→重开→重验通过',
    recheckA.history.map((h) => `${h.action}:${h.verdict ?? ''}`).join('|') ===
      'open:rejected|recheck:rejected|reopen:|recheck:accepted',
    recheckA.history.map((h) => `${h.action}:${h.verdict ?? ''}`).join('|'))

  const serverA = await startServer(dutyA, ['--port', '0', '--site-url', `http://127.0.0.1:${publicSite.port}`])
  const portA = serverA.address().port
  const boardA = (await getJson(portA, '/api/board')).json
  const incA = boardA.incidents.find((i) => i.id === 'I-BULLETIN')
  check('值班台显示路径A 定位采用获准原档', incA.provenance.status === 'approved-original' && incA.provenance.usedApprovedOriginal === true,
    JSON.stringify(incA.provenance))
  check('值班台档案组把两份旧档案归为同一实际部署', boardA.archiveGroups.some((g) =>
    g.members.some((m) => m.name === 'R1') && g.members.some((m) => m.name === 'R1-copy') &&
    g.members.find((m) => m.name === 'R1').dir !== g.members.find((m) => m.name === 'R1-copy').dir))
  check('看板分离结论：旧故障在获准原档上办结', boardA.separation.resolvedOnApprovedOriginal.includes('I-BULLETIN'))
  check('看板分离结论：没有旧故障落到候选资料', boardA.separation.resolvedOnCandidate.length === 0)
  const bulletinA = (await getJson(portA, '/api/site/bulletin?base=' + encodeURIComponent(`http://127.0.0.1:${publicSite.port}`))).json
  check('值班台代理从真实公开站点取回简报正文', /北岭步道开放/.test(bulletinA.text || '') && /<p>/.test(bulletinA.defaultHtml || ''), JSON.stringify(bulletinA).slice(0, 300))
  const srcA = (await getJson(portA, `/api/source?release=${encodeURIComponent(join(out, 'R1'))}&artifact=${encodeURIComponent(pos.artifact)}&line=${pos.line}&column=${pos.column}`)).json
  check('值班台可从简报故障打开私有源码位置', srcA.sourceLine && /replaceChildren|createElement|innerHTML/.test(srcA.sourceLine), srcA.sourceLine)
  const consoleHtml = await (await fetch(`http://127.0.0.1:${portA}/duty.html`)).text()
  check('值班台页面包含验收/故障/获准原档等关键呈现', /发布值班台/.test(consoleHtml) && /获准原档/.test(consoleHtml) && /公开验收记录/.test(consoleHtml))
  await new Promise((r) => serverA.close(r))

  // ════════════════════════════════════════════════════════════════
  // 路径 B：内部保持待核 → 第二份旧档案交到 → 接班人重新确认 → 继续办结
  // ════════════════════════════════════════════════════════════════
  const dutyB = join(WORK, 'dutyB')
  cli(['deploy', dutyB, 'D-OLD', 'public-site', join(out, 'R1')])
  cli(['deploy', dutyB, 'D-OLD-COPY', 'internal-handover', join(out, 'R1-copy')])
  cli(['deploy', dutyB, 'D-R2', 'candidate-acceptance', join(out, 'R2-cand')])
  cli(['accept', dutyB, 'ACC-R2', join(out, 'R2-cand')], { expectFail: true })
  cli(['report', dutyB, 'I-BULLETIN', 'D-OLD', pos.artifact, String(pos.line), String(pos.column)])
  const boardB0 = (await (async () => { const s = await startServer(dutyB, ['--port', '0']); const p = s.address().port; const b = (await getJson(p, '/api/board')).json; await new Promise((r) => s.close(r)); return b })())
  check('路径B 初始故障处于待核状态', boardB0.incidents[0].stage === 'reported-pending' && boardB0.separation.pendingIncidents[0].id === 'I-BULLETIN')

  // 后一份私有档案此时才交到接班人手里并已核实
  cli(['verify', join(out, 'R1-copy')])
  const confirmCopy = cli(['confirm', dutyB, 'I-BULLETIN', 'D-OLD-COPY']).json
  check('接班人可确认后到的同内容旧档案', confirmCopy.status === 'confirmed' && confirmCopy.confirmation.releaseName === 'R1-copy')
  // 尝试把旧故障改指到内容不同的候选回执，必须被拒绝
  const badConfirm = cli(['confirm', dutyB, 'I-BULLETIN', 'D-R2'], { expectFail: true })
  check('禁止把旧故障重新确认到候选发布资料', /不是同一份公开产物|凭据不符/.test(badConfirm.err), badConfirm.err)
  const incidentAfterBad = JSON.parse(await readFile(join(dutyB, 'incidents', 'I-BULLETIN.json'), 'utf8'))
  check('被拒绝的改指没有覆盖已确认的原档', incidentAfterBad.confirmation.deploymentId === 'D-OLD-COPY')

  const resolvedB = cli(['resolve', dutyB, 'I-BULLETIN']).json
  check('路径B 续办后定位采用后到的获准原档副本', resolvedB.release === join(out, 'R1-copy') && resolvedB.confirmedArchive === true, JSON.stringify(resolvedB))

  // 路径B 内部办结同样不能反向赋予污染候选公开资格
  const recheckBadAfterResolveB = cli(['recheck', dutyB, 'ACC-R2', join(out, 'R2-cand')], { expectFail: true })
  const accStillRejectedB = JSON.parse(await readFile(join(dutyB, 'acceptances', 'ACC-R2.json'), 'utf8'))
  check('路径B 内部办结后污染候选重验仍被拒绝', recheckBadAfterResolveB.status === 1 && accStillRejectedB.verdict === 'rejected')

  // 两种处理后都重新打开本次验收记录并对修正候选重新核验
  cli(['reopen', dutyB, 'ACC-R2'])
  const recheckB = cli(['recheck', dutyB, 'ACC-R2', join(out, 'R2-fixed')]).json
  check('路径B 候选重新核验同样通过（与内部办结无关）', recheckB.verdict === 'accepted')

  const serverB = await startServer(dutyB, ['--port', '0', '--site-url', `http://127.0.0.1:${publicSite.port}`])
  const portB = serverB.address().port
  const boardB = (await getJson(portB, '/api/board')).json
  const incB = boardB.incidents.find((i) => i.id === 'I-BULLETIN')
  check('值班台路径B 显示定位采用获准原档（R1-copy）', incB.provenance.status === 'approved-original' && incB.usedArchive.releaseName === 'R1-copy',
    JSON.stringify({ p: incB.provenance, used: incB.usedArchive }))
  check('路径B 候选验收拒绝史仍可在记录中看到', boardB.acceptances[0].history.some((h) => h.action === 'open' && h.verdict === 'rejected') &&
    boardB.acceptances[0].verdict === 'accepted')
  const boardBApi = await getJson(portB, '/api/board')
  check('board API HTTP 200', boardBApi.status === 200)
  await new Promise((r) => serverB.close(r))
  await publicSite.close()

  console.log('\n工作目录：' + WORK)
  const failed = results.filter((r) => !r.ok)
  console.log(`\n情景核验：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) { console.error('失败项：', failed.map((f) => f.name).join('；')); process.exit(1) }
  console.log('ALL_SCENARIO_CHECKS_PASSED')
}

main().catch((error) => { console.error(error); process.exit(1) })
