'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildServer, loadConfig, open } = require('../src/server')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eunwol-trade-'))
const config = loadConfig({
    DB_PATH: path.join(tmpDir, 'test.sqlite'),
    DEV_ALLOW_FAKE_TOKEN: '1',
    JWT_SECRET: 'trade-test-secret',
    ADMIN_API_KEY: 'trade-admin-key',
    MIN_LAUNCHER_VERSION: '1.0.0',
    SERVER_ADDRESS: 'giraffemc.com',
    SERVER_PORT: '25565'
})
const db = open(config.dbPath)
const server = buildServer({ db, config })
let baseUrl = ''

async function call(method, route, { body, token, admin, key } = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (admin) headers.Authorization = 'Bearer ' + admin
    if (key) headers['Idempotency-Key'] = key
    const res = await fetch(baseUrl + route, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    })
    const json = await res.json()
    return { status: res.status, json }
}

const UUID = '8e99e23b-1f94-4dd7-b8f2-5e4481d72f8e'
const FAKE_TOKEN = 'dev:' + UUID.replace(/-/g, '') + ':Tester'

async function main() {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`

    let res = await call('POST', '/v1/launcher/session/start', {
        body: { minecraftAccessToken: FAKE_TOKEN, launcherVersion: '1.0.0', os: 'win32' }
    })
    assert.equal(res.status, 403)
    const pendingToken = res.json.pendingToken
    res = await call('GET', '/v1/launcher/status', { token: pendingToken })
    const requestId = res.json.requestId
    res = await call('POST', `/v1/admin/requests/${requestId}/decision`, {
        admin: 'trade-admin-key',
        body: { decision: 'approved', note: 'trade test' }
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    res = await call('POST', '/v1/launcher/session/start', {
        body: { minecraftAccessToken: FAKE_TOKEN, launcherVersion: '1.0.0', os: 'win32' }
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    const modToken = res.json.modToken
    assert.ok(modToken)

    db.exec(`CREATE TABLE IF NOT EXISTS player_job_levels (
        uuid TEXT PRIMARY KEY, job_name TEXT, job_level INTEGER, since_at TEXT, updated_at TEXT
    )`)
    db.prepare('INSERT OR REPLACE INTO player_job_levels (uuid, job_name, job_level, since_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(UUID, '요리사', 1, new Date().toISOString(), new Date().toISOString())

    const actor = { uuid: UUID, name: 'Tester' }
    const key1 = '11111111-1111-4111-8111-111111111111'
    const standardBody = { ...actor, source: 'COMMAND', unit: '세트', item: '옥수수', grade: '희귀', count: 1 }
    res = await call('POST', '/api/v1/trade/missions', { token: modToken, key: key1, body: standardBody })
    assert.equal(res.status, 201, JSON.stringify(res.json))
    assert.equal(res.json.mission.type, 'STANDARD')
    assert.equal(res.json.mission.source, 'COMMAND')
    assert.equal(res.json.mission.price, 1485)
    const standardId = res.json.mission.id
    res = await call('POST', '/api/v1/trade/missions', { token: modToken, key: key1, body: standardBody })
    assert.equal(res.status, 201, JSON.stringify(res.json))
    assert.equal(res.json.mission.id, standardId)
    res = await call('POST', '/api/v1/trade/missions', { token: modToken, key: key1, body: { ...standardBody, count: 2 } })
    assert.equal(res.status, 409, JSON.stringify(res.json))
    assert.equal(res.json.error.code, 'IDEMPOTENCY_CONFLICT')

    const keyWithdraw = '55555555-5555-4555-8555-555555555555'
    res = await call('POST', `/api/v1/trade/missions/${standardId}/withdraw`, {
        token: modToken,
        key: keyWithdraw,
        body: { ...actor, clientJob: '요리사', jobSource: 'profile' }
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.mission.status, 'CANCELLED')
    res = await call('POST', `/api/v1/trade/missions/${standardId}/withdraw`, {
        token: modToken,
        key: keyWithdraw,
        body: { ...actor, clientJob: '요리사', jobSource: 'profile' }
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.mission.status, 'CANCELLED')

    const key2 = '22222222-2222-4222-8222-222222222222'
    res = await call('POST', '/api/v1/trade/missions/period', {
        token: modToken,
        key: key2,
        body: { ...actor, source: 'COMMAND', unit: '개', item: '옥수수', grade: '희귀', count: 200, durationMinutes: 60 }
    })
    assert.equal(res.status, 201, JSON.stringify(res.json))
    assert.equal(res.json.mission.type, 'PERIOD')
    assert.equal(res.json.mission.availableCount, 200)
    assert.equal(res.json.mission.completedCount, 0)
    assert.ok(res.json.mission.expiresAt)
    assert.equal(res.json.mission.allocations.length, 0)
    const periodId = res.json.mission.id

    res = await call('GET', '/api/v1/trade/missions/sync', { token: modToken })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.changed, true)
    assert.ok(Array.isArray(res.json.missions))
    const revision = res.json.revision
    res = await call('GET', '/api/v1/trade/missions/sync?revision=' + encodeURIComponent(revision), { token: modToken })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.changed, false)

    db.prepare('UPDATE player_job_levels SET job_name = ? WHERE uuid = ?').run('농부', UUID)
    const key3 = '33333333-3333-4333-8333-333333333333'
    res = await call('POST', `/api/v1/trade/missions/${periodId}/accept`, {
        token: modToken,
        key: key3,
        body: { ...actor, count: 50 }
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.mission.availableCount, 150)
    assert.equal(res.json.mission.allocations.length, 1)
    const allocationId = res.json.mission.allocations[0].id
    assert.equal(res.json.mission.allocations[0].count, 50)
    assert.equal(res.json.mission.allocations[0].elapsedMinutes, 0)

    const key4 = '44444444-4444-4444-8444-444444444444'
    res = await call('POST', `/api/v1/trade/missions/${periodId}/allocations/${allocationId}/cancel`, {
        token: modToken,
        key: key4,
        body: actor
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.mission.availableCount, 200)
    assert.equal(res.json.mission.allocations.length, 0)

    console.log('[trade-sync] OK')
}

main().catch((err) => {
    console.error(err)
    process.exitCode = 1
}).finally(() => {
    server.close()
    try { db.close() } catch (_) { /* ignore */ }
})
