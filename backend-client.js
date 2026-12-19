'use strict'

/**
 * 은월 백엔드 클라이언트 (메인 프로세스)
 *
 * - 세션 시작/하트비트/종료
 * - 승인 대기 폴링
 * - 밴 감지 시 렌더러에 알림
 *
 * 백엔드 주소는 EUNWOL_API_URL 환경변수로 덮어쓸 수 있다.
 */

const { ipcMain, app, BrowserWindow } = require('electron')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const childProcess = require('child_process')
const { cleanupBarkanResourcePacks } = require('./app/assets/js/scripts/barkan-cleanup')
const DEFAULT_BASE_URL = 'https://eunwol.duckdns.org'
const HEARTBEAT_INTERVAL_MS = 30 * 1000
const REQUEST_TIMEOUT_MS = 10 * 1000

const state = {
    baseUrl: (process.env.EUNWOL_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    accessToken: null,
    sessionToken: null,
    modToken: null,
    refreshToken: null,
    pendingToken: null,
    requestId: null,
    heartbeatTimer: null,
    gamePids: new Set(),
    intentionalQuit: false
}

function apiUrl(path) {
    return `${state.baseUrl}${path}`
}

async function request(method, path, { token, body } = {}) {
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    if (body != null) headers['Content-Type'] = 'application/json'

    const response = await fetch(apiUrl(path), {
        method,
        headers,
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })

    let json = null
    try {
        json = await response.json()
    } catch (_) {
        json = null
    }

    return { http: response.status, body: json }
}

async function reportSecurity(kind, detail) {
    try {
        await request('POST', '/v1/security/report', {
            token: state.sessionToken,
            body: { kind, detail }
        })
    } catch (_) { /* ignore */ }
}

const SECURE_MOD_CACHE_VERSION = 1

function secureModCachePath(file) {
    // 파일 내용(암호문 sha256)이 같으면 재사용하고, 내용이 바뀌면
    // 자동으로 다른 경로가 되어 새로 다운로드된다.
    const name = path.basename(file.file.replace(/\.enc$/, ''))
    if (!name || name === '.' || name === '..') {
        throw new Error('보안 모드 파일명이 올바르지 않습니다: ' + file.file)
    }
    return path.join(app.getPath('userData'), 'secure-mods', 'cache', file.sha256, name)
}

function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256')
        const stream = fs.createReadStream(filePath)
        stream.on('data', (chunk) => hash.update(chunk))
        stream.on('end', () => resolve(hash.digest('hex')))
        stream.on('error', reject)
    })
}

function readCacheMeta(metaPath) {
    try {
        return JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    } catch (_) {
        return null
    }
}

function writeCacheMeta(metaPath, meta) {
    const tmp = metaPath + '.tmp-' + process.pid + '-' + Date.now()
    fs.writeFileSync(tmp, JSON.stringify(meta))
    try { fs.rmSync(metaPath, { force: true }) } catch (err) { if (err.code !== 'ENOENT') console.warn('[backend] cache meta cleanup skipped:', err.message) }
    fs.renameSync(tmp, metaPath)
}

async function isCachedSecureMod(target, metaPath, file) {
    if (!fs.existsSync(target)) return false
    const meta = readCacheMeta(metaPath)
    if (meta == null) return false
    if (meta.version !== SECURE_MOD_CACHE_VERSION) return false
    if (meta.encryptedSha256 !== file.sha256) return false
    if (meta.file !== path.basename(file.file)) return false
    try {
        const stat = fs.statSync(target)
        if (stat.size !== meta.plainSize) return false
        const digest = await hashFile(target)
        return digest === meta.plainSha256
    } catch (_) {
        return false
    }
}

