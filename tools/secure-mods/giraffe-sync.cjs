#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const MANIFEST_URL = process.env.GIRAFFE_MANIFEST_URL || 'http://giraffemc.com:8090/manifest.json'
const SECURE_DIR = process.env.SECURE_DIR || '/var/www/eunwol/secure-mods'
const KEY_FILE = process.env.SECURE_KEY_FILE || '/opt/eunwol/secure-mods.key'
const STATE_FILE = process.env.SYNC_STATE_FILE || '/opt/eunwol/giraffe-sync-state.json'

const TARGETS = [
    { id: 'player-animation-library', pattern: /^mods\/PlayerAnimationLib/i },
    { id: 'emotecraft', pattern: /^mods\/emotecraft-/i },
    { id: 'giraffe-assets', pattern: /^mods\/giraffe-assets-/i },
    { id: 'giraffe-clientinfo', pattern: /^mods\/giraffe-clientinfo-(?!neoforge)/i },
    { id: 'mcef-modern', pattern: /^mods\/mcef-modern-/i }
]

function log(...args) {
    console.log(new Date().toISOString(), ...args)
}

async function fetchWithTimeout(url, ms) {
    const response = await fetch(url, { signal: AbortSignal.timeout(ms) })
    if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`)
    return response
}

function encrypt(plain, key) {
    const nonce = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
    return Buffer.concat([Buffer.from('EUNWOLM1', 'ascii'), nonce, cipher.getAuthTag(), encrypted])
}

function idFor(modPath) {
    return (TARGETS.find((target) => target.pattern.test(modPath)) || {}).id
}

async function main() {
    const key = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'base64')
    if (key.length !== 32) throw new Error('secure key must be 32 bytes')

    const manifestPath = path.join(SECURE_DIR, 'manifest.json')
    const signaturePath = path.join(SECURE_DIR, 'manifest.sig')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {}

    const giraffe = await (await fetchWithTimeout(MANIFEST_URL, 30000)).json()
    if (!Array.isArray(giraffe.files)) throw new Error('invalid giraffe manifest')

    const desired = new Map()
    for (const file of giraffe.files) {
        if (!file || typeof file.path !== 'string' || typeof file.url !== 'string') continue
        if (file.loader && file.loader !== 'fabric') continue
        const id = idFor(file.path)
        if (!id) continue
        desired.set(id, file)
    }

    const changed = []
    let manifestDirty = false
    for (const [id, file] of desired) {
        const existing = manifest.files.find((item) => item.id === id)
        if (existing != null) {
            const nextUrl = String(file.url || '')
            const nextSha = String(file.sha256 || '').toLowerCase()
            const nextSize = Number(file.size) || 0
            if (existing.sourceUrl !== nextUrl || existing.sourceSha256 !== nextSha || Number(existing.sourceSize) !== nextSize) {
                existing.sourceUrl = nextUrl
                existing.sourceSha256 = nextSha
                existing.sourceSize = nextSize
                manifestDirty = true
            }
        }

        const previous = state[id]
        if (previous && previous.sha256 === file.sha256 && previous.path === file.path) continue

        log(`update ${id}: ${file.path}`)
        const downloaded = await fetchWithTimeout(file.url, 600000)
        const plain = Buffer.from(await downloaded.arrayBuffer())
        if (file.size != null && plain.length !== Number(file.size)) {
            throw new Error(`${id} size mismatch: ${plain.length} != ${file.size}`)
        }
        const plainSha = crypto.createHash('sha256').update(plain).digest('hex')
        if (file.sha256 && plainSha !== String(file.sha256).toLowerCase()) {
            throw new Error(`${id} sha256 mismatch`)
        }

        const payload = encrypt(plain, key)
        const jarName = path.basename(file.path)
        const encName = jarName.replace(/\.jar$/, '.jar.enc')
        const target = path.join(SECURE_DIR, encName)
        const temporary = target + '.tmp'
        fs.writeFileSync(temporary, payload)
        fs.renameSync(temporary, target)

        const old = manifest.files.find((entry) => entry.id === id)
        if (old && old.file && old.file !== encName) {
            try { fs.unlinkSync(path.join(SECURE_DIR, old.file)) } catch (_) {}
        }
        const entry = {
            id,
            jar: jarName,
            file: encName,
            sha256: crypto.createHash('sha256').update(payload).digest('hex'),
            size: payload.length,
            plainSize: plain.length,
            sourceUrl: String(file.url || ''),
            sourceSha256: String(file.sha256 || '').toLowerCase(),
            sourceSize: Number(file.size) || plain.length
        }
        const index = manifest.files.findIndex((item) => item.id === id)
        if (index >= 0) manifest.files[index] = entry
        else manifest.files.push(entry)
        state[id] = { path: file.path, sha256: file.sha256 }
        changed.push(id)
        manifestDirty = true
    }

    if (manifestDirty) {
        manifest.generatedAt = new Date().toISOString()
        manifest.files.sort((a, b) => String(a.id).localeCompare(String(b.id)))
        const text = JSON.stringify(manifest, null, 2)
        fs.writeFileSync(manifestPath + '.tmp', text)
        fs.renameSync(manifestPath + '.tmp', manifestPath)
        const signature = crypto.createHmac('sha256', key).update(text).digest('hex')
        fs.writeFileSync(signaturePath + '.tmp', signature)
        fs.renameSync(signaturePath + '.tmp', signaturePath)
        if (changed.length > 0) {
            fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2))
            fs.renameSync(STATE_FILE + '.tmp', STATE_FILE)
        }
        log(`updated ${changed.length} mods: ${changed.join(', ')}`)
    } else {
        log('no giraffe mod updates')
    }
}

main().catch((err) => {
    console.error(new Date().toISOString(), 'sync failed:', err.message)
    process.exitCode = 1
})
