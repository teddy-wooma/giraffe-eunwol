'use strict'

/**
 * 마을거래지원모드(villagetrade) 거래 미션 API.
 *
 * 공개 미션 조회/등록/수락/취소/완료와 관리자 CRUD를 제공한다.
 * 직업 권한은 player_job_levels(없으면 skill_events)을 기준으로 검증한다.
 */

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
}

function fail(status, error, code) {
    return { status, payload: { ok: false, error, code: code || undefined } }
}

function jsonMission(row) {
    return {
        id: row.id,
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
        updatedAt: row.updated_at
    }
}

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
                missions: rows.map(jsonMission),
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
            (id, category, item, grade, price, count, unit, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`)
            .run(id, resolved.category, resolved.item, resolved.grade, price, count, unit, now, now)
        return { status: 201, payload: { ok: true, mission: jsonMission(getMission(db, id)) } }
    }

    async function accept(ctx) {
        const actor = actorFromBody(ctx.body)
        if (actor == null) return fail(400, 'uuid와 name이 필요합니다.', 'BAD_ACTOR')
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        if (row.status === 'COMPLETED') return fail(409, '이미 완료된 미션입니다.', 'MISSION_COMPLETED')
        if (row.status === 'ACCEPTED') {
            if (row.accepted_by_uuid === actor.uuid) {
                return { status: 200, payload: { ok: true, mission: jsonMission(row) } }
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
                return { status: 200, payload: { ok: true, mission: jsonMission(current) } }
            }
            return fail(409, '이미 다른 플레이어가 수락했습니다.', 'MISSION_ALREADY_ACCEPTED')
        }
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id)) } }
    }

    async function cancel(ctx) {
        const actor = actorFromBody(ctx.body)
        if (actor == null) return fail(400, 'uuid와 name이 필요합니다.', 'BAD_ACTOR')
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        if (row.status === 'COMPLETED') return fail(409, '이미 완료된 미션입니다.', 'MISSION_COMPLETED')
        if (row.status === 'OPEN') return { status: 200, payload: { ok: true, mission: jsonMission(row) } }
        if (row.accepted_by_uuid !== actor.uuid) return fail(403, '현재 수락자만 취소할 수 있습니다.', 'FORBIDDEN_ACTOR')
        const now = new Date().toISOString()
        const result = db.prepare(`UPDATE trade_missions
            SET status = 'OPEN', accepted_by_uuid = NULL, accepted_by_name = NULL, accepted_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'ACCEPTED' AND accepted_by_uuid = ?`).run(now, row.id, actor.uuid)
        if (result.changes === 0) {
            const current = getMission(db, row.id)
            if (current && current.status === 'OPEN') return { status: 200, payload: { ok: true, mission: jsonMission(current) } }
            return fail(409, '미션 상태가 변경되었습니다.', 'MISSION_CONFLICT')
        }
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id)) } }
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
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id)) } }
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
        if (status != null && status !== '' && !['OPEN', 'ACCEPTED', 'COMPLETED'].includes(status)) {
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
        return { status: 200, payload: { ok: true, missions: rows.map(jsonMission), total: rows.length } }
    }

    async function adminGet(ctx) {
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        return { status: 200, payload: { ok: true, mission: jsonMission(row) } }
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
        return { status: 201, payload: { ok: true, mission: jsonMission(getMission(db, id)) } }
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
        return { status: 200, payload: { ok: true, mission: jsonMission(getMission(db, row.id)) } }
    }

    async function adminDelete(ctx) {
        const row = getMission(db, ctx.params[0])
        if (row == null) return fail(404, '미션을 찾을 수 없습니다.', 'MISSION_NOT_FOUND')
        db.prepare('DELETE FROM trade_missions WHERE id = ?').run(row.id)
        return { status: 200, payload: { ok: true, deletedId: row.id } }
    }

    return { list, create, accept, cancel, complete, adminList, adminGet, adminCreate, adminUpdate, adminDelete }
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
    adminList: (ctx) => serviceFor(ctx.db).adminList(ctx),
    adminGet: (ctx) => serviceFor(ctx.db).adminGet(ctx),
    adminCreate: (ctx) => serviceFor(ctx.db).adminCreate(ctx),
    adminUpdate: (ctx) => serviceFor(ctx.db).adminUpdate(ctx),
    adminDelete: (ctx) => serviceFor(ctx.db).adminDelete(ctx)
}
