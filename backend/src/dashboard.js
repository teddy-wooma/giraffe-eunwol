'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFile } = require('node:child_process')
const jwt = require('./jwt')
const { computeInactivity } = require('./inactivity')
const { createModDeploy } = require('./mod-deploy')

const DASHBOARD_DIR = path.join(__dirname, '..', '..', 'dashboard')
const PURCHASE_CHANNELS = {
    farmer: '1581624777108365343',
    fisher: '1581630956312334497',
    miner: '1581654548978728991',
    carpenter: '1581631353647136889'
}
const PURCHASE_COLORS = {
    farmer: 0x7bbf4a,
    fisher: 0x4f9dd8,
    miner: 0xd4a84b,
    carpenter: 0xb07a4a
}
const PUBLIC_IMAGE_BASE = process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org'
const PRIORITY_STAR_URL = `${PUBLIC_IMAGE_BASE}/purchase-prices/priority-star.png`
const PRIORITY_COLOR = 0xffc857
const PURCHASE_DIVIDER = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
const COOKIE_NAME = 'eunwol_dash'
const SESSION_TTL = 12 * 60 * 60 // 12시간

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
    '.ico': 'image/x-icon'
}

function parseCookies(req) {
    const header = req.headers.cookie || ''
    const out = {}
    for (const part of header.split(';')) {
        const idx = part.indexOf('=')
        if (idx < 0) continue
        const key = part.slice(0, idx).trim()
        const value = part.slice(idx + 1).trim()
        if (key) out[key] = decodeURIComponent(value)
    }
    return out
}

function cookie(name, value, options = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`]
    parts.push(`Path=${options.path || '/'}`)
    if (options.maxAge != null) parts.push(`Max-Age=${options.maxAge}`)
    parts.push('HttpOnly')
    parts.push('SameSite=Lax')
    if (options.secure) parts.push('Secure')
    return parts.join('; ')
}

function clearCookie(name) {
    return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`
}

function isSecure(req) {
    return (req.headers['x-forwarded-proto'] || '').includes('https') ||
        (req.headers.origin || '').startsWith('https://')
}

const recentLogs = new Map()

function createDashboard({ db, config }) {
    const secret = config.dashboardSecret || config.jwtSecret

    function readBody(req, limit = 1024 * 512) {
        return new Promise((resolve, reject) => {
            const chunks = []
            let size = 0
            req.on('data', (chunk) => {
                size += chunk.length
                if (size > limit) {
                    reject(new Error('too large'))
                    req.destroy()
                    return
                }
                chunks.push(chunk)
            })
            req.on('end', () => {
                if (chunks.length === 0) return resolve({})
                try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
                } catch (_) {
                    resolve({})
                }
            })
            req.on('error', reject)
        })
    }

    function sendJson(res, status, payload) {
        const body = JSON.stringify(payload)
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
            'Cache-Control': 'no-store'
        })
        res.end(body)
    }

    function sendHtml(res, status, html) {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
    }

    function redirect(res, location, headers = []) {
        res.writeHead(302, { Location: location, ...Object.fromEntries(headers.map((h) => h.split(': '))) })
        res.end()
    }

    function session(req) {
        const cookies = parseCookies(req)
        const token = cookies[COOKIE_NAME]
        if (!token) return null
        const payload = jwt.verify(token, secret)
        if (payload == null || payload.typ !== 'dashboard') return null
        return payload
    }

    function audit(actor, action, targetUuid, payload) {
        db.prepare(
            'INSERT INTO audit_log (actor, action, target_uuid, payload_json, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(actor || null, action, targetUuid || null, payload == null ? null : JSON.stringify(payload), new Date().toISOString())
    }

    // 이전 세션 토큰에는 isAdmin이 없으므로 관리자로 간주한다.
    function isAdminSession(me) {
        return me != null && me.isAdmin !== false
    }

    function isDeveloperSession(me) {
        return me != null && me.isDeveloper === true
    }

    const modDeploy = createModDeploy({ db, config, audit })

    function rememberAdminIp(ip, me) {
        if (!ip || !me || !me.sub) return
        db.prepare(
            `INSERT INTO admin_ip_map (ip, discord_id, name, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(ip) DO UPDATE SET discord_id = excluded.discord_id, name = excluded.name, updated_at = excluded.updated_at`
        ).run(ip, me.sub, me.name || me.sub, new Date().toISOString())
    }

    function lookupAdminIp(ip) {
        if (!ip) return null
        return db.prepare('SELECT * FROM admin_ip_map WHERE ip = ?').get(ip) || null
    }

    function logVisit(action, req, ip, me) {
        const key = action + ':' + (me && me.sub ? me.sub : ip)
        const now = Date.now()
        if (recentLogs.get(key) != null && now - recentLogs.get(key) < 5 * 60 * 1000) {
            return
        }
        recentLogs.set(key, now)

        let actor = me && me.name ? me.name : 'anonymous (' + (ip || 'unknown') + ')'
        let estimated = null
        if (me == null) {
            estimated = lookupAdminIp(ip)
            if (estimated != null) {
                actor = estimated.name + ' (추정)'
            }
        }

        audit(actor, action, null, {
            ip: ip || null,
            ua: req.headers['user-agent'] || null,
            path: req.url,
            estimated: estimated != null,
            estimatedDiscordId: estimated ? estimated.discord_id : null
        })
    }

    function serveStatic(res, name) {
        const file = path.join(DASHBOARD_DIR, name)
        if (!file.startsWith(DASHBOARD_DIR)) return false
        if (!fs.existsSync(file)) return false
        const ext = path.extname(file)
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        })
        fs.createReadStream(file).pipe(res)
        return true
    }

    // ------------------------------------------------------------------
    // Discord OAuth
    // ------------------------------------------------------------------

    async function authStart(req, res) {
        if (!config.discordClientId || !config.discordRedirectUri) {
            sendHtml(res, 500, '<h1>Discord OAuth 설정이 없습니다.</h1>')
            return
        }
        const state = crypto.randomBytes(24).toString('hex')
        const url = new URL('https://discord.com/oauth2/authorize')
        url.searchParams.set('client_id', config.discordClientId)
        url.searchParams.set('response_type', 'code')
        url.searchParams.set('scope', 'identify guilds.members.read')
        url.searchParams.set('redirect_uri', config.discordRedirectUri)
        url.searchParams.set('state', state)
        url.searchParams.set('prompt', 'consent')

        res.writeHead(302, {
            Location: url.toString(),
            'Set-Cookie': cookie('eunwol_oauth_state', state, { maxAge: 600, secure: isSecure(req) })
        })
        res.end()
    }

    async function authCallback(req, res, url, ip) {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const cookies = parseCookies(req)

        if (!code || !state || cookies.eunwol_oauth_state !== state) {
            sendHtml(res, 400, '<h1>로그인 요청이 올바르지 않습니다.</h1><p><a href="/auth/discord">다시 시도</a></p>')
            return
        }

        try {
            const tokenRes = await fetch('https://discord.com/api/v10/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: config.discordClientId,
                    client_secret: config.discordClientSecret,
                    grant_type: 'authorization_code',
                    code,
                    redirect_uri: config.discordRedirectUri
                })
            })
            const tokenJson = await tokenRes.json()
            if (!tokenJson.access_token) {
                throw new Error(tokenJson.error_description || 'token exchange failed')
            }

            const userRes = await fetch('https://discord.com/api/v10/users/@me', {
                headers: { Authorization: `Bearer ${tokenJson.access_token}` }
            })
            const user = await userRes.json()

            let roles = []
            if (config.discordGuildId) {
                const memberRes = await fetch(
                    `https://discord.com/api/v10/users/@me/guilds/${config.discordGuildId}/member`,
                    { headers: { Authorization: `Bearer ${tokenJson.access_token}` } }
                )
                if (memberRes.ok) {
                    const member = await memberRes.json()
                    roles = member.roles || []
                }
            }

            const isAdmin = !!config.discordAdminRoleId && roles.includes(config.discordAdminRoleId)
            const isDeveloper = !!config.discordDeveloperRoleId && roles.includes(config.discordDeveloperRoleId)
            if (!isAdmin && !isDeveloper) {
                audit('denied: ' + user.username + ' (' + user.id + ')', 'dashboard_login_denied', null, {
                    ip: ip || null,
                    ua: req.headers['user-agent'] || null
                })
                sendHtml(res, 403, `<!doctype html><meta charset="utf-8"><body style="background:#0f1419;color:#e6edf3;font-family:sans-serif;padding:40px">
                    <h1>접근 권한이 없습니다</h1>
                    <p>마을 관리자 또는 개발자 역할이 있는 계정만 대시보드를 사용할 수 있습니다.</p>
                    <p><a style="color:#7aa2f7" href="/auth/discord">다시 로그인</a></p></body>`)
                return
            }

            const displayName = user.global_name || user.username
            const token = jwt.sign(
                {
                    sub: user.id,
                    name: `${displayName} (${user.username})`,
                    avatar: user.avatar || null,
                    isAdmin,
                    isDeveloper,
                    typ: 'dashboard'
                },
                secret,
                SESSION_TTL
            )

            rememberAdminIp(ip, { sub: user.id, name: `${displayName} (${user.username})` })

            audit(`${displayName} (${user.id})`, 'dashboard_login', null, {
                username: user.username,
                ip: ip || req.socket.remoteAddress || null,
                ua: req.headers['user-agent'] || null,
                isAdmin,
                isDeveloper
            })

            res.writeHead(302, {
                Location: isAdmin ? '/' : '/mods',
                'Set-Cookie': [
                    cookie(COOKIE_NAME, token, { maxAge: SESSION_TTL, secure: isSecure(req) }),
                    clearCookie('eunwol_oauth_state')
                ]
            })
            res.end()
        } catch (err) {
            console.error('[dashboard] oauth 실패:', err.message)
            sendHtml(res, 500, '<h1>로그인 처리 실패</h1><p><a href="/auth/discord">다시 시도</a></p>')
        }
    }

    // ------------------------------------------------------------------
    // API
    // ------------------------------------------------------------------

    function touchPresence(me, ip) {
        if (!me || !me.sub) return
        db.prepare(
            `INSERT INTO dashboard_presence (discord_id, name, avatar, last_seen_at, ip)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, last_seen_at = excluded.last_seen_at, ip = excluded.ip`
        ).run(me.sub, me.name || me.sub, me.avatar || null, new Date().toISOString(), ip || null)
    }

    function onlineAdmins() {
        db.prepare('DELETE FROM dashboard_presence WHERE last_seen_at < ?').run(new Date(Date.now() - 10 * 60 * 1000).toISOString())
        const cutoff = new Date(Date.now() - 45 * 1000).toISOString()
        return db.prepare(
            'SELECT discord_id, name, avatar, last_seen_at FROM dashboard_presence WHERE last_seen_at > ? ORDER BY last_seen_at DESC'
        ).all(cutoff)
    }

    function closeStaleGameSessions() {
    const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString()
    db.prepare('UPDATE game_sessions SET left_at = updated_at WHERE left_at IS NULL AND updated_at < ?').run(cutoff)
}

