'use strict'

/**
 * 마을거래지원모드(villagetrade) 거래 미션 API.
 *
 * 공개 미션 조회/등록/수락/취소/완료와 관리자 CRUD를 제공한다.
 * 직업 권한은 player_job_levels(없으면 skill_events)을 기준으로 검증한다.
 */

const crypto = require('node:crypto')
const { normalizeUuid } = require('./util')
const { loadPurchasePrices, amountOf, JOB_NAMES } = require('./calculation')

const CATEGORY_BY_JOB = {
    farmer: '농부재료',
    fisher: '어부재료',
    carpenter: '목수재료',
    miner: '광부재료'
}
const JOB_BY_CATEGORY = Object.fromEntries(Object.entries(CATEGORY_BY_JOB).map(([job, category]) => [category, job]))
const CATEGORIES = Object.keys(JOB_BY_CATEGORY)
const CATEGORY_GRADES = {
    '농부재료': ['금별'],
    '어부재료': ['금별'],
    '목수재료': ['금별'],
    '광부재료': ['등급없음', '강화', '연금', '순수한']
}
const GRADE_ALIASES = {
    '금별': '금별',
    '희귀': '금별',
    '등급없음': '등급없음',
    '등급 없음': '등급없음',
    '강화': '강화',
    '강화된': '강화',
    '연금': '연금',
    '연금된': '연금',
    '순수한': '순수한'
}
const GRADE_FROM_PURCHASE = {
    '희귀': '금별',
    '등급 없음': '등급없음',
    '강화된': '강화',
    '연금된': '연금',
    '순수한': '순수한'
}
const UNIT_MULTIPLIER = { '개': 1, '세트': 99, '셜커': 2673 }
const UNITS = Object.keys(UNIT_MULTIPLIER)
const HANDLER_BY_CATEGORY = {
    '농부재료': '요리사',
    '어부재료': '요리사',
    '목수재료': '연금술사',
    '광부재료': '연금술사'
}
const ACTOR_BY_CATEGORY = {
    '농부재료': '농부',
    '어부재료': '어부',
    '목수재료': '목수',
    '광부재료': '광부'
}
const REQUEST_CATEGORIES = {
    '요리사': ['농부재료', '어부재료'],
    '연금술사': ['목수재료', '광부재료']
}

let cachedService = null

function ensureTables(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS trade_missions (
            id TEXT PRIMARY KEY,
            category TEXT NOT NULL,
            item TEXT NOT NULL,
            grade TEXT NOT NULL,
            price INTEGER NOT NULL,
            count INTEGER NOT NULL,
            unit TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'OPEN',
            accepted_by_uuid TEXT,
            accepted_by_name TEXT,
            accepted_at TEXT,
            completed_by_uuid TEXT,
            completed_by_name TEXT,
            completed_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trade_missions_status ON trade_missions(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_trade_missions_category ON trade_missions(category);
        CREATE TABLE IF NOT EXISTS trade_mission_counters (
            day TEXT PRIMARY KEY,
            seq INTEGER NOT NULL
        );
    `)
    const columns = [
        ['type', "TEXT NOT NULL DEFAULT 'STANDARD'"],
        ['source', "TEXT NOT NULL DEFAULT 'COMMAND'"],
        ['priority', 'INTEGER NOT NULL DEFAULT 0'],
        ['completed_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['available_count', 'INTEGER'],
        ['expires_at', 'TEXT'],
        ['duration_minutes', 'INTEGER'],
        ['created_by_uuid', 'TEXT'],
        ['created_by_name', 'TEXT']
    ]
    for (const [name, definition] of columns) {
        try { db.exec(`ALTER TABLE trade_missions ADD COLUMN ${name} ${definition}`) } catch (_) { /* already exists */ }
    }
    try {
        db.exec(`UPDATE trade_missions
            SET created_by_uuid = (
                SELECT actor_uuid FROM trade_mission_events e
                WHERE e.mission_id = trade_missions.id AND e.action = 'CREATE'
                ORDER BY e.id ASC LIMIT 1
            )
            WHERE created_by_uuid IS NULL`)
        db.exec(`UPDATE trade_missions
            SET created_by_name = (
                SELECT actor_name FROM trade_mission_events e
                WHERE e.mission_id = trade_missions.id AND e.action = 'CREATE'
                ORDER BY e.id ASC LIMIT 1
            )
            WHERE created_by_name IS NULL`)
    } catch (_) { /* event table may not exist on first migration */ }
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_trade_missions_type ON trade_missions(type, status);
        CREATE TABLE IF NOT EXISTS trade_mission_allocations (
            id TEXT PRIMARY KEY,
            mission_id TEXT NOT NULL,
            actor_uuid TEXT NOT NULL,
            actor_name TEXT,
            count INTEGER NOT NULL,
            accepted_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trade_alloc_mission ON trade_mission_allocations(mission_id, accepted_at);
        CREATE TABLE IF NOT EXISTS trade_mission_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mission_id TEXT,
            allocation_id TEXT,
            actor_uuid TEXT,
            actor_name TEXT,
            action TEXT NOT NULL,
            completed_count INTEGER NOT NULL DEFAULT 0,
            detail_json TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trade_events_mission ON trade_mission_events(mission_id, id);
        CREATE TABLE IF NOT EXISTS trade_sync_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision INTEGER NOT NULL DEFAULT 1,
            fingerprint TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS trade_idempotency (
            actor_uuid TEXT NOT NULL,
            key TEXT NOT NULL,
            method TEXT NOT NULL,
            path TEXT NOT NULL,
            body_hash TEXT NOT NULL,
            status INTEGER NOT NULL,
            response_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (actor_uuid, key)
        );
    `)
}

function fail(status, error, code) {
    return { status, payload: { ok: false, error, code: code || undefined } }
}

function failApi(status, code, message) {
    return { status, payload: { ok: false, error: { code, message } } }
}

function elapsedMinutes(fromIso, nowIso) {
    if (!fromIso) return 0
    const from = Date.parse(fromIso)
    const now = Date.parse(nowIso || new Date().toISOString())
    if (!Number.isFinite(from) || !Number.isFinite(now)) return 0
    return Math.max(0, Math.floor((now - from) / 60000))
}

function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
    const keys = Object.keys(value).sort()
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
}

