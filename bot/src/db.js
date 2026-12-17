'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

function open(dbPath) {
    if (dbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        );

        CREATE TABLE IF NOT EXISTS discord_threads (
            request_id TEXT PRIMARY KEY,
            thread_id  TEXT NOT NULL,
            nickname   TEXT,
            uuid       TEXT,
            requested_at TEXT,
            status     TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mod_threads (
            submission_id TEXT PRIMARY KEY,
            thread_id     TEXT NOT NULL,
            status        TEXT NOT NULL DEFAULT 'pending',
            created_at    TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mod_delete_threads (
            request_id TEXT PRIMARY KEY,
            thread_id  TEXT NOT NULL,
            status     TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mod_rollback_threads (
            request_id TEXT PRIMARY KEY,
            thread_id  TEXT NOT NULL,
            status     TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL
        );
    `)
    // 기존 DB 마이그레이션
    try {
        db.exec('ALTER TABLE discord_threads ADD COLUMN requested_at TEXT')
    } catch (_) {
        // 이미 존재
    }
    return db
}

function get(db, requestId) {
    return db.prepare('SELECT * FROM discord_threads WHERE request_id = ?').get(requestId) || null
}

function save(db, request, threadId) {
    db.prepare(
        'INSERT OR REPLACE INTO discord_threads (request_id, thread_id, nickname, uuid, requested_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(request.id, threadId, request.nickname || null, request.uuid || null, request.requested_at || null, 'pending', new Date().toISOString())
}

function getByThread(db, threadId) {
    return db.prepare('SELECT * FROM discord_threads WHERE thread_id = ?').get(threadId) || null
}

function setStatus(db, requestId, status) {
    db.prepare('UPDATE discord_threads SET status = ? WHERE request_id = ?').run(status, requestId)
}

function getMod(db, submissionId) {
    return db.prepare('SELECT * FROM mod_threads WHERE submission_id = ?').get(submissionId) || null
}

function saveMod(db, submissionId, threadId, status) {
    db.prepare(
        'INSERT OR REPLACE INTO mod_threads (submission_id, thread_id, status, created_at) VALUES (?, ?, ?, ?)'
    ).run(submissionId, threadId, status || 'pending', new Date().toISOString())
}

function getModByThread(db, threadId) {
    return db.prepare('SELECT * FROM mod_threads WHERE thread_id = ?').get(threadId) || null
}

function setModStatus(db, submissionId, status) {
    db.prepare('UPDATE mod_threads SET status = ? WHERE submission_id = ?').run(status, submissionId)
}

function getModDelete(db, requestId) {
    return db.prepare('SELECT * FROM mod_delete_threads WHERE request_id = ?').get(requestId) || null
}

function saveModDelete(db, requestId, threadId, status) {
    db.prepare(
        'INSERT OR REPLACE INTO mod_delete_threads (request_id, thread_id, status, created_at) VALUES (?, ?, ?, ?)'
    ).run(requestId, threadId, status || 'pending', new Date().toISOString())
}

function getModDeleteByThread(db, threadId) {
    return db.prepare('SELECT * FROM mod_delete_threads WHERE thread_id = ?').get(threadId) || null
}

function setModDeleteStatus(db, requestId, status) {
    db.prepare('UPDATE mod_delete_threads SET status = ? WHERE request_id = ?').run(status, requestId)
}

function getModRollback(db, requestId) {
    return db.prepare('SELECT * FROM mod_rollback_threads WHERE request_id = ?').get(requestId) || null
}

function saveModRollback(db, requestId, threadId, status) {
    db.prepare(
        'INSERT OR REPLACE INTO mod_rollback_threads (request_id, thread_id, status, created_at) VALUES (?, ?, ?, ?)'
    ).run(requestId, threadId, status || 'pending', new Date().toISOString())
}

function getModRollbackByThread(db, threadId) {
    return db.prepare('SELECT * FROM mod_rollback_threads WHERE thread_id = ?').get(threadId) || null
}

function setModRollbackStatus(db, requestId, status) {
    db.prepare('UPDATE mod_rollback_threads SET status = ? WHERE request_id = ?').run(status, requestId)
}

function getMeta(db, key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row ? row.value : null
}

function setMeta(db, key, value) {
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(value))
}

module.exports = {
    open, get, getByThread, save, setStatus, getMeta, setMeta,
    getMod, saveMod, getModByThread, setModStatus,
    getModDelete, saveModDelete, getModDeleteByThread, setModDeleteStatus,
    getModRollback, saveModRollback, getModRollbackByThread, setModRollbackStatus
}
