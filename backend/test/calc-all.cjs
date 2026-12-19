'use strict'

/**
 * 계산 API includeAll 응답 테스트
 * 실행: node test/calc-all.cjs
 */

const assert = require('node:assert/strict')
const { calcRank, loadCatalog } = require('../src/calculation')

const catalog = loadCatalog()

function saleDataFor(job) {
    const recipes = (catalog.recipes || []).filter((recipe) =>
        recipe.job === job && recipe.type === (job === '요리사' ? 'cook' : 'alchemy') && recipe.skill <= 60
    )
    assert.ok(recipes.length > 5, `${job}: 테스트에 필요한 품목이 부족합니다`)
    const saleData = {
        updatedAt: '2026-12-19 00:00:00',
        items: recipes.slice(1).map((recipe) => ({
            baseName: recipe.product,
            name: recipe.product,
            grade: '일반',
            price: 10
        }))
    }
    return { recipes, saleData }
}

for (const job of ['요리사', '연금술사']) {
    const { recipes, saleData } = saleDataFor(job)
    const request = {
        job,
        masteryLevel: 60,
        jobTier: 4,
        toolEnhanceStage: 20
    }
    const normal = calcRank(request, { saleData, fetchedAt: null })
    const full = calcRank({ ...request, includeAll: true }, { saleData, fetchedAt: null })

    assert.equal(normal.withoutPotionAll, undefined)
    assert.equal(normal.withPotionAll, undefined)
    assert.ok(Array.isArray(full.withoutPotionAll))
    assert.ok(Array.isArray(full.withPotionAll))
    assert.equal(full.withoutPotionAll.length, recipes.length)
    assert.equal(full.withPotionAll.length, recipes.length)

    assert.deepEqual(full.withoutPotion.items, normal.withoutPotion.items)
    assert.deepEqual(full.withPotion.items, normal.withPotion.items)

    const unpriced = full.withoutPotionAll.filter((item) => item.profit === null)
    assert.equal(unpriced.length, 1, `${job}: 시세 없는 품목은 1개여야 합니다`)
    assert.equal(unpriced[0].product, recipes[0].product)
    assert.equal(unpriced[0].status, '시세 없음')
    assert.equal(full.withoutPotionAll.at(-1).profit, null)

    const priced = full.withoutPotionAll.filter((item) => item.profit !== null)
    assert.ok(priced.some((item) => item.profit < 0), `${job}: 음수 순이익이 포함되어야 합니다`)
    for (let i = 1; i < priced.length; i += 1) {
        assert.ok(priced[i - 1].profit >= priced[i].profit, `${job}: 순이익 내림차순 정렬`)
    }
}

console.log('[test] ✅ calc includeAll 테스트 통과')