async function downloadEncrypted(file) {
    const target = secureModCachePath(file)
    const part = target + '.enc.part'
    fs.mkdirSync(path.dirname(part), { recursive: true })
    const expected = Number(file.size) || 0

    for (let attempt = 1; attempt <= 4; attempt++) {
        let offset = 0
        if (fs.existsSync(part)) {
            try {
                offset = fs.statSync(part).size
                if (expected > 0 && offset > expected) {
                    fs.truncateSync(part, 0)
                    offset = 0
                }
            } catch (_) {
                offset = 0
            }
        }

        const headers = {}
        if (offset > 0) headers.Range = `bytes=${offset}-`
        const controller = new AbortController()
        let idleTimer = setTimeout(() => controller.abort(), 120000)
        let fd = null
        try {
            const res = await fetch(apiUrl('/secure-mods/' + encodeURIComponent(file.file) + '?v=' + encodeURIComponent(file.sha256)), {
                headers,
                signal: controller.signal
            })
            if (res.status === 416 && expected > 0 && offset >= expected) {
                return fs.readFileSync(part)
            }
            if (!res.ok) throw new Error('HTTP ' + res.status)
            if (offset > 0 && res.status === 200) {
                offset = 0
                fs.truncateSync(part, 0)
            }
            if (res.body == null) throw new Error('empty response body')

            fd = fs.openSync(part, offset > 0 ? 'r+' : 'w')
            const reader = res.body.getReader()
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                if (value != null && value.length > 0) {
                    fs.writeSync(fd, value, 0, value.length, offset)
                    offset += value.length
                    clearTimeout(idleTimer)
                    idleTimer = setTimeout(() => controller.abort(), 120000)
                }
            }
            fs.closeSync(fd)
            fd = null
            clearTimeout(idleTimer)

            if (expected > 0 && offset !== expected) {
                throw new Error(`incomplete download ${offset}/${expected}`)
            }
            const digest = await hashFile(part)
            if (digest !== file.sha256) {
                try { fs.renameSync(part, part + '.bad-' + Date.now()) } catch (renameErr) { console.warn('[backend] bad cache rename skipped:', renameErr.message) }
                throw new Error('sha256 mismatch')
            }
            return fs.readFileSync(part)
        } catch (err) {
            if (fd != null) { try { fs.closeSync(fd) } catch (closeErr) { console.warn('[backend] cache close skipped:', closeErr.message) } }
            clearTimeout(idleTimer)
            if (attempt >= 4) throw err
            console.warn(`[backend] secure mod retry ${attempt}/4: ${file.file} (${err.message})`)
            await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
        }
    }
    throw new Error('보안 모드 다운로드 실패: ' + file.file)
}

async function downloadSecureMod(file, key, target, metaPath) {
    const payload = await downloadEncrypted(file)
    const digest = crypto.createHash('sha256').update(payload).digest('hex')
    if (digest !== file.sha256) {
        await reportSecurity('integrity_failed', { file: file.file, reason: 'sha256_mismatch' })
        throw new Error('보안 모드 무결성 검증 실패: ' + file.file)
    }

    const nonce = payload.subarray(8, 20)
    const tag = payload.subarray(20, 36)
    const body = payload.subarray(36)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(tag)
    let plain
    try {
        plain = Buffer.concat([decipher.update(body), decipher.final()])
    } catch (err) {
        await reportSecurity('integrity_failed', { file: file.file, reason: 'decrypt_failed' })
        throw err
    }

    const plainSha256 = crypto.createHash('sha256').update(plain).digest('hex')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const tmp = target + '.tmp-' + process.pid + '-' + Date.now()
    fs.writeFileSync(tmp, plain)
    try { fs.rmSync(target, { force: true }) } catch (err) { if (err.code !== 'ENOENT') console.warn('[backend] cache target cleanup skipped:', err.message) }
    fs.renameSync(tmp, target)
    writeCacheMeta(metaPath, {
        version: SECURE_MOD_CACHE_VERSION,
        file: path.basename(file.file),
        encryptedSha256: file.sha256,
        plainSha256,
        plainSize: plain.length
    })
    return plainSha256
}

function directCachePath(file) {
    const name = path.basename(file.jar)
    if (!name || name === '.' || name === '..') {
        throw new Error('직접 다운로드 파일명이 올바르지 않습니다: ' + file.jar)
    }
    return path.join(app.getPath('userData'), 'secure-mods', 'direct', file.sourceSha256, name)
}

async function isCachedDirect(target, metaPath, file) {
    if (!fs.existsSync(target)) return false
    const meta = readCacheMeta(metaPath)
    if (meta == null || meta.direct !== true) return false
    if (meta.version !== SECURE_MOD_CACHE_VERSION) return false
    if (meta.sourceSha256 !== file.sourceSha256) return false
    if (meta.file !== path.basename(file.jar)) return false
    try {
        const stat = fs.statSync(target)
        if (stat.size !== meta.plainSize) return false
        return await hashFile(target) === meta.plainSha256
    } catch (_) {
        return false
    }
}

