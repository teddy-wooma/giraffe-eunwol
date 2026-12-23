'use strict'

const http = require('node:http')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { open, tx } = require('./db')
const jwt = require('./jwt')
const { verifyMinecraftToken } = require('./mojang')
const { createDashboard } = require('./dashboard')
const { computeInactivity } = require('./inactivity')
const { calcRank, catalogCount, loadPurchasePrices, indexSales, normalize, amountOf, JOB_NAMES } = require('./calculation')
const tradeMissions = require('./trade-missions')
const modDeployAdmin = require('./mod-deploy')
const {
    nowIso,
    todayCompact,
    normalizeUuid,
    maskIp,
    clientIp,
    versionAtLeast,
    newId
} = require('./util')

// -----------------------------------------------------------------------------
// 오류 / 설정
// -----------------------------------------------------------------------------

class ApiError extends Error {
    constructor(status, code, message) {
        super(message)
        this.status = status
        this.code = code
    }
}

function loadConfig(env = process.env) {
    return {
        port: Number(env.PORT || 8787),
        dbPath: env.DB_PATH || './data/eunwol.sqlite',
        jwtSecret: env.JWT_SECRET || 'dev-secret-change-me',
        adminApiKey: env.ADMIN_API_KEY || 'dev-admin-key',
        adminApiToken: env.ADMIN_API_TOKEN || '',
    whispersKey: env.WHISPERS_KEY || '',
    whispersDir: env.WHISPERS_DIR || '/var/lib/eunwol/whispers',
        minLauncherVersion: env.MIN_LAUNCHER_VERSION || '0.0.0',
        serverAddress: env.SERVER_ADDRESS || 'giraffemc.com',
        serverPort: Number(env.SERVER_PORT || 25565),
        devAllowFakeToken: env.DEV_ALLOW_FAKE_TOKEN === '1',
        discordClientId: env.DISCORD_CLIENT_ID || '',
        discordClientSecret: env.DISCORD_CLIENT_SECRET || '',
        discordRedirectUri: env.DISCORD_REDIRECT_URI || '',
        discordGuildId: env.DISCORD_GUILD_ID || '',
        discordAdminRoleId: env.DISCORD_ADMIN_ROLE_ID || '',
        discordDeveloperRoleId: env.DISCORD_DEVELOPER_ROLE_ID || '',
        launcherDistributionPath: env.LAUNCHER_DISTRIBUTION_PATH || '/var/www/eunwol/launcher/distribution.json',
        distModsDir: env.DIST_MODS_DIR || '/var/www/eunwol/dist-mods',
        modUploadDir: env.MOD_UPLOAD_DIR || '/var/lib/eunwol/mod-uploads',
        secureModsManifestPath: env.SECURE_MODS_MANIFEST_PATH || '/var/www/eunwol/secure-mods/manifest.json',
    privateViewerNames: env.DASHBOARD_PRIVATE_NAMES || 'annyeong022515',
    privateViewerIds: env.DASHBOARD_PRIVATE_IDS || '',
        dashboardSecret: env.DASHBOARD_SECRET || env.JWT_SECRET || 'dev-dashboard-secret',
        secureModsKey: env.SECURE_MODS_KEY || null,
        emotesFile: env.EMOTES_FILE || null,
        blockedIps: (env.BLOCKED_IPS || '').split(',').map((s) => s.trim()).filter(Boolean),
        ttl: {
            launcher: Number(env.LAUNCHER_TOKEN_TTL || 86400),
            pending: Number(env.PENDING_TOKEN_TTL || 86400),
            mod: Number(env.MOD_TOKEN_TTL || 43200)
        }
    }
}

// -----------------------------------------------------------------------------
// HTTP 유틸
// -----------------------------------------------------------------------------

function sendJson(res, status, payload, requestId) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        'X-Request-Id': requestId
    })
    res.end(body)
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (chunk) => {
            size += chunk.length
            if (size > 5 * 1024 * 1024) {
                reject(new ApiError(400, 'BAD_REQUEST', '요청 본문이 너무 큽니다.'))
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => {
            if (chunks.length === 0) {
                resolve({})
                return
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch (_) {
                reject(new ApiError(400, 'BAD_REQUEST', 'JSON 형식이 올바르지 않습니다.'))
            }
        })
        req.on('error', reject)
    })
}

function getBearer(req) {
    const header = req.headers.authorization || ''
    const match = /^Bearer (.+)$/.exec(header)
    return match ? match[1] : null
}

function verifyOrThrow(token, secret, type) {
    const payload = jwt.verify(token, secret)
    if (payload == null || (type != null && payload.typ !== type)) {
        throw new ApiError(401, 'INVALID_TOKEN', '토큰이 유효하지 않거나 만료되었습니다.')
    }
    return payload
}

function requireAdmin(req, config) {
    const token = getBearer(req)
    const expectedTokens = [config.adminApiKey, config.adminApiToken].filter(Boolean).map((value) => Buffer.from(String(value)))
    const actual = Buffer.from(String(token || ''))
    const valid = expectedTokens.some((expected) =>
        actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
    )
    if (!valid) {
        throw new ApiError(401, 'INVALID_TOKEN', '관리자 키가 올바르지 않습니다.')
    }
}

// -----------------------------------------------------------------------------
// 요청 제한 (간단한 인메모리 윈도우)
// -----------------------------------------------------------------------------

const buckets = new Map()

const RATE_LIMIT_PER_MINUTE = Math.max(600, Number(process.env.RATE_LIMIT_PER_MINUTE || 3000))

function rateLimit(key, limit = RATE_LIMIT_PER_MINUTE, windowMs = 60000) {
    const now = Date.now()
    const bucket = buckets.get(key)
    if (bucket == null || now - bucket.start >= windowMs) {
        buckets.set(key, { start: now, count: 1 })
        return
    }
    bucket.count += 1
    if (bucket.count > limit) {
        throw new ApiError(429, 'RATE_LIMITED', '요청이 너무 많습니다.')
    }
}

// -----------------------------------------------------------------------------
// DB 헬퍼
// -----------------------------------------------------------------------------

const seenLegacyTokens = new Set()
const seenMultiAccount = new Set()

const authFailureWindows = new Map()
const tokenIpHistory = new Map()

function noteAuthFailure(ip) {
    const key = String(ip || 'unknown')
    const now = Date.now()
    const arr = (authFailureWindows.get(key) || []).filter((ts) => now - ts < 10 * 60 * 1000)
    arr.push(now)
    authFailureWindows.set(key, arr)
    return arr.length
}

function noteTokenIp(sub, sid, ip) {
    const key = String(sub) + ':' + String(sid || '')
    const now = Date.now()
    const prev = tokenIpHistory.get(key)
    tokenIpHistory.set(key, { ip: String(ip || ''), at: now })
    if (prev != null && prev.ip !== String(ip || '') && now - prev.at < 10 * 60 * 1000) {
        return { from: prev.ip, to: String(ip || '') }
    }
    return null
}

function securityEvent(db, kind, severity, data) {
    const maskedIp = data.ip
    // 같은 IP/경로에서 반복되는 무효 토큰/비활성 세션 이벤트는 10분간 1건만 남긴다.
    if (kind === 'token_invalid' || kind === 'session_inactive' || kind === 'mod_api_token_invalid') {
        const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
        const path = data.detail && data.detail.path ? data.detail.path : ''
        const recent = db.prepare(
            'SELECT id, detail_json FROM security_events WHERE kind = ? AND ip = ? AND created_at > ? ORDER BY created_at DESC LIMIT 20'
        ).all(kind, maskedIp, cutoff)
        const alreadyLogged = recent.some((row) => {
            try {
                return (JSON.parse(row.detail_json).path || '') === path
            } catch (_) {
                return false
            }
        })
        if (alreadyLogged) return recent.length > 0 ? recent[0].id : null
    }
    // 밴 계정의 반복 호출은 한 사용자·종류당 1분에 1건만 남긴다.
    if (kind === 'banned_access' || kind === 'ban_evasion') {
        const cutoff = new Date(Date.now() - 60 * 1000).toISOString()
        const recent = data.uuid
            ? db.prepare('SELECT id FROM security_events WHERE kind = ? AND uuid = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1').get(kind, data.uuid, cutoff)
            : (data.nickname
                ? db.prepare('SELECT id FROM security_events WHERE kind = ? AND nickname = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1').get(kind, data.nickname, cutoff)
                : null)
        if (recent) return recent.id
    }
    const id = newId()
    db.prepare(
        `INSERT INTO security_events (id, kind, severity, uuid, nickname, ip, detail_json, acknowledged, notified, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`
    ).run(
        id,
        kind,
        severity || 'warn',
        data.uuid || null,
        data.nickname || null,
        maskedIp,
        JSON.stringify(data.detail || {}),
        nowIso()
    )
    audit(db, 'system', 'security_' + kind, data.uuid || null, {
        kind,
        severity: severity || 'warn',
        nickname: data.nickname || null,
        ip: data.ip,
        detail: data.detail || {}
    })
    return id
}

