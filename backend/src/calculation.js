'use strict'

/**
 * 은월계산모드(2.2.x)용 계산 로직.
 *
 * 재료 매입가는 대시보드 purchase-prices.json + purchase_price_overrides,
 * 완성품 판매가는 giraffemc.com/prices.json 을 사용한다.
 */

const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..', '..')
const PURCHASE_FILE = path.join(ROOT, 'dashboard', 'purchase-prices.json')
const CATALOG_FILE = path.join(ROOT, 'backend', 'calc-catalog.json')
const GRADE_NAMES = ['일반', '고급', '희귀']
const TIER_OUTPUT = { cook: [0, 1, 3, 4, 6], alchemy: [0, 1, 3, 4, 6] }
const JOB_NAMES = { farmer: '농부', fisher: '어부', miner: '광부', carpenter: '목수', cook: '요리사', alchemist: '연금술사' }
const JOB_BY_NAME = { '농부': 'farmer', '어부': 'fisher', '광부': 'miner', '목수': 'carpenter', '요리사': 'cook', '연금술사': 'alchemist' }

const DEFAULT_VANILLA_PRICE = 1
const TIME_REDUCTION_COOK = [[1, 0], [9, 0.9], [10, 39], [20, 40.5], [30, 41.25], [40, 42], [50, 45], [60, 48]]
const TIME_REDUCTION_ALCHEMY = [[1, 33.57], [9, 33.57], [10, 57.5], [20, 69.5], [30, 72.15], [40, 74.8], [50, 75.65], [60, 76.5]]

function loadCatalog() {
    return JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'))
}

function loadPurchasePrices(db) {
    const data = JSON.parse(fs.readFileSync(PURCHASE_FILE, 'utf8'))
    if (db != null) {
        try {
            const rows = db.prepare('SELECT job_id, item_name, price_label, price_value FROM purchase_price_overrides').all()
            for (const row of rows) {
                const job = (data.jobs || []).find((entry) => entry.id === row.job_id)
                const item = job && (job.items || []).find((entry) => entry.name === row.item_name)
                const price = item && (item.prices || []).find((entry) => entry.label === row.price_label)
                if (price) price.value = row.price_value
            }
        } catch (_) { /* override table may not exist yet */ }
    }
    return data
}

function amountOf(value) {
    const match = String(value || '').match(/([0-9][0-9,]*)/)
    return match ? Number(match[1].replace(/,/g, '')) : null
}