function allocationsFor(db, missionId) {
    return db.prepare('SELECT * FROM trade_mission_allocations WHERE mission_id = ? ORDER BY accepted_at ASC, id ASC').all(missionId)
}

function jsonMission(row, db, nowInput, allocationRows) {
    const now = nowInput || new Date().toISOString()
    const type = row.type || 'STANDARD'
    const allocations = allocationRows || (type === 'PERIOD' && db ? allocationsFor(db, row.id) : [])
    const finishedAt = row.completed_at || now
    const base = {
        id: row.id,
        type,
        category: row.category,
        item: row.item,
        grade: row.grade,
        price: Number(row.price),
        count: Number(row.count),
        unit: row.unit,
        status: row.status,
        acceptedBy: row.accepted_by_uuid
            ? { uuid: row.accepted_by_uuid, name: row.accepted_by_name || '' }
            : null,
        acceptedAt: row.accepted_at || null,
        completedBy: row.completed_by_uuid
            ? { uuid: row.completed_by_uuid, name: row.completed_by_name || '' }
            : null,
        completedAt: row.completed_at || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        completedCount: Number(row.completed_count || 0),
        priority: Number(row.priority || 0) === 1,
        source: 'COMMAND'
    }
    if (type === 'PERIOD') {
        return {
            ...base,
            availableCount: Number(row.available_count || 0),
            completedCount: Number(row.completed_count || 0),
            expiresAt: row.expires_at || null,
            allocations: allocations.map((entry) => ({
                id: entry.id,
                actor: { uuid: entry.actor_uuid, name: entry.actor_name || '' },
                count: Number(entry.count),
                acceptedAt: entry.accepted_at,
                elapsedMinutes: elapsedMinutes(entry.accepted_at, now)
            })),
            elapsedMinutes: null
        }
    }
    return {
        ...base,
        elapsedMinutes: row.accepted_at ? elapsedMinutes(row.accepted_at, finishedAt) : null
    }
}

// jsonMission에 DB를 넘기면 기간제 배정을 함께 조회한다.

function getMission(db, id) {
    return db.prepare('SELECT * FROM trade_missions WHERE id = ?').get(String(id || ''))
}

function nextMissionId(db) {
    const day = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, '')
    const row = db.prepare('SELECT seq FROM trade_mission_counters WHERE day = ?').get(day)
    const seq = (row && Number(row.seq) ? Number(row.seq) : 0) + 1
    db.prepare(`INSERT INTO trade_mission_counters (day, seq) VALUES (?, ?)
        ON CONFLICT(day) DO UPDATE SET seq = excluded.seq`).run(day, seq)
    return `m_${day}_${String(seq).padStart(4, '0')}`
}

function actorFromBody(body) {
    const uuid = normalizeUuid(body && body.uuid)
    const name = String((body && body.name) || '').trim()
    if (!uuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid) || !name || name.length > 16) {
        return null
    }
    return { uuid, name }
}

function playerJob(db, uuid) {
    let row = null
    try {
        row = db.prepare('SELECT job_name FROM player_job_levels WHERE uuid = ?').get(uuid)
    } catch (_) { /* ignore */ }
    if (row == null) {
        try {
            row = db.prepare('SELECT job FROM skill_events WHERE uuid = ? ORDER BY observed_at DESC LIMIT 1').get(uuid)
        } catch (_) { /* ignore */ }
    }
    if (row == null) return null
    return JOB_NAMES[row.job_name] || String(row.job_name || '').trim()
}

function normalizeGrade(value) {
    return GRADE_ALIASES[String(value || '').trim()] || null
}

function normalizeCategory(value) {
    const category = String(value || '').trim()
    return CATEGORIES.includes(category) ? category : null
}

function validateUnit(value) {
    const unit = String(value || '').trim()
    return UNITS.includes(unit) ? unit : null
}

function validateCount(value) {
    const count = Number(value)
    return Number.isInteger(count) && count >= 1 ? count : null
}

function validatePrice(value) {
    const price = Number(value)
    return Number.isInteger(price) && price >= 0 ? price : null
}

function resolveItem(purchaseData, category, itemName, gradeInput) {
    const jobId = JOB_BY_CATEGORY[category]
    const job = (purchaseData.jobs || []).find((entry) => entry.id === jobId)
    const wantedGrade = normalizeGrade(gradeInput)
    if (!job || !wantedGrade) return null
    const wantedItem = String(itemName || '').trim()
    const item = (job.items || []).find((entry) => String(entry.name || '').trim() === wantedItem)
    if (!item) return null
    const price = (item.prices || []).find((entry) => (GRADE_FROM_PURCHASE[entry.label] || normalizeGrade(entry.label)) === wantedGrade)
    if (!price) return null
    const amount = amountOf(price.value)
    if (amount == null) return null
    return {
        category,
        item: item.name,
        grade: wantedGrade,
        baseAmount: Number(amount),
        purchaseLabel: price.label
    }
}

function findRequestItem(purchaseData, itemName, gradeInput) {
    for (const category of CATEGORIES) {
        const resolved = resolveItem(purchaseData, category, itemName, gradeInput)
        if (resolved) return resolved
    }
    return null
}