async function downloadDirectSource(file) {
    if (typeof file.sourceUrl !== 'string' || !file.sourceUrl.startsWith('https://')) {
        throw new Error('직접 다운로드 URL이 HTTPS가 아닙니다.')
    }
    const target = directCachePath(file)
    const part = target + '.part'
    const expected = Number(file.sourceSize) || 0
    const expectedSha = String(file.sourceSha256 || '').toLowerCase()
    if (!expectedSha) throw new Error('직접 다운로드 해시가 없습니다.')
    fs.mkdirSync(path.dirname(part), { recursive: true })

    for (let attempt = 1; attempt <= 4; attempt++) {
        let offset = 0
        if (fs.existsSync(part)) {
            try {
                offset = fs.statSync(part).size
                if (expected > 0 && offset > expected) {
                    fs.truncateSync(part, 0)
                    offset = 0
                }
            } catch (_) {
                offset = 0
            }
        }

        if (expected > 0 && offset === expected) {
            const digest = await hashFile(part)
            if (digest === expectedSha) {
                fs.mkdirSync(path.dirname(target), { recursive: true })
                try { fs.rmSync(target, { force: true }) } catch (err) { if (err.code !== 'ENOENT') console.warn('[backend] direct target cleanup skipped:', err.message) }
                fs.renameSync(part, target)
                writeCacheMeta(target + '.meta.json', {
                    version: SECURE_MOD_CACHE_VERSION,
                    direct: true,
                    file: path.basename(file.jar),
                    sourceSha256: expectedSha,
                    plainSha256: digest,
                    plainSize: offset
                })
                return target
            }
            fs.truncateSync(part, 0)
            offset = 0
        }

        const headers = {}
        if (offset > 0) headers.Range = `bytes=${offset}-`
        const controller = new AbortController()
        let idleTimer = setTimeout(() => controller.abort(), 120000)
        let fd = null
        try {
            const res = await fetch(file.sourceUrl, { headers, signal: controller.signal })
            if (res.status === 416) throw new Error('HTTP 416')
            if (!res.ok) throw new Error('HTTP ' + res.status)
            if (offset > 0 && res.status === 200) {
                offset = 0
                fs.truncateSync(part, 0)
            }
            if (res.body == null) throw new Error('empty response body')
            fd = fs.openSync(part, offset > 0 ? 'r+' : 'w')
            const reader = res.body.getReader()
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                if (value != null && value.length > 0) {
                    fs.writeSync(fd, value, 0, value.length, offset)
                    offset += value.length
                    clearTimeout(idleTimer)
                    idleTimer = setTimeout(() => controller.abort(), 120000)
                }
            }
            fs.closeSync(fd)
            fd = null
            clearTimeout(idleTimer)
            if (expected > 0 && offset !== expected) throw new Error(`incomplete download ${offset}/${expected}`)
            const digest = await hashFile(part)
            if (digest !== expectedSha) throw new Error('sha256 mismatch')
            fs.mkdirSync(path.dirname(target), { recursive: true })
            try { fs.rmSync(target, { force: true }) } catch (err) { if (err.code !== 'ENOENT') console.warn('[backend] direct target cleanup skipped:', err.message) }
            fs.renameSync(part, target)
            writeCacheMeta(target + '.meta.json', {
                version: SECURE_MOD_CACHE_VERSION,
                direct: true,
                file: path.basename(file.jar),
                sourceSha256: expectedSha,
                plainSha256: digest,
                plainSize: offset
            })
            return target
        } catch (err) {
            if (fd != null) { try { fs.closeSync(fd) } catch (closeErr) { console.warn('[backend] direct cache close skipped:', closeErr.message) } }
            clearTimeout(idleTimer)
            if (attempt >= 4) throw err
            console.warn(`[backend] direct source retry ${attempt}/4: ${file.jar} (${err.message})`)
            await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
        }
    }
    throw new Error('직접 다운로드 실패: ' + file.jar)
}