function apiOverview() {
        const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString()
        const today = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z'
        const one = (sql, ...args) => db.prepare(sql).get(...args).c

        return {
            online: one('SELECT COUNT(DISTINCT uuid) AS c FROM launcher_sessions WHERE ended_at IS NULL AND last_heartbeat_at > ?', twoMinAgo),
            inGame: one('SELECT COUNT(*) AS c FROM game_sessions WHERE left_at IS NULL AND updated_at > ?', twoMinAgo),
            pending: one(`SELECT COUNT(*) AS c FROM approval_requests WHERE status IN ('pending', 'held')`),
            modPending: one(`SELECT (SELECT COUNT(*) FROM mod_submissions WHERE status = 'pending') + (SELECT COUNT(*) FROM mod_delete_requests WHERE status = 'pending') + (SELECT COUNT(*) FROM mod_rollback_requests WHERE status = 'pending') + (SELECT COUNT(*) FROM secure_update_requests WHERE status = 'pending') + (SELECT COUNT(*) FROM secure_rollback_requests WHERE status = 'pending') AS c`),
            banned: one(`SELECT COUNT(*) AS c FROM users WHERE status = 'banned'`),
            todayUnique: one('SELECT COUNT(DISTINCT uuid) AS c FROM launcher_sessions WHERE started_at >= ?', today),
            totalUsers: one("SELECT COUNT(*) AS c FROM users WHERE status != 'banned'")
        }
    }

    function apiOnline() {
    closeStaleGameSessions()
        try {
            db.exec(`CREATE TABLE IF NOT EXISTS player_job_levels (
                uuid TEXT PRIMARY KEY,
                job_name TEXT NOT NULL,
                job_level INTEGER NOT NULL,
                since_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`)
        } catch (_) { }
        const aliveSince = new Date(Date.now() - 90 * 1000).toISOString()
        return db.prepare(`
            SELECT u.uuid, u.nickname, u.status,
                   g.server_address, g.dimension, g.play_seconds, g.afk_seconds, g.joined_at,
                   g.last_x, g.last_y, g.last_z, g.hud_json,
                   j.job_name AS tracked_job_name, j.job_level AS tracked_job_level, j.since_at AS job_level_since,
                   (SELECT MAX(l.last_heartbeat_at) FROM launcher_sessions l WHERE l.uuid = g.uuid) AS last_heartbeat_at
            FROM game_sessions g
            JOIN users u ON u.uuid = g.uuid
            LEFT JOIN player_job_levels j ON j.uuid = g.uuid
            WHERE g.left_at IS NULL
              AND g.updated_at > ?
              AND g.id = (
                  SELECT g2.id FROM game_sessions g2
                  WHERE g2.uuid = g.uuid AND g2.left_at IS NULL
                  ORDER BY g2.joined_at DESC LIMIT 1
              )
            ORDER BY g.joined_at DESC
        `).all(aliveSince).map((row) => {
            let hud = null
            try { hud = row.hud_json ? JSON.parse(row.hud_json) : null } catch (_) { hud = null }
            if (hud == null) hud = {}
            // HUD payload에 직업이 없어도 추적 중인 직업 레벨이 있으면 레벨 열을 채운다.
            if (hud.job == null && row.tracked_job_name != null) {
                hud.job = { name: row.tracked_job_name, level: row.tracked_job_level }
            }
            delete row.hud_json
            return { ...row, hud }
        })
    }

    function apiPending() {
        return db.prepare(`
            SELECT r.id, r.uuid, r.nickname, r.requested_at, r.status,
                   u.last_seen_at, u.first_seen_at
            FROM approval_requests r
            LEFT JOIN users u ON u.uuid = r.uuid
            WHERE r.status IN ('pending', 'held')
            ORDER BY r.requested_at DESC
        `).all()
    }

    const GIRAFFE_TARGETS = [
        { id: 'player-animation-library', name: 'PlayerAnimationLib', pattern: /^mods\/PlayerAnimationLib/i, prefix: 'PlayerAnimationLibMerged-' },
        { id: 'emotecraft', name: 'Emotecraft', pattern: /^mods\/emotecraft-/i, prefix: 'emotecraft-for-MC26.2-' },
        { id: 'giraffe-assets', name: 'Giraffe Assets', pattern: /^mods\/giraffe-assets-/i, prefix: 'giraffe-assets-' },
        { id: 'giraffe-clientinfo', name: 'Giraffe ClientInfo', pattern: /^mods\/giraffe-clientinfo-(?!neoforge)/i, prefix: 'giraffe-clientinfo-' },
        { id: 'mcef-modern', name: 'MCEF Modern', pattern: /^mods\/mcef-modern-/i, prefix: 'mcef-modern-' }
    ]

    function versionFromFile(file, prefix) {
        let base = String(file || '').replace(/\.jar$/, '')
        if (base.startsWith(prefix)) base = base.slice(prefix.length)
        return base.replace(/^-/, '')
    }

    async function apiGiraffeMods() {
        const manifestPath = '/var/www/eunwol/secure-mods/manifest.json'
        const statePath = '/opt/eunwol/giraffe-sync-state.json'
        const secure = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {}
        const response = await fetch('http://giraffemc.com:8090/manifest.json', { signal: AbortSignal.timeout(20000) })
        if (!response.ok) throw new Error('기린 매니페스트를 불러올 수 없습니다.')
        const giraffe = await response.json()
        const latestFiles = Array.isArray(giraffe.files) ? giraffe.files : []
        const mods = GIRAFFE_TARGETS.map((target) => {
            const current = secure.files.find((item) => item.id === target.id)
            const latest = latestFiles.find((file) => file && typeof file.path === 'string'
                && target.pattern.test(file.path) && (!file.loader || file.loader === 'fabric'))
            const currentFile = current ? current.jar : null
            const latestFile = latest ? path.basename(latest.path) : null
            const currentVersion = currentFile ? versionFromFile(currentFile, target.prefix) : null
            const latestVersion = latestFile ? versionFromFile(latestFile, target.prefix) : null
            const tracked = state[target.id]
            const updateAvailable = Boolean(latest && (!tracked || tracked.sha256 !== latest.sha256 || !current))
            return { ...target, currentFile, latestFile, currentVersion, latestVersion, updateAvailable }
        })
        return {
            checkedAt: new Date().toISOString(),
            syncing: fs.existsSync('/opt/eunwol/giraffe-sync-state.json.lock'),
            mods: mods.map(({ pattern, prefix, ...rest }) => rest)
        }
    }

    function apiNotices() {
        try {
            db.exec(`CREATE TABLE IF NOT EXISTS mod_notices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scope TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL,
                created_by TEXT
            )`)
        } catch (_) { }
        return db.prepare(`
            SELECT n.id, n.scope, n.message, n.created_at, n.created_by,
                   COALESCE(u.nickname, substr(n.created_by, 1, 8)) AS nickname
            FROM mod_notices n
            LEFT JOIN users u ON u.uuid = n.created_by
            ORDER BY n.id DESC
            LIMIT 300
        `).all()
    }

    function apiBanned() {
        return db.prepare(`
            SELECT u.uuid, u.nickname, u.updated_at,
                   (SELECT reason FROM bans b WHERE b.uuid = u.uuid AND b.active = 1 ORDER BY b.created_at DESC LIMIT 1) AS reason
            FROM users u
            WHERE u.status = 'banned'
            ORDER BY u.updated_at DESC
        `).all()
    }