function createService(db) {
    ensureTables(db)

    function modernActor(ctx) {
        const auth = ctx.auth
        const body = ctx.body || {}
        if (!auth || !auth.user || !auth.user.uuid) {
            return { error: failApi(401, 'UNAUTHORIZED', '거래 API 토큰이 필요합니다.') }
        }
        const bodyUuid = normalizeUuid(body.uuid)
        if (!bodyUuid || bodyUuid !== normalizeUuid(auth.user.uuid)) {
            return { error: failApi(403, 'ACTOR_MISMATCH', '토큰 사용자와 본문 uuid가 일치하지 않습니다.') }
        }
        const rawName = String(body.name || '').trim()
        if (rawName.length < 1 || rawName.length > 32) {
            return { error: failApi(400, 'BAD_ACTOR', 'name이 필요합니다.') }
        }
        return { actor: { uuid: auth.user.uuid, name: auth.nickname || auth.user.nickname || rawName } }
    }

    function diagnostics(body) {
        const out = {}
        if (body && body.clientJob != null) out.clientJob = String(body.clientJob).slice(0, 80)
        if (body && body.jobSource != null) out.jobSource = String(body.jobSource).slice(0, 80)
        return out
    }

    function recordEvent(missionId, allocationId, actor, action, completedCount, detail) {
        db.prepare(`INSERT INTO trade_mission_events
            (mission_id, allocation_id, actor_uuid, actor_name, action, completed_count, detail_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(missionId || null, allocationId || null, actor ? actor.uuid : null, actor ? actor.name : null,
                action, Number(completedCount || 0), JSON.stringify(detail || {}), new Date().toISOString())
    }

    function getAllocation(missionId, allocationId) {
        return db.prepare('SELECT * FROM trade_mission_allocations WHERE id = ? AND mission_id = ?')
            .get(String(allocationId || ''), String(missionId || '')) || null
    }

    function periodStatus(mission, allocations, now) {
        const available = Number(mission.available_count || 0)
        const completed = Number(mission.completed_count || 0)
        if (available === 0 && completed >= Number(mission.count) && allocations.length === 0) return 'COMPLETED'
        if (mission.expires_at && mission.expires_at <= now) return 'EXPIRED'
        if (available > 0) return 'OPEN'
        if (allocations.length > 0) return 'ACCEPTED'
        return 'OPEN'
    }

    function expirePeriods(now) {
        const rows = db.prepare(`SELECT * FROM trade_missions
            WHERE type = 'PERIOD' AND status != 'COMPLETED' AND expires_at IS NOT NULL AND expires_at <= ?`).all(now)
        for (const row of rows) {
            const allocations = allocationsFor(db, row.id)
            const status = periodStatus(row, allocations, now)
            if (status !== row.status) {
                db.prepare('UPDATE trade_missions SET status = ?, updated_at = ? WHERE id = ?').run(status, now, row.id)
            }
        }
    }

    function snapshot(now) {
        expirePeriods(now)
        const rows = db.prepare('SELECT * FROM trade_missions ORDER BY created_at DESC, id DESC').all()
        const missions = rows.map((row) => jsonMission(row, db, now))
        return {
            missions,
            fingerprint: crypto.createHash('sha256').update(JSON.stringify(missions)).digest('hex')
        }
    }

    function readSyncState() {
        return db.prepare('SELECT * FROM trade_sync_state WHERE id = 1').get() || null
    }

    function writeSyncState(revision, fingerprint, now) {
        db.prepare(`INSERT INTO trade_sync_state (id, revision, fingerprint, updated_at)
            VALUES (1, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`)
            .run(revision, fingerprint, now)
    }

    function runIdempotent(ctx, handler) {
        const auth = ctx.auth
        if (!auth || !auth.user || !auth.user.uuid) return failApi(401, 'UNAUTHORIZED', '거래 API 토큰이 필요합니다.')
        const key = String(ctx.req.headers['idempotency-key'] || '').trim()
        if (!key) return failApi(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key 헤더가 필요합니다.')
        if (key.length > 200) return failApi(400, 'BAD_REQUEST', 'Idempotency-Key가 너무 깁니다.')
        const method = ctx.req.method
        const path = ctx.url.pathname
        const bodyHash = crypto.createHash('sha256').update(stableStringify(ctx.body || {})).digest('hex')
        const existing = db.prepare('SELECT * FROM trade_idempotency WHERE actor_uuid = ? AND key = ?').get(auth.user.uuid, key)
        if (existing) {
            if (existing.method !== method || existing.path !== path || existing.body_hash !== bodyHash) {
                return failApi(409, 'IDEMPOTENCY_CONFLICT', '같은 Idempotency-Key가 다른 요청에 사용되었습니다.')
            }
            try { return { status: Number(existing.status), payload: JSON.parse(existing.response_json) } }
            catch (_) { return failApi(500, 'IDEMPOTENCY_STORE', '저장된 응답을 읽을 수 없습니다.') }
        }
        db.exec('BEGIN IMMEDIATE')
        let result
        try {
            result = handler()
            if (result.status >= 200 && result.status < 300) {
                db.prepare(`INSERT INTO trade_idempotency
                    (actor_uuid, key, method, path, body_hash, status, response_json, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                    .run(auth.user.uuid, key, method, path, bodyHash, result.status, JSON.stringify(result.payload), new Date().toISOString())
                db.exec('COMMIT')
                return result
            }
            db.exec('ROLLBACK')
            return result
        } catch (err) {
            try { db.exec('ROLLBACK') } catch (_) { /* ignore */ }
            throw err
        }
    }

    function standardMissionInput(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime
        const body = ctx.body || {}
        if (body.source !== 'COMMAND') return { error: failApi(400, 'BAD_REQUEST', 'source는 COMMAND여야 합니다.') }
        const actor = runtime.actor
        const job = playerJob(db, actor.uuid)
        if (!['요리사', '연금술사'].includes(job)) {
            return { error: failApi(403, 'FORBIDDEN_JOB', '요리사 또는 연금술사만 거래 요청을 등록할 수 있습니다.') }
        }
        const unit = validateUnit(body.unit)
        const count = validateCount(body.count)
        const itemName = String(body.item || '').trim()
        const grade = normalizeGrade(body.grade)
        if (!unit || count == null || count > 2147483647 || !itemName || !grade) {
            return { error: failApi(400, 'BAD_REQUEST', 'unit, item, grade, count가 올바르지 않습니다.') }
        }
        const purchaseData = loadPurchasePrices(db)
        const resolved = findRequestItem(purchaseData, itemName, grade)
        if (resolved == null) return { error: failApi(400, 'ITEM_NOT_FOUND', '구매가 목록에서 품목과 등급을 찾을 수 없습니다.') }
        if (!(REQUEST_CATEGORIES[job] || []).includes(resolved.category)) {
            return { error: failApi(403, 'FORBIDDEN_CATEGORY', job + '는 ' + resolved.category + ' 요청을 등록할 수 없습니다.') }
        }
        return {
            actor,
            input: {
                category: resolved.category,
                item: resolved.item,
                grade: resolved.grade,
                price: Math.round(resolved.baseAmount * UNIT_MULTIPLIER[unit]),
                count,
                unit
            }
        }
    }

    function createCommandInner(ctx) {
        const parsed = standardMissionInput(ctx)
        if (parsed.error) return parsed.error
        const { actor, input } = parsed
        const now = new Date().toISOString()
        const id = nextMissionId(db)
        db.prepare(`INSERT INTO trade_missions
            (id, type, source, priority, category, item, grade, price, count, unit, status, completed_count, created_by_uuid, created_by_name, created_at, updated_at)
            VALUES (?, 'STANDARD', 'COMMAND', 0, ?, ?, ?, ?, ?, ?, 'OPEN', 0, ?, ?, ?, ?)`)
            .run(id, input.category, input.item, input.grade, input.price, input.count, input.unit, actor.uuid, actor.name, now, now)
        recordEvent(id, null, actor, 'CREATE', 0, { count: input.count, unit: input.unit, item: input.item, grade: input.grade })
        return { status: 201, payload: { ok: true, mission: jsonMission(getMission(db, id), db) } }
    }

    function createPeriodInner(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const body = ctx.body || {}
        if (body.source !== 'COMMAND') return failApi(400, 'BAD_REQUEST', 'source는 COMMAND여야 합니다.')
        const actor = runtime.actor
        const job = playerJob(db, actor.uuid)
        if (!['요리사', '연금술사'].includes(job)) {
            return failApi(403, 'FORBIDDEN_JOB', '요리사 또는 연금술사만 거래 요청을 등록할 수 있습니다.')
        }
        if (body.unit !== '개') return failApi(400, 'BAD_REQUEST', '기간제 의뢰의 unit은 개여야 합니다.')
        const count = validateCount(body.count)
        const duration = Number(body.durationMinutes)
        const itemName = String(body.item || '').trim()
        const grade = normalizeGrade(body.grade)
        if (count == null || count > 2147483647 || !Number.isInteger(duration) || duration < 1 || duration > 43200 || !itemName || !grade) {
            return failApi(400, 'BAD_REQUEST', 'count, durationMinutes, item, grade가 올바르지 않습니다.')
        }
        const purchaseData = loadPurchasePrices(db)
        const resolved = findRequestItem(purchaseData, itemName, grade)
        if (resolved == null) return failApi(400, 'ITEM_NOT_FOUND', '구매가 목록에서 품목과 등급을 찾을 수 없습니다.')
        if (!(REQUEST_CATEGORIES[job] || []).includes(resolved.category)) {
            return failApi(403, 'FORBIDDEN_CATEGORY', job + '는 ' + resolved.category + ' 요청을 등록할 수 없습니다.')
        }
        const now = new Date().toISOString()
        const expiresAt = new Date(Date.now() + duration * 60000).toISOString()
        const id = nextMissionId(db)
        db.prepare(`INSERT INTO trade_missions
            (id, type, source, priority, category, item, grade, price, count, unit, status,
             available_count, completed_count, expires_at, duration_minutes, created_by_uuid, created_by_name, created_at, updated_at)
            VALUES (?, 'PERIOD', 'COMMAND', 0, ?, ?, ?, ?, ?, '개', 'OPEN', ?, 0, ?, ?, ?, ?, ?, ?)`)
            .run(id, resolved.category, resolved.item, resolved.grade, resolved.baseAmount, count, count, expiresAt, duration, actor.uuid, actor.name, now, now)
        recordEvent(id, null, actor, 'CREATE', 0, { count, durationMinutes: duration, item: resolved.item, grade: resolved.grade })
        return { status: 201, payload: { ok: true, mission: jsonMission(getMission(db, id), db) } }
    }

    function acceptInner(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const actor = runtime.actor
        const row = getMission(db, ctx.params[0])
        if (row == null) return failApi(404, 'MISSION_NOT_FOUND', '미션을 찾을 수 없습니다.')
        const now = new Date().toISOString()
        const job = playerJob(db, actor.uuid)
        if (row.type === 'PERIOD') {
            if (job == null || job !== ACTOR_BY_CATEGORY[row.category]) {
                return failApi(403, 'FORBIDDEN_JOB', '이 미션을 수락할 직업이 아닙니다.')
            }
            const count = validateCount(ctx.body && ctx.body.count)
            if (count == null || count > 2147483647) return failApi(400, 'BAD_REQUEST', 'count가 올바르지 않습니다.')
            if (row.expires_at && row.expires_at <= now) return failApi(409, 'MISSION_EXPIRED', '만료된 미션에는 배정할 수 없습니다.')
            if (row.status === 'COMPLETED') return failApi(409, 'MISSION_COMPLETED', '이미 완료된 미션입니다.')
            if (Number(row.available_count || 0) < count) return failApi(409, 'INSUFFICIENT_AVAILABLE', '남은 수량이 부족합니다.')
            const allocationId = `a_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
            db.prepare(`INSERT INTO trade_mission_allocations
                (id, mission_id, actor_uuid, actor_name, count, accepted_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(allocationId, row.id, actor.uuid, actor.name, count, now, now, now)
            const available = Number(row.available_count || 0) - count
            const allocations = allocationsFor(db, row.id)
            const status = periodStatus({ ...row, available_count: available }, allocations, now)
            db.prepare('UPDATE trade_missions SET available_count = ?, status = ?, updated_at = ? WHERE id = ?')
                .run(available, status, now, row.id)
            recordEvent(row.id, allocationId, actor, 'ACCEPT', count, { count, ...diagnostics(ctx.body) })
            return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
        }
        if (row.status === 'COMPLETED') return failApi(409, 'MISSION_COMPLETED', '이미 완료된 미션입니다.')
        if (row.status === 'CANCELLED') return failApi(409, 'MISSION_CANCELLED', '취소된 미션입니다.')
        if (row.status === 'EXPIRED') return failApi(409, 'MISSION_EXPIRED', '만료된 미션입니다.')
        if (row.status === 'ACCEPTED') {
            if (row.accepted_by_uuid === actor.uuid) return { status: 200, payload: { ok: true, mission: jsonMission(row, db) } }
            return failApi(409, 'MISSION_ALREADY_ACCEPTED', '이미 다른 플레이어가 수락했습니다.')
        }
        if (job == null || job !== ACTOR_BY_CATEGORY[row.category]) {
            return failApi(403, 'FORBIDDEN_JOB', '이 미션을 수락할 직업이 아닙니다.')
        }
        db.prepare(`UPDATE trade_missions
            SET status = 'ACCEPTED', accepted_by_uuid = ?, accepted_by_name = ?, accepted_at = ?, updated_at = ?
            WHERE id = ? AND status = 'OPEN'`).run(actor.uuid, actor.name, now, now, row.id)
        recordEvent(row.id, null, actor, 'ACCEPT', 0, diagnostics(ctx.body))
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    function cancelInner(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const actor = runtime.actor
        const row = getMission(db, ctx.params[0])
        if (row == null) return failApi(404, 'MISSION_NOT_FOUND', '미션을 찾을 수 없습니다.')
        if (row.type === 'PERIOD') return failApi(409, 'USE_ALLOCATION_ENDPOINT', '기간제 의뢰는 배정 취소 API를 사용해 주세요.')
        if (row.status === 'COMPLETED') return failApi(409, 'MISSION_COMPLETED', '이미 완료된 미션입니다.')
        if (row.status === 'CANCELLED') return failApi(409, 'MISSION_CANCELLED', '취소된 미션입니다.')
        if (row.status === 'OPEN') return { status: 200, payload: { ok: true, mission: jsonMission(row, db) } }
        if (row.accepted_by_uuid !== actor.uuid) return failApi(403, 'FORBIDDEN_ACTOR', '현재 수락자만 취소할 수 있습니다.')
        const now = new Date().toISOString()
        db.prepare(`UPDATE trade_missions SET status = 'OPEN', accepted_by_uuid = NULL, accepted_by_name = NULL,
            accepted_at = NULL, updated_at = ? WHERE id = ?`).run(now, row.id)
        recordEvent(row.id, null, actor, 'CANCEL', 0, diagnostics(ctx.body))
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    function completeInner(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const actor = runtime.actor
        const row = getMission(db, ctx.params[0])
        if (row == null) return failApi(404, 'MISSION_NOT_FOUND', '미션을 찾을 수 없습니다.')
        if (row.type === 'PERIOD') return failApi(409, 'USE_ALLOCATION_ENDPOINT', '기간제 의뢰는 배정 완료 API를 사용해 주세요.')
        if (row.status === 'COMPLETED') return failApi(409, 'MISSION_COMPLETED', '이미 완료된 미션입니다.')
        if (row.status === 'CANCELLED') return failApi(409, 'MISSION_CANCELLED', '취소된 미션입니다.')
        if (row.status === 'EXPIRED') return failApi(409, 'MISSION_EXPIRED', '만료된 미션입니다.')
        const job = playerJob(db, actor.uuid)
        if (job == null || job !== HANDLER_BY_CATEGORY[row.category]) {
            return failApi(403, 'FORBIDDEN_JOB', '이 미션을 완료할 담당 직업이 아닙니다.')
        }
        const now = new Date().toISOString()
        db.prepare(`UPDATE trade_missions
            SET status = 'COMPLETED', completed_by_uuid = ?, completed_by_name = ?, completed_at = ?, updated_at = ?
            WHERE id = ? AND status IN ('OPEN', 'ACCEPTED')`).run(actor.uuid, actor.name, now, now, row.id)
        recordEvent(row.id, null, actor, 'COMPLETE', Number(row.count), diagnostics(ctx.body))
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    function abandonInner(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const actor = runtime.actor
        const row = getMission(db, ctx.params[0])
        if (row == null) return failApi(404, 'MISSION_NOT_FOUND', '미션을 찾을 수 없습니다.')
        if (row.type === 'PERIOD') return failApi(409, 'USE_ALLOCATION_ENDPOINT', '기간제 의뢰는 배정 포기 API를 사용해 주세요.')
        if (row.status === 'CANCELLED') return failApi(409, 'MISSION_CANCELLED', '취소된 미션입니다.')
        if (row.status !== 'ACCEPTED' || row.accepted_by_uuid !== actor.uuid) {
            return failApi(403, 'FORBIDDEN_ACTOR', '현재 수락자만 중도포기할 수 있습니다.')
        }
        const completedCount = Number(ctx.body && ctx.body.completedCount)
        if (!Number.isInteger(completedCount) || completedCount < 0 || completedCount > Number(row.count)) {
            return failApi(400, 'BAD_REQUEST', 'completedCount가 올바르지 않습니다.')
        }
        const now = new Date().toISOString()
        const remaining = Number(row.count) - completedCount
        const totalCompleted = Number(row.completed_count || 0) + completedCount
        const completed = remaining === 0
        db.prepare(`UPDATE trade_missions
            SET status = ?, count = ?, completed_count = ?, accepted_by_uuid = ?, accepted_by_name = ?, accepted_at = ?,
                completed_by_uuid = ?, completed_by_name = ?, completed_at = ?, updated_at = ?
            WHERE id = ?`)
            .run(completed ? 'COMPLETED' : 'OPEN', remaining, totalCompleted,
                completed ? actor.uuid : null, completed ? actor.name : null, null,
                completed ? actor.uuid : null, completed ? actor.name : null, completed ? now : null, now, row.id)
        recordEvent(row.id, null, actor, 'ABANDON', completedCount, { completedCount, remaining, ...diagnostics(ctx.body) })
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    function withdrawInner(ctx) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const actor = runtime.actor
        const row = getMission(db, ctx.params[0])
        if (row == null) return failApi(404, 'MISSION_NOT_FOUND', '미션을 찾을 수 없습니다.')
        if (row.type === 'PERIOD') return failApi(409, 'USE_ALLOCATION_ENDPOINT', '기간제 의뢰는 이 경로에서 취소할 수 없습니다.')
        if (row.status !== 'OPEN') return failApi(409, 'MISSION_NOT_OPEN', '미수락 OPEN 상태의 의뢰만 등록 취소할 수 있습니다.')
        const job = playerJob(db, actor.uuid)
        const isCreator = row.created_by_uuid != null && normalizeUuid(row.created_by_uuid) === normalizeUuid(actor.uuid)
        const isHandler = job != null && job === HANDLER_BY_CATEGORY[row.category]
        if (!isCreator && !isHandler) {
            return failApi(403, 'FORBIDDEN_ACTOR', '등록자 또는 담당 직업만 의뢰를 취소할 수 있습니다.')
        }
        const now = new Date().toISOString()
        db.prepare(`UPDATE trade_missions SET status = 'CANCELLED', updated_at = ?
            WHERE id = ? AND status = 'OPEN'`).run(now, row.id)
        const updated = getMission(db, row.id)
        if (updated == null || updated.status !== 'CANCELLED') {
            return failApi(409, 'MISSION_CONFLICT', '의뢰 상태가 변경되었습니다.')
        }
        recordEvent(row.id, null, actor, 'WITHDRAW', 0, diagnostics(ctx.body))
        return { status: 200, payload: { ok: true, mission: jsonMission(updated, db) } }
    }

    function allocationActionInner(ctx, action) {
        const runtime = modernActor(ctx)
        if (runtime.error) return runtime.error
        const actor = runtime.actor
        const row = getMission(db, ctx.params[0])
        if (row == null || row.type !== 'PERIOD') return failApi(404, 'MISSION_NOT_FOUND', '기간제 미션을 찾을 수 없습니다.')
        const allocation = getAllocation(row.id, ctx.params[1])
        if (allocation == null) return failApi(404, 'ALLOCATION_NOT_FOUND', '배정을 찾을 수 없습니다.')
        if (allocation.actor_uuid !== actor.uuid) return failApi(403, 'FORBIDDEN_ACTOR', '본인 배정만 처리할 수 있습니다.')
        const now = new Date().toISOString()
        let completedCount = 0
        if (action === 'ABANDON') {
            completedCount = Number(ctx.body && ctx.body.completedCount)
            if (!Number.isInteger(completedCount) || completedCount < 0 || completedCount > Number(allocation.count)) {
                return failApi(400, 'BAD_REQUEST', 'completedCount가 올바르지 않습니다.')
            }
        }
        const allocationCount = Number(allocation.count)
        const returned = action === 'COMPLETE' ? 0 : (action === 'ABANDON' ? allocationCount - completedCount : allocationCount)
        const completedAdd = action === 'COMPLETE' ? allocationCount : (action === 'ABANDON' ? completedCount : 0)
        db.prepare('DELETE FROM trade_mission_allocations WHERE id = ?').run(allocation.id)
        const allocations = allocationsFor(db, row.id)
        const available = Number(row.available_count || 0) + returned
        const completed = Number(row.completed_count || 0) + completedAdd
        const status = periodStatus({ ...row, available_count: available, completed_count: completed }, allocations, now)
        db.prepare(`UPDATE trade_missions SET available_count = ?, completed_count = ?, status = ?, updated_at = ? WHERE id = ?`)
            .run(available, completed, status, now, row.id)
        recordEvent(row.id, allocation.id, actor, action, completedAdd, { completedCount: completedAdd, returned, allocationCount, ...diagnostics(ctx.body) })
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    async function sync(ctx) {
        const now = new Date().toISOString()
        const current = snapshot(now)
        let state = readSyncState()
        const requested = ctx.url.searchParams.get('revision')
        if (state == null) {
            writeSyncState(1, current.fingerprint, now)
            return { status: 200, payload: { ok: true, changed: true, revision: 'r1', serverNow: now, missions: current.missions } }
        }
        if (current.fingerprint !== state.fingerprint) {
            const revision = Number(state.revision) + 1
            writeSyncState(revision, current.fingerprint, now)
            return { status: 200, payload: { ok: true, changed: true, revision: `r${revision}`, serverNow: now, missions: current.missions } }
        }
        const revision = `r${Number(state.revision)}`
        if (requested && requested === revision) {
            return { status: 200, payload: { ok: true, changed: false, revision } }
        }
        return { status: 200, payload: { ok: true, changed: true, revision, serverNow: now, missions: current.missions } }
    }

    async function createCommand(ctx) { return runIdempotent(ctx, () => createCommandInner(ctx)) }
    async function createPeriod(ctx) { return runIdempotent(ctx, () => createPeriodInner(ctx)) }
    async function acceptModern(ctx) { return runIdempotent(ctx, () => acceptInner(ctx)) }
    async function cancelModern(ctx) { return runIdempotent(ctx, () => cancelInner(ctx)) }
    async function completeModern(ctx) { return runIdempotent(ctx, () => completeInner(ctx)) }
    async function abandonModern(ctx) { return runIdempotent(ctx, () => abandonInner(ctx)) }
    async function withdrawModern(ctx) { return runIdempotent(ctx, () => withdrawInner(ctx)) }
    async function cancelAllocation(ctx) { return runIdempotent(ctx, () => allocationActionInner(ctx, 'CANCEL')) }
    async function abandonAllocation(ctx) { return runIdempotent(ctx, () => allocationActionInner(ctx, 'ABANDON')) }
    async function completeAllocation(ctx) { return runIdempotent(ctx, () => allocationActionInner(ctx, 'COMPLETE')) }

    async function list(ctx) {
        const { url } = ctx
        const category = url.searchParams.get('category')
        if (category != null && category !== '' && normalizeCategory(category) == null) {
            return fail(400, 'category는 농부재료, 어부재료, 목수재료, 광부재료 중 하나여야 합니다.', 'BAD_CATEGORY')
        }
        const rows = category
            ? db.prepare(`SELECT * FROM trade_missions WHERE status IN ('OPEN', 'ACCEPTED') AND category = ? ORDER BY created_at DESC, id DESC`).all(category)
            : db.prepare(`SELECT * FROM trade_missions WHERE status IN ('OPEN', 'ACCEPTED') ORDER BY created_at DESC, id DESC`).all()
        const latest = db.prepare(`SELECT MAX(updated_at) AS updated_at FROM trade_missions`).get()
        return {
            status: 200,
            payload: {
                ok: true,
                missions: rows.map((row) => jsonMission(row, db)),
                updatedAt: (latest && latest.updated_at) || new Date().toISOString()
            }
        }
    }

    async function create(ctx) {
        const actor = actorFromBody(ctx.body)
        if (actor == null) return fail(400, 'uuid와 name이 필요합니다.', 'BAD_ACTOR')
        const job = playerJob(db, actor.uuid)
        if (!['요리사', '연금술사'].includes(job)) {
            return fail(403, '요리사 또는 연금술사만 거래 요청을 등록할 수 있습니다.', 'FORBIDDEN_JOB')
        }
        const unit = validateUnit(ctx.body.unit)
        const count = validateCount(ctx.body.count)
        const itemName = String(ctx.body.item || '').trim()
        const grade = normalizeGrade(ctx.body.grade)
        if (!unit || count == null || !itemName || !grade) {
            return fail(400, 'unit, item, grade, count가 올바르지 않습니다.', 'BAD_REQUEST')
        }
        const purchaseData = loadPurchasePrices(db)
        const resolved = findRequestItem(purchaseData, itemName, grade)
        if (resolved == null) return fail(400, '구매가 목록에서 품목과 등급을 찾을 수 없습니다.', 'ITEM_NOT_FOUND')
        const allowed = REQUEST_CATEGORIES[job] || []
        if (!allowed.includes(resolved.category)) {
            return fail(403, job + '는 ' + resolved.category + ' 요청을 등록할 수 없습니다.', 'FORBIDDEN_CATEGORY')
        }
        const now = new Date().toISOString()
        const id = nextMissionId(db)
        const price = Math.round(resolved.baseAmount * UNIT_MULTIPLIER[unit])
        db.prepare(`INSERT INTO trade_missions
            (id, category, item, grade, price, count, unit, status, created_by_uuid, created_by_name, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)`)
            .run(id, resolved.category, resolved.item, resolved.grade, price, count, unit, actor.uuid, actor.name, now, now)
        return { status: 201, payload: { ok: true, mission: jsonMission(getMission(db, id), db) } }
    }

    async function accept(ctx) {
        const actor = actorFromBody(ctx.body)
        if (actor == null) return fail(400, 'uuid와 name이 필요합니다.', 'BAD_ACTOR')
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        if (row.status === 'COMPLETED') return fail(409, '이미 완료된 미션입니다.', 'MISSION_COMPLETED')
        if (row.status === 'ACCEPTED') {
            if (row.accepted_by_uuid === actor.uuid) {
                return { status: 200, payload: { ok: true, mission: jsonMission(row, db) } }
            }
            return fail(409, '이미 다른 플레이어가 수락했습니다.', 'MISSION_ALREADY_ACCEPTED')
        }
        const job = playerJob(db, actor.uuid)
        if (job == null || job !== ACTOR_BY_CATEGORY[row.category]) {
            return fail(403, '이 미션을 수락할 직업이 아닙니다.', 'FORBIDDEN_JOB')
        }
        const now = new Date().toISOString()
        const result = db.prepare(`UPDATE trade_missions
            SET status = 'ACCEPTED', accepted_by_uuid = ?, accepted_by_name = ?, accepted_at = ?, updated_at = ?
            WHERE id = ? AND status = 'OPEN'`).run(actor.uuid, actor.name, now, now, row.id)
        if (result.changes === 0) {
            const current = getMission(db, row.id)
            if (current && current.status === 'ACCEPTED' && current.accepted_by_uuid === actor.uuid) {
                return { status: 200, payload: { ok: true, mission: jsonMission(current, db) } }
            }
            return fail(409, '이미 다른 플레이어가 수락했습니다.', 'MISSION_ALREADY_ACCEPTED')
        }
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    async function cancel(ctx) {
        const actor = actorFromBody(ctx.body)
        if (actor == null) return fail(400, 'uuid와 name이 필요합니다.', 'BAD_ACTOR')
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        if (row.status === 'COMPLETED') return fail(409, '이미 완료된 미션입니다.', 'MISSION_COMPLETED')
        if (row.status === 'OPEN') return { status: 200, payload: { ok: true, mission: jsonMission(row, db) } }
        if (row.accepted_by_uuid !== actor.uuid) return fail(403, '현재 수락자만 취소할 수 있습니다.', 'FORBIDDEN_ACTOR')
        const now = new Date().toISOString()
        const result = db.prepare(`UPDATE trade_missions
            SET status = 'OPEN', accepted_by_uuid = NULL, accepted_by_name = NULL, accepted_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'ACCEPTED' AND accepted_by_uuid = ?`).run(now, row.id, actor.uuid)
        if (result.changes === 0) {
            const current = getMission(db, row.id)
            if (current && current.status === 'OPEN') return { status: 200, payload: { ok: true, mission: jsonMission(current, db) } }
            return fail(409, '미션 상태가 변경되었습니다.', 'MISSION_CONFLICT')
        }
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    async function complete(ctx) {
        const actor = actorFromBody(ctx.body)
        if (actor == null) return fail(400, 'uuid와 name이 필요합니다.', 'BAD_ACTOR')
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        if (row.status === 'COMPLETED') return fail(409, '이미 완료된 미션입니다.', 'MISSION_COMPLETED')
        const job = playerJob(db, actor.uuid)
        if (job == null || job !== HANDLER_BY_CATEGORY[row.category]) {
            return fail(403, '이 미션을 완료할 담당 직업이 아닙니다.', 'FORBIDDEN_JOB')
        }
        const now = new Date().toISOString()
        const result = db.prepare(`UPDATE trade_missions
            SET status = 'COMPLETED', completed_by_uuid = ?, completed_by_name = ?, completed_at = ?, updated_at = ?
            WHERE id = ? AND status IN ('OPEN', 'ACCEPTED')`).run(actor.uuid, actor.name, now, now, row.id)
        if (result.changes === 0) {
            const current = getMission(db, row.id)
            if (current && current.status === 'COMPLETED') return fail(409, '이미 완료된 미션입니다.', 'MISSION_COMPLETED')
            return fail(409, '미션 상태가 변경되었습니다.', 'MISSION_CONFLICT')
        }
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    function adminValidateDefinition(body, partial = false) {
        const out = {}
        if (!partial || body.category !== undefined) {
            const category = normalizeCategory(body.category)
            if (!category) return { error: 'category가 올바르지 않습니다.' }
            out.category = category
        }
        if (!partial || body.item !== undefined) {
            const item = String(body.item || '').trim()
            if (!item) return { error: 'item이 필요합니다.' }
            out.item = item
        }
        if (!partial || body.grade !== undefined) {
            const grade = normalizeGrade(body.grade)
            if (!grade) return { error: 'grade가 올바르지 않습니다.' }
            out.grade = grade
        }
        if (!partial || body.price !== undefined) {
            const price = validatePrice(body.price)
            if (price == null) return { error: 'price가 올바르지 않습니다.' }
            out.price = price
        }
        if (!partial || body.count !== undefined) {
            const count = validateCount(body.count)
            if (count == null) return { error: 'count가 올바르지 않습니다.' }
            out.count = count
        }
        if (body.unit !== undefined || !partial) {
            const unit = body.unit === undefined ? '개' : validateUnit(body.unit)
            if (!unit) return { error: 'unit이 올바르지 않습니다.' }
            out.unit = unit
        }
        const category = out.category
        if (category && out.grade && !CATEGORY_GRADES[category].includes(out.grade)) {
            return { error: `${category}에는 ${out.grade} 등급을 사용할 수 없습니다.` }
        }
        return { data: out }
    }

    async function adminList(ctx) {
        const status = ctx.url.searchParams.get('status')
        const category = ctx.url.searchParams.get('category')
        if (status != null && status !== '' && !['OPEN', 'ACCEPTED', 'COMPLETED', 'EXPIRED', 'CANCELLED'].includes(status)) {
            return fail(400, 'status가 올바르지 않습니다.', 'BAD_STATUS')
        }
        if (category != null && category !== '' && normalizeCategory(category) == null) {
            return fail(400, 'category가 올바르지 않습니다.', 'BAD_CATEGORY')
        }
        const clauses = []
        const values = []
        if (status) { clauses.push('status = ?'); values.push(status) }
        if (category) { clauses.push('category = ?'); values.push(category) }
        const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''
        const rows = db.prepare(`SELECT * FROM trade_missions ${where} ORDER BY created_at DESC, id DESC`).all(...values)
        return { status: 200, payload: { ok: true, missions: rows.map((row) => jsonMission(row, db)), total: rows.length } }
    }

    async function adminGet(ctx) {
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        return { status: 200, payload: { ok: true, mission: jsonMission(row, db) } }
    }

    async function adminCreate(ctx) {
        const validated = adminValidateDefinition(ctx.body || {})
        if (validated.error) return fail(400, validated.error, 'BAD_REQUEST')
        const data = validated.data
        const now = new Date().toISOString()
        const id = nextMissionId(db)
        db.prepare(`INSERT INTO trade_missions
            (id, category, item, grade, price, count, unit, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`)
            .run(id, data.category, data.item, data.grade, data.price, data.count, data.unit, now, now)
        return { status: 201, payload: { ok: true, mission: jsonMission(getMission(db, id), db) } }
    }

    async function adminUpdate(ctx) {
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        if (row.status === 'COMPLETED') return fail(409, '완료된 미션은 수정할 수 없습니다.', 'MISSION_COMPLETED')
        const body = ctx.body || {}
        const validated = adminValidateDefinition({
            category: body.category !== undefined ? body.category : row.category,
            item: body.item !== undefined ? body.item : row.item,
            grade: body.grade !== undefined ? body.grade : row.grade,
            price: body.price !== undefined ? body.price : row.price,
            count: body.count !== undefined ? body.count : row.count,
            unit: body.unit !== undefined ? body.unit : row.unit
        }, false)
        if (validated.error) return fail(400, validated.error, 'BAD_REQUEST')
        const data = validated.data
        const now = new Date().toISOString()
        db.prepare(`UPDATE trade_missions
            SET category = ?, item = ?, grade = ?, price = ?, count = ?, unit = ?, updated_at = ?
            WHERE id = ?`).run(data.category, data.item, data.grade, data.price, data.count, data.unit, now, row.id)
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id), db) } }
    }

    async function adminDelete(ctx) {
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        db.prepare('DELETE FROM trade_mission_allocations WHERE mission_id = ?').run(row.id)
        db.prepare('DELETE FROM trade_missions WHERE id = ?').run(row.id)
        return { status: 200, payload: { ok: true, deletedId: row.id } }
    }

    return {
        list, create, accept, cancel, complete,
        sync: sync,
        createCommand, createPeriod, acceptModern, cancelModern, completeModern, abandonModern, withdrawModern,
        cancelAllocation, abandonAllocation, completeAllocation,
        adminList, adminGet, adminCreate, adminUpdate, adminDelete
    }
}

function serviceFor(db) {
    if (cachedService == null) cachedService = createService(db)
    return cachedService
}

module.exports = {
    list: (ctx) => serviceFor(ctx.db).list(ctx),
    create: (ctx) => serviceFor(ctx.db).create(ctx),
    accept: (ctx) => serviceFor(ctx.db).accept(ctx),
    cancel: (ctx) => serviceFor(ctx.db).cancel(ctx),
    complete: (ctx) => serviceFor(ctx.db).complete(ctx),
    sync: (ctx) => serviceFor(ctx.db).sync(ctx),
    createCommand: (ctx) => serviceFor(ctx.db).createCommand(ctx),
    createPeriod: (ctx) => serviceFor(ctx.db).createPeriod(ctx),
    acceptModern: (ctx) => serviceFor(ctx.db).acceptModern(ctx),
    cancelModern: (ctx) => serviceFor(ctx.db).cancelModern(ctx),
    completeModern: (ctx) => serviceFor(ctx.db).completeModern(ctx),
    abandon: (ctx) => serviceFor(ctx.db).abandonModern(ctx),
    withdraw: (ctx) => serviceFor(ctx.db).withdrawModern(ctx),
    cancelAllocation: (ctx) => serviceFor(ctx.db).cancelAllocation(ctx),
    abandonAllocation: (ctx) => serviceFor(ctx.db).abandonAllocation(ctx),
    completeAllocation: (ctx) => serviceFor(ctx.db).completeAllocation(ctx),
    adminList: (ctx) => serviceFor(ctx.db).adminList(ctx),
    adminGet: (ctx) => serviceFor(ctx.db).adminGet(ctx),
    adminCreate: (ctx) => serviceFor(ctx.db).adminCreate(ctx),
    adminUpdate: (ctx) => serviceFor(ctx.db).adminUpdate(ctx),
    adminDelete: (ctx) => serviceFor(ctx.db).adminDelete(ctx)
}