function audit(db, actor, action, targetUuid, payload) {
    db.prepare(
        'INSERT INTO audit_log (actor, action, target_uuid, payload_json, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(actor || null, action, targetUuid || null, payload == null ? null : JSON.stringify(payload), nowIso())
}

function activeBan(db, uuid) {
    return db.prepare(
        `SELECT * FROM bans
         WHERE uuid = ? AND active = 1 AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT 1`
    ).get(uuid, nowIso()) || null
}

function isBanned(db, user) {
    return user.status === 'banned' || activeBan(db, user.uuid) != null
}

function nextRequestId(db) {
    const day = todayCompact()
    for (let i = 1; i <= 9999; i += 1) {
        const id = `REQ-${day}-${String(i).padStart(3, '0')}`
        if (db.prepare('SELECT id FROM approval_requests WHERE id = ?').get(id) == null) {
            return id
        }
    }
    return `REQ-${day}-${Date.now()}`
}

function ensureUser(db, profile, ip) {
    const now = nowIso()
    let user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(profile.uuid)

    if (user == null) {
        db.prepare(
            `INSERT INTO users (uuid, nickname, status, first_seen_at, last_seen_at, created_at, updated_at)
             VALUES (?, ?, 'pending', ?, ?, ?, ?)`
        ).run(profile.uuid, profile.name, now, now, now, now)
        audit(db, 'system', 'user_created', profile.uuid, { nickname: profile.name, ip: ip })
    } else {
        db.prepare('UPDATE users SET nickname = ?, last_seen_at = ?, updated_at = ? WHERE uuid = ?')
            .run(profile.name, now, now, profile.uuid)
    }

    return db.prepare('SELECT * FROM users WHERE uuid = ?').get(profile.uuid)
}

function openRequest(db, uuid) {
    return db.prepare(
        `SELECT * FROM approval_requests
         WHERE uuid = ? AND status IN ('pending', 'held')
         ORDER BY requested_at DESC LIMIT 1`
    ).get(uuid) || null
}

function createApprovalRequest(db, user, ip) {
    const id = nextRequestId(db)
    db.prepare(
        'INSERT INTO approval_requests (id, uuid, nickname, status, requested_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, user.uuid, user.nickname, 'pending', nowIso())
    audit(db, 'system', 'approval_requested', user.uuid, { requestId: id, ip: ip })
    return db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id)
}

function normalizeNickname(value) {
    return String(value == null ? '' : value).normalize('NFC').trim().toLowerCase().replace(/\s+/g, '')
}

// -----------------------------------------------------------------------------
// 모드 토큰 세션 (access JWT + 1회용 refresh)
// -----------------------------------------------------------------------------

const MOD_REFRESH_TTL_MS = 24 * 60 * 60 * 1000       // sliding 24시간
const MOD_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 세션 절대 만료 30일
const MOD_IDLE_TTL_MS = 72 * 60 * 60 * 1000          // 유휴 만료 72시간
const MOD_REFRESH_GRACE_MS = 24 * 60 * 60 * 1000     // access 만료 후 24시간까지 갱신 허용
const MOD_REFRESH_IN_PROGRESS_MS = 60 * 1000         // 같은 RT 동시 갱신 유예 60초
const MOD_PREVIOUS_VER_GRACE_MS = 60 * 1000          // refresh 직후 이전 ver 허용 시간

function ensureModAuthTables(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS mod_sessions (
            id                  TEXT PRIMARY KEY,
            uuid                TEXT,
            hwid                TEXT,
            access_jti          TEXT,
            refresh_hash        TEXT,
            refresh_expires_at  TEXT,
            absolute_expires_at TEXT,
            last_refresh_at     TEXT,
            ver                 INTEGER DEFAULT 0,
            previous_ver        INTEGER,
            grace_until         TEXT,
            parent_sid          TEXT,
            client_id           TEXT,
            revoked             INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS refresh_requests (
            key           TEXT PRIMARY KEY,
            session_id    TEXT,
            response_json TEXT,
            created_at    TEXT,
            expires_at    TEXT
        );
    `)

    // 기존 DB에는 grace 컬럼이 없으므로 additive migration으로 추가한다.
    const columns = new Set(db.prepare('PRAGMA table_info(mod_sessions)').all().map((row) => row.name))
    if (!columns.has('previous_ver')) {
        db.exec('ALTER TABLE mod_sessions ADD COLUMN previous_ver INTEGER')
    }
    if (!columns.has('grace_until')) {
        db.exec('ALTER TABLE mod_sessions ADD COLUMN grace_until TEXT')
    }
    if (!columns.has('parent_sid')) {
        db.exec('ALTER TABLE mod_sessions ADD COLUMN parent_sid TEXT')
    }
    if (!columns.has('client_id')) {
        db.exec('ALTER TABLE mod_sessions ADD COLUMN client_id TEXT')
    }

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_mod_sessions_refresh_hash ON mod_sessions(refresh_hash);
        CREATE INDEX IF NOT EXISTS idx_refresh_requests_session ON refresh_requests(session_id);
    `)
}

// 회전에 사용된 refreshToken 해시는 refresh_requests 에 예약 키로 남겨 재사용을 감지한다.
const USED_REFRESH_KEY_PREFIX = 'used:'

function isModTokenVersionAllowed(session, tokenVer, nowMs = Date.now()) {
    if (session == null) return true
    if (Number(session.revoked) === 1) return false

    const ver = Number.isFinite(Number(tokenVer)) ? Number(tokenVer) : 0
    const currentVer = Number.isFinite(Number(session.ver)) ? Number(session.ver) : 0
    if (ver === currentVer) return true

    // refresh 직후 잠깐 동안은 직전 버전을 허용해 게임/런처 사이의
    // 토큰 전달 지연으로 생기는 401을 흡수한다.
    const previousVer = Number(session.previous_ver)
    const graceUntil = Date.parse(String(session.grace_until || ''))
    return Number.isFinite(previousVer)
        && ver === previousVer
        && Number.isFinite(graceUntil)
        && nowMs < graceUntil
}

function hashRefreshToken(config, raw) {
    return crypto.createHmac('sha256', config.jwtSecret).update(String(raw)).digest('hex')
}

function newRefreshToken() {
    return 'rt_' + crypto.randomBytes(32).toString('base64url')
}

function signModAccessToken(config, user, sessionId, hwid, ver, jti) {
    return jwt.sign(
        { sub: user.uuid, sid: sessionId, nickname: user.nickname, hwid, ver, jti, typ: 'mod' },
        config.jwtSecret,
        config.ttl.mod
    )
}

// jwt.verify 는 exp 만료를 무조건 거부하므로, refresh 유예 판정용으로 서명만 검증한다.
function verifyTokenSignatureOnly(token, secret) {
    if (typeof token !== 'string') return null
    const parts = token.split('.')
    if (parts.length !== 3) return null

    const [header, body, signature] = parts
    const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest()
    let actual
    try {
        actual = Buffer.from(signature, 'base64url')
    } catch (_) {
        return null
    }
    if (actual.length !== expected.length) return null
    if (!crypto.timingSafeEqual(actual, expected)) return null

    try {
        return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    } catch (_) {
        return null
    }
}

function issueTokens(config, user, sessionId, db) {
    ensureModAuthTables(db)

    const now = Date.now()
    const nowAt = new Date(now).toISOString()
    const launcherSession = db.prepare('SELECT hwid_hash FROM launcher_sessions WHERE id = ?').get(sessionId)
    const existing = db.prepare('SELECT ver, absolute_expires_at FROM mod_sessions WHERE id = ?').get(sessionId)
    const hwid = launcherSession != null ? launcherSession.hwid_hash : null
    const ver = existing != null && Number.isFinite(Number(existing.ver)) ? Number(existing.ver) : 0
    const jti = crypto.randomUUID()
    const accessToken = signModAccessToken(config, user, sessionId, hwid, ver, jti)
    const refreshToken = newRefreshToken()
    const refreshExpiresAt = new Date(now + MOD_REFRESH_TTL_MS).toISOString()
    const absoluteExpiresAt = existing != null && existing.absolute_expires_at != null
        ? existing.absolute_expires_at
        : new Date(now + MOD_ABSOLUTE_TTL_MS).toISOString()

    db.prepare(
        `INSERT INTO mod_sessions
         (id, uuid, hwid, access_jti, refresh_hash, refresh_expires_at, absolute_expires_at, last_refresh_at, ver, revoked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
             uuid = excluded.uuid,
             hwid = excluded.hwid,
             access_jti = excluded.access_jti,
             refresh_hash = excluded.refresh_hash,
             refresh_expires_at = excluded.refresh_expires_at,
             last_refresh_at = excluded.last_refresh_at,
             ver = excluded.ver,
             revoked = 0`
    ).run(
        sessionId,
        user.uuid,
        hwid,
        jti,
        hashRefreshToken(config, refreshToken),
        refreshExpiresAt,
        absoluteExpiresAt,
        nowAt,
        ver
    )

    return {
        sessionToken: jwt.sign(
            { sub: user.uuid, sid: sessionId, nickname: user.nickname, typ: 'launcher' },
            config.jwtSecret,
            config.ttl.launcher
        ),
        modToken: accessToken,
        refreshToken,
        modExpiresAt: new Date(now + config.ttl.mod * 1000).toISOString()
    }
}

function issueChildTokens(config, user, parentSid, hwid, clientId, db) {
    ensureModAuthTables(db)

    const now = Date.now()
    const nowAt = new Date(now).toISOString()
    const sessionId = newId()
    const ver = 0
    const jti = crypto.randomUUID()
    const accessToken = signModAccessToken(config, user, sessionId, hwid, ver, jti)
    const refreshToken = newRefreshToken()
    const refreshExpiresAt = new Date(now + MOD_REFRESH_TTL_MS).toISOString()
    const absoluteExpiresAt = new Date(now + MOD_ABSOLUTE_TTL_MS).toISOString()

    db.prepare(
        `INSERT INTO mod_sessions
         (id, uuid, hwid, access_jti, refresh_hash, refresh_expires_at, absolute_expires_at,
          last_refresh_at, ver, revoked, parent_sid, client_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(
        sessionId,
        user.uuid,
        hwid || null,
        jti,
        hashRefreshToken(config, refreshToken),
        refreshExpiresAt,
        absoluteExpiresAt,
        nowAt,
        ver,
        parentSid || null,
        clientId || null
    )

    return {
        sessionId,
        modToken: accessToken,
        refreshToken,
        modExpiresAt: new Date(now + config.ttl.mod * 1000).toISOString()
    }
}

// -----------------------------------------------------------------------------
// 런처 핸들러
// -----------------------------------------------------------------------------

async function supportReport(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'launcher')
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null) {
        throw new ApiError(401, 'INVALID_TOKEN', '사용자를 찾을 수 없습니다.')
    }

    const report = body != null && typeof body === 'object' ? body : {}
    const id = 'RPT-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase()
    db.prepare(
        'INSERT INTO support_reports (id, uuid, nickname, launcher_version, os, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
        id,
        user.uuid,
        user.nickname,
        report.launcherVersion || null,
        report.os && report.os.platform ? report.os.platform + ' ' + (report.os.release || '') : (report.osName || null),
        JSON.stringify(report),
        nowIso()
    )
    audit(db, user.nickname, 'support_report', user.uuid, { reportId: id })

    return { status: 200, payload: { ok: true, id } }
}

async function launcherSessionStart(ctx) {
    const { db, config, body, ip } = ctx

    const profile = await verifyMinecraftToken(
        body.minecraftAccessToken,
        config.devAllowFakeToken
    )
    if (profile == null) {
        throw new ApiError(401, 'INVALID_TOKEN', 'Minecraft 토큰이 유효하지 않습니다.')
    }

    if (body.launcherVersion != null && !versionAtLeast(body.launcherVersion, config.minLauncherVersion)) {
        securityEvent(db, 'outdated_launcher', 'warn', {
            ip, detail: { launcherVersion: body.launcherVersion, minVersion: config.minLauncherVersion }
        })
        throw new ApiError(
            426,
            'OUTDATED_LAUNCHER',
            `런처를 ${config.minLauncherVersion} 이상으로 업데이트해 주세요.`
        )
    }

    const user = ensureUser(db, profile, ip)

    try {
        const bannedSessions = db.prepare(
            `SELECT u.uuid, u.nickname, ls.ip, ls.hwid_hash
             FROM bans b JOIN users u ON u.uuid = b.uuid
             LEFT JOIN launcher_sessions ls ON ls.uuid = u.uuid
             WHERE b.active = 1`
        ).all()
        const hit = bannedSessions.find((b) =>
            b.uuid !== user.uuid && ((ip && b.ip === ip) || (body.hwidHash && b.hwid_hash === body.hwidHash))
        )
        if (hit != null) {
            securityEvent(db, 'ban_evasion', 'high', {
                uuid: user.uuid, nickname: user.nickname, ip,
                detail: { bannedUuid: hit.uuid, bannedNickname: hit.nickname, path: '/v1/launcher/session/start' }
            })
        }
    } catch (_) { /* ignore */ }

    try {
        if (body.hwidHash) {
            const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
            const rows = db.prepare('SELECT DISTINCT uuid FROM launcher_sessions WHERE hwid_hash = ? AND started_at >= ?').all(body.hwidHash, since)
            if (rows.length >= 3 && !seenMultiAccount.has(body.hwidHash)) {
                seenMultiAccount.add(body.hwidHash)
                securityEvent(db, 'multi_account', 'warn', {
                    uuid: user.uuid, nickname: user.nickname, ip,
                    detail: { hwidHash: body.hwidHash, accounts: rows.length, windowHours: 24 }
                })
            }
        }
    } catch (_) { /* ignore */ }

    if (isBanned(db, user)) {
        securityEvent(db, 'banned_access', 'high', {
            uuid: user.uuid, nickname: user.nickname, ip,
            detail: { path: '/v1/launcher/session/start', reason: 'banned' }
        })
        const ban = activeBan(db, user.uuid)
        throw new ApiError(403, 'BANNED', ban && ban.reason ? ban.reason : '마을원 자격이 종료되었습니다.')
    }

    if (user.status === 'pending') {
        const req = openRequest(db, user.uuid) || createApprovalRequest(db, user, ip)
        const pendingToken = jwt.sign(
            { sub: user.uuid, typ: 'pending', rid: req.id },
            config.jwtSecret,
            config.ttl.pending
        )
        return {
            status: 403,
            payload: {
                status: 'pending',
                requestId: req.id,
                pendingToken,
                message: '관리자 승인 대기 중입니다. 관리자에게 문의하세요.'
            }
        }
    }

    // 이전에 열린 런처 세션 정리

    const staleSessionCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    db.prepare('UPDATE launcher_sessions SET ended_at = ? WHERE uuid = ? AND ended_at IS NULL AND last_heartbeat_at < ?')
        .run(nowIso(), user.uuid, staleSessionCutoff)
    try { db.prepare('DELETE FROM player_currency_balances WHERE uuid = ?').run(user.uuid) } catch (_) { }

    const sessionId = newId()
    db.prepare(
        `INSERT INTO launcher_sessions
         (id, uuid, started_at, last_heartbeat_at, ip, ip_masked, launcher_version, os, hwid_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        sessionId,
        user.uuid,
        nowIso(),
        nowIso(),
        ip || null,
        ip,
        body.launcherVersion || null,
        body.os || null,
        body.hwidHash || null
    )

    const tokens = issueTokens(config, user, sessionId, db)
    audit(db, user.nickname || user.uuid, 'launcher_session_start', user.uuid, {
        sessionId,
        launcherVersion: body.launcherVersion || null,
        ip: ip
    })

    return {
        status: 200,
        payload: {
            status: 'approved',
            ...tokens,
            user: { uuid: user.uuid, nickname: user.nickname },
            server: { address: config.serverAddress, port: config.serverPort },
            minLauncherVersion: config.minLauncherVersion
        }
    }
}

async function launcherStatus(ctx) {
    const { db, config } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'pending')
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null) {
        throw new ApiError(401, 'INVALID_TOKEN', '사용자를 찾을 수 없습니다.')
    }
    if (isBanned(db, user)) {
        throw new ApiError(403, 'BANNED', '마을원 자격이 종료되었습니다.')
    }
    if (user.status === 'approved') {
        return { status: 200, payload: { status: 'approved' } }
    }
    const req = openRequest(db, user.uuid)
    return {
        status: 200,
        payload: { status: 'pending', requestId: req ? req.id : null }
    }
}

async function launcherHeartbeat(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'launcher')
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null) {
        throw new ApiError(401, 'INVALID_TOKEN', '사용자를 찾을 수 없습니다.')
    }
    if (isBanned(db, user)) {
        throw new ApiError(403, 'BANNED', '마을원 자격이 종료되었습니다.')
    }

    db.prepare(
        'UPDATE launcher_sessions SET last_heartbeat_at = ? WHERE id = ? AND uuid = ?'
    ).run(nowIso(), payload.sid, user.uuid)

    return {
        status: 200,
        payload: {
            ok: true,
            status: 'approved',
            minLauncherVersion: config.minLauncherVersion,
            uptimeSeconds: body.uptimeSeconds || null
        }
    }
}

async function launcherSessionEnd(ctx) {
    const { db, config } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'launcher')
    db.prepare('UPDATE launcher_sessions SET ended_at = ? WHERE id = ? AND uuid = ? AND ended_at IS NULL')
        .run(nowIso(), payload.sid, payload.sub)
    const endedUser = db.prepare('SELECT nickname FROM users WHERE uuid = ?').get(payload.sub)
    audit(db, (endedUser && endedUser.nickname) || payload.sub, 'launcher_session_end', payload.sub, { sessionId: payload.sid })
    return { status: 200, payload: { ok: true } }
}

// -----------------------------------------------------------------------------
// 모드 핸들러
// -----------------------------------------------------------------------------

async function modSessionChild(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'launcher')
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null || isBanned(db, user)) {
        throw new ApiError(403, 'BANNED', '사용할 수 없는 계정입니다.')
    }
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : ''
    if (!clientId || clientId.length > 120) {
        throw new ApiError(400, 'BAD_REQUEST', 'clientId가 필요합니다.')
    }

    // 같은 런처가 만든 자식 세션이 너무 많이 쌓이지 않도록 제한한다.
    const active = db.prepare(
        `SELECT COUNT(*) AS n FROM mod_sessions
         WHERE parent_sid = ? AND revoked = 0 AND absolute_expires_at > ?`
    ).get(payload.sid, nowIso())
    if (Number(active.n) >= 8) {
        throw new ApiError(429, 'TOO_MANY_SESSIONS', '동시에 실행할 수 있는 게임 세션 수를 초과했습니다.')
    }

    const launcherSession = db.prepare('SELECT hwid_hash FROM launcher_sessions WHERE id = ?').get(payload.sid)
    const hwid = launcherSession != null ? launcherSession.hwid_hash : null
    const tokens = issueChildTokens(config, user, payload.sid, hwid, clientId, db)
    return {
        status: 200,
        payload: {
            ok: true,
            sessionId: tokens.sessionId,
            modToken: tokens.modToken,
            refreshToken: tokens.refreshToken,
            modExpiresAt: tokens.modExpiresAt
        }
    }
}

