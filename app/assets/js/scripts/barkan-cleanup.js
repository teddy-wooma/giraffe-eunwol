'use strict'

const fs = require('fs')
const path = require('path')

const BARKAN_PATTERN = /barkan|바르칸/i
const PACK_KEYS = ['resourcePacks', 'incompatibleResourcePacks']

function cleanPackLine(line, key) {
    const prefix = key + ':'
    if (!line.startsWith(prefix)) return { line, changed: false, removed: 0 }
    let list
    try {
        list = JSON.parse(line.slice(prefix.length))
    } catch (_) {
        return { line, changed: false, removed: 0 }
    }
    if (!Array.isArray(list)) return { line, changed: false, removed: 0 }
    const filtered = list.filter((item) => !BARKAN_PATTERN.test(String(item)))
    if (filtered.length === list.length) return { line, changed: false, removed: 0 }
    return {
        line: prefix + JSON.stringify(filtered),
        changed: true,
        removed: list.length - filtered.length
    }
}

function cleanupBarkanOptions(optionsPath) {
    if (!fs.existsSync(optionsPath)) return { changed: false, removed: 0 }
    let text
    try {
        text = fs.readFileSync(optionsPath, 'utf8')
    } catch (_) {
        return { changed: false, removed: 0 }
    }
    let removed = 0
    const lines = text.split(/\r?\n/).map((line) => {
        for (const key of PACK_KEYS) {
            const result = cleanPackLine(line, key)
            if (result.changed) {
                removed += result.removed
                return result.line
            }
        }
        return line
    })
    if (removed === 0) return { changed: false, removed: 0 }
    try {
        fs.writeFileSync(optionsPath, lines.join('\n'), 'utf8')
        return { changed: true, removed }
    } catch (_) {
        return { changed: false, removed: 0 }
    }
}

function cleanupBarkanResourcePacks(instanceDir) {
    const resourceDir = path.join(instanceDir, 'resourcepacks')
    const optionsPath = path.join(instanceDir, 'options.txt')
    const result = { removed: [], backupDir: null, optionsChanged: false, optionsRemoved: 0 }

    if (fs.existsSync(resourceDir)) {
        const entries = fs.readdirSync(resourceDir).filter((name) => BARKAN_PATTERN.test(name))
        if (entries.length > 0) {
            const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
            const backupDir = path.join(instanceDir, 'backups', 'barkan-resourcepacks', stamp)
            try {
                fs.mkdirSync(backupDir, { recursive: true })
                result.backupDir = backupDir
            } catch (_) {
                return result
            }
            for (const name of entries) {
                const source = path.join(resourceDir, name)
                const target = path.join(backupDir, name)
                try {
                    fs.renameSync(source, target)
                    result.removed.push(name)
                } catch (err) {
                    console.warn('[backend] barkan resourcepack backup failed:', name, err.message)
                }
            }
        }
    }

    const options = cleanupBarkanOptions(optionsPath)
    result.optionsChanged = options.changed
    result.optionsRemoved = options.removed
    return result
}

module.exports = {
    BARKAN_PATTERN,
    cleanupBarkanOptions,
    cleanupBarkanResourcePacks
}
