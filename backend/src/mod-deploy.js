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
const zlib = require('node:zlib')

const PUBLIC_BASE = process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org'
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
const SECURE_NAMES = {
    'actionbar': '은월코어 액션바',
    'chat': '은월코어 채팅',
    'container-summary': '은월코어 컨테이너 요약',
    'core': '은월코어 코어',
    'emotecraft': 'Emotecraft',
    'giraffe-assets': 'Giraffe Assets',
    'giraffe-clientinfo': 'Giraffe ClientInfo',
    'loreextractor': '은월코어 로어 추출기',
    'mcef-modern': 'MCEF Modern',
    'minimap-icons': '은월코어 미니맵 아이콘',
    'player-animation-library': 'Player Animation Library',
    'probe': '은월코어 프로브',
    'quitefishing': 'QuiteFishing',
    'telemetry': '은월코어 텔레메트리',
    'timer': '은월코어 타이머',
    'trigger': '은월코어 트리거'
}
const SECURE_FILE_PREFIXES = {
    'actionbar': 'eunwolcore-actionbar-',
    'chat': 'eunwolcore-chat-',
    'container-summary': 'eunwolcore-summary-',
    'core': 'eunwolcore-core-',
    'emotecraft': 'emotecraft-',
    'giraffe-assets': 'giraffe-assets-',
    'giraffe-clientinfo': 'giraffe-clientinfo-',
    'loreextractor': 'eunwolcore-loreextractor-',
    'mcef-modern': 'mcef-modern-',
    'minimap-icons': 'eunwolcore-minimap-icons-',
    'player-animation-library': 'PlayerAnimationLib',
    'probe': 'eunwolcore-probe-',
    'quitefishing': 'QuiteFishing-',
    'telemetry': 'eunwolcore-telemetry-',
    'timer': 'eunwolcore-timer-',
    'trigger': 'eunwolcore-trigger-'
}

function nowIso() {
    return new Date().toISOString()
}