async function modSessionStart(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null || isBanned(db, user)) {
        securityEvent(db, 'banned_access', 'high', {
            uuid: user ? user.uuid : null, nickname: user ? user.nickname : null, ip: ctx.ip,
            detail: { path: '/v1/mod/verify', reason: 'banned' }
        })
        throw new ApiError(403, 'BANNED', '사용할 수 없는 계정입니다.')
    }

    // 이전에 열린 세션이 남아 있으면 종료 처리 (중복 방지)
    db.prepare('UPDATE game_sessions SET left_at = ?, updated_at = ? WHERE uuid = ? AND left_at IS NULL')
        .run(nowIso(), nowIso(), user.uuid)

    const sessionId = newId()
    db.prepare(
        `INSERT INTO game_sessions
         (id, uuid, server_address, joined_at, dimension, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
        sessionId,
        user.uuid,
        body.serverAddress || config.serverAddress,
        nowIso(),
        body.dimension || null,
        nowIso(),
        nowIso()
    )

    return { status: 200, payload: { ok: true, sessionId } }
}

async function modEmotes(ctx) {
    const { config } = ctx
    verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    if (!config.emotesFile) throw new ApiError(500, 'NO_EMOTES', '이모트 데이터가 설정되지 않았습니다.')
    const raw = require('node:fs').readFileSync(config.emotesFile, 'utf8')
    return { status: 200, payload: JSON.parse(raw) }
}

async function modKey(ctx) {
    const { db, config } = ctx
    try {
        verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'launcher')
    } catch (err) {
        securityEvent(db, 'token_invalid', 'warn', { ip: ctx.ip, detail: { path: '/v1/mod/key', reason: err.code || 'INVALID_TOKEN' } })
        throw err
    }
    if (!config.secureModsKey) {
        throw new ApiError(500, 'NO_KEY', '보안 모드 키가 설정되지 않았습니다.')
    }
    return { status: 200, payload: { ok: true, key: config.secureModsKey } }
}


async function launcherVersionInfo(ctx) {
    let latest = ctx.config.minLauncherVersion || '0.0.0'
    try {
        const text = require('node:fs').readFileSync('/var/www/eunwol/launcher/latest.yml', 'utf8')
        const match = text.match(/^version:\s*(\S+)/m)
        if (match) latest = match[1].trim()
    } catch (_) { /* fallback */ }
    return {
        status: 200,
        payload: {
            ok: true,
            latest,
            min: ctx.config.minLauncherVersion || '0.0.0',
            downloadUrl: 'https://eunwol.duckdns.org/launcher/Eunwol-Launcher-setup.exe'
        }
    }
}

async function modVerify(ctx) {
    const { db, config } = ctx
    ensureModAuthTables(db)
    let payload
    try {
        payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    } catch (err) {
        securityEvent(db, 'token_invalid', 'warn', { ip: ctx.ip, detail: { path: '/v1/mod/verify', reason: err.code || 'INVALID_TOKEN' } })
        if (noteAuthFailure(ctx.ip) === 5) {
            securityEvent(db, 'brute_force', 'high', { ip: ctx.ip, detail: { path: '/v1/mod/verify', windowMinutes: 10, threshold: 5 } })
        }
        throw err
    }
    if (payload.nickname == null && payload.sid != null && !seenLegacyTokens.has(payload.sid)) {
        seenLegacyTokens.add(payload.sid)
        securityEvent(db, 'legacy_token', 'info', { ip: ctx.ip, detail: { path: '/v1/mod/verify', sid: payload.sid } })
    }
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null || isBanned(db, user)) {
        securityEvent(db, 'banned_access', 'high', {
            uuid: user ? user.uuid : null,
            nickname: user ? user.nickname : null,
            ip: ctx.ip,
            detail: { path: '/v1/mod/verify', reason: 'banned' }
        })
        throw new ApiError(403, 'BANNED', '사용할 수 없는 계정입니다.')
    }
    if (user.status === 'pending') {
        throw new ApiError(403, 'PENDING', '?뱀씤 ?湲?以묒엯?덈떎.')
    }
    if (payload.sid != null) {
        // 자식 세션은 런처가 종료된 뒤에도 게임이 독립적으로 갱신할 수 있다.
        const modSession = db.prepare(
            'SELECT ver, previous_ver, grace_until, revoked, parent_sid FROM mod_sessions WHERE id = ?'
        ).get(payload.sid)
        const isChildSession = modSession != null && modSession.parent_sid != null
        if (!isChildSession) {
            const session = db.prepare('SELECT ended_at, last_heartbeat_at FROM launcher_sessions WHERE id = ?').get(payload.sid)
            const heartbeatCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
            if (session == null || session.ended_at != null || session.last_heartbeat_at == null || session.last_heartbeat_at < heartbeatCutoff) {
                throw new ApiError(401, 'SESSION_INACTIVE', '런처가 종료되어 모드 인증이 만료되었습니다.')
            }
        }

        // refresh 회전으로 세션 ver 가 올라간 뒤에는 이전 access JWT 를 무효화한다.
        if (modSession != null && !isModTokenVersionAllowed(modSession, payload.ver, Date.now())) {
            const tokenVer = payload.ver == null ? 0 : Number(payload.ver)
            securityEvent(db, 'session_inactive', 'warn', {
                uuid: user.uuid,
                nickname: user.nickname,
                ip: ctx.ip,
                detail: { path: '/v1/mod/verify', sessionId: payload.sid, tokenVer, sessionVer: Number(modSession.ver) }
            })
            throw new ApiError(401, 'SESSION_INACTIVE', '모드 인증이 갱신되었습니다. 다시 인증해 주세요.')
        }
    }
    const ipChange = noteTokenIp(user.uuid, payload.sid, ctx.ip)
    if (ipChange != null) {
        securityEvent(db, 'distribution_suspect', 'warn', {
            uuid: user.uuid, nickname: user.nickname, ip: ctx.ip,
            detail: { reason: 'token_ip_changed', from: ipChange.from, to: ipChange.to, windowMinutes: 10 }
        })
    }
    if (payload.nickname != null && normalizeNickname(payload.nickname) !== normalizeNickname(user.nickname)) {
        securityEvent(db, 'token_mismatch', 'high', {
            uuid: user.uuid, nickname: user.nickname, ip: ctx.ip,
            detail: { tokenNickname: payload.nickname, reason: 'nickname_mismatch' }
        })
        throw new ApiError(403, 'NICKNAME_MISMATCH', '?좏겙???댁씠 ?꾩옱 ?꾨떕?꾩씠?뚯쓽 ?댁씠?뚯쓳?덈떎.')
    }
    return {
        status: 200,
        payload: {
            ok: true,
            uuid: user.uuid,
            nickname: user.nickname,
            expiresAt: payload.exp != null ? new Date(payload.exp * 1000).toISOString() : null
        }
    }
}

async function modRefresh(ctx) {
    const { db, config, body, ip } = ctx
    ensureModAuthTables(db)

    const nowMs = Date.now()
    const nowAt = new Date(nowMs).toISOString()
    const payload = verifyTokenSignatureOnly(getBearer(ctx.req), config.jwtSecret)

    if (payload == null || payload.typ !== 'mod' || typeof payload.exp !== 'number') {
        securityEvent(db, 'refresh_invalid', 'warn', {
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'access_token_invalid' }
        })
        throw new ApiError(401, 'INVALID_TOKEN', 'accessToken 이 유효하지 않습니다.')
    }
    if (payload.exp * 1000 + MOD_REFRESH_GRACE_MS < nowMs) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: payload.sub || null,
            nickname: payload.nickname || null,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'access_token_expired' }
        })
        throw new ApiError(401, 'INVALID_TOKEN', 'accessToken 갱신 유예 시간이 지났습니다.')
    }

    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken : ''
    const hwid = typeof body.hwid === 'string' ? body.hwid.trim() : ''
    const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : ''
    if (!refreshToken || !hwid || !idempotencyKey) {
        throw new ApiError(400, 'BAD_REQUEST', 'refreshToken, hwid, idempotencyKey 가 필요합니다.')
    }
    if (refreshToken.length > 256 || idempotencyKey.length > 200) {
        throw new ApiError(400, 'BAD_REQUEST', '요청 값이 너무 깁니다.')
    }
    if (idempotencyKey.startsWith(USED_REFRESH_KEY_PREFIX)) {
        throw new ApiError(400, 'BAD_REQUEST', '사용할 수 없는 idempotencyKey 입니다.')
    }

    // 같은 idempotencyKey 로 재시도한 경우: 저장된 응답을 그대로 돌려준다.
    const storedRequest = db.prepare(
        'SELECT key, session_id, response_json, expires_at FROM refresh_requests WHERE key = ?'
    ).get(idempotencyKey)
    if (storedRequest != null) {
        if (storedRequest.expires_at != null && storedRequest.expires_at <= nowAt) {
            db.prepare('DELETE FROM refresh_requests WHERE key = ?').run(idempotencyKey)
        } else if (storedRequest.session_id === payload.sid) {
            try {
                return { status: 200, payload: JSON.parse(storedRequest.response_json) }
            } catch (_) {
                db.prepare('DELETE FROM refresh_requests WHERE key = ?').run(idempotencyKey)
            }
        } else {
            securityEvent(db, 'refresh_duplicate', 'warn', {
                uuid: payload.sub || null,
                nickname: payload.nickname || null,
                ip,
                detail: { path: '/v1/mod/refresh', reason: 'idempotency_key_session_mismatch' }
            })
            throw new ApiError(409, 'REFRESH_IN_PROGRESS', '다른 세션에서 사용 중인 idempotencyKey 입니다.')
        }
    }

    const refreshHash = hashRefreshToken(config, refreshToken)
    let session = db.prepare('SELECT * FROM mod_sessions WHERE refresh_hash = ? LIMIT 1').get(refreshHash)
    let usedInfo = null
    if (session == null) {
        usedInfo = db.prepare(
            'SELECT session_id, response_json, created_at FROM refresh_requests WHERE key = ?'
        ).get(USED_REFRESH_KEY_PREFIX + refreshHash) || null
        if (usedInfo != null) {
            session = db.prepare('SELECT * FROM mod_sessions WHERE id = ?').get(usedInfo.session_id)
        }
    }

    if (session == null) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: payload.sub || null,
            nickname: payload.nickname || null,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'refresh_not_found' }
        })
        throw new ApiError(401, 'INVALID_REFRESH', 'refreshToken 이 유효하지 않습니다.')
    }

    // access JWT 와 refreshToken 이 같은 세션에 속해야 한다.
    if (payload.sid !== session.id) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: payload.sub || null,
            nickname: payload.nickname || null,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'session_mismatch', sessionId: session.id }
        })
        throw new ApiError(401, 'INVALID_REFRESH', 'refreshToken 이 세션과 일치하지 않습니다.')
    }

    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(session.uuid)
    if (user == null) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'user_not_found', sessionId: session.id }
        })
        throw new ApiError(401, 'INVALID_REFRESH', 'refreshToken 이 유효하지 않습니다.')
    }
    if (isBanned(db, user)) {
        securityEvent(db, 'banned_access', 'high', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'banned' }
        })
        const ban = activeBan(db, user.uuid)
        throw new ApiError(403, 'BANNED', ban && ban.reason ? ban.reason : '사용할 수 없는 계정입니다.')
    }
    if (Number(session.revoked) === 1) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'session_revoked', sessionId: session.id }
        })
        throw new ApiError(401, 'INVALID_REFRESH', 'refresh 세션이 폐기되었습니다.')
    }
    if (session.refresh_expires_at != null && session.refresh_expires_at <= nowAt) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'refresh_expired', sessionId: session.id }
        })
        throw new ApiError(401, 'INVALID_REFRESH', 'refreshToken 이 만료되었습니다.')
    }
    if (session.absolute_expires_at != null && session.absolute_expires_at <= nowAt) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'absolute_expired', sessionId: session.id }
        })
        throw new ApiError(401, 'INVALID_REFRESH', '세션의 절대 만료 시간이 지났습니다.')
    }
    if (session.last_refresh_at != null) {
        const lastRefreshMs = Date.parse(session.last_refresh_at)
        if (Number.isFinite(lastRefreshMs) && nowMs - lastRefreshMs > MOD_IDLE_TTL_MS) {
            securityEvent(db, 'refresh_invalid', 'warn', {
                uuid: user.uuid,
                nickname: user.nickname,
                ip,
                detail: { path: '/v1/mod/refresh', reason: 'idle_expired', sessionId: session.id }
            })
            throw new ApiError(401, 'INVALID_REFRESH', '장시간 사용되지 않아 refreshToken 이 만료되었습니다.')
        }
    }

    // 부모 세션은 런처 heartbeat가 살아 있어야 하지만,
    // 자식 세션은 게임이 detached로 실행될 수 있으므로 독립적으로 갱신한다.
    if (session.parent_sid == null) {
        const launcherSession = db.prepare(
            'SELECT ended_at, last_heartbeat_at FROM launcher_sessions WHERE id = ?'
        ).get(session.id)
        const heartbeatCutoff = new Date(nowMs - 10 * 60 * 1000).toISOString()
        if (
            launcherSession == null ||
            launcherSession.ended_at != null ||
            launcherSession.last_heartbeat_at == null ||
            launcherSession.last_heartbeat_at < heartbeatCutoff
        ) {
            securityEvent(db, 'session_inactive', 'warn', {
                uuid: user.uuid,
                nickname: user.nickname,
                ip,
                detail: { path: '/v1/mod/refresh', sessionId: session.id }
            })
            throw new ApiError(401, 'SESSION_INACTIVE', '런처가 종료되어 모드 인증을 갱신할 수 없습니다.')
        }
    }

    // 이미 회전에 사용된 refreshToken 이 다시 왔는지 판정한다.
    if (usedInfo != null) {
        const sameHwid = session.hwid == null || String(session.hwid) === hwid
        const usedAt = Date.parse(usedInfo.created_at)
        if (sameHwid && Number.isFinite(usedAt) && nowMs - usedAt <= MOD_REFRESH_IN_PROGRESS_MS) {
            securityEvent(db, 'refresh_duplicate', 'warn', {
                uuid: user.uuid,
                nickname: user.nickname,
                ip,
                detail: { path: '/v1/mod/refresh', reason: 'refresh_in_progress', sessionId: session.id }
            })
            throw new ApiError(409, 'REFRESH_IN_PROGRESS', '토큰 갱신이 이미 진행 중입니다.')
        }

        tx(db, () => {
            db.prepare('UPDATE mod_sessions SET revoked = 1, ver = COALESCE(ver, 0) + 1 WHERE id = ?').run(session.id)
        })
        securityEvent(db, 'token_replay', 'high', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip,
            detail: {
                path: '/v1/mod/refresh',
                reason: 'refresh_token_reuse',
                sessionId: session.id,
                hwid,
                usedAt: usedInfo.created_at
            }
        })
        throw new ApiError(401, 'TOKEN_REPLAY', '이미 사용된 refreshToken 입니다.')
    }

    if (session.hwid != null && String(session.hwid) !== hwid) {
        securityEvent(db, 'refresh_invalid', 'warn', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip,
            detail: { path: '/v1/mod/refresh', reason: 'hwid_mismatch', sessionId: session.id }
        })
        throw new ApiError(401, 'INVALID_REFRESH', 'hwid 가 refreshToken 과 일치하지 않습니다.')
    }

    const previousVer = Number(session.ver) || 0
    const ver = previousVer + 1
    const graceUntil = new Date(nowMs + MOD_PREVIOUS_VER_GRACE_MS).toISOString()
    const jti = crypto.randomUUID()
    const accessToken = signModAccessToken(config, user, session.id, hwid, ver, jti)
    const nextRefreshToken = newRefreshToken()
    const nextRefreshHash = hashRefreshToken(config, nextRefreshToken)
    const refreshExpiresAt = new Date(nowMs + MOD_REFRESH_TTL_MS).toISOString()
    const response = {
        ok: true,
        accessToken,
        refreshToken: nextRefreshToken,
        expiresAt: new Date(nowMs + config.ttl.mod * 1000).toISOString()
    }

    tx(db, () => {
        db.prepare(
            `UPDATE mod_sessions
             SET access_jti = ?,
                 refresh_hash = ?,
                 refresh_expires_at = ?,
                 last_refresh_at = ?,
                 ver = ?,
                 previous_ver = ?,
                 grace_until = ?,
                 revoked = 0,
                 hwid = COALESCE(hwid, ?)
             WHERE id = ?`
        ).run(
            jti,
            nextRefreshHash,
            refreshExpiresAt,
            nowAt,
            ver,
            previousVer,
            graceUntil,
            hwid,
            session.id
        )
        const upsertRequest = db.prepare(
            `INSERT INTO refresh_requests (key, session_id, response_json, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
                 session_id = excluded.session_id,
                 response_json = excluded.response_json,
                 created_at = excluded.created_at,
                 expires_at = excluded.expires_at`
        )
        // 이번 요청의 멱등 응답
        upsertRequest.run(idempotencyKey, session.id, JSON.stringify(response), nowAt, refreshExpiresAt)
        // 회전에 사용된 이전 refreshToken 해시 (재사용 감지용, 절대 만료까지 보관)
        upsertRequest.run(
            USED_REFRESH_KEY_PREFIX + session.refresh_hash,
            session.id,
            JSON.stringify({ idempotencyKey }),
            nowAt,
            new Date(nowMs + MOD_ABSOLUTE_TTL_MS).toISOString()
        )
    })
    audit(db, user.nickname || user.uuid, 'mod_refresh', user.uuid, { sessionId: session.id, ver })

    return { status: 200, payload: response }
}

function kstDay(date) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date)
    const map = {}
    for (const part of parts) map[part.type] = part.value
    return `${map.year}-${map.month}-${map.day}`
}

function trackCurrency(db, uuid, currencies, now) {
    if (!Array.isArray(currencies) || currencies.length === 0) return
    db.exec(`
        CREATE TABLE IF NOT EXISTS player_currency_balances (
            uuid TEXT NOT NULL,
            currency_id TEXT NOT NULL,
            currency_name TEXT,
            amount INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (uuid, currency_id)
        );
        CREATE TABLE IF NOT EXISTS player_currency_daily (
            uuid TEXT NOT NULL,
            day TEXT NOT NULL,
            currency_id TEXT NOT NULL,
            currency_name TEXT,
            gained INTEGER NOT NULL DEFAULT 0,
            spent INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (uuid, day, currency_id)
        );
    `)
    const day = kstDay(new Date(now))
    for (const currency of currencies) {
        if (!currency || typeof currency.id !== 'string') continue
        const amount = Number(currency.amount)
        if (!Number.isFinite(amount)) continue
        const value = Math.floor(amount)
        const name = typeof currency.name === 'string' ? currency.name : currency.id
        const previous = db.prepare(
            'SELECT amount FROM player_currency_balances WHERE uuid = ? AND currency_id = ?'
        ).get(uuid, currency.id)
        if (previous == null) {
            db.prepare(
                'INSERT INTO player_currency_balances (uuid, currency_id, currency_name, amount, updated_at) VALUES (?, ?, ?, ?, ?)'
            ).run(uuid, currency.id, name, value, now)
            continue
        }
        const delta = value - Number(previous.amount)
        db.prepare(
            'UPDATE player_currency_balances SET amount = ?, currency_name = ?, updated_at = ? WHERE uuid = ? AND currency_id = ?'
        ).run(value, name, now, uuid, currency.id)
        if (delta === 0) continue
        db.prepare(`
            INSERT INTO player_currency_daily (uuid, day, currency_id, currency_name, gained, spent)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(uuid, day, currency_id) DO UPDATE SET
                currency_name = excluded.currency_name,
                gained = gained + excluded.gained,
                spent = spent + excluded.spent
        `).run(uuid, day, currency.id, name, delta > 0 ? delta : 0, delta < 0 ? -delta : 0)
    }
}

function trackJobLevel(db, uuid, job, now) {
    if (!job || typeof job.name !== 'string' || !Number.isFinite(Number(job.level))) return
    db.exec(`
        CREATE TABLE IF NOT EXISTS player_job_levels (
            uuid TEXT PRIMARY KEY,
            job_name TEXT NOT NULL,
            job_level INTEGER NOT NULL,
            since_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS player_job_level_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            uuid TEXT NOT NULL,
            job_name TEXT NOT NULL,
            job_level INTEGER NOT NULL,
            started_at TEXT NOT NULL,
            ended_at TEXT NOT NULL
        );
    `)
    const level = Math.floor(Number(job.level))
    const current = db.prepare('SELECT job_name, job_level, since_at FROM player_job_levels WHERE uuid = ?').get(uuid)
    if (current == null) {
        db.prepare('INSERT INTO player_job_levels (uuid, job_name, job_level, since_at, updated_at) VALUES (?, ?, ?, ?, ?)')
            .run(uuid, job.name, level, now, now)
        return
    }
    if (current.job_name === job.name && Number(current.job_level) === level) {
        db.prepare('UPDATE player_job_levels SET updated_at = ? WHERE uuid = ?').run(now, uuid)
        return
    }
    db.prepare('INSERT INTO player_job_level_history (uuid, job_name, job_level, started_at, ended_at) VALUES (?, ?, ?, ?, ?)')
        .run(uuid, current.job_name, current.job_level, current.since_at, now)
    db.prepare('UPDATE player_job_levels SET job_name = ?, job_level = ?, since_at = ?, updated_at = ? WHERE uuid = ?')
        .run(job.name, level, now, now, uuid)
}

function ensureResourcePackTable(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS resource_pack (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        url TEXT NOT NULL,
        hash TEXT NOT NULL,
        required INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        updated_by TEXT
    )`)
}