function normalize(value) {
    return String(value || '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/[▲▼\-+]/g, '')
        .replace(/\s+/g, '')
        .trim()
        .toLowerCase()
}

function materialIndex(purchaseData) {
    const map = new Map()
    for (const job of purchaseData.jobs || []) {
        for (const item of job.items || []) {
            const key = normalize(item.name)
            if (!map.has(key)) map.set(key, [])
            for (const price of item.prices || []) {
                const amount = amountOf(price.value)
                if (amount != null) map.get(key).push({ label: price.label, amount, job: job.id })
            }
        }
    }
    return map
}

function chooseMaterialPrice(ingredient, prices, requestPrices) {
    const name = normalize(ingredient.name)
    const request = requestPrices && requestPrices[ingredient.name]
    if (request != null) {
        if (typeof request === 'number') return request
        if (typeof request === 'object') {
            const wanted = ingredient.options && ingredient.options[0] ? ingredient.options[0].grade : null
            if (wanted && request[wanted] != null) return Number(request[wanted])
            const first = Object.values(request).find((value) => Number.isFinite(Number(value)))
            if (first != null) return Number(first)
        }
    }

    const candidates = (ingredient.options || [{ qty: ingredient.qty || 1, grade: null }]).map((option) => {
        const grade = option.grade
        const entries = prices.get(name) || []
        let entry = null
        if (grade) entry = entries.find((item) => item.label === grade)
        if (entry == null) entry = entries.find((item) => item.label === '희귀') || entries[0]
        if (entry == null) return { option, cost: DEFAULT_VANILLA_PRICE * Number(option.qty || 1) }
        return { option, cost: Number(entry.amount) * Number(option.qty || 1) }
    })
    candidates.sort((a, b) => a.cost - b.cost)
    return candidates.length > 0 ? candidates[0].cost : DEFAULT_VANILLA_PRICE
}

function recipeCost(recipe, prices, requestPrices) {
    let cost = 0
    for (const ingredient of recipe.ingredients || []) {
        cost += chooseMaterialPrice(ingredient, prices, requestPrices)
    }
    return cost
}

function interpolate(points, level) {
    if (level <= points[0][0]) return points[0][1]
    for (let i = 1; i < points.length; i += 1) {
        if (level <= points[i][0]) {
            const [x0, y0] = points[i - 1]
            const [x1, y1] = points[i]
            return y0 + (y1 - y0) * ((level - x0) / (x1 - x0))
        }
    }
    return points[points.length - 1][1]
}

function timeReduction(job, level) {
    return interpolate(job === '연금술사' ? TIME_REDUCTION_ALCHEMY : TIME_REDUCTION_COOK, level)
}

function outputQuantity(job, tier) {
    const table = job === '연금술사' ? TIER_OUTPUT.alchemy : TIER_OUTPUT.cook
    return table[Math.max(1, Math.min(4, tier))] || 1
}

function indexSales(saleData) {
    const map = new Map()
    for (const item of (saleData && saleData.items) || []) {
        const key = normalize(item.baseName || item.name)
        if (!map.has(key)) map.set(key, [])
        map.get(key).push(item)
    }
    return map
}

function salePriceInfoFor(product, saleIndex) {
    const list = saleIndex.get(normalize(product)) || []
    if (list.length === 0) return { available: false, price: 0 }
    const common = list.find((item) => item.grade === '일반') || list[0]
    const price = Number(common.price)
    if (!Number.isFinite(price) || price <= 0) return { available: false, price: 0 }
    return { available: true, price }
}

function salePriceFor(product, saleIndex) {
    return salePriceInfoFor(product, saleIndex).price
}

function inventoryCraftable(recipe, inventory, prices) {
    if (!Array.isArray(inventory) || inventory.length === 0) return false
    const counts = new Map()
    for (const item of inventory) {
        const key = normalize(item.name)
        const grade = item.grade || ''
        counts.set(key + '\u0000' + grade, (counts.get(key + '\u0000' + grade) || 0) + Number(item.count || 0))
        counts.set(key, (counts.get(key) || 0) + Number(item.count || 0))
    }
    for (const ingredient of recipe.ingredients || []) {
        const key = normalize(ingredient.name)
        const options = ingredient.options || [{ grade: null, qty: ingredient.qty || 1 }]
        const enough = options.some((option) => {
            const grade = option.grade
            const want = Number(option.qty || 1)
            if (grade && counts.has(key + '\u0000' + grade)) return counts.get(key + '\u0000' + grade) >= want
            if (!grade && counts.has(key)) return counts.get(key) >= want
            return false
        })
        if (!enough) return false
    }
    return true
}

function buildItems(job, level, tier, tool, recipes, saleIndex, purchaseIndex, body, potionReduction, options = {}) {
    const includeUnpriced = options.includeUnpriced === true
    const items = []
    const reduction = timeReduction(job, level)
    for (const recipe of recipes) {
        const quantity = outputQuantity(job, tier)
        const cost = recipeCost(recipe, purchaseIndex, body.materialPrices)
        const sale = salePriceInfoFor(recipe.product, saleIndex)
        const unitPrice = sale.price
        const revenue = unitPrice * quantity
        const profit = revenue - cost
        const minutes = Math.max(0.01, recipe.timeSeconds * (1 - Math.min(95, reduction + potionReduction) / 100) / 60)
        const unpriced = includeUnpriced && !sale.available
        items.push({
            product: recipe.product,
            profit: unpriced ? null : Number(profit.toFixed(1)),
            cost: Number(cost.toFixed(1)),
            revenue: unpriced ? null : Number(revenue.toFixed(1)),
            quantity: Number(quantity.toFixed(2)),
            minutes: Number(minutes.toFixed(2)),
            hourly: unpriced ? null : Number((profit / (minutes / 60)).toFixed(0)),
            craftable: inventoryCraftable(recipe, body.inventory, purchaseIndex),
            status: unpriced ? '시세 없음' : '계산 완료'
        })
    }
    if (includeUnpriced) {
        items.sort((a, b) => {
            if (a.profit == null && b.profit == null) return 0
            if (a.profit == null) return 1
            if (b.profit == null) return -1
            return b.profit - a.profit
        })
        return items.map((item, index) => ({ rank: index + 1, ...item }))
    }
    items.sort((a, b) => b.profit - a.profit)
    return items.slice(0, 5).map((item, index) => ({ rank: index + 1, ...item }))
}

function calcRank(body, { db, saleData, fetchedAt }) {
    const job = String(body.job || '')
    if (!['요리사', '연금술사'].includes(job)) {
        const error = new Error('직업이 요리사 또는 연금술사여야 합니다.')
        error.status = 400
        throw error
    }
    const level = Math.max(0, Math.min(60, Math.floor(Number(body.masteryLevel) || 0)))
    const requestedTier = Math.max(0, Math.min(4, Math.floor(Number(body.jobTier) || 0)))
    const tier = requestedTier > 0 ? requestedTier : Math.max(1, Math.min(4, Math.floor(level / 10) + 1))
    const tool = Math.max(0, Math.min(20, Math.floor(Number(body.toolEnhanceStage) || 0)))
    const catalog = loadCatalog()
    const recipes = (catalog.recipes || []).filter((recipe) =>
        recipe.job === job && recipe.type === (job === '요리사' ? 'cook' : 'alchemy') && recipe.skill <= level
    )
    const purchaseData = loadPurchasePrices(db)
    const prices = materialIndex(purchaseData)
    const saleIndex = indexSales(saleData)
    const withoutPotion = buildItems(job, level, tier, tool, recipes, saleIndex, prices, body, 0)
    const potionReduction = job === '요리사' ? 5.5 : 0
    const withPotion = buildItems(job, level, tier, tool, recipes, saleIndex, prices, body, potionReduction)
    const result = {
        job,
        level,
        tool,
        tier,
        withoutPotion: { items: withoutPotion },
        withPotion: { items: withPotion },
        pricesUpdatedAt: saleData && saleData.updatedAt ? saleData.updatedAt : null,
        pricesFetchedAt: fetchedAt || null,
        materialUpdatedAt: purchaseData.updatedAt || null
    }
    if (body.includeAll === true) {
        result.withoutPotionAll = buildItems(job, level, tier, tool, recipes, saleIndex, prices, body, 0, { includeUnpriced: true })
        result.withPotionAll = buildItems(job, level, tier, tool, recipes, saleIndex, prices, body, potionReduction, { includeUnpriced: true })
    }
    return result
}

function catalogCount() {
    return (loadCatalog().recipes || []).length
}

module.exports = {
    calcRank,
    catalogCount,
    loadCatalog,
    loadPurchasePrices,
    indexSales,
    salePriceFor,
    normalize,
    amountOf,
    JOB_NAMES
}