function ensureTables(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS mod_submissions (
            id TEXT PRIMARY KEY,
            mod_id TEXT NOT NULL,
            jar_mod_id TEXT,
            name TEXT,
            version TEXT NOT NULL,
            filename TEXT NOT NULL,
            storage_path TEXT NOT NULL,
            size INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            md5 TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            mode TEXT,
            description TEXT,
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

        CREATE TABLE IF NOT EXISTS mod_delete_requests (
            id TEXT PRIMARY KEY,
            module_id TEXT NOT NULL,
            mod_id TEXT,
            name TEXT,
            version TEXT,
            reason TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            requested_by_id TEXT,
            requested_by_name TEXT,
            requested_at TEXT NOT NULL,
            reviewed_by_id TEXT,
            reviewed_by_name TEXT,
            reviewed_at TEXT,
            note TEXT,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_mod_delete_status ON mod_delete_requests(status, requested_at);
        CREATE INDEX IF NOT EXISTS idx_mod_delete_module ON mod_delete_requests(module_id);

        CREATE TABLE IF NOT EXISTS mod_rollback_requests (
            id TEXT PRIMARY KEY,
            mod_id TEXT NOT NULL,
            name TEXT,
            from_version TEXT,
            target_version TEXT NOT NULL,
            target_filename TEXT,
            target_url TEXT,
            target_size INTEGER,
            target_md5 TEXT,
            reason TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            requested_by_id TEXT,
            requested_by_name TEXT,
            requested_at TEXT NOT NULL,
            reviewed_by_id TEXT,
            reviewed_by_name TEXT,
            reviewed_at TEXT,
            note TEXT,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_mod_rollback_status ON mod_rollback_requests(status, requested_at);
        CREATE INDEX IF NOT EXISTS idx_mod_rollback_mod ON mod_rollback_requests(mod_id, target_version);

        CREATE TABLE IF NOT EXISTS secure_mod_updates (
            id TEXT PRIMARY KEY,
            secure_id TEXT NOT NULL,
            name TEXT,
            version TEXT,
            previous_version TEXT,
            description TEXT,
            filename TEXT,
            updated_by_id TEXT,
            updated_by_name TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_secure_mod_updates_id ON secure_mod_updates(secure_id, updated_at);

        CREATE TABLE IF NOT EXISTS secure_update_requests (
            id TEXT PRIMARY KEY,
            secure_id TEXT NOT NULL,
            name TEXT,
            version TEXT NOT NULL,
            filename TEXT NOT NULL,
            storage_path TEXT NOT NULL,
            size INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            md5 TEXT NOT NULL,
            description TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            submitted_by_id TEXT,
            submitted_by_name TEXT,
            submitted_at TEXT NOT NULL,
            reviewed_by_id TEXT,
            reviewed_by_name TEXT,
            reviewed_at TEXT,
            note TEXT,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_secure_update_status ON secure_update_requests(status, submitted_at);

        CREATE TABLE IF NOT EXISTS secure_rollback_requests (
            id TEXT PRIMARY KEY,
            secure_id TEXT NOT NULL,
            name TEXT,
            from_version TEXT,
            target_version TEXT NOT NULL,
            target_file TEXT NOT NULL,
            reason TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            requested_by_id TEXT,
            requested_by_name TEXT,
            requested_at TEXT NOT NULL,
            reviewed_by_id TEXT,
            reviewed_by_name TEXT,
            reviewed_at TEXT,
            note TEXT,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_secure_rollback_status ON secure_rollback_requests(status, requested_at);
    `)
    // 기존 DB에 새 컬럼을 추가한다.
    for (const [column, type] of [['mode', 'TEXT'], ['description', 'TEXT'], ['jar_mod_id', 'TEXT']]) {
        try {
            db.exec(`ALTER TABLE mod_submissions ADD COLUMN ${column} ${type}`)
        } catch (_) { /* already exists */ }
    }
}

function safePart(value) {
    const result = String(value || '').trim().replace(/[^A-Za-z0-9._+-]+/g, '-').replace(/^-+|-+$/g, '')
    return result || 'mod'
}

function parseVersion(value) {
    const raw = String(value || '').trim().replace(/^v/i, '')
    const withoutBuild = raw.split('+')[0]
    const dash = withoutBuild.indexOf('-')
    const core = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild
    const pre = dash >= 0 ? withoutBuild.slice(dash + 1) : ''
    return {
        nums: core.split(/[._]/).map((part) => {
            const n = Number.parseInt(part, 10)
            return Number.isFinite(n) ? n : 0
        }),
        pre
    }
}

function compareVersions(a, b) {
    const av = parseVersion(a)
    const bv = parseVersion(b)
    const length = Math.max(av.nums.length, bv.nums.length)
    for (let i = 0; i < length; i += 1) {
        const x = av.nums[i] || 0
        const y = bv.nums[i] || 0
        if (x !== y) return x < y ? -1 : 1
    }
    if (av.pre === bv.pre) return 0
    if (!av.pre) return 1
    if (!bv.pre) return -1
    const ap = av.pre.split('.')
    const bp = bv.pre.split('.')
    const count = Math.max(ap.length, bp.length)
    for (let i = 0; i < count; i += 1) {
        const x = ap[i]
        const y = bp[i]
        if (x === y) continue
        if (x == null) return -1
        if (y == null) return 1
        const xn = /^\d+$/.test(x)
        const yn = /^\d+$/.test(y)
        if (xn && yn) return Number(x) < Number(y) ? -1 : 1
        if (xn !== yn) return xn ? -1 : 1
        return x < y ? -1 : 1
    }
    return 0
}

function readZipEntry(buffer, wantedName) {
    let eocd = -1
    const min = Math.max(0, buffer.length - 22 - 65535)
    for (let i = buffer.length - 22; i >= min; i -= 1) {
        if (buffer.readUInt32LE(i) === 0x06054b50) {
            eocd = i
            break
        }
    }
    if (eocd < 0) throw new Error('JAR 파일을 읽을 수 없습니다.')
    const entries = buffer.readUInt16LE(eocd + 10)
    const cdOffset = buffer.readUInt32LE(eocd + 16)
    let cursor = cdOffset
    for (let i = 0; i < entries; i += 1) {
        if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) break
        const method = buffer.readUInt16LE(cursor + 10)
        const compressedSize = buffer.readUInt32LE(cursor + 20)
        const nameLength = buffer.readUInt16LE(cursor + 28)
        const extraLength = buffer.readUInt16LE(cursor + 30)
        const commentLength = buffer.readUInt16LE(cursor + 32)
        const localOffset = buffer.readUInt32LE(cursor + 42)
        const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
        if (name === wantedName) {
            if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
                throw new Error('JAR 파일의 로컬 헤더가 올바르지 않습니다.')
            }
            const localNameLength = buffer.readUInt16LE(localOffset + 26)
            const localExtraLength = buffer.readUInt16LE(localOffset + 28)
            const dataStart = localOffset + 30 + localNameLength + localExtraLength
            const data = buffer.subarray(dataStart, dataStart + compressedSize)
            if (method === 0) return data
            if (method === 8) return zlib.inflateRawSync(data)
            throw new Error('지원하지 않는 JAR 압축 방식입니다.')
        }
        cursor += 46 + nameLength + extraLength + commentLength
    }
    throw new Error(`JAR에서 ${wantedName}을 찾을 수 없습니다.`)
}

function readFabricMeta(buffer) {
    let meta
    try {
        meta = JSON.parse(readZipEntry(buffer, 'fabric.mod.json').toString('utf8'))
    } catch (err) {
        if (err && err.message && err.message.includes('fabric.mod.json')) throw err
        throw new Error('Fabric 모드가 아닙니다. fabric.mod.json을 읽을 수 없습니다.')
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
    const secureManifestPath = config.secureModsManifestPath || '/var/www/eunwol/secure-mods/manifest.json'
    fs.mkdirSync(uploadDir, { recursive: true })

    function readDistribution() {
        const raw = fs.readFileSync(distributionPath, 'utf8')
        const distribution = JSON.parse(raw)
        const server = distribution && distribution.servers && distribution.servers[0]
        if (!server || !Array.isArray(server.modules)) {
            throw new Error('distribution.json의 서버 모듈 목록을 찾을 수 없습니다.')
        }
        return { distribution, server, mtime: fs.statSync(distributionPath).mtime.toISOString() }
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
        const modules = [...(server.modules || []), ...(server.disabledModules || [])]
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

    function installedVersion(module) {
        if (!module) return null
        if (module.version != null && String(module.version).trim() !== '') return String(module.version).trim()
        const id = String(module.id || '')
        const parts = id.split(':')
        if (id.startsWith('generated:') && parts.length >= 3) return parts.slice(2).join(':')
        if (parts.length >= 2) return parts[parts.length - 1]
        const url = String((module.artifact && module.artifact.url) || '')
        const match = url.match(/-([0-9][A-Za-z0-9._+-]*?)(?:-[A-Za-z0-9]+)?\.jar(?:$|\?)/)
        return match ? match[1] : null
    }

    function installedName(module) {
        const full = String((module && (module.name || module.id)) || 'unknown')
        const version = installedVersion(module)
        if (!version) return full
        for (const suffix of [version, version.split('+')[0]]) {
            if (suffix && full.endsWith(' ' + suffix)) return full.slice(0, -(suffix.length + 1)).trim()
        }
        // "Litematica 0.28.8" / version "26.2-0.28.8"처럼 마지막 조각이 버전과 맞는 경우
        const match = full.match(/^(.*\S)\s+([0-9][A-Za-z0-9._+-]*)$/)
        if (match && version.endsWith(match[2])) return match[1].trim()
        return full
    }

    function installedModId(module) {
        if (module.modId) return String(module.modId)
        const id = String(module.id || '')
        if (id.startsWith('generated:')) return id.split(':')[1] || id
        return id
    }

    function moduleUpdatedAt(module, distributionMtime) {
        if (module.updatedAt) return String(module.updatedAt)
        const url = String((module.artifact && module.artifact.url) || '')
        if (url.includes('/dist-mods/')) {
            try {
                const name = decodeURIComponent(url.split('/dist-mods/')[1].split('?')[0])
                return fs.statSync(path.join(distModsDir, name)).mtime.toISOString()
            } catch (_) { /* fall through */ }
        }
        return distributionMtime
    }

    function installedModuleView(module, distributionMtime, enabled = true) {
        const url = String((module.artifact && module.artifact.url) || '')
        const modId = installedModId(module)
        return {
            moduleId: String(module.id || module.name || modId),
            modId,
            jarModId: String(module.jarModId || modId),
            name: installedName(module),
            fullName: String(module.name || module.id || modId),
            version: installedVersion(module),
            type: module.type || 'FabricMod',
            source: url.includes('/dist-mods/') ? 'custom' : 'external',
            secure: false,
            enabled: enabled !== false,
            deletable: true,
            url,
            updatedAt: moduleUpdatedAt(module, distributionMtime)
        }
    }

    function secureVersion(jar) {
        const base = String(jar || '').replace(/\.enc$/i, '').replace(/\.jar$/i, '').replace(/-[0-9a-f]{10,}$/i, '')
        const match = base.match(/-(\d+\.\d+(?:\.\d+)*(?:[+.-][A-Za-z0-9._-]+)*)$/)
        return match ? match[1] : base
    }

    function secureEntryVersion(entry) {
        if (entry && entry.version) return String(entry.version)
        return secureVersion(entry && (entry.jar || entry.file))
    }

    function secureModules() {
        try {
            const manifest = JSON.parse(fs.readFileSync(secureManifestPath, 'utf8'))
            const files = Array.isArray(manifest.files) ? manifest.files : []
            const fallbackDate = fs.statSync(secureManifestPath).mtime.toISOString()
            const updatedAt = manifest.generatedAt || fallbackDate
            return files.map((file) => {
                const id = String(file.id || file.file || file.jar || 'secure')
                const version = secureEntryVersion(file)
                return {
                    moduleId: `secure:${id}`,
                    modId: `secure:${id}`,
                    name: SECURE_NAMES[id] || id,
                    fullName: `${SECURE_NAMES[id] || id} ${version}`,
                    version,
                    type: 'FabricMod',
                    source: 'secure',
                    secure: true,
                    enabled: file.disabled !== true,
                    deletable: false,
                    url: null,
                    updatedAt: file.updatedAt || updatedAt
                }
            })
        } catch (err) {
            console.error('[mod-deploy] 보안 모드 manifest 읽기 실패:', err.message)
            return []
        }
    }

    function secureEncrypt(plain, key) {
        const nonce = crypto.randomBytes(12)
        const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
        const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
        return Buffer.concat([Buffer.from('EUNWOLM1', 'ascii'), nonce, cipher.getAuthTag(), encrypted])
    }

    function secureDecrypt(payload, key) {
        const nonce = payload.subarray(8, 20)
        const tag = payload.subarray(20, 36)
        const body = payload.subarray(36)
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(body), decipher.final()])
    }

    function writeSecureManifest(manifest, key) {
        const manifestPath = secureManifestPath
        const signaturePath = path.join(path.dirname(secureManifestPath), 'manifest.sig')
        const text = JSON.stringify(manifest, null, 2)
        const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
        fs.copyFileSync(manifestPath, `${manifestPath}.bak-${stamp}`)
        if (fs.existsSync(signaturePath)) fs.copyFileSync(signaturePath, `${signaturePath}.bak-${stamp}`)
        fs.writeFileSync(`${manifestPath}.tmp`, text)
        fs.renameSync(`${manifestPath}.tmp`, manifestPath)
        const signature = crypto.createHmac('sha256', key).update(text).digest('hex')
        fs.writeFileSync(`${signaturePath}.tmp`, signature)
        fs.renameSync(`${signaturePath}.tmp`, signaturePath)
    }

    function secureHistory(secureId) {
        let manifest
        try { manifest = JSON.parse(fs.readFileSync(secureManifestPath, 'utf8')) } catch (err) {
            return { status: 500, payload: { ok: false, error: '보안 모드 manifest를 읽을 수 없습니다: ' + err.message } }
        }
        const target = (manifest.files || []).find((item) => item.id === secureId)
        if (!target) return { status: 404, payload: { ok: false, error: '보안 모드를 찾을 수 없습니다.' } }
        const currentVersion = secureEntryVersion(target)
        const name = SECURE_NAMES[secureId] || target.id
        const versions = new Map()
        const get = (version) => {
            if (!versions.has(version)) versions.set(version, {
                version, current: version === currentVersion, available: false, filename: null,
                note: null, description: null, committedAt: null, rollbackable: false
            })
            return versions.get(version)
        }
        const dir = path.dirname(secureManifestPath)
        const prefix = SECURE_FILE_PREFIXES[secureId]
        let files = []
        try { files = fs.readdirSync(dir).filter((file) => file.endsWith('.jar.enc')) } catch (_) { files = [] }
        for (const file of files) {
            if (!prefix || !file.startsWith(prefix)) continue
            const version = secureVersion(file)
            if (!version) continue
            const entry = get(version)
            const stat = fs.statSync(path.join(dir, file))
            if (!entry.filename || stat.mtimeMs > (entry.mtime || 0)) {
                entry.filename = file
                entry.mtime = stat.mtimeMs
                entry.available = true
                entry.committedAt = stat.mtime.toISOString()
            }
        }
        const currentEntry = get(currentVersion)
        currentEntry.current = true
        currentEntry.available = true
        currentEntry.filename = target.file
        currentEntry.committedAt = target.updatedAt || manifest.generatedAt || currentEntry.committedAt
        for (const update of db.prepare('SELECT * FROM secure_mod_updates WHERE secure_id = ? ORDER BY updated_at ASC').all(secureId)) {
            const entry = get(update.version)
            entry.description = update.description || entry.description
            entry.note = update.description || entry.note
            entry.committedAt = update.updated_at || entry.committedAt
        }
        const list = Array.from(versions.values())
            .map((item) => ({
                ...item,
                rollbackable: item.available && !item.current && (!currentVersion || compareVersions(item.version, currentVersion) < 0)
            }))
            .sort((a, b) => compareVersions(b.version, a.version))
        return { status: 200, payload: { ok: true, secure: true, secureId, modId: `secure:${secureId}`, name, currentVersion, versions: list } }
    }

    function secureUpdateRequest(me, body) {
        const secureId = String((body && body.secureId) || '').trim()
        const filename = String((body && body.filename) || '').trim()
        const description = String((body && body.description) || '').trim()
        const contentBase64 = String((body && body.contentBase64) || '').trim()
        if (!secureId || !filename.toLowerCase().endsWith('.jar') || !contentBase64) {
            return { status: 400, payload: { ok: false, error: '보안 모드, JAR 파일, 파일 내용이 필요합니다.' } }
        }
        if (!description) return { status: 400, payload: { ok: false, error: '보안 모드 업데이트 내용을 입력해야 합니다.' } }
        if (description.length > 2000) return { status: 400, payload: { ok: false, error: '입력 내용은 2000자 이하로 작성해 주세요.' } }
        let buffer
        try { buffer = Buffer.from(contentBase64, 'base64') } catch (_) { return { status: 400, payload: { ok: false, error: '파일 인코딩이 올바르지 않습니다.' } } }
        if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) return { status: 400, payload: { ok: false, error: '파일 크기가 올바르지 않습니다.' } }
        let meta
        try { meta = readFabricMeta(buffer) } catch (err) { return { status: 400, payload: { ok: false, error: err.message } } }
        let manifest
        try { manifest = JSON.parse(fs.readFileSync(secureManifestPath, 'utf8')) } catch (err) {
            return { status: 500, payload: { ok: false, error: '보안 모드 manifest를 읽을 수 없습니다: ' + err.message } }
        }
        const target = (manifest.files || []).find((item) => item.id === secureId)
        if (!target) return { status: 404, payload: { ok: false, error: '보안 모드를 찾을 수 없습니다.' } }
        const previousVersion = secureEntryVersion(target)
        if (previousVersion && compareVersions(meta.version, previousVersion) <= 0) {
            return { status: 409, payload: { ok: false, error: `새 버전(${meta.version})이 현재 보안 모드 버전(${previousVersion})보다 높아야 합니다.` } }
        }
        const duplicate = db.prepare(
            `SELECT id FROM secure_update_requests WHERE secure_id = ? AND version = ? AND status IN ('pending', 'failed') LIMIT 1`
        ).get(secureId, meta.version)
        if (duplicate) return { status: 409, payload: { ok: false, error: '같은 보안 모드/버전의 승인 대기 요청이 이미 있습니다.', requestId: duplicate.id } }
        const id = `secureupdate_${crypto.randomUUID()}`
        const storagePath = path.join(uploadDir, `${id}.jar`)
        fs.writeFileSync(storagePath, buffer)
        const now = nowIso()
        db.prepare(`INSERT INTO secure_update_requests
            (id, secure_id, name, version, filename, storage_path, size, sha256, md5, description, status,
             submitted_by_id, submitted_by_name, submitted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(id, secureId, meta.name || secureId, meta.version, filename, storagePath, buffer.length,
                crypto.createHash('sha256').update(buffer).digest('hex'), crypto.createHash('md5').update(buffer).digest('hex'),
                description, me.sub, me.name, now)
        if (typeof audit === 'function') audit(me.name, 'secure_update_request_create', null, { requestId: id, secureId, version: meta.version, description })
        const row = db.prepare('SELECT * FROM secure_update_requests WHERE id = ?').get(id)
        return { status: 201, payload: { ok: true, request: jsonSecureUpdateRequest(row) } }
    }

    function jsonSecureUpdateRequest(row) {
        return {
            id: row.id,
            secureId: row.secure_id,
            name: row.name,
            version: row.version,
            filename: row.filename,
            size: Number(row.size),
            sha256: row.sha256,
            description: row.description,
            status: row.status,
            submittedBy: { id: row.submitted_by_id, name: row.submitted_by_name },
            submittedAt: row.submitted_at,
            reviewedBy: row.reviewed_by_id ? { id: row.reviewed_by_id, name: row.reviewed_by_name } : null,
            reviewedAt: row.reviewed_at || null,
            note: row.note || null,
            error: row.error || null
        }
    }

    function listSecureUpdates(me) {
        const rows = me.isAdmin === false
            ? db.prepare('SELECT * FROM secure_update_requests WHERE submitted_by_id = ? ORDER BY submitted_at DESC').all(me.sub)
            : db.prepare('SELECT * FROM secure_update_requests ORDER BY submitted_at DESC').all()
        return { ok: true, requests: rows.map(jsonSecureUpdateRequest), pendingCount: rows.filter((row) => row.status === 'pending').length }
    }

    function rejectSecureUpdate(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 거절할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM secure_update_requests WHERE id = ?').get(String(id || ''))
        if (!row) return { status: 404, payload: { ok: false, error: '보안 모드 업데이트 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) return { status: 409, payload: { ok: false, error: '대기 중인 요청만 거절할 수 있습니다.' } }
        const now = nowIso()
        db.prepare(`UPDATE secure_update_requests SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL WHERE id = ?`)
            .run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
        if (typeof audit === 'function') audit(me.name, 'secure_update_request_reject', null, { requestId: row.id, secureId: row.secure_id })
        return { status: 200, payload: { ok: true, request: jsonSecureUpdateRequest(db.prepare('SELECT * FROM secure_update_requests WHERE id = ?').get(row.id)) } }
    }

    function approveSecureUpdate(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 승인할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM secure_update_requests WHERE id = ?').get(String(id || ''))
        if (!row) return { status: 404, payload: { ok: false, error: '보안 모드 업데이트 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) return { status: 409, payload: { ok: false, error: '대기 중인 요청만 승인할 수 있습니다.' } }
        const filePath = row.storage_path
        if (!fs.existsSync(filePath)) return { status: 500, payload: { ok: false, error: '업로드 파일을 찾을 수 없습니다.' } }
        const result = secureUpdate(me, {
            secureId: row.secure_id,
            filename: row.filename,
            description: row.description,
            contentBase64: fs.readFileSync(filePath).toString('base64')
        })
        if (result.status !== 200) {
            const now = nowIso()
            db.prepare('UPDATE secure_update_requests SET status = ?, error = ?, reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ? WHERE id = ?')
                .run(result.status === 409 ? 'failed' : 'failed', String(result.payload && result.payload.error || '적용 실패'), me.sub, me.name, now, String(note || '').trim() || null, row.id)
            return result
        }
        const now = nowIso()
        db.prepare(`UPDATE secure_update_requests SET status = 'approved', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL WHERE id = ?`)
            .run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
        if (typeof audit === 'function') audit(me.name, 'secure_update_request_approve', null, { requestId: row.id, secureId: row.secure_id, version: row.version })
        return { status: 200, payload: { ok: true, request: jsonSecureUpdateRequest(db.prepare('SELECT * FROM secure_update_requests WHERE id = ?').get(row.id)) } }
    }

    function jsonSecureRollbackRequest(row) {
        return {
            id: row.id, secureId: row.secure_id, name: row.name, fromVersion: row.from_version,
            targetVersion: row.target_version, targetFile: row.target_file, reason: row.reason, status: row.status,
            requestedBy: { id: row.requested_by_id, name: row.requested_by_name }, requestedAt: row.requested_at,
            reviewedBy: row.reviewed_by_id ? { id: row.reviewed_by_id, name: row.reviewed_by_name } : null,
            reviewedAt: row.reviewed_at || null, note: row.note || null, error: row.error || null
        }
    }

    function requestSecureRollback(me, body) {
        const secureId = String((body && body.secureId) || '').trim()
        const targetVersion = String((body && body.targetVersion) || '').trim()
        if (!secureId || !targetVersion) return { status: 400, payload: { ok: false, error: 'secureId와 targetVersion이 필요합니다.' } }
        const history = secureHistory(secureId)
        if (history.status !== 200) return history
        const target = history.payload.versions.find((item) => item.version === targetVersion)
        if (!target) return { status: 404, payload: { ok: false, error: '해당 보안 모드 버전을 찾을 수 없습니다.' } }
        if (!target.available) return { status: 409, payload: { ok: false, error: '롤백할 암호화 파일이 없습니다.' } }
        if (!target.rollbackable) return { status: 400, payload: { ok: false, error: '현재 버전보다 이전 버전만 롤백할 수 있습니다.' } }
        const duplicate = db.prepare(`SELECT id FROM secure_rollback_requests WHERE secure_id = ? AND target_version = ? AND status = 'pending' LIMIT 1`).get(secureId, targetVersion)
        if (duplicate) return { status: 409, payload: { ok: false, error: '같은 버전의 보안 모드 롤백 요청이 대기 중입니다.' } }
        const id = `securerollback_${crypto.randomUUID()}`
        const now = nowIso()
        db.prepare(`INSERT INTO secure_rollback_requests
            (id, secure_id, name, from_version, target_version, target_file, reason, status, requested_by_id, requested_by_name, requested_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(id, secureId, history.payload.name, history.payload.currentVersion, targetVersion, target.filename,
                String((body && body.reason) || '').trim() || null, me.sub, me.name, now)
        if (typeof audit === 'function') audit(me.name, 'secure_rollback_request_create', null, { requestId: id, secureId, targetVersion })
        return { status: 201, payload: { ok: true, request: jsonSecureRollbackRequest(db.prepare('SELECT * FROM secure_rollback_requests WHERE id = ?').get(id)) } }
    }

    function listSecureRollbacks(me) {
        const rows = me.isAdmin === false
            ? db.prepare('SELECT * FROM secure_rollback_requests WHERE requested_by_id = ? ORDER BY requested_at DESC').all(me.sub)
            : db.prepare('SELECT * FROM secure_rollback_requests ORDER BY requested_at DESC').all()
        return { ok: true, requests: rows.map(jsonSecureRollbackRequest), pendingCount: rows.filter((row) => row.status === 'pending').length }
    }

    function rejectSecureRollback(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 거절할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM secure_rollback_requests WHERE id = ?').get(String(id || ''))
        if (!row) return { status: 404, payload: { ok: false, error: '보안 모드 롤백 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) return { status: 409, payload: { ok: false, error: '대기 중인 요청만 거절할 수 있습니다.' } }
        const now = nowIso()
        db.prepare(`UPDATE secure_rollback_requests SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL WHERE id = ?`)
            .run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
        return { status: 200, payload: { ok: true, request: jsonSecureRollbackRequest(db.prepare('SELECT * FROM secure_rollback_requests WHERE id = ?').get(row.id)) } }
    }

    function approveSecureRollback(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 승인할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM secure_rollback_requests WHERE id = ?').get(String(id || ''))
        if (!row) return { status: 404, payload: { ok: false, error: '보안 모드 롤백 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) return { status: 409, payload: { ok: false, error: '대기 중인 요청만 승인할 수 있습니다.' } }
        const key = Buffer.from(String(config.secureModsKey || '').trim(), 'base64')
        if (key.length !== 32) return { status: 500, payload: { ok: false, error: '보안 모드 키가 설정되지 않았습니다.' } }
        let manifest
        try { manifest = JSON.parse(fs.readFileSync(secureManifestPath, 'utf8')) } catch (err) { return { status: 500, payload: { ok: false, error: err.message } } }
        const target = (manifest.files || []).find((item) => item.id === row.secure_id)
        if (!target) return { status: 404, payload: { ok: false, error: '보안 모드를 찾을 수 없습니다.' } }
        const dir = path.dirname(secureManifestPath)
        const filePath = path.join(dir, row.target_file)
        if (!fs.existsSync(filePath)) return { status: 409, payload: { ok: false, error: '롤백 대상 암호화 파일을 찾을 수 없습니다.' } }
        try {
            const payload = fs.readFileSync(filePath)
            const plain = secureDecrypt(payload, key)
            const meta = readFabricMeta(plain)
            if (meta.version !== row.target_version) return { status: 409, payload: { ok: false, error: '롤백 대상 파일의 버전이 요청과 일치하지 않습니다.' } }
            const now = nowIso()
            const entry = {
                id: row.secure_id,
                jar: row.target_file.replace(/\.jar\.enc$/i, '.jar'),
                file: row.target_file,
                version: meta.version,
                sha256: crypto.createHash('sha256').update(payload).digest('hex'),
                size: payload.length,
                plainSize: plain.length,
                updatedAt: now
            }
            manifest.files[manifest.files.indexOf(target)] = entry
            manifest.generatedAt = now
            manifest.files.sort((a, b) => String(a.id).localeCompare(String(b.id)))
            writeSecureManifest(manifest, key)
            db.prepare(`UPDATE secure_rollback_requests SET status = 'approved', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL WHERE id = ?`)
                .run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
            if (typeof audit === 'function') audit(me.name, 'secure_rollback_request_approve', null, { requestId: row.id, secureId: row.secure_id, targetVersion: row.target_version })
            return { status: 200, payload: { ok: true, request: jsonSecureRollbackRequest(db.prepare('SELECT * FROM secure_rollback_requests WHERE id = ?').get(row.id)) } }
        } catch (err) {
            const now = nowIso()
            db.prepare(`UPDATE secure_rollback_requests SET status = 'failed', error = ?, reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ? WHERE id = ?`)
                .run(String(err.message || err), me.sub, me.name, now, String(note || '').trim() || null, row.id)
            return { status: 500, payload: { ok: false, error: '보안 모드 롤백에 실패했습니다: ' + String(err.message || err) } }
        }
    }

    function secureUpdate(me, body) {
        if (me.isAdmin === false) {
            return { status: 403, payload: { ok: false, error: '관리자만 보안 모드를 업데이트할 수 있습니다.' } }
        }
        const secureId = String((body && body.secureId) || '').trim()
        const filename = String((body && body.filename) || '').trim()
        const description = String((body && body.description) || '').trim()
        const contentBase64 = String((body && body.contentBase64) || '').trim()
        if (!secureId || !filename.toLowerCase().endsWith('.jar') || !contentBase64) {
            return { status: 400, payload: { ok: false, error: '보안 모드, JAR 파일, 파일 내용이 필요합니다.' } }
        }
        if (!description) return { status: 400, payload: { ok: false, error: '보안 모드 업데이트 내용을 입력해야 합니다.' } }
        if (description.length > 2000) return { status: 400, payload: { ok: false, error: '입력 내용은 2000자 이하로 작성해 주세요.' } }
        const key = Buffer.from(String(config.secureModsKey || '').trim(), 'base64')
        if (key.length !== 32) return { status: 500, payload: { ok: false, error: '보안 모드 키가 설정되지 않았습니다.' } }

        let buffer
        try {
            buffer = Buffer.from(contentBase64, 'base64')
        } catch (_) {
            return { status: 400, payload: { ok: false, error: '파일 인코딩이 올바르지 않습니다.' } }
        }
        if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
            return { status: 400, payload: { ok: false, error: '파일 크기가 올바르지 않습니다.' } }
        }
        let meta
        try { meta = readFabricMeta(buffer) } catch (err) { return { status: 400, payload: { ok: false, error: err.message } } }

        const secureDir = path.dirname(secureManifestPath)
        const manifestPath = secureManifestPath
        const signaturePath = path.join(secureDir, 'manifest.sig')
        let manifest
        try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        } catch (err) {
            return { status: 500, payload: { ok: false, error: '보안 모드 manifest를 읽을 수 없습니다: ' + err.message } }
        }
        const target = (manifest.files || []).find((item) => item.id === secureId)
        if (!target) return { status: 404, payload: { ok: false, error: '보안 모드를 찾을 수 없습니다.' } }
        const previousVersion = secureEntryVersion(target)
        if (previousVersion && compareVersions(meta.version, previousVersion) <= 0) {
            return { status: 409, payload: { ok: false, error: `새 버전(${meta.version})이 현재 보안 모드 버전(${previousVersion})보다 높아야 합니다.` } }
        }

        try {
            const safeName = path.basename(filename).replace(/[^A-Za-z0-9._+가-힣-]+/g, '_')
            let encName = safeName.replace(/\.jar$/i, '.jar.enc')
            if (fs.existsSync(path.join(secureDir, encName))) {
                encName = safeName.replace(/\.jar$/i, `-${Date.now()}.jar.enc`)
            }
            const payload = secureEncrypt(buffer, key)
            const targetPath = path.join(secureDir, encName)
            fs.writeFileSync(targetPath, payload)
            const now = nowIso()
            const entry = {
                ...target,
                jar: safeName,
                file: encName,
                version: meta.version,
                sha256: crypto.createHash('sha256').update(payload).digest('hex'),
                size: payload.length,
                plainSize: buffer.length,
                updatedAt: now
            }
            delete entry.sourceUrl
            delete entry.sourceSha256
            delete entry.sourceSize
            const index = manifest.files.indexOf(target)
            manifest.files[index] = entry
            manifest.generatedAt = now
            manifest.files.sort((a, b) => String(a.id).localeCompare(String(b.id)))
            const text = JSON.stringify(manifest, null, 2)
            const stamp = now.replace(/[-:TZ.]/g, '').slice(0, 14)
            fs.copyFileSync(manifestPath, `${manifestPath}.bak-${stamp}`)
            if (fs.existsSync(signaturePath)) fs.copyFileSync(signaturePath, `${signaturePath}.bak-${stamp}`)
            fs.writeFileSync(`${manifestPath}.tmp`, text)
            fs.renameSync(`${manifestPath}.tmp`, manifestPath)
            const signature = crypto.createHmac('sha256', key).update(text).digest('hex')
            fs.writeFileSync(`${signaturePath}.tmp`, signature)
            fs.renameSync(`${signaturePath}.tmp`, signaturePath)

            const id = `secureupd_${crypto.randomUUID()}`
            db.prepare(`INSERT INTO secure_mod_updates
                (id, secure_id, name, version, previous_version, description, filename, updated_by_id, updated_by_name, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, secureId, meta.name || secureId, meta.version, previousVersion, description, encName, me.sub, me.name, now)
            if (typeof audit === 'function') {
                audit(me.name, 'secure_mod_update', null, { secureId, version: meta.version, previousVersion, filename: encName, description })
            }
            return {
                status: 200,
                payload: {
                    ok: true,
                    secureId,
                    name: meta.name || secureId,
                    version: meta.version,
                    previousVersion,
                    file: encName
                }
            }
        } catch (err) {
            return { status: 500, payload: { ok: false, error: '보안 모드 업데이트에 실패했습니다: ' + String(err.message || err) } }
        }
    }

    function findModuleById(server, moduleId) {
        const wanted = String(moduleId || '')
        return [...(server.modules || []), ...(server.disabledModules || [])]
            .find((module) => String(module.id || '') === wanted) || null
    }

    function installed() {
        const current = readDistribution()
        const active = current.server.modules
            .filter((module) => module && module.type === 'FabricMod')
            .map((module) => installedModuleView(module, current.mtime, true))
        const disabled = (current.server.disabledModules || [])
            .filter((module) => module && module.type === 'FabricMod')
            .map((module) => installedModuleView(module, current.mtime, false))
        const secure = secureModules()
        const all = [...active, ...disabled, ...secure].sort((a, b) => a.name.localeCompare(b.name, 'ko'))
        return {
            ok: true,
            mods: all,
            total: all.length,
            distributionCount: active.length + disabled.length,
            activeCount: active.length,
            disabledCount: disabled.length,
            secureCount: secure.length,
            updatedAt: current.mtime
        }
    }

    function toggle(me, body) {
        if (me.isAdmin === false) {
            return { status: 403, payload: { ok: false, error: '관리자만 배포 상태를 변경할 수 있습니다.' } }
        }
        const moduleId = String((body && body.moduleId) || '').trim()
        const enabled = body && (body.enabled === true || body.enabled === 'true')
        if (!moduleId) return { status: 400, payload: { ok: false, error: 'moduleId가 필요합니다.' } }
        if (moduleId.startsWith('secure:')) {
            const secureId = moduleId.slice('secure:'.length)
            const key = Buffer.from(String(config.secureModsKey || '').trim(), 'base64')
            if (key.length !== 32) return { status: 500, payload: { ok: false, error: '보안 모드 키가 설정되지 않았습니다.' } }
            let manifest
            try { manifest = JSON.parse(fs.readFileSync(secureManifestPath, 'utf8')) } catch (err) {
                return { status: 500, payload: { ok: false, error: err.message } }
            }
            const target = (manifest.files || []).find((item) => item.id === secureId)
            if (!target) return { status: 404, payload: { ok: false, error: '보안 모드를 찾을 수 없습니다.' } }
            if (enabled) delete target.disabled
            else target.disabled = true
            manifest.generatedAt = nowIso()
            manifest.files.sort((a, b) => String(a.id).localeCompare(String(b.id)))
            try {
                writeSecureManifest(manifest, key)
            } catch (err) {
                return { status: 500, payload: { ok: false, error: '보안 모드 배포 상태 변경 실패: ' + err.message } }
            }
            if (typeof audit === 'function') audit(me.name, 'secure_mod_deploy_toggle', null, { secureId, enabled })
            return { status: 200, payload: { ok: true, moduleId, enabled, secure: true } }
        }

        let current
        try { current = readDistribution() } catch (err) { return { status: 500, payload: { ok: false, error: err.message } } }
        const module = findModuleById(current.server, moduleId)
        if (!module) return { status: 404, payload: { ok: false, error: '배포 중인 모드를 찾을 수 없습니다.' } }
        const active = current.server.modules || []
        const disabled = current.server.disabledModules || []
        const inActive = active.includes(module)
        const inDisabled = disabled.includes(module)
        if (enabled) {
            if (!inActive) {
                current.server.modules = [...active.filter((item) => item !== module), module]
                current.server.disabledModules = disabled.filter((item) => item !== module)
            }
        } else if (!inDisabled) {
            current.server.modules = active.filter((item) => item !== module)
            current.server.disabledModules = [...disabled.filter((item) => item !== module), module]
        }
        try {
            const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
            fs.copyFileSync(distributionPath, `${distributionPath}.bak-${stamp}`)
            const tempPath = `${distributionPath}.tmp-${process.pid}-${Date.now()}`
            fs.writeFileSync(tempPath, JSON.stringify(current.distribution, null, 2) + '\n', 'utf8')
            fs.renameSync(tempPath, distributionPath)
        } catch (err) {
            return { status: 500, payload: { ok: false, error: '배포 상태 변경 실패: ' + err.message } }
        }
        if (typeof audit === 'function') audit(me.name, 'mod_deploy_toggle', null, { moduleId, modId: installedModId(module), enabled })
        return { status: 200, payload: { ok: true, moduleId, modId: installedModId(module), enabled } }
    }

    function jsonDeleteRequest(row, server) {        const current = server ? findModuleById(server, row.module_id) : null
        return {
            id: row.id,
            moduleId: row.module_id,
            modId: row.mod_id,
            name: row.name,
            version: row.version,
            reason: row.reason,
            status: row.status,
            requestedBy: { id: row.requested_by_id, name: row.requested_by_name },
            requestedAt: row.requested_at,
            reviewedBy: row.reviewed_by_id ? { id: row.reviewed_by_id, name: row.reviewed_by_name } : null,
            reviewedAt: row.reviewed_at || null,
            note: row.note || null,
            error: row.error || null,
            installed: current != null
        }
    }

    function jsonRollbackRequest(row, server) {
        const current = server ? findModule(server, row.mod_id) : null
        return {
            id: row.id,
            modId: row.mod_id,
            name: row.name,
            fromVersion: row.from_version,
            targetVersion: row.target_version,
            targetFilename: row.target_filename,
            reason: row.reason,
            status: row.status,
            requestedBy: { id: row.requested_by_id, name: row.requested_by_name },
            requestedAt: row.requested_at,
            reviewedBy: row.reviewed_by_id ? { id: row.reviewed_by_id, name: row.reviewed_by_name } : null,
            reviewedAt: row.reviewed_at || null,
            note: row.note || null,
            error: row.error || null,
            currentVersion: moduleVersion(current, row.mod_id)
        }
    }

    function scanModJarVersions(modId) {
        const versions = new Map()
        let files = []
        try { files = fs.readdirSync(distModsDir).filter((name) => name.toLowerCase().endsWith('.jar')) } catch (_) { files = [] }
        for (const filename of files) {
            const filePath = path.join(distModsDir, filename)
            try {
                const buffer = fs.readFileSync(filePath)
                const meta = readFabricMeta(buffer)
                if (meta.modId !== modId) continue
                const stat = fs.statSync(filePath)
                versions.set(meta.version, {
                    version: meta.version,
                    filename,
                    size: buffer.length,
                    md5: crypto.createHash('md5').update(buffer).digest('hex'),
                    fileUpdatedAt: stat.mtime.toISOString(),
                    url: `${PUBLIC_BASE.replace(/\/+$/, '')}/dist-mods/${encodeURIComponent(filename)}`,
                    available: true
                })
            } catch (_) { /* ignore unrelated/invalid jar */ }
        }
        return versions
    }

    function versionHistory(modId) {
        if (String(modId || '').startsWith('secure:')) return secureHistory(String(modId).slice('secure:'.length))
        const current = readDistribution()
        const module = findModule(current.server, modId)
        if (module == null) return { status: 404, payload: { ok: false, error: '배포 중인 모드를 찾을 수 없습니다.' } }
        const currentVersion = installedVersion(module)
        const name = installedName(module)
        const versions = new Map()
        const get = (version) => {
            if (!versions.has(version)) {
                versions.set(version, {
                    version,
                    current: version === currentVersion,
                    available: false,
                    filename: null,
                    size: null,
                    md5: null,
                    note: null,
                    description: null,
                    committedAt: null,
                    requestedBy: null,
                    submissionId: null
                })
            }
            return versions.get(version)
        }

        const currentEntry = get(currentVersion || '(unknown)')
        currentEntry.available = module.source === 'custom' || (module.artifact && module.artifact.url && module.artifact.url.includes('/dist-mods/')) || false
        currentEntry.committedAt = currentEntry.committedAt || moduleUpdatedAt(module, current.mtime)

        const submissions = db.prepare(
            `SELECT * FROM mod_submissions WHERE mod_id = ? AND status = 'approved' ORDER BY reviewed_at ASC, submitted_at ASC`
        ).all(modId)
        for (const row of submissions) {
            const entry = get(row.version)
            entry.note = row.description || row.note || entry.note
            entry.description = row.description || entry.description
            entry.committedAt = row.reviewed_at || row.submitted_at || entry.committedAt
            entry.requestedBy = row.submitted_by_name || entry.requestedBy
            entry.submissionId = row.id
            if (row.target_filename) {
                entry.filename = entry.filename || row.target_filename
                entry.size = entry.size || Number(row.size)
                entry.md5 = entry.md5 || row.md5
                try {
                    const stat = fs.statSync(path.join(distModsDir, row.target_filename))
                    entry.available = true
                    entry.committedAt = entry.committedAt || stat.mtime.toISOString()
                } catch (_) { /* file missing */ }
            }
        }

        for (const [version, file] of scanModJarVersions(modId)) {
            const entry = get(version)
            entry.available = true
            entry.filename = entry.filename || file.filename
            entry.size = file.size
            entry.md5 = file.md5
            entry.url = entry.url || file.url
            entry.committedAt = entry.committedAt || file.fileUpdatedAt
        }

        // 현재 배포 중인 파일 정보를 최종적으로 반영한다.
        if (module.artifact && module.artifact.url && module.artifact.url.includes('/dist-mods/')) {
            const filename = decodeURIComponent(module.artifact.url.split('/dist-mods/')[1].split('?')[0])
            const entry = get(currentVersion)
            entry.filename = entry.filename || filename
            entry.available = fs.existsSync(path.join(distModsDir, filename))
            entry.committedAt = entry.committedAt || moduleUpdatedAt(module, current.mtime)
        }

        const list = Array.from(versions.values())
            .map((item) => ({
                ...item,
                rollbackable: item.available && !item.current && (!currentVersion || compareVersions(item.version, currentVersion) < 0)
            }))
            .sort((a, b) => compareVersions(b.version, a.version))
        return {
            status: 200,
            payload: {
                ok: true,
                modId,
                name,
                currentVersion,
                versions: list
            }
        }
    }

    function jsonSubmission(row, server) {
        const current = server ? currentModuleInfo(server, row.mod_id) : { exists: false, version: null, name: null }
        return {
            id: row.id,
            modId: row.mod_id,
            jarModId: row.jar_mod_id || null,
            name: row.name,
            version: row.version,
            filename: row.filename,
            size: Number(row.size),
            sha256: row.sha256,
            md5: row.md5,
            status: row.status,
            mode: row.mode || null,
            description: row.description || null,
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
        const mode = String((body && body.mode) || '').trim()
        const description = String((body && body.description) || '').trim()
        const targetModId = String((body && body.targetModId) || '').trim()
        if (!filename || !filename.toLowerCase().endsWith('.jar')) {
            return { status: 400, payload: { ok: false, error: 'JAR 파일만 업로드할 수 있습니다.' } }
        }
        if (!['new', 'update'].includes(mode)) {
            return { status: 400, payload: { ok: false, error: '신규 모드 추가 또는 버전 업데이트를 선택해야 합니다.' } }
        }
        if (!description) {
            return { status: 400, payload: { ok: false, error: mode === 'new' ? '신규 모드의 정확한 기능을 입력해야 합니다.' : '버전 업데이트의 수정된 내용을 입력해야 합니다.' } }
        }
        if (description.length > 2000) {
            return { status: 400, payload: { ok: false, error: '입력 내용은 2000자 이하로 작성해 주세요.' } }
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

        let current
        try {
            current = readDistribution()
        } catch (err) {
            return { status: 500, payload: { ok: false, error: err.message } }
        }
        const secureIds = new Set(secureModules().map((module) => module.moduleId.replace(/^secure:/, '')))
        secureIds.add('summary')
        const normalizedSecureId = meta.modId.replace(/^eunwolcore-/, '')
        if (secureIds.has(meta.modId) || secureIds.has(normalizedSecureId)) {
            return { status: 409, payload: { ok: false, error: '보안 모드는 별도 보안 배포로 관리되어 이 페이지에서 업로드할 수 없습니다.' } }
        }

        const existingByMeta = findModule(current.server, meta.modId)
        let assignedModId = meta.modId
        let targetModule = null
        if (mode === 'update') {
            if (!targetModId) {
                return { status: 400, payload: { ok: false, error: '업데이트할 기존 모드를 선택해야 합니다.' } }
            }
            targetModule = findModule(current.server, targetModId)
            if (!targetModule) {
                return { status: 400, payload: { ok: false, error: '선택한 기존 모드를 배포 목록에서 찾을 수 없습니다.' } }
            }
            if (meta.modId !== targetModId && existingByMeta && existingByMeta !== targetModule) {
                return { status: 409, payload: { ok: false, error: `JAR의 mod id(${meta.modId})가 다른 배포 모드와 겹칩니다.` } }
            }
            assignedModId = targetModId
        } else if (existingByMeta) {
            return { status: 409, payload: { ok: false, error: `이미 배포 중인 모드(${installedVersion(existingByMeta) || '버전 정보 없음'})입니다. 버전 업데이트를 선택해 주세요.` } }
        }
        const currentVersion = targetModule ? installedVersion(targetModule) : null
        if (mode === 'update' && currentVersion && compareVersions(meta.version, currentVersion) <= 0) {
            return { status: 409, payload: { ok: false, error: `새 버전(${meta.version})이 현재 배포 버전(${currentVersion})보다 높아야 합니다.` } }
        }

        const duplicate = db.prepare(
            `SELECT id FROM mod_submissions
             WHERE mod_id = ? AND version = ? AND status IN ('pending', 'failed')
             LIMIT 1`
        ).get(assignedModId, meta.version)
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
            (id, mod_id, jar_mod_id, name, version, filename, storage_path, size, sha256, md5, status, mode, description,
             submitted_by_id, submitted_by_name, submitted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`)
            .run(id, assignedModId, meta.modId, meta.name, meta.version, filename, storagePath, buffer.length, sha256, md5, mode, description, me.sub, me.name, now)

        if (typeof audit === 'function') {
            audit(me.name, 'mod_submission_create', null, { submissionId: id, modId: assignedModId, jarModId: meta.modId, version: meta.version, mode, description })
        }
        const row = db.prepare('SELECT * FROM mod_submissions WHERE id = ?').get(id)
        return { status: 201, payload: { ok: true, submission: jsonSubmission(row, current.server) } }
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
        if (row.mode === 'new' && existing) {
            return { status: 409, payload: { ok: false, error: '신규 모드 추가 요청이지만 이미 배포 중인 모드입니다.' } }
        }
        if (row.mode === 'update' && !existing) {
            return { status: 409, payload: { ok: false, error: '버전 업데이트 요청이지만 현재 배포 중인 모드가 아닙니다.' } }
        }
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
                jarModId: row.jar_mod_id || row.mod_id,
                version: row.version,
                artifact: {
                    size: Number(row.size),
                    MD5: row.md5,
                    url: targetUrl
                }
            }
            if (existing) {
                const disabledList = server.disabledModules || []
                const index = server.modules.indexOf(existing)
                const disabledIndex = disabledList.indexOf(existing)
                if (index >= 0) server.modules[index] = nextModule
                else if (disabledIndex >= 0) disabledList[disabledIndex] = nextModule
                else server.modules.push(nextModule)
                if (disabledList.length > 0) server.disabledModules = disabledList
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

    function requestDelete(me, body) {
        const moduleId = String((body && body.moduleId) || '').trim()
        if (!moduleId) return { status: 400, payload: { ok: false, error: 'moduleId가 필요합니다.' } }
        let current
        try {
            current = readDistribution()
        } catch (err) {
            return { status: 500, payload: { ok: false, error: err.message } }
        }
        const module = findModuleById(current.server, moduleId)
        if (module == null || module.type !== 'FabricMod') {
            return { status: 404, payload: { ok: false, error: '배포 중인 모드를 찾을 수 없습니다.' } }
        }
        const duplicate = db.prepare(
            `SELECT id FROM mod_delete_requests WHERE module_id = ? AND status = 'pending' LIMIT 1`
        ).get(moduleId)
        if (duplicate) {
            return { status: 409, payload: { ok: false, error: '이미 삭제 요청이 대기 중입니다.', requestId: duplicate.id } }
        }
        const id = `moddel_${crypto.randomUUID()}`
        const now = nowIso()
        db.prepare(`INSERT INTO mod_delete_requests
            (id, module_id, mod_id, name, version, reason, status, requested_by_id, requested_by_name, requested_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(
                id, moduleId, installedModId(module), installedName(module), installedVersion(module),
                String((body && body.reason) || '').trim() || null, me.sub, me.name, now
            )
        if (typeof audit === 'function') {
            audit(me.name, 'mod_delete_request_create', null, { requestId: id, moduleId, modId: installedModId(module) })
        }
        const row = db.prepare('SELECT * FROM mod_delete_requests WHERE id = ?').get(id)
        return { status: 201, payload: { ok: true, request: jsonDeleteRequest(row, current.server) } }
    }

    function listDelete(me) {
        const admin = me.isAdmin !== false
        const rows = admin
            ? db.prepare('SELECT * FROM mod_delete_requests ORDER BY requested_at DESC, id DESC').all()
            : db.prepare('SELECT * FROM mod_delete_requests WHERE requested_by_id = ? ORDER BY requested_at DESC, id DESC').all(me.sub)
        let server = null
        try { server = readDistribution().server } catch (_) { /* ignore */ }
        const requests = rows.map((row) => jsonDeleteRequest(row, server))
        return {
            ok: true,
            requests,
            pendingCount: requests.filter((item) => item.status === 'pending').length,
            canApprove: admin
        }
    }

    function rejectDelete(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 거절할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM mod_delete_requests WHERE id = ?').get(String(id || ''))
        if (row == null) return { status: 404, payload: { ok: false, error: '삭제 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) {
            return { status: 409, payload: { ok: false, error: '대기 중인 삭제 요청만 거절할 수 있습니다.' } }
        }
        const now = nowIso()
        db.prepare(`UPDATE mod_delete_requests
            SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL
            WHERE id = ?`).run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
        if (typeof audit === 'function') {
            audit(me.name, 'mod_delete_request_reject', null, { requestId: row.id, moduleId: row.module_id })
        }
        const updated = db.prepare('SELECT * FROM mod_delete_requests WHERE id = ?').get(row.id)
        return { status: 200, payload: { ok: true, request: jsonDeleteRequest(updated, null) } }
    }

    function approveDelete(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 승인할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM mod_delete_requests WHERE id = ?').get(String(id || ''))
        if (row == null) return { status: 404, payload: { ok: false, error: '삭제 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) {
            return { status: 409, payload: { ok: false, error: '대기 중이거나 실패한 요청만 승인할 수 있습니다.' } }
        }
        let current
        try {
            current = readDistribution()
        } catch (err) {
            return { status: 500, payload: { ok: false, error: err.message } }
        }
        const module = findModuleById(current.server, row.module_id)
        if (module == null) {
            return { status: 409, payload: { ok: false, error: '이미 배포 목록에서 제거된 모드입니다.' } }
        }
        try {
            current.server.modules = current.server.modules.filter((item) => item !== module)
            if (Array.isArray(current.server.disabledModules)) {
                current.server.disabledModules = current.server.disabledModules.filter((item) => item !== module)
            }
            const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
            const backupPath = `${distributionPath}.bak-${stamp}`
            fs.copyFileSync(distributionPath, backupPath)
            const tempPath = `${distributionPath}.tmp-${process.pid}-${Date.now()}`
            fs.writeFileSync(tempPath, JSON.stringify(current.distribution, null, 2) + '\n', 'utf8')
            fs.renameSync(tempPath, distributionPath)
            const now = nowIso()
            db.prepare(`UPDATE mod_delete_requests
                SET status = 'approved', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL
                WHERE id = ?`).run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
            if (typeof audit === 'function') {
                audit(me.name, 'mod_delete_request_approve', null, { requestId: row.id, moduleId: row.module_id, backupPath })
            }
            const updated = db.prepare('SELECT * FROM mod_delete_requests WHERE id = ?').get(row.id)
            return { status: 200, payload: { ok: true, request: jsonDeleteRequest(updated, current.server) } }
        } catch (err) {
            const now = nowIso()
            db.prepare(`UPDATE mod_delete_requests
                SET status = 'failed', error = ?, reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?
                WHERE id = ?`).run(String(err.message || err), me.sub, me.name, now, String(note || '').trim() || null, row.id)
            return { status: 500, payload: { ok: false, error: '삭제 처리에 실패했습니다: ' + String(err.message || err) } }
        }
    }

    function requestRollback(me, body) {
        const modId = String((body && body.modId) || '').trim()
        const targetVersion = String((body && body.targetVersion) || '').trim()
        if (!modId || !targetVersion) {
            return { status: 400, payload: { ok: false, error: 'modId와 targetVersion이 필요합니다.' } }
        }
        const history = versionHistory(modId)
        if (history.status !== 200) return history
        const currentVersion = history.payload.currentVersion
        const target = history.payload.versions.find((item) => item.version === targetVersion)
        if (target == null) return { status: 404, payload: { ok: false, error: '해당 버전의 배포 파일을 찾을 수 없습니다.' } }
        if (target.current) return { status: 400, payload: { ok: false, error: '현재 버전은 롤백 대상으로 선택할 수 없습니다.' } }
        if (!target.available) return { status: 409, payload: { ok: false, error: '롤백할 JAR 파일이 남아 있지 않습니다.' } }
        if (currentVersion && compareVersions(target.version, currentVersion) >= 0) {
            return { status: 400, payload: { ok: false, error: '현재 버전보다 이전 버전만 롤백할 수 있습니다.' } }
        }
        const duplicate = db.prepare(
            `SELECT id FROM mod_rollback_requests WHERE mod_id = ? AND target_version = ? AND status = 'pending' LIMIT 1`
        ).get(modId, targetVersion)
        if (duplicate) {
            return { status: 409, payload: { ok: false, error: '이미 같은 버전의 롤백 요청이 대기 중입니다.', requestId: duplicate.id } }
        }
        const id = `modrollback_${crypto.randomUUID()}`
        const now = nowIso()
        db.prepare(`INSERT INTO mod_rollback_requests
            (id, mod_id, name, from_version, target_version, target_filename, target_url, target_size, target_md5,
             reason, status, requested_by_id, requested_by_name, requested_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`)
            .run(
                id, modId, history.payload.name, currentVersion, target.version, target.filename, target.url,
                target.size || null, target.md5 || null, String((body && body.reason) || '').trim() || null,
                me.sub, me.name, now
            )
        if (typeof audit === 'function') {
            audit(me.name, 'mod_rollback_request_create', null, { requestId: id, modId, fromVersion: currentVersion, targetVersion: target.version })
        }
        const row = db.prepare('SELECT * FROM mod_rollback_requests WHERE id = ?').get(id)
        return { status: 201, payload: { ok: true, request: jsonRollbackRequest(row, null) } }
    }

    function listRollback(me) {
        const admin = me.isAdmin !== false
        const rows = admin
            ? db.prepare('SELECT * FROM mod_rollback_requests ORDER BY requested_at DESC, id DESC').all()
            : db.prepare('SELECT * FROM mod_rollback_requests WHERE requested_by_id = ? ORDER BY requested_at DESC, id DESC').all(me.sub)
        let server = null
        try { server = readDistribution().server } catch (_) { /* ignore */ }
        const requests = rows.map((row) => jsonRollbackRequest(row, server))
        return {
            ok: true,
            requests,
            pendingCount: requests.filter((item) => item.status === 'pending').length,
            canApprove: admin
        }
    }

    function rejectRollback(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 거절할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM mod_rollback_requests WHERE id = ?').get(String(id || ''))
        if (row == null) return { status: 404, payload: { ok: false, error: '롤백 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) {
            return { status: 409, payload: { ok: false, error: '대기 중인 롤백 요청만 거절할 수 있습니다.' } }
        }
        const now = nowIso()
        db.prepare(`UPDATE mod_rollback_requests
            SET status = 'rejected', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL
            WHERE id = ?`).run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
        if (typeof audit === 'function') {
            audit(me.name, 'mod_rollback_request_reject', null, { requestId: row.id, modId: row.mod_id, targetVersion: row.target_version })
        }
        const updated = db.prepare('SELECT * FROM mod_rollback_requests WHERE id = ?').get(row.id)
        return { status: 200, payload: { ok: true, request: jsonRollbackRequest(updated, null) } }
    }

    function approveRollback(me, id, note) {
        if (me.isAdmin === false) return { status: 403, payload: { ok: false, error: '관리자만 승인할 수 있습니다.' } }
        const row = db.prepare('SELECT * FROM mod_rollback_requests WHERE id = ?').get(String(id || ''))
        if (row == null) return { status: 404, payload: { ok: false, error: '롤백 요청을 찾을 수 없습니다.' } }
        if (!['pending', 'failed'].includes(row.status)) {
            return { status: 409, payload: { ok: false, error: '대기 중이거나 실패한 요청만 승인할 수 있습니다.' } }
        }
        let current
        try { current = readDistribution() } catch (err) { return { status: 500, payload: { ok: false, error: err.message } } }
        const module = findModule(current.server, row.mod_id)
        if (module == null) return { status: 409, payload: { ok: false, error: '현재 배포 중인 모드를 찾을 수 없습니다.' } }
        if (installedVersion(module) === row.target_version) {
            return { status: 409, payload: { ok: false, error: '이미 해당 버전으로 배포되어 있습니다.' } }
        }
        const targetFilename = String(row.target_filename || '')
        const targetPath = path.join(distModsDir, targetFilename)
        if (!targetFilename || !fs.existsSync(targetPath)) {
            return { status: 409, payload: { ok: false, error: '롤백 대상 JAR 파일을 찾을 수 없습니다.' } }
        }
        try {
            const buffer = fs.readFileSync(targetPath)
            const meta = readFabricMeta(buffer)
            if (meta.version !== row.target_version) {
                return { status: 409, payload: { ok: false, error: '롤백 대상 JAR의 버전이 요청과 일치하지 않습니다.' } }
            }
            const now = nowIso()
            const targetUrl = `${PUBLIC_BASE.replace(/\/+$/, '')}/dist-mods/${encodeURIComponent(targetFilename)}`
            const nextModule = {
                ...module,
                id: `generated:${row.mod_id}:${meta.version}`,
                name: `${meta.name || row.name || row.mod_id} ${meta.version}`,
                type: 'FabricMod',
                modId: row.mod_id,
                jarModId: meta.modId,
                version: meta.version,
                updatedAt: now,
                artifact: {
                    size: buffer.length,
                    MD5: crypto.createHash('md5').update(buffer).digest('hex'),
                    url: targetUrl
                }
            }
            const index = current.server.modules.indexOf(module)
            const disabledIndex = (current.server.disabledModules || []).indexOf(module)
            if (index >= 0) current.server.modules[index] = nextModule
            else if (disabledIndex >= 0) current.server.disabledModules[disabledIndex] = nextModule
            else current.server.modules.push(nextModule)
            const stamp = now.replace(/[-:TZ.]/g, '').slice(0, 14)
            fs.copyFileSync(distributionPath, `${distributionPath}.bak-${stamp}`)
            const tempPath = `${distributionPath}.tmp-${process.pid}-${Date.now()}`
            fs.writeFileSync(tempPath, JSON.stringify(current.distribution, null, 2) + '\n', 'utf8')
            fs.renameSync(tempPath, distributionPath)
            db.prepare(`UPDATE mod_rollback_requests
                SET status = 'approved', reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?, error = NULL
                WHERE id = ?`).run(me.sub, me.name, now, String(note || '').trim() || null, row.id)
            if (typeof audit === 'function') {
                audit(me.name, 'mod_rollback_request_approve', null, { requestId: row.id, modId: row.mod_id, fromVersion: row.from_version, targetVersion: row.target_version })
            }
            const updated = db.prepare('SELECT * FROM mod_rollback_requests WHERE id = ?').get(row.id)
            return { status: 200, payload: { ok: true, request: jsonRollbackRequest(updated, current.server), module: nextModule } }
        } catch (err) {
            const now = nowIso()
            db.prepare(`UPDATE mod_rollback_requests
                SET status = 'failed', error = ?, reviewed_by_id = ?, reviewed_by_name = ?, reviewed_at = ?, note = ?
                WHERE id = ?`).run(String(err.message || err), me.sub, me.name, now, String(note || '').trim() || null, row.id)
            return { status: 500, payload: { ok: false, error: '롤백에 실패했습니다: ' + String(err.message || err) } }
        }
    }

    return {
        list, upload, approve, reject, installed, versionHistory,
        toggle,
        requestDelete, listDelete, approveDelete, rejectDelete,
        requestRollback, listRollback, approveRollback, rejectRollback,
        secureUpdate, secureUpdateRequest, listSecureUpdates, approveSecureUpdate, rejectSecureUpdate,
        secureHistory, requestSecureRollback, listSecureRollbacks, approveSecureRollback, rejectSecureRollback
    }
}

function writeAudit(db, actor, action, target, payload) {
    db.prepare(
        'INSERT INTO audit_log (actor, action, target_uuid, payload_json, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(actor || null, action, target || null, payload == null ? null : JSON.stringify(payload), nowIso())
}

const adminServices = new WeakMap()

function adminServiceFor(db, config) {
    let service = adminServices.get(db)
    if (service == null) {
        service = createModDeploy({
            db,
            config,
            audit: (actor, action, target, payload) => writeAudit(db, actor, action, target, payload)
        })
        adminServices.set(db, service)
    }
    return service
}

function adminList(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const requestedStatus = ctx.url.searchParams.get('status')
    if (requestedStatus != null && requestedStatus !== '' && !['pending', 'approved', 'rejected', 'failed'].includes(requestedStatus)) {
        return { status: 400, payload: { ok: false, error: 'status가 올바르지 않습니다.' } }
    }
    const result = service.list({ sub: 'discord', name: 'discord', isAdmin: true })
    const submissions = requestedStatus
        ? result.submissions.filter((item) => item.status === requestedStatus)
        : result.submissions
    return {
        status: 200,
        payload: {
            ok: true,
            submissions,
            pendingCount: result.submissions.filter((item) => item.status === 'pending').length
        }
    }
}

function adminApprove(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const actor = String((ctx.body && ctx.body.actor) || 'discord')
    return service.approve({ sub: 'discord', name: actor, isAdmin: true }, ctx.params[0], ctx.body && ctx.body.note)
}

function adminReject(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const actor = String((ctx.body && ctx.body.actor) || 'discord')
    return service.reject({ sub: 'discord', name: actor, isAdmin: true }, ctx.params[0], ctx.body && ctx.body.note)
}

function adminDeleteList(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    return { status: 200, payload: service.listDelete({ sub: 'discord', name: 'discord', isAdmin: true }) }
}

function adminDeleteApprove(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const actor = String((ctx.body && ctx.body.actor) || 'discord')
    return service.approveDelete({ sub: 'discord', name: actor, isAdmin: true }, ctx.params[0], ctx.body && ctx.body.note)
}

function adminDeleteReject(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const actor = String((ctx.body && ctx.body.actor) || 'discord')
    return service.rejectDelete({ sub: 'discord', name: actor, isAdmin: true }, ctx.params[0], ctx.body && ctx.body.note)
}

function adminRollbackList(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    return { status: 200, payload: service.listRollback({ sub: 'discord', name: 'discord', isAdmin: true }) }
}

function adminRollbackApprove(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const actor = String((ctx.body && ctx.body.actor) || 'discord')
    return service.approveRollback({ sub: 'discord', name: actor, isAdmin: true }, ctx.params[0], ctx.body && ctx.body.note)
}

function adminRollbackReject(ctx) {
    const service = adminServiceFor(ctx.db, ctx.config)
    const actor = String((ctx.body && ctx.body.actor) || 'discord')
    return service.rejectRollback({ sub: 'discord', name: actor, isAdmin: true }, ctx.params[0], ctx.body && ctx.body.note)
}

module.exports = {
    createModDeploy, adminList, adminApprove, adminReject,
    adminDeleteList, adminDeleteApprove, adminDeleteReject,
    adminRollbackList, adminRollbackApprove, adminRollbackReject
}