async function ensureSecureMods() {
    await flushSecurity()
    if (state.sessionToken == null) {
        throw new Error('로그인 세션이 없습니다.')
    }

    const keyRes = await request('GET', '/v1/mod/key', { token: state.sessionToken })
    if (keyRes.http !== 200 || keyRes.body == null || !keyRes.body.key) {
        throw new Error('보안 모드 키를 받을 수 없습니다.')
    }
    const key = Buffer.from(keyRes.body.key, 'base64')
    if (key.length !== 32) throw new Error('보안 모드 키 형식이 올바르지 않습니다.')

    const manifestUrl = apiUrl('/secure-mods/manifest.json?t=' + Date.now())
    const manifestRes = await fetch(manifestUrl, { signal: AbortSignal.timeout(20000) })
    if (!manifestRes.ok) throw new Error('보안 모드 목록을 받을 수 없습니다.')
    const manifestText = await manifestRes.text()

    const expected = crypto.createHmac('sha256', key).update(manifestText).digest('hex')
    const sigRes = await fetch(apiUrl('/secure-mods/manifest.sig'), { signal: AbortSignal.timeout(10000) })
    const actual = (await sigRes.text()).trim()
    if (expected !== actual) throw new Error('보안 모드 목록 서명이 올바르지 않습니다.')

    const manifest = JSON.parse(manifestText)
    fs.mkdirSync(path.join(app.getPath('userData'), 'secure-mods', 'cache'), { recursive: true })

    const startedAt = Date.now()
    let downloaded = 0
    let reused = 0
    const jars = []
    const activeFiles = manifest.files.filter((file) => file && file.disabled !== true)
    for (const file of activeFiles) {
        if (typeof file.sourceUrl === 'string' && file.sourceSha256) {
            const directTarget = directCachePath(file)
            const directMeta = directTarget + '.meta.json'
            if (await isCachedDirect(directTarget, directMeta, file)) {
                reused++
                jars.push(directTarget)
                continue
            }
            try {
                jars.push(await downloadDirectSource(file))
                downloaded++
                continue
            } catch (err) {
                console.warn(`[backend] direct source failed, using encrypted fallback: ${file.id || file.jar} (${err.message})`)
            }
        }

        const target = secureModCachePath(file)
        const metaPath = target + '.meta.json'
        if (await isCachedSecureMod(target, metaPath, file)) {
            reused++
            jars.push(target)
            continue
        }

        await downloadSecureMod(file, key, target, metaPath)
        downloaded++
        jars.push(target)
    }

    console.log(`[backend] secure mods ready: ${reused} reused, ${downloaded} downloaded, ${Date.now() - startedAt}ms`)

    const localChat = process.env.EUNWOL_LOCAL_CHAT_JAR
    if (localChat && fs.existsSync(localChat)) {
        const index = jars.findIndex((jar) => /eunwolcore-chat-/i.test(String(jar)))
        if (index >= 0) {
            fs.copyFileSync(localChat, jars[index])
            console.log('[backend] local chat jar injected:', localChat)
        }
    }
    return { dir: path.join(app.getPath('userData'), 'secure-mods', 'cache'), count: jars.length, reused, downloaded, jars }
}

function markIntentionalQuit() {
    state.intentionalQuit = true
}

function stopHeartbeat() {
    if (state.heartbeatTimer != null) {
        clearInterval(state.heartbeatTimer)
        state.heartbeatTimer = null
    }
}

function notifyRenderer(channel, payload) {
    for (const window of BrowserWindow.getAllWindows()) {
        try {
            window.webContents.send(channel, payload)
        } catch (_) {
            // 창이 닫히는 중일 수 있음
        }
    }
}

function stopGameProcesses(reason) {
    const pids = Array.from(state.gamePids || [])
    if (state.gamePids != null) state.gamePids.clear()
    for (const pid of pids) {
        try {
            if (process.platform === 'win32') {
                childProcess.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                    windowsHide: true,
                    stdio: 'ignore'
                })
            } else {
                process.kill(pid, 'SIGKILL')
            }
        } catch (err) {
            console.warn('[backend] game process stop failed:', pid, err.message)
        }
    }
    if (pids.length > 0) {
        console.warn(`[backend] game process stopped (${reason || 'unspecified'}): ${pids.length}`)
    }
    return pids.length
}

const slotHeartbeatTimers = new Map()

function startSlotHeartbeat(token) {
    if (token == null || token === '' || slotHeartbeatTimers.has(token)) return
    const timer = setInterval(async () => {
        try {
            await request('POST', '/v1/launcher/heartbeat', {
                token,
                body: { launcherVersion: app.getVersion(), uptimeSeconds: Math.round(process.uptime()) }
            })
        } catch (_) {
            // 다음 주기에 재시도
        }
    }, HEARTBEAT_INTERVAL_MS)
    slotHeartbeatTimers.set(token, timer)
}

function startHeartbeat() {
    stopHeartbeat()
    state.heartbeatTimer = setInterval(async () => {
        if (state.sessionToken == null) {
            return
        }
        try {
            const result = await request('POST', '/v1/launcher/heartbeat', {
                token: state.sessionToken,
                body: { launcherVersion: app.getVersion(), uptimeSeconds: Math.round(process.uptime()) }
            })
            if (result.http === 403 && result.body != null && result.body.error != null) {
                stopHeartbeat()
                stopGameProcesses('banned')
                notifyRenderer('backend:banned', {
                    reason: result.body.error.message || '마을원 자격이 종료되었습니다.'
                })
            }
        } catch (err) {
            // 네트워크 오류는 다음 하트비트에서 재시도
            console.error('[backend] heartbeat 실패:', err.message)
        }
    }, HEARTBEAT_INTERVAL_MS)
}