async function resourcePackGet(ctx) {
    ensureResourcePackTable(ctx.db)
    const row = ctx.db.prepare('SELECT url, hash, required, updated_at FROM resource_pack WHERE id = 1').get()
    return { status: 200, payload: { ok: true, pack: row || null } }
}

async function resourcePackPut(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    const url = body && typeof body.url === 'string' ? body.url.trim().split('#')[0] : ''
    const hash = body && typeof body.hash === 'string' ? body.hash.trim().toLowerCase() : ''
    if (!/^https?:\/\//i.test(url) || !/^[0-9a-f]{40}$/.test(hash)) {
        throw new ApiError(400, 'BAD_REQUEST', 'url/hash 형식이 올바르지 않습니다.')
    }
    ensureResourcePackTable(db)
    db.prepare(`INSERT INTO resource_pack (id, url, hash, required, updated_at, updated_by)
        VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET url = excluded.url, hash = excluded.hash,
            required = excluded.required, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
        .run(url, hash, body && body.required ? 1 : 0, nowIso(), payload.sub)
    return { status: 200, payload: { ok: true } }
}

async function modNoticeSend(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    const scope = body && body.scope === '은월' ? '은월' : '마을'
    const message = body && typeof body.message === 'string' ? body.message.trim().slice(0, 1000) : ''
    if (!message) throw new ApiError(400, 'BAD_REQUEST', '공지 내용이 필요합니다.')
    db.exec(`CREATE TABLE IF NOT EXISTS mod_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT
    )`)
    const info = db.prepare('INSERT INTO mod_notices (scope, message, created_at, created_by) VALUES (?, ?, ?, ?)')
        .run(scope, message, nowIso(), payload.sub)
    return { status: 200, payload: { ok: true, id: Number(info.lastInsertRowid) } }
}

async function modNoticeList(ctx) {
    const { db, config } = ctx
    verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    db.exec(`CREATE TABLE IF NOT EXISTS mod_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT
    )`)
    const after = Number(ctx.url.searchParams.get('after') || 0)
    const notices = db.prepare(
        'SELECT id, scope, message, created_at FROM mod_notices WHERE id > ? ORDER BY id ASC LIMIT 20'
    ).all(Number.isFinite(after) ? after : 0)
    const latest = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM mod_notices').get().id
    return { status: 200, payload: { notices, latest } }
}

async function modHud(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    const hud = body && body.hud != null ? body.hud : null
    if (hud == null) return { status: 200, payload: { ok: true } }
    try { trackJobLevel(db, payload.sub, hud.job, nowIso()) } catch (_) { }
    try { trackCurrency(db, payload.sub, hud.currencies, nowIso()) } catch (_) { }
    const position = body && body.position && typeof body.position === 'object' ? body.position : {}
    const playSeconds = Number.isFinite(Number(body && body.playSeconds)) ? Math.max(0, Math.floor(Number(body.playSeconds))) : null
    const afkSeconds = Number.isFinite(Number(body && body.afkSeconds)) ? Math.max(0, Math.floor(Number(body.afkSeconds))) : null
    db.prepare(
        `UPDATE game_sessions
         SET hud_json = ?,
             updated_at = ?,
             play_seconds = COALESCE(?, play_seconds),
             afk_seconds = COALESCE(?, afk_seconds),
             dimension = COALESCE(?, dimension),
             last_x = COALESCE(?, last_x),
             last_y = COALESCE(?, last_y),
             last_z = COALESCE(?, last_z)
         WHERE id = (
             SELECT id FROM game_sessions
             WHERE uuid = ? AND left_at IS NULL
             ORDER BY joined_at DESC LIMIT 1
         )`
    ).run(
        JSON.stringify(hud),
        nowIso(),
        playSeconds,
        afkSeconds,
        body && typeof body.dimension === 'string' ? body.dimension : null,
        Number.isFinite(Number(position.x)) ? Number(position.x) : null,
        Number.isFinite(Number(position.y)) ? Number(position.y) : null,
        Number.isFinite(Number(position.z)) ? Number(position.z) : null,
        payload.sub
    )
    return { status: 200, payload: { ok: true } }
}

async function modHeartbeat(ctx) {
    try { ctx.db.exec('ALTER TABLE game_sessions ADD COLUMN hud_json TEXT') } catch (_) { }

    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    if (!body.sessionId) {
        throw new ApiError(400, 'BAD_REQUEST', 'sessionId 가 필요합니다.')
    }

    try {
        const gs = db.prepare('SELECT uuid FROM game_sessions WHERE id = ?').get(body.sessionId)
        if (gs != null) {
            const last = db.prepare('SELECT ip FROM launcher_sessions WHERE uuid = ? ORDER BY started_at DESC LIMIT 1').get(gs.uuid)
            if (last != null && last.ip && ctx.ip && last.ip !== ctx.ip) {
                securityEvent(db, 'heartbeat_ip_mismatch', 'warn', {
                    uuid: gs.uuid, ip: ctx.ip,
                    detail: { sessionId: body.sessionId, sessionIp: last.ip }
                })
            }
        }
    } catch (_) { /* ignore */ }

    const result = db.prepare(
        `UPDATE game_sessions
         SET dimension = COALESCE(?, dimension),
             last_x = COALESCE(?, last_x),
             last_y = COALESCE(?, last_y),
             last_z = COALESCE(?, last_z),
             afk_seconds = COALESCE(?, afk_seconds),
             play_seconds = COALESCE(?, play_seconds),
             hud_json = COALESCE(?, hud_json),
             updated_at = ?
         WHERE id = ? AND uuid = ? AND left_at IS NULL`
    ).run(
        body.dimension || null,
        body.position && typeof body.position.x === 'number' ? body.position.x : null,
        body.position && typeof body.position.y === 'number' ? body.position.y : null,
        body.position && typeof body.position.z === 'number' ? body.position.z : null,
        Number.isFinite(body.afkSeconds) ? body.afkSeconds : null,
        Number.isFinite(body.playSeconds) ? body.playSeconds : null,
        body.hud != null ? JSON.stringify(body.hud) : null,
        nowIso(),
        body.sessionId,
        payload.sub
    )

    if (result.changes === 0) {
        throw new ApiError(404, 'NOT_FOUND', '게임 세션을 찾을 수 없습니다.')
    }
    return { status: 200, payload: { ok: true } }
}

async function modSessionEnd(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    if (!body.sessionId) {
        throw new ApiError(400, 'BAD_REQUEST', 'sessionId 가 필요합니다.')
    }

    db.prepare(
        `UPDATE game_sessions
         SET left_at = ?, play_seconds = COALESCE(?, play_seconds), afk_seconds = COALESCE(?, afk_seconds), updated_at = ?
         WHERE id = ? AND uuid = ?`
    ).run(
        body.leftAt || nowIso(),
        Number.isFinite(body.playSeconds) ? body.playSeconds : null,
        Number.isFinite(body.afkSeconds) ? body.afkSeconds : null,
        nowIso(),
        body.sessionId,
        payload.sub
    )

    return { status: 200, payload: { ok: true } }
}



function checkWhisperKey(req, config) {
    const key = String(req.headers['x-whispers-key'] || '')
    if (!config.whiskeysKey && !config.whispersKey) {
        throw new ApiError(401, 'INVALID_TOKEN', '키가 설정되지 않았습니다.')
    }
    if (key !== config.whispersKey) {
        throw new ApiError(401, 'INVALID_TOKEN', '키가 올바르지 않습니다.')
    }
}

/**
 * 모드 API 인증 (전환 기간 dual auth).
 * - Authorization: Bearer <mod access JWT> 가 있으면 토큰 신원을 강제한다.
 * - 없으면 기존 X-Whispers-Key 를 검사한다(신원 없음, 하위 호환).
 * - 둘 다 없거나 잘못되면 401.
 */
function authenticateModRequest(ctx, options = {}) {
    const { db, config } = ctx
    const tokenRaw = getBearer(ctx.req)
    const token = tokenRaw != null && String(tokenRaw).trim() !== '' ? tokenRaw : null
    const path = ctx.url != null && ctx.url.pathname ? ctx.url.pathname : ''

    if (token == null) {
        throw new ApiError(401, 'INVALID_TOKEN', '모드 토큰이 필요합니다.')
    }

    ensureModAuthTables(db)

    const rejectToken = (reason, message) => {
        securityEvent(db, 'mod_api_token_invalid', 'warn', {
            ip: ctx.ip,
            detail: { path, reason }
        })
        throw new ApiError(401, 'INVALID_TOKEN', message || '모드 토큰이 유효하지 않거나 만료되었습니다.')
    }

    let payload
    try {
        payload = verifyOrThrow(token, config.jwtSecret, 'mod')
    } catch (err) {
        rejectToken(err.code || 'INVALID_TOKEN')
    }

    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    if (user == null) {
        rejectToken('user_not_found', '토큰에 해당하는 사용자를 찾을 수 없습니다.')
    }
    if (!options.allowBanned && isBanned(db, user)) {
        securityEvent(db, 'banned_access', 'high', {
            uuid: user.uuid,
            nickname: user.nickname,
            ip: ctx.ip,
            detail: { path, reason: 'banned' }
        })
        throw new ApiError(403, 'BANNED', '사용할 수 없는 계정입니다.')
    }

    // modVerify 와 동일하게 런처 세션/refresh 회전 상태를 확인한다.
    if (payload.sid != null) {
        const modSession = db.prepare(
            'SELECT ver, previous_ver, grace_until, revoked, parent_sid FROM mod_sessions WHERE id = ?'
        ).get(payload.sid)
        const isChildSession = modSession != null && modSession.parent_sid != null
        if (!isChildSession) {
            const session = db.prepare('SELECT ended_at, last_heartbeat_at FROM launcher_sessions WHERE id = ?').get(payload.sid)
            const heartbeatCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
            if (session == null || session.ended_at != null || session.last_heartbeat_at == null || session.last_heartbeat_at < heartbeatCutoff) {
                rejectToken('session_inactive', '런처가 종료되어 모드 인증이 만료되었습니다.')
            }
        }

        if (modSession != null && !isModTokenVersionAllowed(modSession, payload.ver, Date.now())) {
            rejectToken('session_revoked', '모드 인증이 갱신되었습니다. 다시 인증해 주세요.')
        }
    }

    const nickname = String(payload.nickname || user.nickname || payload.sub || '').trim()
    return { source: 'token', user, payload, nickname }
}

// 토큰 인증이면 토큰 신원을, 키 인증이면 기존 body/query 값을 그대로 쓴다.
function modAuthIdentity(auth, fallback) {
    if (auth.source === 'token') return auth.nickname
    return String(fallback == null ? '' : fallback).trim()
}




function requireMember(db, groupId, nickname) {
    const row = db.prepare('SELECT 1 AS ok FROM chat_group_members WHERE group_id = ? AND nickname = ?').get(groupId, nickname)
    return row != null
}


async function banStatus(ctx) {
    const auth = authenticateModRequest(ctx, { allowBanned: true })
    const nickname = modAuthIdentity(auth, ctx.url.searchParams.get('nickname'))
    if (!nickname) return { status: 200, payload: { ok: true, banned: false } }
    const user = ctx.db.prepare('SELECT uuid, nickname, status FROM users WHERE lower(nickname) = lower(?)').get(nickname)
    if (!user) return { status: 200, payload: { ok: true, banned: false } }
    const ban = ctx.db.prepare('SELECT reason, created_at FROM bans WHERE uuid = ? AND active = 1 ORDER BY created_at DESC LIMIT 1').get(user.uuid)
    const banned = String(user.status) === 'banned' || ban != null
    return { status: 200, payload: { ok: true, banned, reason: ban ? ban.reason : null, at: ban ? ban.created_at : null } }
}

async function groupCreate(ctx) {
    const auth = authenticateModRequest(ctx)
    const owner = modAuthIdentity(auth, ctx.body.owner)
    const name = String(ctx.body.name || '').trim()
    if (!owner || !name) throw new ApiError(400, 'BAD_REQUEST', 'owner/name 이 필요합니다.')
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    const now = nowIso()
    tx(ctx.db, () => {
        ctx.db.prepare('INSERT INTO chat_groups (id, name, owner, created_at) VALUES (?, ?, ?, ?)').run(id, name, owner, now)
        ctx.db.prepare('INSERT INTO chat_group_members (group_id, nickname, joined_at) VALUES (?, ?, ?)').run(id, owner, now)
    })
    return { status: 200, payload: { ok: true, id, name } }
}

async function groupInvite(ctx) {
    const auth = authenticateModRequest(ctx)
    const groupId = String(ctx.body.group_id || '').trim()
    const from = modAuthIdentity(auth, ctx.body.from)
    const targets = Array.isArray(ctx.body.targets) ? ctx.body.targets : []
    if (!groupId || !from || targets.length === 0) throw new ApiError(400, 'BAD_REQUEST', '값이 부족합니다.')
    if (!requireMember(ctx.db, groupId, from)) throw new ApiError(403, 'FORBIDDEN', '방 멤버가 아닙니다.')
    const now = nowIso()
    let added = 0
    const stmt = ctx.db.prepare('INSERT OR IGNORE INTO chat_group_members (group_id, nickname, joined_at) VALUES (?, ?, ?)')
    for (const t of targets) {
        const nick = String(t || '').trim()
        if (!nick) continue
        const r = stmt.run(groupId, nick, now)
        if ((r.changes || 0) > 0) {
            added += 1
            ctx.db.prepare('INSERT INTO chat_group_messages (group_id, sender, body, at, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(groupId, 'system', `[${nick}] 님이 채팅방에 초대되었습니다`, now, now)
        }
    }
    return { status: 200, payload: { ok: true, added } }
}


async function groupKick(ctx) {
    const auth = authenticateModRequest(ctx)
    const groupId = String(ctx.body.group_id || '').trim()
    const from = modAuthIdentity(auth, ctx.body.from)
    const target = String(ctx.body.nickname || '').trim()
    if (!groupId || !from || !target) throw new ApiError(400, 'BAD_REQUEST')
    const group = ctx.db.prepare('SELECT owner FROM chat_groups WHERE id = ?').get(groupId)
    if (!group) throw new ApiError(404, 'NOT_FOUND', '방이 없습니다.')
    if (String(group.owner).toLowerCase() !== from.toLowerCase()) {
        throw new ApiError(403, 'FORBIDDEN', '방장만 추방할 수 있습니다.')
    }
    if (target.toLowerCase() === from.toLowerCase()) {
        throw new ApiError(400, 'SELF_KICK', '자기 자신은 추방할 수 없습니다.')
    }
    const now = nowIso()
    const changes = tx(ctx.db, () => {
        const r = ctx.db.prepare('DELETE FROM chat_group_members WHERE group_id = ? AND nickname = ?').run(groupId, target)
        if ((r.changes || 0) > 0) {
            ctx.db.prepare('INSERT INTO chat_group_messages (group_id, sender, body, at, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(groupId, 'system', `[${target}] 님이 채팅방에서 추방되었습니다`, now, now)
        }
        return r.changes || 0
    })
    return { status: 200, payload: { ok: true, removed: changes } }
}

async function groupLeave(ctx) {
    const auth = authenticateModRequest(ctx)
    const groupId = String(ctx.body.group_id || '').trim()
    const nickname = modAuthIdentity(auth, ctx.body.nickname)
    if (!groupId || !nickname) throw new ApiError(400, 'BAD_REQUEST')
    const r = ctx.db.prepare('DELETE FROM chat_group_members WHERE group_id = ? AND nickname = ?').run(groupId, nickname)
    return { status: 200, payload: { ok: true, removed: r.changes || 0 } }
}


function ensureDmTable(db) {
    db.exec("CREATE TABLE IF NOT EXISTS direct_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, from_nick TEXT NOT NULL, to_nick TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_direct_messages_to ON direct_messages(to_nick, id);")
}

function ensureReplyColumns(db, table) {
    for (const col of ['reply_to_id', 'reply_to_sender', 'reply_to_text']) {
        try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT`) } catch (_) { /* already exists */ }
    }
}