const allRows = (sql, ...args) => db.prepare(sql).all(...args)


function readContactsMap() {
    const file = process.env.CONTACTS_FILE || '/var/www/eunwol/contacts.json'
    const map = new Map()
    try {
        const list = JSON.parse(fs.readFileSync(file, 'utf8'))
        for (const item of list) {
            if (!item || !item.mc) continue
            const discord = String(item.discord || '').trim()
            const mc = String(item.mc).trim()
            map.set(mc.toLowerCase(), discord ? `${discord} - [${mc}]` : mc)
        }
    } catch (err) {
        // 파일이 없으면 별명 없이 닉네임만 보여준다
    }
    return map
}



// 특정인만 볼 수 있는 탭(귓속말/단톡방) 접근 권한
function canViewPrivate(me) {
    const allowedIds = String(config.privateViewerIds || '').split(',').map((v) => v.trim()).filter(Boolean)
    const allowedNames = String(config.privateViewerNames || '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)
    if (!me) return false
    if (me.sub && allowedIds.includes(String(me.sub))) return true
    const name = String(me.name || '').toLowerCase()
    return allowedNames.some((n) => name.includes(n))
}

function denyPrivate(res) {
    sendJson(res, 403, { ok: false, error: 'FORBIDDEN', message: '이 탭은 지정된 관리자만 볼 수 있습니다.' })
}


db.prepare(`CREATE TABLE IF NOT EXISTS dashboard_display_names (
    nickname_key TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    updated_at TEXT NOT NULL
)`).run()

db.exec(`CREATE TABLE IF NOT EXISTS purchase_price_overrides (
    job_id TEXT NOT NULL,
    item_name TEXT NOT NULL,
    price_label TEXT NOT NULL,
    price_value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT,
    PRIMARY KEY (job_id, item_name, price_label)
)`)

db.exec(`CREATE TABLE IF NOT EXISTS purchase_price_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    thread_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
)`)

db.exec(`CREATE TABLE IF NOT EXISTS purchase_priority_items (
    job_id TEXT NOT NULL,
    item_name TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT,
    PRIMARY KEY (job_id, item_name)
)`)

function displayNameOverrides() {
    const map = new Map()
    for (const row of allRows('SELECT nickname_key, display_name FROM dashboard_display_names')) {
        map.set(String(row.nickname_key), String(row.display_name))
    }
    return map
}

function setDisplayName(nickname, displayName, actor) {
    const key = String(nickname || '').trim().toLowerCase()
    if (!key) return { ok: false }
    const name = String(displayName || '').trim()
    if (!name) {
        db.prepare('DELETE FROM dashboard_display_names WHERE nickname_key = ?').run(key)
        audit(actor, 'dashboard_display_name_reset', null, { nickname })
        return { ok: true, cleared: true }
    }
    db.prepare(`INSERT INTO dashboard_display_names (nickname_key, display_name, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(nickname_key) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`)
        .run(key, name, new Date().toISOString())
    audit(actor, 'dashboard_display_name_set', null, { nickname, name })
    return { ok: true }
}

function purchaseBaseData() {
    const file = path.join(DASHBOARD_DIR, 'purchase-prices.json')
    return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function apiPurchasePrices() {
    const data = purchaseBaseData()
    const overrides = new Map()
    for (const row of allRows('SELECT job_id, item_name, price_label, price_value, updated_at FROM purchase_price_overrides')) {
        overrides.set(`${row.job_id}\u0000${row.item_name}\u0000${row.price_label}`, row)
    }
    const priorities = new Set()
    for (const row of allRows('SELECT job_id, item_name FROM purchase_priority_items')) {
        priorities.add(`${row.job_id}\u0000${row.item_name}`)
    }
    for (const job of data.jobs || []) {
        for (const item of job.items || []) {
            item.priority = priorities.has(`${job.id}\u0000${item.name}`)
            for (const price of item.prices || []) {
                const row = overrides.get(`${job.id}\u0000${item.name}\u0000${price.label}`)
                if (row) {
                    price.value = row.price_value
                    price.edited = true
                    price.editedAt = row.updated_at
                }
            }
        }
        job.items.sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)))
    }
    return data
}

function setPurchasePrice(body, actor, ip) {
    const jobId = String(body.job || '').trim()
    const itemName = String(body.item || '').trim()
    const label = String(body.label || '').trim()
    const value = String(body.value || '').replace(/\s+/g, ' ').trim()
    if (!jobId || !itemName || !label || value.length > 40) return { ok: false, error: 'BAD_REQUEST' }

    const data = purchaseBaseData()
    const job = (data.jobs || []).find((entry) => entry.id === jobId)
    const item = job && (job.items || []).find((entry) => entry.name === itemName)
    const price = item && (item.prices || []).find((entry) => entry.label === label)
    if (!price) return { ok: false, error: 'ITEM_NOT_FOUND' }

    if (!value) {
        db.prepare('DELETE FROM purchase_price_overrides WHERE job_id = ? AND item_name = ? AND price_label = ?')
            .run(jobId, itemName, label)
        audit(actor, 'purchase_price_reset', null, { job: jobId, item: itemName, label, ip })
        return { ok: true, cleared: true }
    }

    const now = new Date().toISOString()
    db.prepare(`INSERT INTO purchase_price_overrides (job_id, item_name, price_label, price_value, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id, item_name, price_label) DO UPDATE SET
            price_value = excluded.price_value,
            updated_at = excluded.updated_at,
            updated_by = excluded.updated_by`)
        .run(jobId, itemName, label, value, now, actor)
    audit(actor, 'purchase_price_update', null, { job: jobId, item: itemName, label, value, ip })
    return { ok: true, value, updatedAt: now }
}

function setPurchasePriority(body, actor, ip) {
    const jobId = String(body.job || '').trim()
    const itemName = String(body.item || '').trim()
    const priority = body.priority === true || body.priority === 'true' || body.priority === 1
    if (!jobId || !itemName) return { ok: false, error: 'BAD_REQUEST' }

    const data = purchaseBaseData()
    const job = (data.jobs || []).find((entry) => entry.id === jobId)
    const item = job && (job.items || []).find((entry) => entry.name === itemName)
    if (!item) return { ok: false, error: 'ITEM_NOT_FOUND' }

    if (priority) {
        db.prepare(`INSERT INTO purchase_priority_items (job_id, item_name, updated_at, updated_by)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(job_id, item_name) DO UPDATE SET
                updated_at = excluded.updated_at,
                updated_by = excluded.updated_by`)
            .run(jobId, itemName, new Date().toISOString(), actor)
    } else {
        db.prepare('DELETE FROM purchase_priority_items WHERE job_id = ? AND item_name = ?')
            .run(jobId, itemName)
    }
    audit(actor, 'purchase_priority_update', null, { job: jobId, item: itemName, priority, ip })
    return { ok: true, priority }
}