async function startSession(accessToken) {
    state.accessToken = accessToken

    const result = await request('POST', '/v1/launcher/session/start', {
        body: {
            minecraftAccessToken: accessToken,
            launcherVersion: app.getVersion(),
            os: process.platform,
            hwidHash: computeHwidHash()
        }
    })

    const body = result.body || {}

    if (result.http === 200 && body.status === 'approved' && body.sessionToken != null) {
        state.sessionToken = body.sessionToken
        state.modToken = body.modToken || null
        state.refreshToken = body.refreshToken || null
        state.pendingToken = null
        state.requestId = null
        startHeartbeat()
        return { status: 'approved' }
    }

    if (body.status === 'pending') {
        state.pendingToken = body.pendingToken || null
        state.requestId = body.requestId || null
        state.sessionToken = null
        return {
            status: 'pending',
            requestId: state.requestId,
            message: body.message || '관리자 승인 대기 중입니다.'
        }
    }

    if (result.http === 403 && body.error != null) {
        return {
            status: body.error.code === 'BANNED' ? 'banned' : 'error',
            reason: body.error.message || '사용할 수 없는 계정입니다.'
        }
    }

    if (result.http === 426) {
        return {
            status: 'outdated',
            message: (body.error && body.error.message) || '런처를 업데이트해 주세요.'
        }
    }

    return {
        status: 'error',
        message: (body.error && body.error.message) || `서버 응답 오류 (${result.http})`
    }
}

async function pollStatus() {
    if (state.pendingToken == null) {
        return { status: 'pending', requestId: state.requestId }
    }

    const result = await request('GET', '/v1/launcher/status', { token: state.pendingToken })

    if (result.http === 200 && result.body != null && result.body.status === 'approved') {
        // 승인됨 → 실제 세션 발급
        if (state.accessToken != null) {
            return startSession(state.accessToken)
        }
        return { status: 'approved' }
    }

    if (result.http === 403 && result.body != null && result.body.error != null) {
        return { status: 'banned', reason: result.body.error.message || '마을원 자격이 종료되었습니다.' }
    }

    if (result.http === 401) {
        return { status: 'error', message: '승인 정보가 만료되었습니다. 다시 로그인해 주세요.' }
    }

    return { status: 'pending', requestId: state.requestId }
}

async function endSession() {
    stopHeartbeat()
    if (state.sessionToken == null) {
        return { ok: true }
    }
    try {
        await request('POST', '/v1/launcher/session/end', {
            token: state.sessionToken,
            body: { uptimeSeconds: Math.round(process.uptime()) }
        })
    } catch (_) {
        // 종료 시점 오류는 무시
    }
    state.sessionToken = null
    state.modToken = null
    return { ok: true }
}

function computeHwidHash() {
    const os = require('os')
    const raw = [os.hostname(), os.userInfo().username, process.platform, process.arch].join('|')
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)
}

function pendingSecurityPath() {
    return path.join(app.getPath('userData'), 'pending-security.json')
}

function queueSecurity(kind, detail) {
    try {
        const file = pendingSecurityPath()
        const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
        list.push({ kind, detail, at: new Date().toISOString() })
        fs.writeFileSync(file, JSON.stringify(list.slice(-50)), 'utf8')
    } catch (_) { /* ignore */ }
}

async function flushSecurity() {
    try {
        const file = pendingSecurityPath()
        if (!fs.existsSync(file)) return
        const list = JSON.parse(fs.readFileSync(file, 'utf8'))
        const remain = []
        for (const item of list) {
            try {
                const res = await request('POST', '/v1/security/report', {
                    token: state.sessionToken,
                    body: { kind: item.kind, detail: item.detail }
                })
                if (res.http !== 200) remain.push(item)
            } catch (_) { remain.push(item) }
        }
        if (remain.length === 0) fs.unlinkSync(file)
        else fs.writeFileSync(file, JSON.stringify(remain), 'utf8')
    } catch (_) { /* ignore */ }
}

async function createGameSession(sessionToken) {
    const token = sessionToken || state.sessionToken
    if (!token) return { ok: false, error: 'launcher session missing' }
    try {
        const res = await request('POST', '/v1/mod/session/child', {
            token,
            body: { clientId: crypto.randomUUID() }
        })
        if (res.http === 200 && res.body != null && res.body.modToken != null) {
            return {
                ok: true,
                sessionId: res.body.sessionId,
                modToken: res.body.modToken,
                refreshToken: res.body.refreshToken || null
            }
        }
        return { ok: false, http: res.http, error: res.body && res.body.message ? res.body.message : 'child session failed' }
    } catch (err) {
        return { ok: false, error: err.message }
    }
}