async function dmSend(ctx) {
    ensureDmTable(ctx.db)
    ensureReplyColumns(ctx.db, 'direct_messages')
    const auth = authenticateModRequest(ctx)
    const from = modAuthIdentity(auth, ctx.body.from)
    const to = String(ctx.body.to || '').trim()
    const text = String(ctx.body.text || '').trim()
    const replyId = ctx.body.reply_to_id == null ? null : String(ctx.body.reply_to_id)
    const replySender = ctx.body.reply_to_sender == null ? null : String(ctx.body.reply_to_sender)
    const replyText = ctx.body.reply_to_text == null ? null : String(ctx.body.reply_to_text).slice(0, 500)
    if (!from || !to || !text) throw new ApiError(400, 'BAD_REQUEST', 'from/to/text 가 필요합니다.')
    if (text.length > 500) throw new ApiError(400, 'BAD_REQUEST', '메시지가 너무 깁니다.')
    if (from.toLowerCase() === to.toLowerCase()) throw new ApiError(400, 'BAD_REQUEST', '자기 자신에게 보낼 수 없습니다.')
    const now = nowIso()
    const result = ctx.db.prepare(
        'INSERT INTO direct_messages (from_nick, to_nick, text, created_at, reply_to_id, reply_to_sender, reply_to_text) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(from, to, text, now, replyId, replySender, replyText)
    return { status: 200, payload: { ok: true, id: Number(result.lastInsertRowid), at: now } }
}

async function dmInbox(ctx) {
    ensureDmTable(ctx.db)
    ensureReplyColumns(ctx.db, 'direct_messages')
    const auth = authenticateModRequest(ctx)
    const nickname = modAuthIdentity(auth, ctx.url.searchParams.get('nickname'))
    const after = Number(ctx.url.searchParams.get('after') || 0) || 0
    const before = Number(ctx.url.searchParams.get('before_id') || 0) || 0
    if (!nickname) return { status: 200, payload: { ok: true, messages: [] } }
    const rows = before > 0
        ? ctx.db.prepare(
            `SELECT id, from_nick, to_nick, text, created_at, reply_to_id, reply_to_sender, reply_to_text FROM (
                 SELECT id, from_nick, to_nick, text, created_at, reply_to_id, reply_to_sender, reply_to_text
                 FROM direct_messages
                 WHERE lower(to_nick) = lower(?) AND id < ?
                 ORDER BY id DESC LIMIT 50
             ) ORDER BY id ASC`
        ).all(nickname, before)
        : after > 0
        ? ctx.db.prepare(
            `SELECT id, from_nick, to_nick, text, created_at, reply_to_id, reply_to_sender, reply_to_text
             FROM direct_messages
             WHERE lower(to_nick) = lower(?) AND id > ?
             ORDER BY id ASC LIMIT 100`
        ).all(nickname, after)
        : ctx.db.prepare(
            `SELECT id, from_nick, to_nick, text, created_at, reply_to_id, reply_to_sender, reply_to_text FROM (
                 SELECT id, from_nick, to_nick, text, created_at, reply_to_id, reply_to_sender, reply_to_text
                 FROM direct_messages
                 WHERE lower(to_nick) = lower(?) AND id > 0
                 ORDER BY id DESC LIMIT 50
             ) ORDER BY id ASC`
        ).all(nickname)
    return { status: 200, payload: { ok: true, messages: rows } }
}

async function groupSend(ctx) {
    ensureReplyColumns(ctx.db, 'chat_group_messages')
    const auth = authenticateModRequest(ctx)
    const groupId = String(ctx.body.group_id || '').trim()
    const sender = modAuthIdentity(auth, ctx.body.sender)
    const text = String(ctx.body.text || '').trim()
    const replyId = ctx.body.reply_to_id == null ? null : String(ctx.body.reply_to_id)
    const replySender = ctx.body.reply_to_sender == null ? null : String(ctx.body.reply_to_sender)
    const replyText = ctx.body.reply_to_text == null ? null : String(ctx.body.reply_to_text).slice(0, 500)
    if (!groupId || !sender || !text) throw new ApiError(400, 'BAD_REQUEST')
    if (!requireMember(ctx.db, groupId, sender)) throw new ApiError(403, 'FORBIDDEN', '방 멤버가 아닙니다.')
    const at = ctx.body.at || nowIso()
    ctx.db.prepare('INSERT INTO chat_group_messages (group_id, sender, body, at, created_at, reply_to_id, reply_to_sender, reply_to_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(groupId, sender, text, at, nowIso(), replyId, replySender, replyText)
    return { status: 200, payload: { ok: true } }
}

async function groupList(ctx) {
    const auth = authenticateModRequest(ctx)
    const nickname = modAuthIdentity(auth, ctx.url.searchParams.get('nickname'))
    if (!nickname) return { status: 200, payload: { ok: true, groups: [] } }
    const rows = ctx.db.prepare(`
        SELECT g.id, g.name, g.owner,
               (SELECT COUNT(*) FROM chat_group_members m2 WHERE m2.group_id = g.id) AS members,
               (SELECT MAX(id) FROM chat_group_messages ms WHERE ms.group_id = g.id) AS last_id,
               (SELECT MAX(at) FROM chat_group_messages ms WHERE ms.group_id = g.id) AS last_at,
               (SELECT body FROM chat_group_messages ms WHERE ms.group_id = g.id ORDER BY id DESC LIMIT 1) AS last_body,
               (SELECT sender FROM chat_group_messages ms WHERE ms.group_id = g.id ORDER BY id DESC LIMIT 1) AS last_sender
          FROM chat_groups g
          JOIN chat_group_members m ON m.group_id = g.id AND m.nickname = ?
         ORDER BY last_id DESC
    `).all(nickname)
    return { status: 200, payload: { ok: true, groups: rows } }
}

async function groupMembers(ctx) {
    authenticateModRequest(ctx)
    const { db, url } = ctx
    const groupId = String(url.searchParams.get('group_id') || '')
    if (!groupId) throw new ApiError(400, 'BAD_REQUEST', 'group_id 가 필요합니다.')
    const group = db.prepare('SELECT id, name, owner FROM chat_groups WHERE id = ?').get(groupId)
    if (group == null) throw new ApiError(404, 'NOT_FOUND', '단톡방을 찾을 수 없습니다.')
    const members = db.prepare('SELECT nickname FROM chat_group_members WHERE group_id = ? ORDER BY joined_at ASC').all(groupId)
        .map((m) => ({ nickname: m.nickname }))
    return { status: 200, payload: { ok: true, owner: group.owner, name: group.name, members } }
}

async function groupLookup(ctx) {
    authenticateModRequest(ctx)
    const { db, url } = ctx
    const name = String(url.searchParams.get('name') || '').trim()
    if (!name) throw new ApiError(400, 'BAD_REQUEST', 'name 이 필요합니다.')
    const group = db.prepare('SELECT id, owner, name FROM chat_groups WHERE lower(name) = lower(?) ORDER BY rowid DESC LIMIT 1').get(name)
    if (group == null) throw new ApiError(404, 'NOT_FOUND', '단톡방을 찾을 수 없습니다.')
    return { status: 200, payload: { ok: true, id: group.id, owner: group.owner, name: group.name } }
}

async function groupMessages(ctx) {
    const auth = authenticateModRequest(ctx)
    const groupId = String(ctx.url.searchParams.get('group_id') || '').trim()
    const nickname = modAuthIdentity(auth, ctx.url.searchParams.get('nickname'))
    const sinceId = Number(ctx.url.searchParams.get('since_id') || 0)
    const beforeId = Number(ctx.url.searchParams.get('before_id') || 0)
    if (!groupId || !nickname) throw new ApiError(400, 'BAD_REQUEST')
    ensureReplyColumns(ctx.db, 'chat_group_messages')
    if (!requireMember(ctx.db, groupId, nickname)) throw new ApiError(403, 'FORBIDDEN', '방 멤버가 아닙니다.')
    const joined = ctx.db.prepare('SELECT joined_at FROM chat_group_members WHERE group_id = ? AND nickname = ?').get(groupId, nickname)
    const joinedAt = joined ? String(joined.joined_at) : ''
    const rows = beforeId > 0
        ? ctx.db.prepare(
            `SELECT id, sender, body, at, reply_to_id, reply_to_sender, reply_to_text FROM (
                 SELECT id, sender, body, at, reply_to_id, reply_to_sender, reply_to_text FROM chat_group_messages
                 WHERE group_id = ? AND created_at >= ? AND id < ?
                 ORDER BY id DESC LIMIT 50
             ) ORDER BY id ASC`
        ).all(groupId, joinedAt, beforeId)
        : sinceId > 0
        ? ctx.db.prepare(
            'SELECT id, sender, body, at, reply_to_id, reply_to_sender, reply_to_text FROM chat_group_messages WHERE group_id = ? AND id > ? AND created_at >= ? ORDER BY id ASC LIMIT 200'
        ).all(groupId, sinceId, joinedAt)
        : ctx.db.prepare(
            `SELECT id, sender, body, at, reply_to_id, reply_to_sender, reply_to_text FROM (
                 SELECT id, sender, body, at, reply_to_id, reply_to_sender, reply_to_text FROM chat_group_messages
                 WHERE group_id = ? AND created_at >= ?
                 ORDER BY id DESC LIMIT 50
             ) ORDER BY id ASC`
        ).all(groupId, joinedAt)
    return { status: 200, payload: { ok: true, messages: rows } }
}

async function messageEditsPending(ctx) {
    authenticateModRequest(ctx)
    const nickname = String(ctx.url.searchParams.get('nickname') || '').trim()
    if (!nickname) return { status: 200, payload: { ok: true, commands: [] } }
    const rows = ctx.db.prepare(
        'SELECT id, partner, message_at, old_body, new_body, created_at FROM whisper_message_edits WHERE nickname = ? AND applied_at IS NULL ORDER BY id LIMIT 50'
    ).all(nickname)
    return { status: 200, payload: { ok: true, commands: rows } }
}

async function messageEditAck(ctx) {
    authenticateModRequest(ctx)
    const ids = Array.isArray(ctx.body.ids) ? ctx.body.ids : []
    let updated = 0
    const stmt = ctx.db.prepare('UPDATE whisper_message_edits SET applied_at = ? WHERE id = ? AND applied_at IS NULL')
    for (const id of ids) {
        const result = stmt.run(nowIso(), Number(id))
        updated += result.changes || 0
    }
    return { status: 200, payload: { ok: true, updated } }
}

async function messageDeletesPending(ctx) {
    authenticateModRequest(ctx)
    const nickname = String(ctx.url.searchParams.get('nickname') || '').trim()
    if (!nickname) return { status: 200, payload: { ok: true, commands: [] } }
    const rows = ctx.db.prepare(
        'SELECT id, partner, message_at, message_body, created_at FROM whisper_message_deletes WHERE nickname = ? AND applied_at IS NULL ORDER BY id LIMIT 50'
    ).all(nickname)
    return { status: 200, payload: { ok: true, commands: rows } }
}

async function messageDeleteAck(ctx) {
    authenticateModRequest(ctx)
    const ids = Array.isArray(ctx.body.ids) ? ctx.body.ids : []
    let updated = 0
    const stmt = ctx.db.prepare('UPDATE whisper_message_deletes SET applied_at = ? WHERE id = ? AND applied_at IS NULL')
    for (const id of ids) {
        const result = stmt.run(nowIso(), Number(id))
        updated += result.changes || 0
    }
    return { status: 200, payload: { ok: true, updated } }
}

async function whisperDeletesPending(ctx) {
    authenticateModRequest(ctx)
    const nickname = String(ctx.url.searchParams.get('nickname') || '').trim()
    if (!nickname) return { status: 200, payload: { ok: true, commands: [] } }
    const rows = ctx.db.prepare(
        'SELECT id, partner, created_at FROM whisper_deletes WHERE nickname = ? AND applied_at IS NULL ORDER BY id LIMIT 50'
    ).all(nickname)
    return { status: 200, payload: { ok: true, commands: rows } }
}

async function whisperDeleteAck(ctx) {
    authenticateModRequest(ctx)
    const ids = Array.isArray(ctx.body.ids) ? ctx.body.ids : []
    let updated = 0
    const stmt = ctx.db.prepare('UPDATE whisper_deletes SET applied_at = ? WHERE id = ? AND applied_at IS NULL')
    for (const id of ids) {
        const result = stmt.run(nowIso(), Number(id))
        updated += result.changes || 0
    }
    return { status: 200, payload: { ok: true, updated } }
}

async function whisperIngest(ctx) {
    const { db, config, body } = ctx
    const auth = authenticateModRequest(ctx)
    const nickname = modAuthIdentity(auth, body.nickname)
    const items = Array.isArray(body.items) ? body.items : []
    if (!nickname || items.length === 0) {
        return { status: 200, payload: { ok: true, inserted: 0 } }
    }
    if (items.length > 200) {
        throw new ApiError(400, 'BAD_REQUEST', '한 번에 200건까지만 올릴 수 있습니다.')
    }
    const stmt = db.prepare('INSERT INTO whispers (nickname, partner, outgoing, body, at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    let inserted = 0
    const lines = []
    tx(db, () => {
        for (const item of items) {
            const partner = String(item.partner || '').trim()
            const text = String(item.text || '')
            if (!partner || !text) continue
            const at = item.at || nowIso()
            stmt.run(nickname, partner, item.outgoing ? 1 : 0, text, at, nowIso())
            lines.push(JSON.stringify({ partner, outgoing: !!item.outgoing, text, at }))
            inserted += 1
        }
    })
    if (inserted > 0) {
        try {
            const dir = config.whispersDir
            const fs = require('node:fs')
            const path = require('node:path')
            fs.mkdirSync(dir, { recursive: true })
            const safe = nickname.replace(/[^A-Za-z0-9._-]/g, '_')
            fs.appendFileSync(path.join(dir, safe + '.jsonl'), lines.join('\n') + '\n', 'utf8')
        } catch (err) {
            console.log('whisper file write failed:', err.message)
        }
    }
    return { status: 200, payload: { ok: true, inserted } }
}

async function modEvents(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    const events = Array.isArray(body.events) ? body.events : []
    if (events.length === 0) {
        return { status: 200, payload: { ok: true, inserted: 0 } }
    }
    if (events.length > 100) {
        throw new ApiError(400, 'BAD_REQUEST', '이벤트는 한 번에 100건까지입니다.')
    }

    let inserted = 0
    tx(db, () => {
        const skillStmt = db.prepare(
            'INSERT INTO skill_events (uuid, job, level, exp, observed_at, source, raw) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        const moneyStmt = db.prepare(
            'INSERT INTO money_snapshots (uuid, balance, observed_at, source) VALUES (?, ?, ?, ?)'
        )
        for (const event of events) {
            const at = event.at || nowIso()
            if (event.kind === 'skill' && event.job) {
                skillStmt.run(
                    payload.sub,
                    String(event.job),
                    Number.isFinite(event.level) ? event.level : null,
                    Number.isFinite(event.exp) ? event.exp : null,
                    at,
                    event.source || null,
                    event.raw || null
                )
                inserted += 1
            } else if (event.kind === 'money' && Number.isFinite(event.balance)) {
                moneyStmt.run(payload.sub, event.balance, at, event.source || null)
                inserted += 1
            }
        }
    })

    return { status: 200, payload: { ok: true, inserted } }
}

// -----------------------------------------------------------------------------
// 계산모드 API
// -----------------------------------------------------------------------------

let salePriceCache = { data: null, fetchedAt: null, at: 0 }
let salePriceLoading = null

async function getSalePrices() {
    if (salePriceCache.data != null && Date.now() - salePriceCache.at < 300000) {
        return salePriceCache
    }
    if (salePriceLoading != null) return salePriceLoading
    salePriceLoading = (async () => {
        try {
            const res = await fetch('https://giraffemc.com/prices.json', {
                headers: { Accept: 'application/json', 'User-Agent': 'eunwol-calc-backend/1.0' },
                signal: AbortSignal.timeout(10000)
            })
            if (!res.ok) throw new Error('sale prices HTTP ' + res.status)
            const data = await res.json()
            salePriceCache = { data, fetchedAt: new Date().toISOString(), at: Date.now() }
            return salePriceCache
        } catch (err) {
            if (salePriceCache.data != null) return salePriceCache
            throw err
        } finally {
            salePriceLoading = null
        }
    })()
    return salePriceLoading
}

async function refreshSalePrices() {
    salePriceCache = { ...salePriceCache, at: 0 }
    return getSalePrices()
}

function playerJobName(value) {
    const raw = String(value || '').trim()
    return JOB_NAMES[raw] || raw
}

async function apiPlayerProfile(ctx) {
    const { db, url } = ctx
    const uuid = String(url.searchParams.get('uuid') || '').trim()
    if (!uuid) return { status: 400, payload: { ok: false, error: 'uuid가 필요합니다.' } }

    let row = null
    try {
        row = db.prepare('SELECT job_name, job_level, updated_at FROM player_job_levels WHERE uuid = ?').get(uuid)
    } catch (_) { /* table may not exist */ }
    if (row == null) {
        try {
            row = db.prepare('SELECT job AS job_name, level AS job_level, observed_at AS updated_at FROM skill_events WHERE uuid = ? ORDER BY observed_at DESC LIMIT 1').get(uuid)
        } catch (_) { /* ignore */ }
    }
    if (row == null) return { status: 404, payload: { ok: false, error: '플레이어를 찾을 수 없습니다.' } }

    return {
        status: 200,
        payload: {
            ok: true,
            job: playerJobName(row.job_name),
            masteryLevel: Math.max(0, Math.min(60, Math.floor(Number(row.job_level) || 0))),
            tier: 0,
            updatedAt: row.updated_at || null
        }
    }
}

async function apiCalcRank(ctx) {
    const body = ctx.body || {}
    try {
        const sale = await getSalePrices()
        const result = calcRank(body, {
            db: ctx.db,
            saleData: sale.data,
            fetchedAt: sale.fetchedAt
        })
        return { status: 200, payload: { ok: true, ...result } }
    } catch (err) {
        const status = err.status || 500
        return { status, payload: { ok: false, error: err.message || '계산 오류' } }
    }
}

async function apiCalcHealth() {
    return {
        status: 200,
        payload: {
            ok: true,
            status: 'up',
            backend: 'eunwol',
            uptime: Math.round(process.uptime()),
            catalog: catalogCount()
        }
    }
}

async function apiCalcPrices(ctx) {
    const purchaseData = loadPurchasePrices(ctx.db)
    const materials = {}
    for (const job of purchaseData.jobs || []) {
        for (const item of job.items || []) {
            const grades = {}
            for (const price of item.prices || []) {
                const amount = amountOf(price.value)
                if (amount != null && price.label !== '등급 없음') grades[price.label] = amount
            }
            materials[item.name] = { jobId: job.id, job: job.name, image: item.image || null, grades }
        }
    }
    let products = {}
    let pricesUpdatedAt = null
    try {
        const sale = await getSalePrices()
        pricesUpdatedAt = sale.data.updatedAt || null
        const saleIndex = indexSales(sale.data)
        for (const [key, list] of saleIndex) {
            products[key] = Object.fromEntries(list.map((item) => [item.grade, item.price]))
        }
    } catch (_) { /* sale data is optional for debug endpoint */ }
    return { status: 200, payload: { ok: true, materials, products, pricesUpdatedAt } }
}

async function apiCalcRefresh(ctx) {
    const target = String((ctx.body && ctx.body.target) || '').trim()
    if (target === 'products') {
        try {
            const sale = await refreshSalePrices()
            return {
                status: 200,
                payload: {
                    ok: true,
                    target,
                    updatedAt: sale.data && sale.data.updatedAt ? sale.data.updatedAt : null,
                    fetchedAt: sale.fetchedAt
                }
            }
        } catch (err) {
            return { status: 502, payload: { ok: false, error: err.message || '시세 갱신 실패' } }
        }
    }
    if (target === 'purchase') {
        const data = loadPurchasePrices(ctx.db)
        let updatedAt = data.generatedAt || null
        try {
            const row = ctx.db.prepare('SELECT MAX(updated_at) AS updated_at FROM purchase_price_overrides').get()
            if (row && row.updated_at && (!updatedAt || row.updated_at > updatedAt)) updatedAt = row.updated_at
        } catch (_) { /* ignore */ }
        return { status: 200, payload: { ok: true, target, updatedAt } }
    }
    return { status: 400, payload: { ok: false, error: 'target은 products 또는 purchase여야 합니다.' } }
}

// -----------------------------------------------------------------------------
// 공개 매입가 API (모드 조회용)
// -----------------------------------------------------------------------------

function purchasePriceAmount(value) {
    const match = String(value || '').match(/([0-9][0-9,]*)/)
    if (!match) return null
    return Number(match[1].replace(/,/g, ''))
}

async function publicPurchasePrices(ctx) {
    const { db, url, params, res } = ctx
    const baseFile = path.join(__dirname, '..', '..', 'dashboard', 'purchase-prices.json')
    const data = JSON.parse(fs.readFileSync(baseFile, 'utf8'))
    const overrides = new Map()
    try {
        for (const row of db.prepare('SELECT job_id, item_name, price_label, price_value, updated_at FROM purchase_price_overrides').all()) {
            overrides.set(`${row.job_id}\u0000${row.item_name}\u0000${row.price_label}`, row)
        }
    } catch (_) {
        // 가격 수정 테이블이 아직 없으면 기본값만 반환한다.
    }
    const priorityItems = new Map()
    try {
        for (const row of db.prepare('SELECT job_id, item_name, updated_at FROM purchase_priority_items').all()) {
            priorityItems.set(`${row.job_id}\u0000${row.item_name}`, row.updated_at || null)
        }
    } catch (_) {
        // 우선 취급 테이블이 아직 없으면 모두 false로 반환한다.
    }

    const requested = String(params[0] || url.searchParams.get('job') || 'all').trim()
    if (requested !== 'all' && !['farmer', 'fisher', 'miner', 'carpenter'].includes(requested)) {
        throw new ApiError(400, 'BAD_JOB', 'job must be all, farmer, fisher, miner, or carpenter')
    }
    const priorityOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('priority') || '').toLowerCase())

    const imageBase = (process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org').replace(/\/+$/, '')
    let latest = data.generatedAt || null
    const jobs = []
    for (const job of data.jobs || []) {
        if (requested !== 'all' && job.id !== requested) continue
        const items = []
        for (const item of job.items || []) {
            const itemKey = `${job.id}\u0000${item.name}`
            const priority = priorityItems.has(itemKey)
            if (priorityOnly && !priority) continue
            const visible = (item.prices || []).filter((price) => job.purchaseOnly !== 'rare' || price.label === '희귀')
            if (visible.length === 0) continue
            const prices = visible.map((price) => {
                const row = overrides.get(`${job.id}\u0000${item.name}\u0000${price.label}`)
                const value = row ? row.price_value : price.value
                return {
                    label: price.label,
                    value,
                    amount: purchasePriceAmount(value),
                    currency: '쿠키',
                    updatedAt: row ? row.updated_at : null
                }
            })
            for (const price of prices) {
                if (price.updatedAt && (!latest || price.updatedAt > latest)) latest = price.updatedAt
            }
            items.push({
                name: item.name,
                image: item.image ? `${imageBase}/${item.image.replace(/^\/+/, '')}` : null,
                note: item.note || null,
                priority,
                priorityUpdatedAt: priorityItems.get(itemKey) || null,
                prices
            })
        }
        items.sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)))
        jobs.push({
            id: job.id,
            name: job.name,
            purchaseOnly: job.purchaseOnly || null,
            items
        })
    }

    for (const row of overrides.values()) {
        if (row.updated_at && (!latest || row.updated_at > latest)) latest = row.updated_at
    }
    for (const updatedAt of priorityItems.values()) {
        if (updatedAt && (!latest || updatedAt > latest)) latest = updatedAt
    }

    res.setHeader('Access-Control-Allow-Origin', '*')
    return {
        status: 200,
        payload: {
            ok: true,
            source: data.source || null,
            updatedAt: latest,
            job: requested,
            jobs,
            counts: {
                jobs: jobs.length,
                items: jobs.reduce((sum, job) => sum + job.items.length, 0)
            }
        }
    }
}