function publishPurchasePrices(body, actor, ip) {
    const changes = Array.isArray(body.changes) ? body.changes.slice(0, 200) : []
    const requestedJobs = Array.isArray(body.jobs)
        ? [...new Set(body.jobs.map((job) => String(job || '').trim()).filter(Boolean))]
        : []
    if (changes.length === 0 && requestedJobs.length === 0) return { ok: false, error: 'NO_CHANGES' }

    const changedJobs = new Set()
    for (const change of changes) {
        const result = setPurchasePrice(change, actor, ip)
        if (!result.ok) return { ok: false, error: result.error || 'BAD_REQUEST' }
        changedJobs.add(String(change.job || '').trim())
    }

    const targetJobs = new Set(requestedJobs.length > 0 ? requestedJobs : [...changedJobs])
    const data = apiPurchasePrices()
    const now = new Date(Date.now() + 9 * 60 * 60 * 1000)
    const date = now.toISOString().slice(0, 10)
    const weekday = ['일', '월', '화', '수', '목', '금', '토'][now.getUTCDay()]
    const queued = []

    for (const job of data.jobs || []) {
        if (!targetJobs.has(job.id)) continue
        const channelId = PURCHASE_CHANNELS[job.id]
        if (!channelId) continue
        const title = `[${date}-(${weekday}) ${job.name} 매입가]`
        const embeds = []
        const orderedItems = [...(job.items || [])].sort((a, b) =>
            Number(Boolean(b.priority)) - Number(Boolean(a.priority))
        )
        for (const item of orderedItems) {
            const prices = (item.prices || []).filter((price) => job.purchaseOnly !== 'rare' || price.label === '희귀')
            if (prices.length === 0) continue
            const priceText = prices.map((price) => `**${price.label}** ${price.value}`).join('\n') +
                (item.note ? `\n*${item.note}*` : '')
            const priority = Boolean(item.priority)
            const description = priority
                ? `${PURCHASE_DIVIDER}\n> ⭐ 우선 취급 품목\n${priceText}\n${PURCHASE_DIVIDER}`
                : priceText
            const embed = {
                title: (priority ? `⭐ ${item.name}` : String(item.name || '-')).slice(0, 256),
                description,
                color: priority ? PRIORITY_COLOR : (PURCHASE_COLORS[job.id] || 0x5865f2),
                thumbnail: item.image
                    ? { url: `${PUBLIC_IMAGE_BASE}/${item.image}` }
                    : undefined
            }
            if (priority) {
                embed.author = { name: '우선 취급 품목', icon_url: PRIORITY_STAR_URL }
                embed.footer = { text: `${job.name} 상점 · 우선 매입` }
            }
            embeds.push(embed)
        }
        const content = JSON.stringify({ header: `**${job.name} 매입가**`, embeds })
        const info = db.prepare(`INSERT INTO purchase_price_posts
            (job_id, channel_id, title, content, status, created_at)
            VALUES (?, ?, ?, ?, 'pending', ?)`)
            .run(job.id, channelId, title, content, new Date().toISOString())
        queued.push({ id: Number(info.lastInsertRowid), job: job.name, title })
    }

    audit(actor, 'purchase_price_publish', null, { changedJobs: [...changedJobs], targetJobs: [...targetJobs], queued: queued.length, ip })
    return { ok: true, queued }
}

function apiGroups() {
    const rows = allRows(`SELECT g.id, g.name, g.owner, g.created_at,
        (SELECT COUNT(*) FROM chat_group_members m WHERE m.group_id = g.id) AS members,
        (SELECT MAX(id) FROM chat_group_messages ms WHERE ms.group_id = g.id) AS last_id,
        (SELECT MAX(at) FROM chat_group_messages ms WHERE ms.group_id = g.id) AS last_at,
        (SELECT body FROM chat_group_messages ms WHERE ms.group_id = g.id ORDER BY id DESC LIMIT 1) AS last_body,
        (SELECT sender FROM chat_group_messages ms WHERE ms.group_id = g.id ORDER BY id DESC LIMIT 1) AS last_sender
        FROM chat_groups g ORDER BY last_id DESC`)
    const memberStmt = db.prepare('SELECT nickname, joined_at FROM chat_group_members WHERE group_id = ? ORDER BY joined_at ASC')
    return rows.map((r) => {
        const memberList = memberStmt.all(r.id)
        const names = memberList.map((m) => String(m.nickname || '').toLowerCase())
        const deletable = names.length === 0 || (names.length === 1 && names[0] === '_lunariss_')
        return { ...r, memberList, memberNames: memberList.map((m) => m.nickname), deletable }
    })
}

function apiGroupMessages(groupId, beforeId = 0, limit = 200) {
    if (!groupId) return { messages: [], hasMore: false, nextBefore: null }
    const pageSize = Math.max(20, Math.min(500, Number(limit) || 200))
    const before = Number(beforeId)
    let where = 'group_id = ?'
    const params = [String(groupId)]
    if (Number.isFinite(before) && before > 0) {
        where += ' AND id < ?'
        params.push(before)
    }
    // Fetch one extra row to know whether older messages remain.
    const fetched = allRows(`
        SELECT id, sender, body, at FROM chat_group_messages
        WHERE ${where}
        ORDER BY id DESC
        LIMIT ?
    `, ...params, pageSize + 1)
    const hasMore = fetched.length > pageSize
    const rows = fetched.slice(0, pageSize).reverse()
    const group = db.prepare('SELECT id, name, owner, created_at FROM chat_groups WHERE id = ?').get(String(groupId))
    const members = group
        ? allRows('SELECT nickname, joined_at FROM chat_group_members WHERE group_id = ? ORDER BY joined_at ASC', String(groupId))
        : []
    const contacts = readContactsMap()
    const decorate = (nick) => contacts.get(String(nick || '').toLowerCase()) || nick
    return {
        group: group ? { ...group, ownerDisplay: decorate(group.owner) } : null,
        members: members.map((m) => ({ ...m, display: decorate(m.nickname) })),
        messages: rows,
        hasMore,
        nextBefore: rows.length > 0 ? rows[0].id : null
    }
}

function apiWhisperPlayers() {
    const contacts = readContactsMap()
    const overrides = displayNameOverrides()
    const rows = allRows(`SELECT nickname, COUNT(*) AS total, MAX(at) AS last_at FROM (
        SELECT nickname, at FROM whispers
        UNION ALL SELECT from_nick AS nickname, created_at AS at FROM direct_messages
        UNION ALL SELECT to_nick AS nickname, created_at AS at FROM direct_messages
    ) GROUP BY nickname ORDER BY last_at DESC`)
    return rows.map((r) => {
        const key = String(r.nickname).toLowerCase()
        return { ...r, display: overrides.get(key) || contacts.get(key) || r.nickname, renamed: overrides.has(key) }
    })
}

function apiWhispers(player, partner) {
    const nick = String(player || '')
    if (!nick) return { partners: [], messages: [] }
    const partners = allRows(`SELECT partner, COUNT(*) AS total, MAX(at) AS last_at FROM (
        SELECT partner, at FROM whispers WHERE nickname = ?
        UNION ALL SELECT to_nick AS partner, created_at AS at FROM direct_messages WHERE from_nick = ?
        UNION ALL SELECT from_nick AS partner, created_at AS at FROM direct_messages WHERE to_nick = ?
    ) GROUP BY partner ORDER BY last_at DESC`, nick, nick, nick)
    const rows = partner
        ? allRows(`SELECT id, partner, outgoing, body, at FROM (
               SELECT id, partner, outgoing, body, at FROM whispers WHERE nickname = ? AND partner = ?
               UNION ALL SELECT -id, to_nick, 1, text, created_at FROM direct_messages WHERE from_nick = ? AND to_nick = ?
               UNION ALL SELECT -id, from_nick, 0, text, created_at FROM direct_messages WHERE to_nick = ? AND from_nick = ?
           ) ORDER BY at ASC LIMIT 800`, nick, String(partner), nick, String(partner), nick, String(partner))
        : allRows(`SELECT id, partner, outgoing, body, at FROM (
               SELECT id, partner, outgoing, body, at FROM whispers WHERE nickname = ?
               UNION ALL SELECT -id, to_nick, 1, text, created_at FROM direct_messages WHERE from_nick = ?
               UNION ALL SELECT -id, from_nick, 0, text, created_at FROM direct_messages WHERE to_nick = ?
           ) ORDER BY at ASC LIMIT 800`, nick, nick, nick)
    const contacts = readContactsMap()
    return {
        nickname: nick,
        display: contacts.get(nick.toLowerCase()) || nick,
        partners,
        messages: rows.map((r) => ({ id: r.id, partner: r.partner, outgoing: !!r.outgoing, text: r.body, at: r.at }))
    }
}