async function uploadSkinBuffer(accessToken, buffer, fileName) {
    const form = new FormData()
    form.append('variant', 'slim')
    form.append('file', new Blob([buffer], { type: 'image/png' }), fileName || 'skin.png')
    const res = await fetch('https://api.minecraftservices.com/minecraft/profile/skins', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: form
    })
    const body = await res.text()
    if (!res.ok) {
        let message = body
        try {
            const parsed = JSON.parse(body)
            message = parsed.errorMessage || parsed.error || body
        } catch (_) { /* text response */ }
        return { ok: false, status: res.status, error: message || `HTTP ${res.status}` }
    }
    return { ok: true, status: res.status }
}

async function currentSkinBase64(accessToken) {
    const profileRes = await fetch('https://api.minecraftservices.com/minecraft/profile', {
        headers: { Authorization: `Bearer ${accessToken}` }
    })
    if (!profileRes.ok) return { ok: false, status: profileRes.status, error: 'profile HTTP ' + profileRes.status }
    const profile = await profileRes.json()
    const skin = Array.isArray(profile.skins) ? profile.skins[0] : null
    if (skin == null || !skin.url) return { ok: false, error: 'skin not found' }
    const skinRes = await fetch(skin.url)
    if (!skinRes.ok) return { ok: false, status: skinRes.status, error: 'skin texture HTTP ' + skinRes.status }
    return {
        ok: true,
        skinBase64: Buffer.from(await skinRes.arrayBuffer()).toString('base64'),
        variant: skin.variant || 'classic'
    }
}