// -----------------------------------------------------------------------------
// 관리자 핸들러
// -----------------------------------------------------------------------------

async function adminInactivity(ctx) {
    const { db } = ctx
    return { status: 200, payload: { ok: true, ...computeInactivity(db) } }
}

async function adminAudit(ctx) {
    const { db, url } = ctx
    const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500)
    const rows = db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?').all(limit)
    return { status: 200, payload: { ok: true, audit: rows } }
}

async function adminRequests(ctx) {
    const { db, url } = ctx
    const status = url.searchParams.get('status')
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200)

    const rows = status
        ? db.prepare(
            `SELECT r.*, u.nickname AS user_nickname, u.status AS user_status
             FROM approval_requests r LEFT JOIN users u ON u.uuid = r.uuid
             WHERE r.status = ? ORDER BY r.requested_at DESC LIMIT ?`
        ).all(status, limit)
        : db.prepare(
            `SELECT r.*, u.nickname AS user_nickname, u.status AS user_status
             FROM approval_requests r LEFT JOIN users u ON u.uuid = r.uuid
             ORDER BY r.requested_at DESC LIMIT ?`
        ).all(limit)

    return { status: 200, payload: { ok: true, requests: rows } }
}

async function adminPurchasePosts(ctx) {
    const { db, url } = ctx
    const limit = Math.min(Number(url.searchParams.get('limit') || 20), 50)
    const rows = db.prepare(
        `SELECT id, job_id, channel_id, title, content, status, created_at
         FROM purchase_price_posts WHERE status = 'pending' ORDER BY id ASC LIMIT ?`
    ).all(limit)
    return { status: 200, payload: { ok: true, posts: rows } }
}