function apiUsers(q) {
        const like = `%${q || ''}%`
        return db.prepare(`
            SELECT u.uuid, u.nickname, u.status, u.first_seen_at, u.last_seen_at, u.approved_at,
                   (SELECT COALESCE(SUM(play_seconds), 0) FROM game_sessions g WHERE g.uuid = u.uuid) AS total_play,
                   (SELECT COUNT(*) FROM game_sessions g WHERE g.uuid = u.uuid) AS session_count,
                   (SELECT alt_nickname FROM member_alts a WHERE a.main_uuid = u.uuid) AS alt_nickname,
                   (SELECT alt_uuid FROM member_alts a WHERE a.main_uuid = u.uuid) AS alt_uuid,
                   (SELECT main_uuid FROM member_alts a WHERE a.alt_uuid = u.uuid) AS parent_uuid,
                   (SELECT COALESCE(dm.display_name, dm.username) FROM discord_members dm
                     WHERE lower(dm.mc_nickname) = lower(u.nickname) LIMIT 1) AS discord_name,
                   (SELECT alt_discord FROM member_alts a WHERE a.main_uuid = u.uuid) AS alt_discord,
                   (SELECT alt_discord FROM member_alts a WHERE a.alt_uuid = u.uuid) AS parent_alt_discord
            FROM users u
            WHERE u.nickname LIKE ? OR u.uuid LIKE ?
            ORDER BY CASE WHEN u.status = 'banned' THEN 1 ELSE 0 END, u.last_seen_at DESC
            LIMIT 200
        `).all(like, like)
    }

    function apiUserDetail(uuid) {
        const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
        if (user == null) return null

        const aliveSince = new Date(Date.now() - 90 * 1000).toISOString()
        const current = db.prepare(
            'SELECT * FROM game_sessions WHERE uuid = ? AND left_at IS NULL AND updated_at > ? ORDER BY joined_at DESC LIMIT 1'
        ).get(uuid, aliveSince) || null

        const sessions = db.prepare(
            'SELECT * FROM game_sessions WHERE uuid = ? ORDER BY joined_at DESC LIMIT 10'
        ).all(uuid)

        const launcher = db.prepare(
            `SELECT id, started_at, ended_at, last_heartbeat_at, ip_masked, launcher_version, os
             FROM launcher_sessions WHERE uuid = ? ORDER BY started_at DESC LIMIT 5`
        ).all(uuid)

        const skills = db.prepare(
            'SELECT * FROM skill_events WHERE uuid = ? ORDER BY observed_at DESC LIMIT 10'
        ).all(uuid)

        const money = db.prepare(
            'SELECT * FROM money_snapshots WHERE uuid = ? ORDER BY observed_at DESC LIMIT 5'
        ).all(uuid)

        const bans = db.prepare(
            'SELECT * FROM bans WHERE uuid = ? ORDER BY created_at DESC LIMIT 5'
        ).all(uuid)

        const totalPlay = db.prepare(
            'SELECT COALESCE(SUM(play_seconds), 0) AS s FROM game_sessions WHERE uuid = ?'
        ).get(uuid).s

        const hudRow = current || sessions[0] || null
        let hud = null
        try { hud = hudRow && hudRow.hud_json ? JSON.parse(hudRow.hud_json) : null } catch (_) { hud = null }
        const hudAt = hudRow ? hudRow.updated_at || hudRow.joined_at : null

        let jobHistory = []
        try {
            db.exec(`
                CREATE TABLE IF NOT EXISTS player_job_level_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    uuid TEXT NOT NULL,
                    job_name TEXT NOT NULL,
                    job_level INTEGER NOT NULL,
                    started_at TEXT NOT NULL,
                    ended_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS player_job_levels (
                    uuid TEXT PRIMARY KEY,
                    job_name TEXT NOT NULL,
                    job_level INTEGER NOT NULL,
                    since_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )
            `)
            const currentLevel = db.prepare(
                'SELECT job_name, job_level, since_at AS started_at, NULL AS ended_at FROM player_job_levels WHERE uuid = ?'
            ).get(uuid)
            const history = db.prepare(
                'SELECT job_name, job_level, started_at, ended_at FROM player_job_level_history WHERE uuid = ? ORDER BY started_at DESC'
            ).all(uuid)
            jobHistory = currentLevel ? [currentLevel, ...history] : history
        } catch (_) { }

        const latestByJob = new Map()
        for (const row of jobHistory) {
            if (!latestByJob.has(row.job_name)) latestByJob.set(row.job_name, row)
        }
        const jobLevels = [...latestByJob.values()]

        let currencyDaily = []
        try {
            db.exec(`CREATE TABLE IF NOT EXISTS player_currency_daily (
                uuid TEXT NOT NULL,
                day TEXT NOT NULL,
                currency_id TEXT NOT NULL,
                currency_name TEXT,
                gained INTEGER NOT NULL DEFAULT 0,
                spent INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (uuid, day, currency_id)
            )`)
            currencyDaily = db.prepare(
                'SELECT day, currency_id, currency_name, gained, spent FROM player_currency_daily WHERE uuid = ? ORDER BY day DESC, currency_id'
            ).all(uuid)
        } catch (_) { }

        return { user, current, sessions, launcher, skills, money, bans, totalPlay, jobHistory, jobLevels, currencyDaily, hud, hudAt }
    }

    function apiInactivity() {
        return computeInactivity(db)
    }

    function apiAudit(params = {}) {
        const where = []
        const args = []
        if (params.actor) { where.push('actor LIKE ?'); args.push('%' + params.actor + '%') }
        if (params.action) { where.push('action = ?'); args.push(params.action) }
        if (params.from) { where.push('created_at >= ?'); args.push(params.from) }
        if (params.to) { where.push('created_at <= ?'); args.push(params.to) }
        if (params.q) {
            const like = '%' + params.q + '%'
            where.push('(payload_json LIKE ? OR target_uuid LIKE ? OR actor LIKE ?)')
            args.push(like, like, like)
        }
        const limit = Math.min(Number(params.limit || 100), 500)
        const sql = 'SELECT * FROM audit_log'
            + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
            + ' ORDER BY created_at DESC LIMIT ?'
        args.push(limit)
        return db.prepare(sql).all(...args)
    }

    function apiSecurityEvents(limit = 100) {
    return db.prepare(
        `SELECT id, kind, severity, uuid, nickname, ip, detail_json, acknowledged, created_at
         FROM security_events ORDER BY created_at DESC LIMIT ?`
    ).all(limit)
}

function apiSecurityBadge() {
    const row = db.prepare('SELECT COUNT(*) AS count FROM security_events WHERE acknowledged = 0').get()
    return row ? row.count : 0
}