function register() {
    ipcMain.on('backend:gameStarted', (_event, pid) => {
        const value = Number(pid)
        if (Number.isInteger(value) && value > 0) state.gamePids.add(value)
    })
    ipcMain.on('backend:gameExited', (_event, pid) => {
        const value = Number(pid)
        if (Number.isInteger(value)) state.gamePids.delete(value)
    })
    ipcMain.handle('backend:killGame', () => ({ ok: true, killed: stopGameProcesses('renderer-request') }))

    ipcMain.handle('backend:sessionStart', async (_event, payload) => {
        const accessToken = payload && payload.accessToken
        if (!accessToken) {
            return { status: 'error', message: '로그인 정보가 없습니다.' }
        }
        try {
            return await startSession(accessToken)
        } catch (err) {
            console.error('[backend] session start 실패:', err.message)
            return { status: 'error', message: '서버에 연결할 수 없습니다. 네트워크를 확인해 주세요.' }
        }
    })

    ipcMain.handle('backend:pollStatus', async () => {
        try {
            return await pollStatus()
        } catch (err) {
            console.error('[backend] status poll 실패:', err.message)
            return { status: 'pending', requestId: state.requestId }
        }
    })

    ipcMain.handle('backend:sessionFor', async (_event, accessToken) => {
        if (accessToken == null || accessToken === '') {
            return { ok: false, error: 'no access token' }
        }
        try {
            const res = await request('POST', '/v1/launcher/session/start', {
                body: {
                    minecraftAccessToken: accessToken,
                    launcherVersion: app.getVersion(),
                    os: process.platform,
                    hwidHash: computeHwidHash()
                }
            })
            if (res.http === 200 && res.body != null && res.body.modToken != null) {
                if (res.body.sessionToken) startSlotHeartbeat(res.body.sessionToken)
                return {
                    ok: true,
                    modToken: res.body.modToken,
                    refreshToken: res.body.refreshToken || null,
                    sessionToken: res.body.sessionToken || null,
                    nickname: res.body.user ? res.body.user.nickname : null
                }
            }
            return { ok: false, status: res.body ? res.body.status : null, error: res.body ? res.body.message : 'session failed' }
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:setSkin', async (_event, payload) => {
        const accessToken = payload && payload.accessToken
        const skinId = payload && payload.skinId
        if (!accessToken || !skinId) {
            return { ok: false, error: '스킨 또는 계정 정보가 없습니다.' }
        }
        try {
            const manifestPath = path.join(app.getAppPath(), 'app', 'assets', 'skins', 'manifest.json')
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
            const entry = (manifest.skins || []).find((item) => item.id === skinId)
            if (entry == null) return { ok: false, error: '스킨을 찾을 수 없습니다.' }

            const skinPath = path.join(app.getAppPath(), 'app', 'assets', 'skins', 'png', entry.file)
            if (!fs.existsSync(skinPath)) return { ok: false, error: '스킨 파일이 없습니다.' }
            return await uploadSkinBuffer(accessToken, fs.readFileSync(skinPath), entry.file)
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:currentSkin', async (_event, payload) => {
        const accessToken = payload && payload.accessToken
        if (!accessToken) return { ok: false, error: '계정 정보가 없습니다.' }
        try {
            return await currentSkinBase64(accessToken)
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:skinData', async (_event, skinId) => {
        try {
            const manifestPath = path.join(app.getAppPath(), 'app', 'assets', 'skins', 'manifest.json')
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
            const entry = (manifest.skins || []).find((item) => item.id === skinId)
            if (entry == null) return { ok: false, error: '스킨을 찾을 수 없습니다.' }
            const skinPath = path.join(app.getAppPath(), 'app', 'assets', 'skins', 'png', entry.file)
            if (!fs.existsSync(skinPath)) return { ok: false, error: '스킨 파일이 없습니다.' }
            return { ok: true, skinBase64: fs.readFileSync(skinPath).toString('base64') }
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:setSkinCustom', async (_event, payload) => {
        const accessToken = payload && payload.accessToken
        const skinBase64 = payload && payload.skinBase64
        if (!accessToken || !skinBase64) {
            return { ok: false, error: '스킨 또는 계정 정보가 없습니다.' }
        }
        try {
            const buffer = Buffer.from(skinBase64, 'base64')
            // PNG signature check
            if (buffer.length < 8 || buffer[0] !== 0x89 || buffer.toString('ascii', 1, 4) !== 'PNG') {
                return { ok: false, error: 'PNG 형식이 아닙니다.' }
            }
            return await uploadSkinBuffer(accessToken, buffer, 'skin.png')
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:gameSession', async (_event, sessionToken) => {
        return await createGameSession(sessionToken)
    })

    ipcMain.handle('backend:buildGiraffePack', async (_event, instanceDir) => {
        try {
            const barkanCleanup = cleanupBarkanResourcePacks(instanceDir)
            if (barkanCleanup.removed.length > 0 || barkanCleanup.optionsChanged) {
                console.log('[backend] barkan resourcepack cleaned:', JSON.stringify(barkanCleanup))
            }
            const capturePath = path.join(instanceDir, 'config', 'eunwol-resourcepack.json')
            if (!fs.existsSync(capturePath)) return { ok: true, built: false, reason: 'no_capture' }
            const capture = JSON.parse(fs.readFileSync(capturePath, 'utf8'))
            let url = String(capture.url || '').split('#')[0]
            let hash = String(capture.hash || '').toLowerCase()
            // 기린 서버가 준 리소스팩만 사용한다. 공용/외부 팩 fallback은 사용하지 않는다.
            if (!url || !hash) return { ok: true, built: false, reason: 'invalid_capture' }

            const resourceDir = path.join(instanceDir, 'resourcepacks')
            const packPath = path.join(resourceDir, 'eunwol-giraffe-resourcepack.zip')
            const metaPath = path.join(resourceDir, '.eunwol-giraffe-pack.json')
            let previous = null
            try { previous = JSON.parse(fs.readFileSync(metaPath, 'utf8')) } catch (_) { }
            if (previous && previous.url === url && previous.hash === hash && fs.existsSync(packPath)) {
                return { ok: true, built: false }
            }

            fs.mkdirSync(resourceDir, { recursive: true })
            try { fs.rmSync(path.join(resourceDir, '[은월-기린 리소스팩].zip'), { force: true }) } catch (_) { }
            const response = await fetch(url, { signal: AbortSignal.timeout(300000) })
            if (!response.ok) throw new Error('resourcepack HTTP ' + response.status)
            const payload = Buffer.from(await response.arrayBuffer())
            const digest = crypto.createHash('sha1').update(payload).digest('hex')
            if (digest !== hash) throw new Error('resourcepack sha1 mismatch')

            const temporary = packPath + '.tmp'
            fs.writeFileSync(temporary, payload)
            fs.renameSync(temporary, packPath)

            const optionsPath = path.join(instanceDir, 'options.txt')
            let options = fs.existsSync(optionsPath) ? fs.readFileSync(optionsPath, 'utf8') : ''
            const packId = 'file/eunwol-giraffe-resourcepack.zip'
            const line = options.split(/\r?\n/).find((value) => value.startsWith('resourcePacks:'))
            if (line == null) {
                options += (options.endsWith('\n') || options.length === 0 ? '' : '\n') + 'resourcePacks:["' + packId + '"]\n'
            } else if (!line.includes(packId)) {
                const match = line.match(/^resourcePacks:(.*)$/)
                let list = []
                try { list = JSON.parse(match ? match[1] : '[]') } catch (_) { list = [] }
                if (!Array.isArray(list)) list = []
                list = list.filter((item) => !String(item).includes('[은월-기린 리소스팩]'))
                list.push(packId)
                options = options.replace(line, 'resourcePacks:' + JSON.stringify(list))
            }
            const incompatibleLine = options.split(/\r?\n/).find((value) => value.startsWith('incompatibleResourcePacks:'))
            if (incompatibleLine == null) {
                options += (options.endsWith('\n') || options.length === 0 ? '' : '\n') + 'incompatibleResourcePacks:["' + packId + '"]\n'
            } else if (!incompatibleLine.includes(packId)) {
                const match = incompatibleLine.match(/^incompatibleResourcePacks:(.*)$/)
                let list = []
                try { list = JSON.parse(match ? match[1] : '[]') } catch (_) { list = [] }
                if (!Array.isArray(list)) list = []
                list = list.filter((item) => !String(item).includes('[은월-기린 리소스팩]'))
                list.push(packId)
                options = options.replace(incompatibleLine, 'incompatibleResourcePacks:' + JSON.stringify(list))
            }
            fs.writeFileSync(optionsPath, options, 'utf8')
            fs.writeFileSync(metaPath, JSON.stringify({ url, hash, size: payload.length }, null, 2) + '\n', 'utf8')
            return { ok: true, built: true, size: payload.length }
        } catch (err) {
            console.error('[backend] giraffe resourcepack build failed:', err.message)
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:cleanupSecureMods', async (_event, modsDir) => {
        const legacy = [
            'MozziTrigger-1.3.2+26.2.jar',
            'gfactionbar-3.4.0+26.2.jar',
            'aquaticlog-2.0.0+26.2.jar',
            'eunwol-telemetry.jar',
            'eunwol-minimap-icons-1.0.0+26.2.jar',
            'eunwol-container-summary-1.0.0+26.2.jar',
            'chattingplus-2.0.0+26.2.jar',
            'koreanpatch-1.9.6+26.2.jar'
        ]
        const patterns = [
            /^MozziTrigger-/i, /^gfactionbar-/i, /^aquaticlog-/i, /^eunwol-telemetry/i,
            /^eunwol-minimap-icons-/i, /^eunwol-container-summary-/i, /^chattingplus-/i, /^koreanpatch-/i, /^eunwolcore-/i,
            /^giraffe-clientinfo-/i, /^giraffe-assets-/i, /^emotecraft-/i, /^mcef-modern-/i, /^PlayerAnimationLib/i
        ]
        let removed = 0
        try {
            for (const name of fs.readdirSync(modsDir)) {
                if (!name.endsWith('.jar')) continue
                if (!patterns.some((re) => re.test(name))) continue
                fs.unlinkSync(path.join(modsDir, name))
                removed++
            }
        } catch (err) {
            console.error('[backend] legacy mod cleanup failed:', err.message)
        }
        try {
            const configDir = path.join(path.dirname(modsDir), 'config')
            fs.mkdirSync(configDir, { recursive: true })
            const updaterConfig = path.join(configDir, 'giraffe-updater.json')
            let current = {}
            try { current = JSON.parse(fs.readFileSync(updaterConfig, 'utf8')) } catch (_) { }
            current.enabled = false
            current.manifestUrl = current.manifestUrl || 'http://wooma.kro.kr:8090/manifest.json'
            fs.writeFileSync(updaterConfig, JSON.stringify(current, null, 2) + '\n', 'utf8')
        } catch (err) {
            console.error('[backend] giraffe updater config failed:', err.message)
        }
        return { ok: true, removed }
    })

    ipcMain.handle('backend:secureMods', async () => {
        try {
            return { ok: true, ...(await ensureSecureMods()) }
        } catch (err) {
            console.error('[backend] secure mods failed:', err.message)
            queueSecurity('secure_mods_unavailable', { reason: err.message })
            await reportSecurity('secure_mods_unavailable', { reason: err.message })
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:sendReport', async (_event, payload) => {
        const reportToken = payload && payload.accessToken ? payload.accessToken : state.accessToken
        if (payload != null) delete payload.accessToken
        if (state.sessionToken == null && reportToken != null) {
            try {
                await startSession(reportToken)
            } catch (err) {
                console.error('[backend] session for report failed:', err.message)
            }
        }
        if (state.sessionToken == null) {
            return { ok: false, error: '로그인 세션이 없습니다.' }
        }
        try {
            const result = await request('POST', '/v1/support/report', { token: state.sessionToken, body: payload })
            return { ok: result.http === 200, status: result.http, body: result.body }
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })

    ipcMain.handle('backend:telemetry', async () => ({
        backendUrl: state.baseUrl,
        sessionToken: state.sessionToken,
        modToken: state.modToken,
        refreshToken: state.refreshToken
    }))

    ipcMain.handle('backend:sessionEnd', async () => {
        return endSession()
    })

    app.on('before-quit', () => {
        if (state.intentionalQuit) {
            endSession()
        }
    })
}

module.exports = { register, state, markIntentionalQuit }
