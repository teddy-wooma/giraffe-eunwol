'use strict'

/**
 * 대시보드 모드 배포 워크플로.
 *
 * - 관리자/개발자가 JAR를 업로드해 승인 요청
 * - 관리자가 승인하면 dist-mods에 파일을 배치하고 원격 distribution.json을 갱신
 * - 같은 Fabric mod id면 버전을 비교해 더 높은 버전만 업데이트
 * - 새 mod id면 배포 모듈을 신규 추가
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const AdmZip = require('adm-zip')
const semver = require('semver')

const PUBLIC_BASE = process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org'
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

function nowIso() {
    return new Date().toISOString()
}

function ensureTables(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS mod_submissions (
            id TEXT PRIMARY KEY,
            mod_id TEXT NOT NULL,
            name TEXT,
            version TEXT NOT NULL,
            filename TEXT NOT NULL,
            storage_path TEXT NOT NULL,
            size INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            md5 TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            action TEXT,
            target_filename TEXT,
            target_url TEXT,
            previous_version TEXT,
            submitted_by_id TEXT,
            submitted_by_name TEXT,
            submitted_at TEXT NOT NULL,
            reviewed_by_id TEXT,
            reviewed_by_name TEXT,
            reviewed_at TEXT,
            note TEXT,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_mod_submissions_status ON mod_submissions(status, submitted_at);
        CREATE INDEX IF NOT EXISTS idx_mod_submissions_mod ON mod_submissions(mod_id, version);
    `)
}

function safePart(value) {
    const result = String(value || '').trim().replace(/[^A-Za-z0-9._+-]+/g, '-').replace(/^-+|-+$/g, '')
    return result || 'mod'
}

function compareVersions(a, b) {
    const av = semver.valid(String(a || '')) || (semver.coerce(String(a || '')) || {}).version
    const bv = semver.valid(String(b || '')) || (semver.coerce(String(b || '')) || {}).version
    if (av && bv) return semver.compare(av, bv)
    return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true })
}

function readFabricMeta(buffer) {
    let zip
    try {
        zip = new AdmZip(buffer)
    } catch (_) {
        throw new Error('JAR 파일을 읽을 수 없습니다.')
    }
    const entry = zip.getEntry('fabric.mod.json')
    if (!entry) throw new Error('Fabric 모드가 아닙니다. fabric.mod.json이 없습니다.')
    let meta
    try {
        meta = JSON.parse(entry.getData().toString('utf8'))
    } catch (_) {
        throw new Error('fabric.mod.json 형식이 올바르지 않습니다.')
    }
    const modId = String(meta.id || '').trim()
    const version = String(meta.version || '').trim()
    const name = String(meta.name || modId).trim()
    if (!modId || !version) throw new Error('fabric.mod.json에 id 또는 version이 없습니다.')
    return { modId, version, name, meta }
}

function createModDeploy({ db, config, audit }) {
    ensureTables(db)

    const distributionPath = config.launcherDistributionPath || '/var/www/eunwol/launcher/distribution.json'
    const distModsDir = config.distModsDir || '/var/www/eunwol/dist-mods'
    const uploadDir = config.modUploadDir || '/var/lib/eunwol/mod-uploads'
    fs.mkdirSync(uploadDir, { recursive: true })

    function readDistribution() {
        const raw = fs.readFileSync(distributionPath, 'utf8')
        const distribution = JSON.parse(raw)
        const server = distribution && distribution.servers && distribution.servers[0]
        if (!server || !Array.isArray(server.modules)) {
            throw new Error('distribution.json의 서버 모듈 목록을 찾을 수 없습니다.')
        }
        return { distribution, server }
    }

    function moduleVersion(module, modId) {
        if (!module) return null
        if (module.version != null && String(module.version).trim() !== '') return String(module.version).trim()
        const id = String(module.id || '')
        const prefix = `generated:${modId}:`
        if (id.startsWith(prefix)) return id.slice(prefix.length)
        return null
    }

    function findModule(server, modId) {
        const modules = server.modules || []
        return modules.find((module) => {
            if (module && module.modId === modId) return true
            const id = String((module && module.id) || '')
            return id === `generated:${modId}` || id.startsWith(`generated:${modId}:`)
        }) || null
    }

    function currentModuleInfo(server, modId) {
        const module = findModule(server, modId)
        return {
            exists: module != null,
            version: moduleVersion(module, modId),
            name: module ? String(module.name || module.id || '') : null
        }
    }

    function jsonSubmission(row, server) {
        const current = server ? currentModuleInfo(server, row.mod_id) : { exists: false, version: null, name: null }
        return {
            id: row.id,
            modId: row.mod_id,
            name: row.name,
            version: row.version,
            filename: row.filename,
            size: Number(row.size),
            sha256: row.sha256,
            md5: row.md5,
            status: row.status,
            action: row.action,
            targetFilename: row.target_filename,
            targetUrl: row.target_url,
            previousVersion: row.previous_version,
            submittedBy: { id: row.submitted_by_id, name: row.submitted_by_name },
            submittedAt: row.submitted_at,
            reviewedBy: row.reviewed_by_id ? { id: row.reviewed_by_id, name: row.reviewed_by_name } : null,
            reviewedAt: row.reviewed_at || null,
            note: row.note || null,
            error: row.error || null,
            currentVersion: current.version,
            currentName: current.name,
            isUpdate: current.exists
        }
    }

    function list(me) {
        const admin = me.isAdmin !== false
        let rows
        if (admin) {
            rows = db.prepare('SELECT * FROM mod_submissions ORDER BY submitted_at DESC, id DESC').all()
        } else {
            rows = db.prepare('SELECT * FROM mod_submissions WHERE submitted_by_id = ? ORDER BY submitted_at DESC, id DESC').all(me.sub)
        }
        let server = null
        try {
            server = readDistribution().server
        } catch (err) {
            console.error('[mod-deploy] distribution 읽기 실패:', err.message)
        }
        const submissions = rows.map((row) => jsonSubmission(row, server))
        return {
            ok: true,
            submissions,
            pendingCount: submissions.filter((item) => item.status === 'pending').length,
            canApprove: admin,
            distributionError: server == null ? 'distribution.json을 읽을 수 없습니다.' : null
        }
    }

    function upload(me, body) {
        const filename = String((body && body.filename) || '').trim()
        const contentBase64 = String((body && body.contentBase64) || '').trim()
        if (!filename || !filename.toLowerCase().endsWith('.jar')) {
            return { status: 400, payload: { ok: false, error: 'JAR 파일만 업로드할 수 있습니다.' } }
        }
        if (!contentBase64) return { status: 400, payload: { ok: false, error: '파일 내용이 없습니다.' } }

        let buffer
        try {
            buffer = Buffer.from(contentBase64, 'base64')
        } catch (_) {
            return { status: 400, payload: { ok: false, error: '파일 인코딩이 올바르지 않습니다.' } }
        }
        if (buffer.length === 0) return { status: 400, payload: { ok: false, error: '빈 파일입니다.' } }
        if (buffer.length > MAX_UPLOAD_BYTES) {
            return { status: 413, payload: { ok: false, error: '파일이 너무 큽니다. 최대 25MB입니다.' } }
        }

        let meta
        try {
            meta = readFabricMeta(buffer)
        } catch (err) {
            return { status: 400, payload: { ok: false, error: err.message } }
        }
        if (meta.modId.length > 128 || meta.version.length > 128) {
            return { status: 400, payload: { ok: false, error: '모드 ID 또는 버전이 너무 깁니다.' } }
        }

        const duplicate = db.prepare(
            `SELECT id FROM mod_submissions
             WHERE mod_id = ? AND version = ? AND status IN ('pending', 'failed')
             LIMIT 1`
        ).get(meta.modId, meta.version)
        if (duplicate) {
            return { status: 409, payload: { ok: false, error: '같은 모드/버전의 승인 대기 또는 실패 요청이 이미 있습니다.', submissionId: duplicate.id } }
        }

        const id = `modreq_${crypto.randomUUID()}`
        const storagePath = path.join(uploadDir, `${id}.jar`)
        fs.writeFileSync(storagePath, buffer)
        const now = nowIso()
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
        const md5 = crypto.createHash('md5').update(buffer).digest('hex')
        db.prepare(`INSERT INTO mod_submissions
            (id, mod_id, name, version, filename, storage_path, size, sha256, md5, status,
             submitted_by_id, submitted_by_name, submitted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(id, meta.modId, meta.name, meta.version, filename, storagePath, buffer.length, sha256, md5, me.sub, me.name, now)

        if (typeof audit === 'function') {
            audit(me.name, 'mod_submission_create', null, { submissionId: id, modId: meta.modId, version: meta.version })
        }
        const row = db.prepare('SELECT * FROM mod_submissions WHERE id = ?').get(id)
        return { status: 201, payload: { ok: true, submission: jsonSubmission(row, null) } }
    }

    function reject(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 거절할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM mod_submissions WHERE id = ?').get(String(id || ''))
        if (row == null) return { status: 404, payload: { ok: false, error: '승인 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) {
            return { status: 409, payload: { ok: false, error: '대기 중인 요청만 거절할 수 있습니다.' } }
        }
        const now = nowIso()
        db.prepare(`UPDATE mod_submissions
            SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL
            WHERE id = ?`).run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
        if (typeof audit === 'function') {
            audit(me.name, 'mod_submission_reject', null, { submissionId: row.id, modId: row.mod_id, version: row.version })
        }
        const updated = db.prepare('SELECT * FROM mod_submissions WHERE id = ?').get(row.id)
        return { status: 200, payload: { ok: true, submission: jsonSubmission(updated, null) } }
    }

    function approve(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 승인할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM mod_submissions WHERE id = ?').get(String(id || ''))
        if (row == null) return { status: 404, payload: { ok: false, error: '승인 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) {
            return { status: 409, payload: { ok: false, error: '대기 중이거나 실패한 요청만 승인할 수 있습니다.' } }
        }

        let distribution
        let server
        try {
            const current = readDistribution()
            distribution = current.distribution
            server = current.server
        } catch (err) {
            return { status: 500, payload: { ok: false, error: err.message } }
        }

        const existing = findModule(server, row.mod_id)
        const previousVersion = moduleVersion(existing, row.mod_id)
        if (existing && previousVersion) {
            const cmp = compareVersions(row.version, previousVersion)
            if (cmp <= 0) {
                const message = cmp === 0
                    ? `이미 같은 버전(${previousVersion})이 배포되어 있습니다.`
                    : `새 버전(${row.version})이 현재 배포 버전(${previousVersion})보다 낮습니다.`
                return { status: 409, payload: { ok: false, error: message, currentVersion: previousVersion } }
            }
        }

        const sourcePath = row.storage_path
        if (!fs.existsSync(sourcePath)) {
            return { status: 500, payload: { ok: false, error: '업로드 파일을 찾을 수 없습니다.' } }
        }

        const safeId = safePart(row.mod_id)
        const safeVersion = safePart(row.version)
        let targetFilename = `${safeId}-${safeVersion}.jar`
        let targetPath = path.join(distModsDir, targetFilename)
        if (fs.existsSync(targetPath)) {
            targetFilename = `${safeId}-${safeVersion}-${Date.now()}.jar`
            targetPath = path.join(distModsDir, targetFilename)
        }
        const targetUrl = `${PUBLIC_BASE.replace(/\/+$/, '')}/dist-mods/${encodeURIComponent(targetFilename)}`

        try {
            fs.mkdirSync(distModsDir, { recursive: true })
            fs.copyFileSync(sourcePath, targetPath)

            const nextModule = {
                ...(existing || {}),
                id: `generated:${row.mod_id}:${row.version}`,
                name: `${row.name || row.mod_id} ${row.version}`,
                type: 'FabricMod',
                modId: row.mod_id,
                version: row.version,
                artifact: {
                    size: Number(row.size),
                    MD5: row.md5,
                    url: targetUrl
                }
            }
            if (existing) {
                const index = server.modules.indexOf(existing)
                server.modules[index] = nextModule
            } else {
                server.modules.push(nextModule)
            }

            const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
            const backupPath = `${distributionPath}.bak-${stamp}`
            fs.copyFileSync(distributionPath, backupPath)
            const tempPath = `${distributionPath}.tmp-${process.pid}-${Date.now()}`
            fs.writeFileSync(tempPath, JSON.stringify(distribution, null, 2) + '\n', 'utf8')
            fs.renameSync(tempPath, distributionPath)

            const now = nowIso()
            db.prepare(`UPDATE mod_submissions
                SET status = 'approved', action = ?, target_filename = ?, target_url = ?, previous_version = ?,
                    reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL
                WHERE id = ?`).run(
                existing ? 'update' : 'add', targetFilename, targetUrl, previousVersion,
                me.sub, me.name, now, String(note || '').trim() || null, row.id
            )
            if (typeof audit === 'function') {
                audit(me.name, existing ? 'mod_submission_approve_update' : 'mod_submission_approve_add', null, {
                    submissionId: row.id,
                    modId: row.mod_id,
                    version: row.version,
                    previousVersion,
                    targetFilename,
                    backupPath
                })
            }
            const updated = db.prepare('SELECT * FROM mod_submissions WHERE id = ?').get(row.id)
            return {
                status: 200,
                payload: {
                    ok: true,
                    submission: jsonSubmission(updated, server),
                    action: existing ? 'update' : 'add',
                    previousVersion
                }
            }
        } catch (err) {
            const now = nowIso()
            db.prepare(`UPDATE mod_submissions
                SET status = 'failed', error = ?, reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?
                WHERE id = ?`).run(String(err.message || err), me.sub, me.name, now, String(note || '').trim() || null, row.id)
            if (typeof audit === 'function') {
                audit(me.name, 'mod_submission_deploy_failed', null, { submissionId: row.id, error: String(err.message || err) })
            }
            return { status: 500, payload: { ok: false, error: '배포에 실패했습니다: ' + String(err.message || err) } }
        }
    }

    return { list, upload, approve, reject }
}

module.exports = { createModDeploy }