function apiReports(limit = 100) {
        return db.prepare(`
            SELECT r.id, r.uuid, r.nickname, r.launcher_version, r.os, r.created_at,
                   COALESCE(m.display_name, m.username) AS discord_name
            FROM support_reports r
            LEFT JOIN users u ON u.uuid = r.uuid
            LEFT JOIN discord_members m
                ON lower(m.username) = lower(u.nickname)
                OR lower(m.display_name) = lower(u.nickname)
                OR lower(m.mc_nickname) = lower(u.nickname)
            ORDER BY r.created_at DESC
            LIMIT ?
        `).all(Math.min(Number(limit) || 100, 200))
    }

    function apiReport(id) {
        return db.prepare(`
            SELECT r.*, COALESCE(m.display_name, m.username) AS discord_name
            FROM support_reports r
            LEFT JOIN users u ON u.uuid = r.uuid
            LEFT JOIN discord_members m
                ON lower(m.username) = lower(u.nickname)
                OR lower(m.display_name) = lower(u.nickname)
                OR lower(m.mc_nickname) = lower(u.nickname)
            WHERE r.id = ?
        `).get(id) || null
    }

    function apiAuditActions() {
        return db.prepare('SELECT action, COUNT(*) AS count FROM audit_log GROUP BY action ORDER BY count DESC').all()
    }

    return async function handle(req, res, url, ip) {
        const p = url.pathname

        if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
            const current = session(req)
            if (current != null) rememberAdminIp(ip, current)
            logVisit(current ? 'dashboard_access' : 'dashboard_visit', req, ip, current)
        }
        if (req.method === 'GET' && p === '/auth/discord') {
            logVisit('dashboard_login_attempt', req, ip, session(req))
        }

        // 정적 파일
        if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
            const current = session(req)
            if (current != null && !isAdminSession(current)) {
                redirect(res, '/mods')
                return true
            }
            if (serveStatic(res, 'index.html')) return true
        }
        if (req.method === 'GET' && (p === '/app.js' || p === '/style.css' || p === '/security.html')) {
            if (serveStatic(res, p.slice(1))) return true
        }
        if (req.method === 'GET' && (p === '/mods' || p === '/mods.html')) {
            const current = session(req)
            if (current == null) {
                redirect(res, '/auth/discord')
                return true
            }
            if (!isAdminSession(current) && !isDeveloperSession(current)) {
                sendHtml(res, 403, '<!doctype html><meta charset="utf-8"><body style="background:#0f1419;color:#e6edf3;font-family:sans-serif;padding:40px"><h1>접근 권한이 없습니다</h1><p>관리자 또는 개발자 역할이 필요합니다.</p></body>')
                return true
            }
            if (serveStatic(res, 'mods.html')) return true
        }
        if (req.method === 'GET' && p === '/mods.js') {
            if (serveStatic(res, 'mods.js')) return true
        }

        if (req.method === 'GET' && p.startsWith('/emotes/')) {
            if (serveStatic(res, p.slice(1))) return true
        }

        // 직업 상점 매입가 데이터/아이콘
        if (req.method === 'GET' && (p === '/purchase-prices.json' || p.startsWith('/purchase-prices/'))) {
            if (serveStatic(res, p.slice(1))) return true
        }

        if (p === '/auth/discord' && req.method === 'GET') {
            await authStart(req, res)
            return true
        }
        if (p === '/auth/discord/callback' && req.method === 'GET') {
            await authCallback(req, res, url, ip)
            return true
        }
        if (p === '/auth/logout' && req.method === 'POST') {
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Set-Cookie': clearCookie(COOKIE_NAME)
            })
            res.end(JSON.stringify({ ok: true }))
            return true
        }

        // 계산모드 API(/api/v1/...)는 메인 서버 라우트가 인증 없이 처리한다.
        if (!p.startsWith('/api/') || p.startsWith('/api/v1/')) return false

        const me = session(req)
        if (me == null) {
            sendJson(res, 401, { error: 'UNAUTHORIZED' })
            return true
        }
        const admin = isAdminSession(me)
        const developer = isDeveloperSession(me)
        const modDeployRoute = p.startsWith('/api/mod-deploy')
        if (!admin && !modDeployRoute && !['/api/me', '/api/presence'].includes(p)) {
            sendJson(res, 403, { ok: false, error: '관리자만 접근할 수 있습니다.' })
            return true
        }

        try {
            if (p === '/api/presence' && req.method === 'POST') {
                touchPresence(me, ip)
                sendJson(res, 200, { ok: true, online: onlineAdmins() })
                return true
            }
            if (p === '/api/me' && req.method === 'GET') {
                touchPresence(me, ip)
                sendJson(res, 200, {
                    ok: true,
                    user: {
                        name: me.name,
                        privateTabs: canViewPrivate(me),
                        isAdmin: admin,
                        isDeveloper: developer,
                        canDeployMods: admin || developer
                    }
                })
                return true
            }
            if (p === '/api/mod-deploy/submissions' && req.method === 'GET') {
                const result = modDeploy.list(me)
                sendJson(res, 200, result)
                return true
            }
            if (p === '/api/mod-deploy/submissions' && req.method === 'POST') {
                const body = await readBody(req, 40 * 1024 * 1024)
                const result = modDeploy.upload(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/submissions/') && p.endsWith('/approve') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/submissions/'.length, -'/approve'.length))
                const body = await readBody(req)
                const result = modDeploy.approve(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/submissions/') && p.endsWith('/reject') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/submissions/'.length, -'/reject'.length))
                const body = await readBody(req)
                const result = modDeploy.reject(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/secure-update' && req.method === 'POST') {
                const body = await readBody(req, 40 * 1024 * 1024)
                const result = modDeploy.secureUpdate(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/secure-update-requests' && req.method === 'GET') {
                sendJson(res, 200, modDeploy.listSecureUpdates(me))
                return true
            }
            if (p === '/api/mod-deploy/secure-update-requests' && req.method === 'POST') {
                const body = await readBody(req, 40 * 1024 * 1024)
                const result = modDeploy.secureUpdateRequest(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/secure-update-requests/') && p.endsWith('/approve') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/secure-update-requests/'.length, -'/approve'.length))
                const body = await readBody(req)
                const result = modDeploy.approveSecureUpdate(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/secure-update-requests/') && p.endsWith('/reject') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/secure-update-requests/'.length, -'/reject'.length))
                const body = await readBody(req)
                const result = modDeploy.rejectSecureUpdate(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/secure-rollback-requests' && req.method === 'GET') {
                sendJson(res, 200, modDeploy.listSecureRollbacks(me))
                return true
            }
            if (p === '/api/mod-deploy/secure-rollback-requests' && req.method === 'POST') {
                const body = await readBody(req)
                const result = modDeploy.requestSecureRollback(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/secure-rollback-requests/') && p.endsWith('/approve') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/secure-rollback-requests/'.length, -'/approve'.length))
                const body = await readBody(req)
                const result = modDeploy.approveSecureRollback(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/secure-rollback-requests/') && p.endsWith('/reject') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/secure-rollback-requests/'.length, -'/reject'.length))
                const body = await readBody(req)
                const result = modDeploy.rejectSecureRollback(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/installed' && req.method === 'GET') {
                try {
                    sendJson(res, 200, modDeploy.installed())
                } catch (err) {
                    sendJson(res, 500, { ok: false, error: err.message })
                }
                return true
            }
            if (p === '/api/mod-deploy/toggle' && req.method === 'POST') {
                const body = await readBody(req)
                const result = modDeploy.toggle(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/delete-requests' && req.method === 'GET') {
                sendJson(res, 200, modDeploy.listDelete(me))
                return true
            }
            if (p === '/api/mod-deploy/delete-requests' && req.method === 'POST') {
                const body = await readBody(req)
                const result = modDeploy.requestDelete(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/delete-requests/') && p.endsWith('/approve') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/delete-requests/'.length, -'/approve'.length))
                const body = await readBody(req)
                const result = modDeploy.approveDelete(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/delete-requests/') && p.endsWith('/reject') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/delete-requests/'.length, -'/reject'.length))
                const body = await readBody(req)
                const result = modDeploy.rejectDelete(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/versions' && req.method === 'GET') {
                const modId = String(url.searchParams.get('modId') || '').trim()
                if (!modId) {
                    sendJson(res, 400, { ok: false, error: 'modId가 필요합니다.' })
                    return true
                }
                const result = modDeploy.versionHistory(modId)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/mod-deploy/rollback-requests' && req.method === 'GET') {
                sendJson(res, 200, modDeploy.listRollback(me))
                return true
            }
            if (p === '/api/mod-deploy/rollback-requests' && req.method === 'POST') {
                const body = await readBody(req)
                const result = modDeploy.requestRollback(me, body)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/rollback-requests/') && p.endsWith('/approve') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/rollback-requests/'.length, -'/approve'.length))
                const body = await readBody(req)
                const result = modDeploy.approveRollback(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p.startsWith('/api/mod-deploy/rollback-requests/') && p.endsWith('/reject') && req.method === 'POST') {
                const id = decodeURIComponent(p.slice('/api/mod-deploy/rollback-requests/'.length, -'/reject'.length))
                const body = await readBody(req)
                const result = modDeploy.rejectRollback(me, id, body.note)
                sendJson(res, result.status, result.payload)
                return true
            }
            if (p === '/api/overview' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, ...apiOverview() })
                return true
            }
            if (p === '/api/purchase-prices' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, data: apiPurchasePrices() })
                return true
            }
            if (p === '/api/purchase-prices/priority' && req.method === 'POST') {
                const body = await readBody(req)
                const result = setPurchasePriority(body, me.name || me.sub || 'admin', ip)
                if (!result.ok) {
                    sendJson(res, result.error === 'ITEM_NOT_FOUND' ? 404 : 400, { ok: false, error: result.error })
                } else {
                    sendJson(res, 200, { ok: true, priority: result.priority })
                }
                return true
            }
            if (p === '/api/purchase-prices/publish' && req.method === 'POST') {
                const body = await readBody(req)
                const result = publishPurchasePrices(body, me.name || me.sub || 'admin', ip)
                if (!result.ok) {
                    sendJson(res, result.error === 'NO_CHANGES' ? 400 : 400, { ok: false, error: result.error })
                } else {
                    sendJson(res, 200, { ok: true, queued: result.queued })
                }
                return true
            }
            if (p === '/api/purchase-prices' && req.method === 'POST') {
                const body = await readBody(req)
                const result = setPurchasePrice(body, me.name || me.sub || 'admin', ip)
                if (!result.ok) {
                    sendJson(res, result.error === 'ITEM_NOT_FOUND' ? 404 : 400, { ok: false, error: result.error })
                } else {
                    sendJson(res, 200, { ok: true, value: result.value, cleared: !!result.cleared, updatedAt: result.updatedAt })
                }
                return true
            }
            if (p === '/api/online' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, online: apiOnline() })
                return true
            }
            if (p === '/api/admin/giraffe-sync' && req.method === 'POST') {
                touchPresence(me, ip)
                try {
                    const result = await new Promise((resolve, reject) => {
                        execFile('/usr/bin/node', ['/opt/eunwol/giraffe-sync.cjs', '--json'], {
                            timeout: 600000,
                            maxBuffer: 10 * 1024 * 1024
                        }, (error, stdout, stderr) => {
                            if (error) return reject(new Error(stderr || error.message))
                            const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean)
                            try {
                                resolve(JSON.parse(lines[lines.length - 1] || '{}'))
                            } catch (_) {
                                resolve({ ok: true, changed: [] })
                            }
                        })
                    })
                    sendJson(res, 200, { ok: true, ...result })
                } catch (err) {
                    sendJson(res, 500, { error: 'SYNC_FAILED', message: err.message })
                }
                return true
            }
            if (p === '/api/pending' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, pending: apiPending() })
                return true
            }
            if (p === '/api/banned' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, banned: apiBanned() })
                return true
            }
            if (p === '/api/notices' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, notices: apiNotices() })
                return true
            }
            if (p === '/api/giraffe-mods' && req.method === 'GET') {
                try {
                    sendJson(res, 200, { ok: true, ...(await apiGiraffeMods()) })
                } catch (err) {
                    sendJson(res, 502, { error: 'GIRAFFE_MANIFEST_FAILED', message: err.message })
                }
                return true
            }


            if (p === '/api/whispers/delete' && req.method === 'POST') {
                const body = await readBody(req)
                const nickname = String(body.nickname || '').trim()
                const partner = String(body.partner || '').trim()
                if (!nickname || !partner) {
                    sendJson(res, 400, { error: 'BAD_REQUEST' })
                    return true
                }
                db.prepare('INSERT INTO whisper_deletes (nickname, partner, created_at, applied_at) VALUES (?, ?, ?, NULL)')
                    .run(nickname, partner, new Date().toISOString())
                const actor = me.name || me.sub || 'admin'
                audit(actor, 'whisper_delete', null, { nickname, partner, ip })
                sendJson(res, 200, { ok: true })
                return true
            }

            if (p === '/api/whispers/target' && req.method === 'DELETE') {
                const body = await readBody(req)
                const nickname = String(body.nickname || '').trim()
                const partner = String(body.partner || '').trim()
                if (!nickname || !partner) {
                    sendJson(res, 400, { error: 'BAD_REQUEST' })
                    return true
                }
                const deleted = db.prepare('DELETE FROM whispers WHERE nickname = ? AND partner = ?').run(nickname, partner)
                db.prepare('INSERT INTO whisper_deletes (nickname, partner, created_at, applied_at) VALUES (?, ?, ?, NULL)')
                    .run(nickname, partner, new Date().toISOString())
                const actorT = me.name || me.sub || 'admin'
                audit(actorT, 'whisper_delete_target', null, { nickname, partner, rows: deleted.changes || 0, ip })
                sendJson(res, 200, { ok: true, deleted: deleted.changes || 0 })
                return true
            }


            if (p === '/api/whispers/message/edit' && req.method === 'POST') {
                const body = await readBody(req)
                const id = Number(body.id)
                const text = String(body.text || '').trim()
                if (!text) {
                    sendJson(res, 400, { error: 'BAD_REQUEST' })
                    return true
                }
                const row = db.prepare('SELECT nickname, partner, body, at FROM whispers WHERE id = ?').get(id)
                if (!row) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                db.prepare('UPDATE whispers SET body = ? WHERE id = ?').run(text, id)
                db.prepare('INSERT INTO whisper_message_edits (nickname, partner, message_at, old_body, new_body, created_at, applied_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
                    .run(row.nickname, row.partner, row.at, row.body, text, new Date().toISOString())
                const actorE = me.name || me.sub || 'admin'
                audit(actorE, 'whisper_edit_message', null, { id, nickname: row.nickname, partner: row.partner, oldText: row.body, newText: text, ip })
                sendJson(res, 200, { ok: true })
                return true
            }
            if (p === '/api/whispers/message' && req.method === 'DELETE') {
                const body = await readBody(req)
                const id = Number(body.id)
                const row = db.prepare('SELECT nickname, partner, body, at FROM whispers WHERE id = ?').get(id)
                if (!row) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                db.prepare('DELETE FROM whispers WHERE id = ?').run(id)
                db.prepare('INSERT INTO whisper_message_deletes (nickname, partner, message_at, message_body, created_at, applied_at) VALUES (?, ?, ?, ?, ?, NULL)')
                    .run(row.nickname, row.partner, row.at, row.body, new Date().toISOString())
                const actorM = me.name || me.sub || 'admin'
                audit(actorM, 'whisper_delete_message', null, {
                    id, nickname: row.nickname, partner: row.partner, text: row.body, at: row.at, ip
                })
                sendJson(res, 200, { ok: true })
                return true
            }
            if (p.startsWith('/api/groups/') && req.method === 'DELETE') {
                const groupId = decodeURIComponent(p.slice('/api/groups/'.length))
                const group = db.prepare('SELECT id, name, owner FROM chat_groups WHERE id = ?').get(groupId)
                if (group == null) {
                    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '단톡방을 찾을 수 없습니다.' } })
                    return true
                }
                const members = db.prepare('SELECT nickname FROM chat_group_members WHERE group_id = ?').all(groupId)
                const forceDelete = url.searchParams.get('force') === '1'
                const names = members.map((m) => String(m.nickname || '').toLowerCase())
                const allowed = forceDelete || names.length === 0 || (names.length === 1 && names[0] === '_lunariss_')
                if (!allowed) {
                    sendJson(res, 403, { error: { code: 'NOT_EMPTY', message: '참여자가 2명 이상인 단톡방은 삭제할 수 없습니다.' } })
                    return true
                }
                db.prepare('DELETE FROM chat_group_messages WHERE group_id = ?').run(groupId)
                db.prepare('DELETE FROM chat_group_members WHERE group_id = ?').run(groupId)
                db.prepare('DELETE FROM chat_groups WHERE id = ?').run(groupId)
                audit(me.name || me.sub || 'admin', 'group_delete', null, { id: groupId, name: group.name, members: names.length, forced: forceDelete, ip })
                sendJson(res, 200, { ok: true })
                return true
            }
            if (p === '/api/groups' && req.method === 'GET') {
                if (!canViewPrivate(me)) { denyPrivate(res); return true }
                sendJson(res, 200, { ok: true, groups: apiGroups() })
                return true
            }
            if (p === '/api/groups/messages' && req.method === 'GET') {
                if (!canViewPrivate(me)) { denyPrivate(res); return true }
                sendJson(res, 200, { ok: true, ...apiGroupMessages(
                    url.searchParams.get('group_id') || '',
                    url.searchParams.get('before') || 0,
                    url.searchParams.get('limit') || 200
                ) })
                return true
            }
            if (p === '/api/whispers' && req.method === 'GET') {
                if (!canViewPrivate(me)) { denyPrivate(res); return true }
                const player = url.searchParams.get('player') || ''
                const partner = url.searchParams.get('partner') || ''
                if (!player) {
                    sendJson(res, 200, { ok: true, players: apiWhisperPlayers() })
                } else {
                    sendJson(res, 200, { ok: true, ...apiWhispers(player, partner) })
                }
                return true
            }
            if (p === '/api/display-names' && req.method === 'POST') {
                if (!canViewPrivate(me)) { denyPrivate(res); return true }
                const body = await readBody(req)
                const result = setDisplayName(body.nickname, body.name, me.name || me.sub || 'admin')
                sendJson(res, result.ok ? 200 : 400, { ok: result.ok })
                return true
            }
                        if (p.startsWith('/api/users/') && p.endsWith('/alt-candidates') && req.method === 'GET') {
                const uuid = p.split('/')[3]
                const rows = db.prepare(
                    `SELECT u.uuid, u.nickname, u.status
                     FROM users u
                     WHERE u.uuid <> ?
                       AND u.uuid NOT IN (SELECT main_uuid FROM member_alts)
                       AND u.uuid NOT IN (SELECT alt_uuid FROM member_alts WHERE alt_uuid IS NOT NULL)
                     ORDER BY u.nickname COLLATE NOCASE ASC
                     LIMIT 200`
                ).all(uuid)
                sendJson(res, 200, { ok: true, candidates: rows })
                return true
            }
            if (p.startsWith('/api/users/') && p.endsWith('/alt/discord') && req.method === 'POST') {
                const uuid = p.split('/')[3]
                const body = await readBody(req)
                const nickname = String(body.nickname || '').trim()
                if (!/^\[[^\]]+\].+\s+-\s+\[[^\]]+\]$/.test(nickname)) {
                    sendJson(res, 400, { error: { code: 'BAD_FORMAT', message: '디스코드 별명 형식([직업]이름 - [닉네임])으로 입력해 주세요.' } })
                    return true
                }
                const row = db.prepare('SELECT main_uuid FROM member_alts WHERE main_uuid = ?').get(uuid)
                if (row == null) {
                    sendJson(res, 404, { error: { code: 'NO_ALT', message: '부계정이 등록되어 있지 않습니다.' } })
                    return true
                }
                db.prepare('UPDATE member_alts SET alt_discord = ?, updated_at = ? WHERE main_uuid = ?')
                    .run(nickname, new Date().toISOString(), uuid)
                audit(me.name || me.sub || 'admin', 'member_alt_discord_set', uuid, { nickname, ip })
                sendJson(res, 200, { ok: true })
                return true
            }
            if (p.startsWith('/api/users/') && p.endsWith('/alt') && req.method === 'POST') {
                const uuid = p.split('/')[3]
                const body = await readBody(req)
                let altUuid = String(body.alt_uuid || '').trim()
                let altNickname = ''
                if (altUuid) {
                    if (altUuid === uuid) {
                        sendJson(res, 400, { error: { code: 'SELF_ALT', message: '자기 자신을 부계정으로 등록할 수 없습니다.' } })
                        return true
                    }
                    const alt = db.prepare('SELECT uuid, nickname FROM users WHERE uuid = ?').get(altUuid)
                    if (alt == null) {
                        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '대상 마을원을 찾을 수 없습니다.' } })
                        return true
                    }
                    altNickname = alt.nickname
                } else {
                    const manual = String(body.nickname || '').trim()
                    if (!/^\[[^\]]+\].+\s+-\s+\[[^\]]+\]$/.test(manual)) {
                        sendJson(res, 400, { error: { code: 'BAD_FORMAT', message: '디스코드 별명 형식([직업]이름 - [닉네임])으로 입력해 주세요.' } })
                        return true
                    }
                    altNickname = manual
                }
                const already = db.prepare('SELECT main_uuid FROM member_alts WHERE alt_uuid = ? OR alt_nickname = ?').get(altUuid || null, altNickname)
                if (already != null && already.main_uuid !== uuid) {
                    sendJson(res, 409, { error: { code: 'ALREADY_ALT', message: '이미 다른 마을원의 부계정으로 등록되어 있습니다.' } })
                    return true
                }
                const now = new Date().toISOString()
                db.prepare(
                    `INSERT INTO member_alts (main_uuid, alt_uuid, alt_nickname, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(main_uuid) DO UPDATE SET alt_uuid = excluded.alt_uuid, alt_nickname = excluded.alt_nickname, updated_at = excluded.updated_at`
                ).run(uuid, altUuid || null, altNickname, now, now)
                audit(me.name || me.sub || 'admin', 'member_alt_set', uuid, { altUuid: altUuid || null, nickname: altNickname, ip })
                sendJson(res, 200, { ok: true })
                return true
            }