async function adminPurchasePostUpdate(ctx) {
    const { db, body, params } = ctx
    const id = Number(params[0])
    const status = String(body.status || '')
    if (!Number.isInteger(id) || !['sent', 'failed'].includes(status)) {
        throw new ApiError(400, 'BAD_REQUEST', 'status must be sent or failed')
    }
    const result = db.prepare(
        `UPDATE purchase_price_posts
         SET status = ?, thread_id = ?, error = ?, sent_at = ?
         WHERE id = ? AND status = 'pending'`
    ).run(status, body.threadId ? String(body.threadId) : null, body.error ? String(body.error).slice(0, 1000) : null, new Date().toISOString(), id)
    if (result.changes === 0) throw new ApiError(404, 'NOT_FOUND', 'pending post not found')
    return { status: 200, payload: { ok: true } }
}

async function adminDecision(ctx) {
    const { db, body, params, actor } = ctx
    const requestId = params[0]
    const decision = body.decision
    // 디스코드 봇이 보낸 처리자(닉네임#태그)를 우선 사용
    const actorName = typeof body.actor === 'string' && body.actor.trim() !== '' ? body.actor.trim() : actor

    if (!['approved', 'denied', 'held'].includes(decision)) {
        throw new ApiError(400, 'BAD_REQUEST', 'decision 은 approved / denied / held 중 하나여야 합니다.')
    }

    const request = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(requestId)
    if (request == null) {
        throw new ApiError(404, 'NOT_FOUND', '승인 요청을 찾을 수 없습니다.')
    }
    if (!['pending', 'held'].includes(request.status)) {
        throw new ApiError(409, 'ALREADY_DECIDED', '이미 처리된 요청입니다.')
    }

    tx(db, () => {
        db.prepare(
            `UPDATE approval_requests
             SET status = ?, handled_by = ?, handled_at = ?, note = ?
             WHERE id = ?`
        ).run(decision, actorName, nowIso(), body.note || null, requestId)

        if (decision === 'approved') {
            db.prepare(
                `UPDATE users
                 SET status = 'approved', approved_by = ?, approved_at = ?, updated_at = ?
                 WHERE uuid = ?`
            ).run(actorName, nowIso(), nowIso(), request.uuid)
        }
        audit(db, actorName, `approval_${decision}`, request.uuid, {
            requestId,
            note: body.note || null
        })
    })

    return { status: 200, payload: { ok: true, requestId, decision } }
}

async function adminBan(ctx) {
    const { db, body, params, actor } = ctx
    const uuid = normalizeUuid(params[0])
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
    if (user == null) {
        throw new ApiError(404, 'NOT_FOUND', '사용자를 찾을 수 없습니다.')
    }

    tx(db, () => {
        db.prepare(
            'INSERT INTO bans (uuid, reason, banned_by, created_at, expires_at, active) VALUES (?, ?, ?, ?, ?, 1)'
        ).run(uuid, body.reason || null, actor, nowIso(), body.until || null)
        db.prepare('UPDATE users SET status = \'banned\', updated_at = ? WHERE uuid = ?')
            .run(nowIso(), uuid)
        audit(db, actor, 'ban', uuid, { reason: body.reason || null, until: body.until || null })
    })

    return { status: 200, payload: { ok: true, uuid, status: 'banned' } }
}

async function adminUnban(ctx) {
    const { db, params, actor } = ctx
    const uuid = normalizeUuid(params[0])
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
    if (user == null) {
        throw new ApiError(404, 'NOT_FOUND', '사용자를 찾을 수 없습니다.')
    }

    tx(db, () => {
        db.prepare('UPDATE bans SET active = 0 WHERE uuid = ? AND active = 1').run(uuid)
        db.prepare('UPDATE users SET status = \'approved\', updated_at = ? WHERE uuid = ?')
            .run(nowIso(), uuid)
        audit(db, actor, 'unban', uuid, {})
    })

    return { status: 200, payload: { ok: true, uuid, status: 'approved' } }
}

async function adminUser(ctx) {
    const { db, params } = ctx
    const uuid = normalizeUuid(params[0])
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
    if (user == null) {
        throw new ApiError(404, 'NOT_FOUND', '사용자를 찾을 수 없습니다.')
    }

    return {
        status: 200,
        payload: {
            ok: true,
            user,
            bans: db.prepare('SELECT * FROM bans WHERE uuid = ? ORDER BY created_at DESC LIMIT 10').all(uuid),
            launcherSessions: db.prepare(
                'SELECT * FROM launcher_sessions WHERE uuid = ? ORDER BY started_at DESC LIMIT 10'
            ).all(uuid),
            gameSessions: db.prepare(
                'SELECT * FROM game_sessions WHERE uuid = ? ORDER BY joined_at DESC LIMIT 10'
            ).all(uuid),
            skills: db.prepare(
                'SELECT * FROM skill_events WHERE uuid = ? ORDER BY observed_at DESC LIMIT 20'
            ).all(uuid),
            money: db.prepare(
                'SELECT * FROM money_snapshots WHERE uuid = ? ORDER BY observed_at DESC LIMIT 10'
            ).all(uuid)
        }
    }
}

async function securityReport(ctx) {
    const { db, config, body } = ctx
    let payload
    try {
        payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'launcher')
    } catch (err) {
        securityEvent(db, 'token_invalid', 'warn', { ip: ctx.ip, detail: { path: '/v1/security/report', reason: err.code || 'INVALID_TOKEN' } })
        throw err
    }
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    const kind = String(body.kind || 'integrity_failed')
    securityEvent(db, kind, 'high', {
        uuid: user ? user.uuid : payload.sub,
        nickname: user ? user.nickname : null,
        ip: ctx.ip,
        detail: body.detail || {}
    })
    return { status: 200, payload: { ok: true } }
}

async function modSecurityReport(ctx) {
    const { db, config, body } = ctx
    const payload = verifyOrThrow(getBearer(ctx.req), config.jwtSecret, 'mod')
    const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(payload.sub)
    const kind = String(body.kind || 'mod_refresh_failed')
    securityEvent(db, kind, 'warn', {
        uuid: user ? user.uuid : payload.sub,
        nickname: user ? user.nickname : null,
        ip: ctx.ip,
        detail: body.detail || {}
    })
    return { status: 200, payload: { ok: true } }
}

async function adminSecurityIngest(ctx) {
    const { db, body } = ctx
    const kind = String(body.kind || 'vm_security_event')
    const severity = String(body.severity || 'warn')
    securityEvent(db, kind, severity, {
        ip: body.ip || null,
        uuid: body.uuid || null,
        nickname: body.nickname || null,
        detail: body.detail || {}
    })
    return { status: 200, payload: { ok: true } }
}

async function adminSecurity(ctx) {
    const { db, url } = ctx
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50))
    const onlyUnnotified = url.searchParams.get('notified') === '0'
    const where = onlyUnnotified ? 'WHERE notified = 0' : ''
    const events = db.prepare(
        `SELECT id, kind, severity, uuid, nickname, ip, detail_json, acknowledged, notified, created_at
         FROM security_events ${where} ORDER BY created_at DESC LIMIT ?`
    ).all(limit)
    return { status: 200, payload: { ok: true, events } }
}

async function adminSecurityNotified(ctx) {
    const { db, body } = ctx
    const ids = Array.isArray(body.ids) ? body.ids : []
    for (const id of ids) {
        db.prepare('UPDATE security_events SET notified = 1 WHERE id = ?').run(id)
    }
    return { status: 200, payload: { ok: true, count: ids.length } }
}

async function adminOverview(ctx) {
    const { db } = ctx
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString()
    const todayStart = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z'

    const online = db.prepare(
        'SELECT COUNT(DISTINCT uuid) AS c FROM launcher_sessions WHERE ended_at IS NULL AND last_heartbeat_at > ?'
    ).get(twoMinutesAgo).c
    const pending = db.prepare('SELECT COUNT(*) AS c FROM approval_requests WHERE status = \'pending\'').get().c
    const activeBans = db.prepare('SELECT COUNT(*) AS c FROM users WHERE status = \'banned\'').get().c
    const todayUnique = db.prepare(
        'SELECT COUNT(DISTINCT uuid) AS c FROM launcher_sessions WHERE started_at >= ?'
    ).get(todayStart).c

    return {
        status: 200,
        payload: { ok: true, online, pendingRequests: pending, activeBans, todayUnique }
    }
}

// -----------------------------------------------------------------------------
// 라우팅
// -----------------------------------------------------------------------------

function tradeAuth(handler) {
    return (ctx) => handler({ ...ctx, auth: authenticateModRequest(ctx) })
}

function tradeDual(modernHandler, legacyHandler) {
    return (ctx) => {
        const modernRequest = ctx.req.headers['idempotency-key'] != null || getBearer(ctx.req) != null
        return modernRequest ? tradeAuth(modernHandler)(ctx) : legacyHandler(ctx)
    }
}

const routes = [
    ['POST', /^\/v1\/launcher\/session\/start$/, launcherSessionStart, false],
    ['POST', /^\/v1\/support\/report$/, supportReport, false],
    ['GET', /^\/v1\/launcher\/status$/, launcherStatus, false],
    ['POST', /^\/v1\/launcher\/heartbeat$/, launcherHeartbeat, false],
    ['POST', /^\/v1\/launcher\/session\/end$/, launcherSessionEnd, false],

    ['POST', /^\/v1\/mod\/session\/child$/, modSessionChild, false],
    ['POST', /^\/v1\/mod\/session\/start$/, modSessionStart, false],
    ['GET', /^\/v1\/mod\/emotes$/, modEmotes, false],
    ['GET', /^\/v1\/mod\/key$/, modKey, false],
    ['POST', /^\/v1\/security\/report$/, securityReport, false],
    ['POST', /^\/v1\/mod\/security\/report$/, modSecurityReport, false],
    ['GET', /^\/v1\/launcher\/version$/, launcherVersionInfo, false],
    ['POST', /^\/v1\/mod\/verify$/, modVerify, false],
    ['POST', /^\/v1\/mod\/refresh$/, modRefresh, false],
    ['GET', /^\/v1\/resourcepack$/, resourcePackGet, false],
    ['POST', /^\/v1\/mod\/resourcepack$/, resourcePackPut, false],
    ['POST', /^\/v1\/mod\/notice$/, modNoticeSend, false],
    ['GET', /^\/v1\/mod\/notices$/, modNoticeList, false],
    ['POST', /^\/v1\/mod\/hud$/, modHud, false],
    ['POST', /^\/v1\/mod\/heartbeat$/, modHeartbeat, false],
    ['POST', /^\/v1\/mod\/session\/end$/, modSessionEnd, false],
    ['POST', /^\/v1\/mod\/events$/, modEvents, false],
    ['POST', /^\/v1\/whispers\/ingest$/, whisperIngest, false],
    ['GET', /^\/v1\/whispers\/deletes$/, whisperDeletesPending, false],
    ['GET', /^\/v1\/whispers\/message-deletes$/, messageDeletesPending, false],
    ['POST', /^\/v1\/whispers\/message-deletes\/ack$/, messageDeleteAck, false],
    ['GET', /^\/v1\/bans\/status$/, banStatus, false],
    ['POST', /^\/v1\/groups\/create$/, groupCreate, false],
    ['POST', /^\/v1\/groups\/invite$/, groupInvite, false],
    ['POST', /^\/v1\/groups\/leave$/, groupLeave, false],
    ['POST', /^\/v1\/groups\/kick$/, groupKick, false],
    ['POST', /^\/v1\/whispers\/groups\/kick$/, groupKick, false],
    ['POST', /^\/v1\/dm\/send$/, dmSend, false],
    ['GET', /^\/v1\/dm\/inbox$/, dmInbox, false],
    ['POST', /^\/v1\/groups\/send$/, groupSend, false],
    ['GET', /^\/v1\/groups\/list$/, groupList, false],
    ['GET', /^\/v1\/groups\/lookup$/, groupLookup, false],
    ['GET', /^\/v1\/groups\/members$/, groupMembers, false],
    ['GET', /^\/v1\/groups\/messages$/, groupMessages, false],
    // 구버전 모드 호환: /v1/whispers/groups/* 경로도 같은 처리
    ['POST', /^\/v1\/whispers\/groups\/create$/, groupCreate, false],
    ['POST', /^\/v1\/whispers\/groups\/invite$/, groupInvite, false],
    ['POST', /^\/v1\/whispers\/groups\/leave$/, groupLeave, false],
    ['POST', /^\/v1\/whispers\/groups\/send$/, groupSend, false],
    ['GET', /^\/v1\/whispers\/groups\/list$/, groupList, false],
    ['GET', /^\/v1\/whispers\/groups\/messages$/, groupMessages, false],
    ['POST', /^\/v1\/whispers\/message-edits\/ack$/, messageEditAck, false],
    ['POST', /^\/v1\/whispers\/deletes\/ack$/, whisperDeleteAck, false],

    ['POST', /^\/v1\/admin\/security\/ingest$/, adminSecurityIngest, true],
    ['GET', /^\/v1\/admin\/security$/, adminSecurity, true],
    ['POST', /^\/v1\/admin\/security\/notified$/, adminSecurityNotified, true],
    ['GET', /^\/v1\/admin\/inactivity$/, adminInactivity, true],
    ['GET', /^\/v1\/admin\/audit$/, adminAudit, true],
    ['GET', /^\/v1\/admin\/requests$/, adminRequests, true],
    ['POST', /^\/v1\/admin\/requests\/([^/]+)\/decision$/, adminDecision, true],
    ['GET', /^\/v1\/purchase-prices(?:\/([^/]+))?$/, publicPurchasePrices, false],
    ['GET', /^\/api\/v1\/player\/profile$/, apiPlayerProfile, false],
    ['POST', /^\/api\/v1\/calc\/rank$/, apiCalcRank, false],
    ['GET', /^\/api\/v1\/health$/, apiCalcHealth, false],
    ['GET', /^\/api\/v1\/prices$/, apiCalcPrices, false],
    ['POST', /^\/api\/v1\/prices\/refresh$/, apiCalcRefresh, false],
    ['GET', /^\/api\/v1\/trade\/missions$/, tradeMissions.list, false],
    ['POST', /^\/api\/v1\/trade\/missions$/, tradeDual(tradeMissions.createCommand, tradeMissions.create), false],
    ['POST', /^\/api\/v1\/trade\/missions\/period$/, tradeAuth(tradeMissions.createPeriod), false],
    ['GET', /^\/api\/v1\/trade\/missions\/sync$/, tradeAuth(tradeMissions.sync), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/accept$/, tradeDual(tradeMissions.acceptModern, tradeMissions.accept), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/cancel$/, tradeDual(tradeMissions.cancelModern, tradeMissions.cancel), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/abandon$/, tradeAuth(tradeMissions.abandon), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/withdraw$/, tradeAuth(tradeMissions.withdraw), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/complete$/, tradeDual(tradeMissions.completeModern, tradeMissions.complete), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/allocations\/([^/]+)\/cancel$/, tradeAuth(tradeMissions.cancelAllocation), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/allocations\/([^/]+)\/abandon$/, tradeAuth(tradeMissions.abandonAllocation), false],
    ['POST', /^\/api\/v1\/trade\/missions\/([^/]+)\/allocations\/([^/]+)\/complete$/, tradeAuth(tradeMissions.completeAllocation), false],
    ['GET', /^\/api\/v1\/admin\/trade\/missions$/, tradeMissions.adminList, true],
    ['GET', /^\/api\/v1\/admin\/trade\/missions\/([^/]+)$/, tradeMissions.adminGet, true],
    ['POST', /^\/api\/v1\/admin\/trade\/missions$/, tradeMissions.adminCreate, true],
    ['PATCH', /^\/api\/v1\/admin\/trade\/missions\/([^/]+)$/, tradeMissions.adminUpdate, true],
    ['DELETE', /^\/api\/v1\/admin\/trade\/missions\/([^/]+)$/, tradeMissions.adminDelete, true],
    ['GET', /^\/v1\/admin\/mod-submissions$/, modDeployAdmin.adminList, true],
    ['POST', /^\/v1\/admin\/mod-submissions\/([^/]+)\/approve$/, modDeployAdmin.adminApprove, true],
    ['POST', /^\/v1\/admin\/mod-submissions\/([^/]+)\/reject$/, modDeployAdmin.adminReject, true],
    ['GET', /^\/v1\/admin\/mod-delete-requests$/, modDeployAdmin.adminDeleteList, true],
    ['POST', /^\/v1\/admin\/mod-delete-requests\/([^/]+)\/approve$/, modDeployAdmin.adminDeleteApprove, true],
    ['POST', /^\/v1\/admin\/mod-delete-requests\/([^/]+)\/reject$/, modDeployAdmin.adminDeleteReject, true],
    ['GET', /^\/v1\/admin\/mod-rollback-requests$/, modDeployAdmin.adminRollbackList, true],
    ['POST', /^\/v1\/admin\/mod-rollback-requests\/([^/]+)\/approve$/, modDeployAdmin.adminRollbackApprove, true],
    ['POST', /^\/v1\/admin\/mod-rollback-requests\/([^/]+)\/reject$/, modDeployAdmin.adminRollbackReject, true],
    ['GET', /^\/v1\/admin\/purchase-posts$/, adminPurchasePosts, true],
    ['POST', /^\/v1\/admin\/purchase-posts\/([^/]+)$/, adminPurchasePostUpdate, true],
    ['POST', /^\/v1\/admin\/users\/([^/]+)\/ban$/, adminBan, true],
    ['POST', /^\/v1\/admin\/users\/([^/]+)\/unban$/, adminUnban, true],
    ['GET', /^\/v1\/admin\/users\/([^/]+)$/, adminUser, true],
    ['GET', /^\/v1\/admin\/overview$/, adminOverview, true]
]

async function handleImageUpload(req, res, config, requestId) {
    let authorized = false
    try {
        const key = req.headers['x-whispers-key']
        if (key != null && String(key) === String(config.whispersKey)) authorized = true
        if (!authorized) {
            verifyOrThrow(getBearer(req), config.jwtSecret, 'mod')
            authorized = true
        }
    } catch (_) { }
    if (!authorized) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' }, requestId)
        return
    }
    const chunks = []
    let size = 0
    try {
        for await (const chunk of req) {
            size += chunk.length
            if (size > 10 * 1024 * 1024) {
                sendJson(res, 413, { error: 'TOO_LARGE' }, requestId)
                return
            }
            chunks.push(chunk)
        }
    } catch (_) {
        sendJson(res, 400, { error: 'BAD_REQUEST' }, requestId)
        return
    }
    const data = Buffer.concat(chunks)
    let ext = null
    if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) ext = 'png'
    else if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8) ext = 'jpg'
    else if (data.length >= 6 && data.subarray(0, 3).toString() === 'GIF') ext = 'gif'
    else if (data.length >= 12 && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') ext = 'webp'
    if (ext == null) {
        sendJson(res, 400, { error: 'NOT_IMAGE' }, requestId)
        return
    }
    const path = require('node:path')
    const fs = require('node:fs')
    const dir = path.join(path.dirname(config.whispersDir), 'images')
    fs.mkdirSync(dir, { recursive: true })
    const name = crypto.randomUUID().replace(/-/g, '') + '.' + ext
    fs.writeFileSync(path.join(dir, name), data)
    sendJson(res, 200, { ok: true, url: 'https://eunwol.duckdns.org/images/' + name }, requestId)
}

async function serveImage(req, res, url, config, requestId) {
    const path = require('node:path')
    const fs = require('node:fs')
    const name = path.basename(url.pathname)
    if (!/^[a-f0-9]{32}\.(png|jpg|gif|webp)$/i.test(name)) {
        sendJson(res, 404, { error: 'NOT_FOUND' }, requestId)
        return
    }
    const file = path.join(path.dirname(config.whispersDir), 'images', name)
    if (!fs.existsSync(file)) {
        sendJson(res, 404, { error: 'NOT_FOUND' }, requestId)
        return
    }
    const ext = path.extname(name).slice(1)
    res.writeHead(200, { 'Content-Type': 'image/' + (ext === 'jpg' ? 'jpeg' : ext), 'Cache-Control': 'public, max-age=31536000' })
    fs.createReadStream(file).pipe(res)
}

function buildServer({ db, config }) {
    const dashboard = createDashboard({ db, config })

    return http.createServer(async (req, res) => {
        const startedAt = Date.now()
        const requestId = `req_${newId()}`
        const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
        const ip = clientIp(req)

        try {
            if (config.blockedIps != null && config.blockedIps.includes(ip)) {
                sendJson(res, 403, { error: { code: 'BLOCKED', message: 'Forbidden' }, traceId: requestId }, requestId)
                return
            }

            if (url.pathname === '/v1/images' && req.method === 'POST') {
                await handleImageUpload(req, res, config, requestId)
                return
            }
            if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
                await serveImage(req, res, url, config, requestId)
                return
            }

            if (url.pathname === '/healthz') {
                sendJson(res, 200, { ok: true, at: nowIso() }, requestId)
                return
            }

            if (await dashboard(req, res, url, ip)) {
                return
            }

            rateLimit(`ip:${ip || 'unknown'}`, RATE_LIMIT_PER_MINUTE)

            let matched = null
            for (const [method, pattern, handler, admin] of routes) {
                if (req.method !== method) continue
                const match = pattern.exec(url.pathname)
                if (match == null) continue
                matched = { handler, admin, params: match.slice(1) }
                break
            }

            if (matched == null) {
                throw new ApiError(404, 'NOT_FOUND', '엔드포인트를 찾을 수 없습니다.')
            }

            if (matched.admin) {
                requireAdmin(req, config)
            }

            const body = req.method === 'POST' ? await readJson(req) : {}
            const ctx = {
                req,
                res,
                url,
                db,
                config,
                body,
                ip,
                params: matched.params,
                actor: matched.admin ? (req.headers['x-actor'] || 'admin') : 'system',
                requestId
            }

            const result = await matched.handler(ctx)
            sendJson(res, result.status, { ...result.payload, traceId: requestId }, requestId)
        } catch (err) {
            if (err instanceof ApiError) {
                sendJson(res, err.status, {
                    ok: false,
                    error: { code: err.code, message: err.message },
                    traceId: requestId
                }, requestId)
            } else {
                console.error('[eunwol] 처리되지 않은 오류:', err)
                sendJson(res, 500, {
                    ok: false,
                    error: { code: 'INTERNAL', message: '서버 오류가 발생했습니다.' },
                    traceId: requestId
                }, requestId)
            }
        } finally {
            const quiet = url.pathname === '/v1/mod/heartbeat' || url.pathname === '/v1/launcher/heartbeat'
            if (!quiet) {
                console.log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - startedAt}ms`)
            }
        }
    })
}

if (require.main === module) {
    const config = loadConfig()
    const db = open(config.dbPath)
    const closeStaleSessions = () => {
        const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString()
        db.prepare('UPDATE game_sessions SET left_at = COALESCE(updated_at, joined_at) WHERE left_at IS NULL AND COALESCE(updated_at, joined_at) < ?').run(cutoff)
        db.prepare('UPDATE launcher_sessions SET ended_at = COALESCE(last_heartbeat_at, started_at) WHERE ended_at IS NULL AND COALESCE(last_heartbeat_at, started_at) < ?').run(cutoff)
    }
    closeStaleSessions()

    const purgeSupportReports = () => {
        const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
        db.prepare('DELETE FROM support_reports WHERE created_at < ?').run(cutoff)
    }
    purgeSupportReports()
    setInterval(purgeSupportReports, 24 * 60 * 60 * 1000).unref()
    setInterval(closeStaleSessions, 10 * 60 * 1000).unref()

    const server = buildServer({ db, config })

    server.listen(config.port, () => {
        console.log(`[eunwol] http://127.0.0.1:${config.port}`)
        console.log(`[eunwol] db=${config.dbPath}`)
        console.log(`[eunwol] minLauncherVersion=${config.minLauncherVersion}`)
    })

    const shutdown = () => {
        server.close(() => {
            try { db.close() } catch (_) { /* ignore */ }
            process.exit(0)
        })
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
}

module.exports = { buildServer, loadConfig, open }