if (p.startsWith('/api/users/') && p.endsWith('/alt') && req.method === 'DELETE') {
                const uuid = p.split('/')[3]
                db.prepare('DELETE FROM member_alts WHERE main_uuid = ?').run(uuid)
                audit(me.name || me.sub || 'admin', 'member_alt_delete', uuid, { ip })
                sendJson(res, 200, { ok: true })
                return true
            }
            if (p === '/api/users' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, users: apiUsers(url.searchParams.get('q') || '') })
                return true
            }
            if (p === '/api/inactivity' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, ...apiInactivity() })
                return true
            }
            if (p === '/api/security' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, events: apiSecurityEvents(Number(url.searchParams.get('limit')) || 100), badge: apiSecurityBadge() })
                return true
            }
            if (p === '/api/security/badge' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, badge: apiSecurityBadge() })
                return true
            }
            if (p === '/api/security/ack' && req.method === 'POST') {
                const body = await readBody(req)
                const id = String(body.id || '')
                db.prepare('UPDATE security_events SET acknowledged = 1 WHERE id = ?').run(id)
                audit(me.name || me.sub || 'admin', 'security_ack', null, { id, ip })
                sendJson(res, 200, { ok: true })
                return true
            }
            if (p === '/api/reports' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, reports: apiReports(url.searchParams.get('limit')) })
                return true
            }

            if (p.startsWith('/api/reports/') && req.method === 'GET') {
                const report = apiReport(decodeURIComponent(p.slice('/api/reports/'.length)))
                if (report == null) {
                    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '리포트를 찾을 수 없습니다.' } })
                } else {
                    sendJson(res, 200, { ok: true, report })
                }
                return true
            }

            if (p.startsWith('/api/reports/') && req.method === 'DELETE') {
                const id = decodeURIComponent(p.slice('/api/reports/'.length))
                db.prepare('DELETE FROM support_reports WHERE id = ?').run(id)
                audit(me.name, 'support_report_delete', null, { id })
                sendJson(res, 200, { ok: true })
                return true
            }

            if (p === '/api/audit' && req.method === 'GET') {
                sendJson(res, 200, {
                    ok: true,
                    audit: apiAudit({
                        actor: url.searchParams.get('actor'),
                        action: url.searchParams.get('action'),
                        from: url.searchParams.get('from'),
                        to: url.searchParams.get('to'),
                        q: url.searchParams.get('q'),
                        limit: url.searchParams.get('limit')
                    })
                })
                return true
            }

            if (p === '/api/audit/actions' && req.method === 'GET') {
                sendJson(res, 200, { ok: true, actions: apiAuditActions() })
                return true
            }

            if (p.startsWith('/api/requests/') && p.endsWith('/decision') && req.method === 'POST') {
                const requestId = p.split('/')[3]
                const body = await readBody(req)
                const decision = body.decision
                if (!['approved', 'denied', 'held'].includes(decision)) {
                    sendJson(res, 400, { error: 'BAD_DECISION' })
                    return true
                }
                const request = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(requestId)
                if (request == null) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                if (!['pending', 'held'].includes(request.status)) {
                    sendJson(res, 409, { error: 'ALREADY_DECIDED' })
                    return true
                }
                db.prepare(`UPDATE approval_requests SET status = ?, handled_by = ?, handled_at = ?, note = ? WHERE id = ?`)
                    .run(decision, me.name, new Date().toISOString(), body.note || null, requestId)
                if (decision === 'approved') {
                    db.prepare(`UPDATE users SET status = 'approved', approved_by = ?, approved_at = ?, updated_at = ? WHERE uuid = ?`)
                        .run(me.name, new Date().toISOString(), new Date().toISOString(), request.uuid)
                }
                audit(me.name, `approval_${decision}`, request.uuid, { requestId, note: body.note || null, source: 'dashboard' })
                sendJson(res, 200, { ok: true })
                return true
            }

            if (p.startsWith('/api/users/') && p.endsWith('/detail') && req.method === 'GET') {
                const uuid = p.split('/')[3]
                const detail = apiUserDetail(uuid)
                if (detail == null) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                sendJson(res, 200, { ok: true, ...detail })
                return true
            }

            if (p.startsWith('/api/users/') && req.method === 'DELETE') {
                const uuid = p.split('/')[3]
                const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
                if (user == null) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                db.exec('BEGIN')
                try {
                    db.prepare('DELETE FROM launcher_sessions WHERE uuid = ?').run(uuid)
                    db.prepare('DELETE FROM game_sessions WHERE uuid = ?').run(uuid)
                    db.prepare('DELETE FROM skill_events WHERE uuid = ?').run(uuid)
                    db.prepare('DELETE FROM money_snapshots WHERE uuid = ?').run(uuid)
                    db.prepare('DELETE FROM bans WHERE uuid = ?').run(uuid)
                    db.prepare('DELETE FROM discord_requests WHERE target_uuid = ?').run(uuid)
                    db.prepare('DELETE FROM approval_requests WHERE uuid = ?').run(uuid)
                    db.prepare('DELETE FROM users WHERE uuid = ?').run(uuid)
                    db.exec('COMMIT')
                } catch (err) {
                    db.exec('ROLLBACK')
                    throw err
                }
                audit(me.name, 'user_deleted', uuid, {
                    nickname: user.nickname,
                    status: user.status,
                    source: 'dashboard'
                })
                sendJson(res, 200, { ok: true })
                return true
            }

            if (p.startsWith('/api/users/') && p.endsWith('/ban') && req.method === 'POST') {
                const uuid = p.split('/')[3]
                const body = await readBody(req)
                const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
                if (user == null) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                db.prepare('INSERT INTO bans (uuid, reason, banned_by, created_at, active) VALUES (?, ?, ?, ?, 1)')
                    .run(uuid, body.reason || null, me.name, new Date().toISOString())
                db.prepare(`UPDATE users SET status = 'banned', updated_at = ? WHERE uuid = ?`)
                    .run(new Date().toISOString(), uuid)
                audit(me.name, 'ban', uuid, { reason: body.reason || null, source: 'dashboard' })
                sendJson(res, 200, { ok: true })
                return true
            }

            if (p.startsWith('/api/users/') && p.endsWith('/unban') && req.method === 'POST') {
                const uuid = p.split('/')[3]
                const user = db.prepare('SELECT * FROM users WHERE uuid = ?').get(uuid)
                if (user == null) {
                    sendJson(res, 404, { error: 'NOT_FOUND' })
                    return true
                }
                db.prepare('UPDATE bans SET active = 0 WHERE uuid = ? AND active = 1').run(uuid)
                db.prepare(`UPDATE users SET status = 'approved', updated_at = ? WHERE uuid = ?`)
                    .run(new Date().toISOString(), uuid)
                audit(me.name, 'unban', uuid, { source: 'dashboard' })
                sendJson(res, 200, { ok: true })
                return true
            }

            sendJson(res, 404, { error: 'NOT_FOUND' })
            return true
        } catch (err) {
            console.error('[dashboard] api 오류:', err)
            sendJson(res, 500, { error: 'INTERNAL' })
            return true
        }
    }
}

module.exports = { createDashboard }
