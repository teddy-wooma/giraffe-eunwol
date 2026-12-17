'use strict'

const {
    Client,
    GatewayIntentBits,
    Partials,
    Events,
    ChannelType,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags
} = require('discord.js')
const { Backend } = require('./backend')
const store = require('./db')

// -----------------------------------------------------------------------------
// 설정
// -----------------------------------------------------------------------------

const config = {
    token: process.env.DISCORD_TOKEN || '',
    guildId: process.env.GUILD_ID || '',
    forumChannelId: process.env.FORUM_CHANNEL_ID || '',
    modApprovalChannelId: process.env.MOD_APPROVAL_CHANNEL_ID || '1569637541039181905',
    adminRoleId: process.env.ADMIN_ROLE_ID || '',
    adminRoleName: process.env.ADMIN_ROLE_NAME || '마을관리',
    backendUrl: process.env.BACKEND_URL || 'http://127.0.0.1:8787',
    adminKey: process.env.ADMIN_API_KEY || '',
    pollMs: Number(process.env.POLL_INTERVAL_MS || 30000),
    dbPath: process.env.BOT_DB_PATH || './data/bot.sqlite',
    reportChannelId: process.env.REPORT_CHANNEL_ID || '',
    reportHourKst: Number(process.env.REPORT_HOUR_KST || 9),
    mainDbPath: process.env.MAIN_DB_PATH || ''
}

if (!config.token || !config.forumChannelId || !config.adminKey) {
    console.error('[bot] DISCORD_TOKEN, FORUM_CHANNEL_ID, ADMIN_API_KEY 가 필요합니다.')
    process.exit(1)
}

const TAGS = {
    pending: '대기',
    approved: '승인',
    denied: '거절',
    held: '보류',
    done: '완료'
}
const TAG_NAMES = Object.values(TAGS)

const backend = new Backend({ baseUrl: config.backendUrl, adminKey: config.adminKey })
const db = store.open(config.dbPath)

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.MessageContent
    ],
    partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
})

let forumChannel = null
let modApprovalChannel = null
let pollTimer = null
let polling = false
let purchasePolling = false
let modPolling = false
let modDeletePolling = false
let modRollbackPolling = false

// -----------------------------------------------------------------------------
// 유틸
// -----------------------------------------------------------------------------

function kst(iso) {
    if (!iso) return '-'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso)
    return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d)
}

function durationText(fromIso, toIso) {
    const from = Date.parse(fromIso)
    const to = Date.parse(toIso)
    if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null
    const minutes = Math.round((to - from) / 60000)
    if (minutes < 60) return `${minutes}분`
    const hours = Math.floor(minutes / 60)
    return `${hours}시간 ${minutes % 60}분`
}

function tagId(name) {
    if (forumChannel == null) return null
    const tag = forumChannel.availableTags.find((t) => t.name === name)
    return tag ? tag.id : null
}

function isAdmin(member) {
    if (member == null) return false
    if (config.adminRoleId && member.roles && member.roles.cache.has(config.adminRoleId)) {
        return true
    }
    return Boolean(member.roles && member.roles.cache.some((role) => role.name === config.adminRoleName))
}

async function ensureTags() {
    const missing = TAG_NAMES.filter((name) => !forumChannel.availableTags.some((t) => t.name === name))
    if (missing.length === 0) return

    const current = forumChannel.availableTags.map((t) => ({ id: t.id, name: t.name, moderated: t.moderated }))
    const next = [...current, ...missing.map((name) => ({ name }))]

    await forumChannel.setAvailableTags(next)
    forumChannel = await client.channels.fetch(config.forumChannelId)
    console.log('[bot] 포럼 태그 생성:', missing.join(', '))
}

function decisionEmbed(record, decision, actor, note) {
    const label = decision === 'approved' ? '승인' : decision === 'denied' ? '거절' : '보류'
    const color = decision === 'approved' ? 0x4caf50 : decision === 'denied' ? 0xe05252 : 0xe0a852
    const embed = new EmbedBuilder()
        .setTitle(`요청 ${record.request_id} · ${label}`)
        .setColor(color)
        .setDescription(
            `신청 ${kst(record.requested_at)} → 처리 ${kst(new Date().toISOString())}` +
            (durationText(record.requested_at, new Date().toISOString()) ? ` (소요 ${durationText(record.requested_at, new Date().toISOString())})` : '')
        )
        .addFields(
            { name: '닉네임', value: record.nickname || '-', inline: true },
            { name: 'UUID', value: record.uuid || '-', inline: false },
            { name: '처리자', value: actor || '관리자', inline: true }
        )
        .setTimestamp(new Date())
    if (note) embed.addFields({ name: '메모', value: note })
    return embed
}

// -----------------------------------------------------------------------------
// 승인 요청 → 포럼 스레드 생성
// -----------------------------------------------------------------------------

async function createThreadForRequest(request) {
    const shortUuid = String(request.uuid || '').slice(0, 8) || 'unknown'
    const embed = new EmbedBuilder()
        .setTitle('마을원 승인 요청')
        .setColor(0x5b8def)
        .setDescription('아래 버튼 또는 이 스레드에 **승인** / **거절 사유** / **보류 사유** 를 남겨주세요.')
        .addFields(
            { name: '닉네임', value: request.nickname || '-', inline: true },
            { name: '요청 ID', value: request.id, inline: true },
            { name: 'UUID', value: request.uuid || '-', inline: false },
            { name: '신청 시각', value: kst(request.requested_at), inline: false }
        )
        .setFooter({ text: '승인 시 다음 실행부터 정상 이용됩니다.' })
        .setTimestamp(new Date())

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`dec|${request.id}|approved`)
            .setLabel('승인')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`dec|${request.id}|denied`)
            .setLabel('거절')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`dec|${request.id}|held`)
            .setLabel('보류')
            .setStyle(ButtonStyle.Secondary)
    )

    const thread = await forumChannel.threads.create({
        name: `[승인] ${request.nickname || '알 수 없음'} (${shortUuid})`,
        message: { embeds: [embed], components: [row] },
        appliedTags: [tagId(TAGS.pending)].filter(Boolean)
    })

    store.save(db, request, thread.id)
    console.log(`[bot] 스레드 생성: ${request.id} → ${thread.id}`)
    return thread
}

async function createThreadForMod(submission) {
    const embed = new EmbedBuilder()
        .setTitle('모드 배포 승인 요청')
        .setColor(0x8e7cc3)
        .setDescription('대시보드에서 확인하거나 아래 버튼으로 승인·거절할 수 있습니다.')
        .addFields(
            { name: '파일', value: submission.filename || '-', inline: false },
            { name: '모드', value: `${submission.name || submission.modId} (${submission.modId})`, inline: false },
            { name: '버전', value: submission.version || '-', inline: true },
            { name: '배포 방식', value: submission.isUpdate ? `업데이트 (현재 ${submission.currentVersion || '-'})` : '신규 추가', inline: true },
            { name: '요청자', value: (submission.submittedBy && submission.submittedBy.name) || '-', inline: true },
            { name: '요청 시각', value: kst(submission.submittedAt), inline: false }
        )
        .setFooter({ text: '승인 시 배포 목록에 자동 반영됩니다.' })
        .setTimestamp(new Date())

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`moddec|${submission.id}|approved`)
            .setLabel('승인')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`moddec|${submission.id}|rejected`)
            .setLabel('거절')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setLabel('대시보드에서 확인')
            .setStyle(ButtonStyle.Link)
            .setURL(`${(process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org').replace(/\/+$/, '')}/mods`)
    )

    const thread = await modApprovalChannel.threads.create({
        name: `[모드] ${submission.name || submission.modId} ${submission.version}`.slice(0, 100),
        message: { embeds: [embed], components: [row] },
        appliedTags: [modTagId(TAGS.pending)].filter(Boolean)
    })
    store.saveMod(db, submission.id, thread.id, 'pending')
    console.log(`[bot] 모드 승인 스레드 생성: ${submission.id} → ${thread.id}`)
    return thread
}

function modStatusLabel(status) {
    return status === 'approved' ? '승인' : status === 'rejected' ? '거절' : status === 'failed' ? '배포 실패' : '승인 대기'
}

function modTagId(name) {
    if (modApprovalChannel == null || !Array.isArray(modApprovalChannel.availableTags)) return null
    const tag = modApprovalChannel.availableTags.find((item) => item.name === name)
    return tag ? tag.id : null
}

async function updateModThread(record, submission) {
    const thread = await client.channels.fetch(record.thread_id)
    if (thread == null) return
    const status = submission.status
    const label = modStatusLabel(status)
    const color = status === 'approved' ? 0x4caf50 : status === 'rejected' ? 0xe05252 : status === 'failed' ? 0xe0a852 : 0x8e7cc3
    const embed = new EmbedBuilder()
        .setTitle(`모드 배포 요청 · ${label}`)
        .setColor(color)
        .setDescription(
            `${submission.name || submission.modId} ${submission.version || ''}\n` +
            (status === 'failed' && submission.error ? `오류: ${submission.error}` : '대시보드에서 처리되었습니다.')
        )
        .addFields(
            { name: '요청 ID', value: submission.id || '-', inline: false },
            { name: '처리자', value: (submission.reviewedBy && submission.reviewedBy.name) || (submission.submittedBy && submission.submittedBy.name) || '-', inline: true }
        )
        .setTimestamp(new Date())
    if (submission.note) embed.addFields({ name: '메모', value: submission.note })
    await thread.send({ embeds: [embed] })
    const final = status === 'approved' || status === 'rejected'
    if (final) {
        const tag = modTagId(status === 'approved' ? TAGS.approved : TAGS.denied)
        if (tag) await thread.setAppliedTags([tag])
        await thread.setLocked(true)
        setTimeout(() => thread.setArchived(true).catch(() => {}), 3000)
    }
    store.setModStatus(db, submission.id, status)
}

async function pollModRequests() {
    if (modPolling) return
    modPolling = true
    try {
        const submissions = await backend.listModSubmissions()
        for (const submission of submissions) {
            const record = store.getMod(db, submission.id)
            if (record == null) {
                if (submission.status !== 'pending') continue
                try {
                    await createThreadForMod(submission)
                } catch (err) {
                    console.error(`[bot] 모드 승인 스레드 생성 실패 ${submission.id}:`, err.message)
                }
                continue
            }
            if (record.status !== submission.status) {
                try {
                    await updateModThread(record, submission)
                } catch (err) {
                    console.error(`[bot] 모드 승인 스레드 갱신 실패 ${submission.id}:`, err.message)
                }
            }
        }
    } catch (err) {
        console.error('[bot] 모드 승인 요청 조회 실패:', err.message)
    } finally {
        modPolling = false
    }
}

async function applyModDecision(submissionId, action, actor, note) {
    const record = store.getMod(db, submissionId)
    if (record == null) return { ok: false, message: '이 모드 요청은 디스코드 스레드와 연결되어 있지 않습니다.' }
    if (record.status !== 'pending' && record.status !== 'failed') {
        return { ok: false, message: '이미 처리된 모드 요청입니다.' }
    }
    const res = await backend.decideModSubmission(submissionId, action, note, actor)
    if (res.status === 409) {
        return { ok: false, message: '이미 처리되었거나 배포할 수 없는 상태입니다.' }
    }
    if (res.status !== 200) {
        return { ok: false, message: `처리 실패 (${res.status}) ${res.body && res.body.error ? res.body.error : ''}` }
    }
    const status = action === 'approve' ? 'approved' : 'rejected'
    const submission = res.body && res.body.submission ? res.body.submission : { id: submissionId, status, note }
    try {
        await updateModThread(record, submission)
    } catch (err) {
        store.setModStatus(db, submissionId, status)
        console.error('[bot] 모드 승인 스레드 갱신 실패:', err.message)
    }
    return { ok: true, message: action === 'approve' ? '승인했습니다.' : '거절했습니다.' }
}

async function createThreadForModDelete(request) {
    const embed = new EmbedBuilder()
        .setTitle('모드 삭제 승인 요청')
        .setColor(0x8e7cc3)
        .setDescription('배포 목록에서 모드를 제거해도 되는지 확인해 주세요.')
        .addFields(
            { name: '모드', value: `${request.name || request.modId} (${request.modId || '-'})`, inline: false },
            { name: '버전', value: request.version || '-', inline: true },
            { name: '모듈 ID', value: request.moduleId || '-', inline: false },
            { name: '요청자', value: (request.requestedBy && request.requestedBy.name) || '-', inline: true },
            { name: '요청 시각', value: kst(request.requestedAt), inline: true },
            { name: '사유', value: request.reason || '-', inline: false }
        )
        .setFooter({ text: '승인 시 배포 목록에서 제거됩니다.' })
        .setTimestamp(new Date())

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`moddel|${request.id}|approved`)
            .setLabel('승인')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`moddel|${request.id}|rejected`)
            .setLabel('거절')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setLabel('대시보드에서 확인')
            .setStyle(ButtonStyle.Link)
            .setURL(`${(process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org').replace(/\/+$/, '')}/mods`)
    )

    const thread = await modApprovalChannel.threads.create({
        name: `[모드삭제] ${request.name || request.modId} ${request.version || ''}`.slice(0, 100),
        message: { embeds: [embed], components: [row] },
        appliedTags: [modTagId(TAGS.pending)].filter(Boolean)
    })
    store.saveModDelete(db, request.id, thread.id, 'pending')
    console.log(`[bot] 모드 삭제 승인 스레드 생성: ${request.id} → ${thread.id}`)
    return thread
}

async function updateModDeleteThread(record, request) {
    const thread = await client.channels.fetch(record.thread_id)
    if (thread == null) return
    const status = request.status
    const label = modStatusLabel(status)
    const color = status === 'approved' ? 0x4caf50 : status === 'rejected' ? 0xe05252 : status === 'failed' ? 0xe0a852 : 0x8e7cc3
    const embed = new EmbedBuilder()
        .setTitle(`모드 삭제 요청 · ${label}`)
        .setColor(color)
        .setDescription(
            `${request.name || request.modId} ${request.version || ''}\n` +
            (status === 'failed' && request.error ? `오류: ${request.error}` : '대시보드에서 처리되었습니다.')
        )
        .addFields(
            { name: '요청 ID', value: request.id || '-', inline: false },
            { name: '처리자', value: (request.reviewedBy && request.reviewedBy.name) || '-' , inline: true },
            { name: '사유', value: request.reason || '-', inline: false }
        )
        .setTimestamp(new Date())
    if (request.note) embed.addFields({ name: '메모', value: request.note })
    await thread.send({ embeds: [embed] })
    if (status === 'approved' || status === 'rejected') {
        const tag = modTagId(status === 'approved' ? TAGS.approved : TAGS.denied)
        if (tag) await thread.setAppliedTags([tag])
        await thread.setLocked(true)
        setTimeout(() => thread.setArchived(true).catch(() => {}), 3000)
    }
    store.setModDeleteStatus(db, request.id, status)
}

async function pollModDeleteRequests() {
    if (modDeletePolling) return
    modDeletePolling = true
    try {
        const requests = await backend.listModDeleteRequests()
        for (const request of requests) {
            const record = store.getModDelete(db, request.id)
            if (record == null) {
                if (request.status !== 'pending') continue
                try {
                    await createThreadForModDelete(request)
                } catch (err) {
                    console.error(`[bot] 모드 삭제 스레드 생성 실패 ${request.id}:`, err.message)
                }
                continue
            }
            if (record.status !== request.status) {
                try {
                    await updateModDeleteThread(record, request)
                } catch (err) {
                    console.error(`[bot] 모드 삭제 스레드 갱신 실패 ${request.id}:`, err.message)
                }
            }
        }
    } catch (err) {
        console.error('[bot] 모드 삭제 요청 조회 실패:', err.message)
    } finally {
        modDeletePolling = false
    }
}

async function applyModDeleteDecision(requestId, action, actor, note) {
    const record = store.getModDelete(db, requestId)
    if (record == null) return { ok: false, message: '이 삭제 요청은 디스코드 스레드와 연결되어 있지 않습니다.' }
    if (record.status !== 'pending' && record.status !== 'failed') {
        return { ok: false, message: '이미 처리된 삭제 요청입니다.' }
    }
    const res = await backend.decideModDelete(requestId, action, note, actor)
    if (res.status === 409) return { ok: false, message: '이미 처리되었거나 삭제할 수 없는 상태입니다.' }
    if (res.status !== 200) {
        return { ok: false, message: `처리 실패 (${res.status}) ${res.body && res.body.error ? res.body.error : ''}` }
    }
    const status = action === 'approve' ? 'approved' : 'rejected'
    const request = res.body && res.body.request ? res.body.request : { id: requestId, status, note }
    try {
        await updateModDeleteThread(record, request)
    } catch (err) {
        store.setModDeleteStatus(db, requestId, status)
        console.error('[bot] 모드 삭제 스레드 갱신 실패:', err.message)
    }
    return { ok: true, message: action === 'approve' ? '모드 삭제를 승인했습니다.' : '모드 삭제를 거절했습니다.' }
}

async function createThreadForModRollback(request) {
    const embed = new EmbedBuilder()
        .setTitle('모드 롤백 승인 요청')
        .setColor(0x8e7cc3)
        .setDescription('이전 버전으로 롤백해도 되는지 확인해 주세요.')
        .addFields(
            { name: '모드', value: `${request.name || request.modId} (${request.modId})`, inline: false },
            { name: '변경', value: `${request.fromVersion || '-'} → ${request.targetVersion || '-'}`, inline: true },
            { name: '요청자', value: (request.requestedBy && request.requestedBy.name) || '-', inline: true },
            { name: '요청 시각', value: kst(request.requestedAt), inline: false },
            { name: '사유', value: request.reason || '-', inline: false }
        )
        .setFooter({ text: '승인 시 배포 버전이 변경됩니다.' })
        .setTimestamp(new Date())

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`modrollback|${request.id}|approved`)
            .setLabel('승인')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`modrollback|${request.id}|rejected`)
            .setLabel('거절')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setLabel('대시보드에서 확인')
            .setStyle(ButtonStyle.Link)
            .setURL(`${(process.env.PUBLIC_BASE_URL || 'https://eunwol.duckdns.org').replace(/\/+$/, '')}/mods`)
    )

    const thread = await modApprovalChannel.threads.create({
        name: `[모드롤백] ${request.name || request.modId} ${request.targetVersion || ''}`.slice(0, 100),
        message: { embeds: [embed], components: [row] },
        appliedTags: [modTagId(TAGS.pending)].filter(Boolean)
    })
    store.saveModRollback(db, request.id, thread.id, 'pending')
    console.log(`[bot] 모드 롤백 승인 스레드 생성: ${request.id} → ${thread.id}`)
    return thread
}

async function updateModRollbackThread(record, request) {
    const thread = await client.channels.fetch(record.thread_id)
    if (thread == null) return
    const status = request.status
    const label = modStatusLabel(status)
    const color = status === 'approved' ? 0x4caf50 : status === 'rejected' ? 0xe05252 : status === 'failed' ? 0xe0a852 : 0x8e7cc3
    const embed = new EmbedBuilder()
        .setTitle(`모드 롤백 요청 · ${label}`)
        .setColor(color)
        .setDescription(`${request.name || request.modId} ${request.fromVersion || '-'} → ${request.targetVersion || '-'}`)
        .addFields(
            { name: '요청 ID', value: request.id || '-', inline: false },
            { name: '처리자', value: (request.reviewedBy && request.reviewedBy.name) || '-', inline: true },
            { name: '사유', value: request.reason || '-', inline: false }
        )
        .setTimestamp(new Date())
    if (request.note) embed.addFields({ name: '메모', value: request.note })
    await thread.send({ embeds: [embed] })
    if (status === 'approved' || status === 'rejected') {
        const tag = modTagId(status === 'approved' ? TAGS.approved : TAGS.denied)
        if (tag) await thread.setAppliedTags([tag])
        await thread.setLocked(true)
        setTimeout(() => thread.setArchived(true).catch(() => {}), 3000)
    }
    store.setModRollbackStatus(db, request.id, status)
}

async function pollModRollbackRequests() {
    if (modRollbackPolling) return
    modRollbackPolling = true
    try {
        const requests = await backend.listModRollbackRequests()
        for (const request of requests) {
            const record = store.getModRollback(db, request.id)
            if (record == null) {
                if (request.status !== 'pending') continue
                try {
                    await createThreadForModRollback(request)
                } catch (err) {
                    console.error(`[bot] 모드 롤백 스레드 생성 실패 ${request.id}:`, err.message)
                }
                continue
            }
            if (record.status !== request.status) {
                try {
                    await updateModRollbackThread(record, request)
                } catch (err) {
                    console.error(`[bot] 모드 롤백 스레드 갱신 실패 ${request.id}:`, err.message)
                }
            }
        }
    } catch (err) {
        console.error('[bot] 모드 롤백 요청 조회 실패:', err.message)
    } finally {
        modRollbackPolling = false
    }
}

async function applyModRollbackDecision(requestId, action, actor, note) {
    const record = store.getModRollback(db, requestId)
    if (record == null) return { ok: false, message: '이 롤백 요청은 디스코드 스레드와 연결되어 있지 않습니다.' }
    if (record.status !== 'pending' && record.status !== 'failed') return { ok: false, message: '이미 처리된 롤백 요청입니다.' }
    const res = await backend.decideModRollback(requestId, action, note, actor)
    if (res.status === 409) return { ok: false, message: '이미 처리되었거나 롤백할 수 없는 상태입니다.' }
    if (res.status !== 200) {
        return { ok: false, message: `처리 실패 (${res.status}) ${res.body && res.body.error ? res.body.error : ''}` }
    }
    const status = action === 'approve' ? 'approved' : 'rejected'
    const request = res.body && res.body.request ? res.body.request : { id: requestId, status, note }
    try {
        await updateModRollbackThread(record, request)
    } catch (err) {
        store.setModRollbackStatus(db, requestId, status)
        console.error('[bot] 모드 롤백 스레드 갱신 실패:', err.message)
    }
    return { ok: true, message: action === 'approve' ? '모드 롤백을 승인했습니다.' : '모드 롤백을 거절했습니다.' }
}

async function poll() {
    if (polling) return
    polling = true
    try {
        const pending = await backend.listPending()
        for (const request of pending) {
            if (store.get(db, request.id) != null) continue
            try {
                await createThreadForRequest(request)
            } catch (err) {
                console.error(`[bot] 스레드 생성 실패 ${request.id}:`, err.message)
            }
        }
    } catch (err) {
        console.error('[bot] pending 조회 실패:', err.message)
    } finally {
        polling = false
    }
}

async function pollPurchasePosts() {
    if (purchasePolling) return
    purchasePolling = true
    try {
        const posts = await backend.listPurchasePosts()
        for (const post of posts) {
            try {
                const channel = await client.channels.fetch(String(post.channel_id))
                if (channel == null) throw new Error('채널을 찾을 수 없습니다: ' + post.channel_id)
                const name = String(post.title || '매입가').slice(0, 100)
                let payload = null
                try {
                    payload = JSON.parse(String(post.content || ''))
                } catch (_) {
                    payload = null
                }
                const embeds = payload && Array.isArray(payload.embeds) ? payload.embeds : []
                const header = payload && typeof payload.header === 'string' ? payload.header : ''
                const firstEmbeds = embeds.slice(0, 10)
                const firstMessage = { content: header || (embeds.length === 0 ? String(post.content || '').slice(0, 2000) : '') }
                if (firstEmbeds.length > 0) firstMessage.embeds = firstEmbeds

                let thread
                if (channel.type === ChannelType.GuildForum) {
                    thread = await channel.threads.create({
                        name,
                        message: firstMessage
                    })
                } else if (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement) {
                    thread = await channel.threads.create({
                        name,
                        auto_archive_duration: 10080,
                        type: ChannelType.PublicThread,
                        reason: '직업 상점 매입가 업데이트'
                    })
                    await thread.send(firstMessage)
                } else {
                    throw new Error('지원하지 않는 채널 형식입니다: ' + channel.type)
                }
                for (let i = 10; i < embeds.length; i += 10) {
                    await thread.send({ embeds: embeds.slice(i, i + 10) })
                }
                await backend.updatePurchasePost(post.id, 'sent', thread.id, null)
                console.log(`[bot] 매입가 게시 생성: ${post.job_id} → ${thread.id} (${embeds.length}개 항목)`)
            } catch (err) {
                console.error(`[bot] 매입가 전송 실패 ${post.id}:`, err.message)
                await backend.updatePurchasePost(post.id, 'failed', null, err.message).catch(() => {})
            }
        }
    } catch (err) {
        console.error('[bot] 매입가 큐 조회 실패:', err.message)
    } finally {
        purchasePolling = false
    }
}

// -----------------------------------------------------------------------------
// 결정 처리
// -----------------------------------------------------------------------------

async function applyDecision(requestId, decision, actor, note) {
    const record = store.get(db, requestId)
    if (record == null) {
        return { ok: false, message: '이 요청은 디스코드 스레드와 연결되어 있지 않습니다.' }
    }
    if (record.status !== 'pending' && record.status !== 'held') {
        return { ok: false, message: '이미 처리된 요청입니다.' }
    }

    const res = await backend.decide(requestId, decision, note, actor)
    if (res.status === 409) {
        store.setStatus(db, requestId, decision)
        return { ok: false, message: '이미 처리된 요청입니다.' }
    }
    if (res.status !== 200) {
        return {
            ok: false,
            message: `처리 실패 (${res.status}) ${res.body && res.body.error ? res.body.error.message : ''}`
        }
    }

    store.setStatus(db, requestId, decision)

    try {
        const thread = await client.channels.fetch(record.thread_id)
        const embed = decisionEmbed(record, decision, actor, note)
        await thread.send({ embeds: [embed] })
        const tag = tagId(TAGS[decision] || TAGS.done)
        if (tag) await thread.setAppliedTags([tag])
        await thread.setLocked(true)
        setTimeout(() => {
            thread.setArchived(true).catch(() => {})
        }, 3000)
    } catch (err) {
        console.error('[bot] 스레드 갱신 실패:', err.message)
    }

    return { ok: true, message: `${decision === 'approved' ? '승인' : decision === 'denied' ? '거절' : '보류'} 처리했습니다.` }
}

async function syncDashboardDecisions() {
    try {
        const res = await backend.request('GET', '/v1/admin/audit?limit=50')
        if (res.status !== 200 || res.body == null) return
        const rows = res.body.audit || []

        for (const row of rows) {
            if (!row.action || !row.action.startsWith('approval_')) continue

            let payload = {}
            try {
                payload = JSON.parse(row.payload_json || '{}')
            } catch (_) {
                payload = {}
            }
            if (payload.source !== 'dashboard' || !payload.requestId) continue

            const record = store.get(db, payload.requestId)
            if (record == null) continue
            if (record.status !== 'pending' && record.status !== 'held') continue

            const decision = row.action.replace('approval_', '')
            const label = decision === 'approved' ? '승인' : decision === 'denied' ? '거절' : '보류'

            try {
                const thread = await client.channels.fetch(record.thread_id)
                await thread.send(
                    `- 대시보드에서 ${label}됨\n처리자: ${row.actor || '알 수 없음'}\n시각: ${kst(row.created_at)}`
                )
                const tag = tagId(TAGS[decision] || TAGS.done)
                if (tag) await thread.setAppliedTags([tag])
                await thread.setLocked(true)
                setTimeout(() => {
                    thread.setArchived(true).catch(() => {})
                }, 3000)
            } catch (err) {
                console.error('[bot] 대시보드 결정 스레드 갱신 실패:', err.message)
            }

            store.setStatus(db, payload.requestId, decision)
            console.log(`[bot] 대시보드 결정 반영: ${payload.requestId} ${decision} by ${row.actor}`)
        }
    } catch (err) {
        console.error('[bot] audit 조회 실패:', err.message)
    }
}

function exileColor(remaining) {
    if (remaining <= 3) return 0xe74c3c
    if (remaining <= 6) return 0xe67e22
    if (remaining <= 9) return 0xf1c40f
    return 0xffffff
}

function exileDot(remaining) {
    if (remaining <= 3) return '🔴'
    if (remaining <= 6) return '🟠'
    if (remaining <= 9) return '🟡'
    return '⚪'
}

async function sendInactivityReport() {
    if (!config.reportChannelId) return
    try {
        const res = await backend.request('GET', '/v1/admin/inactivity')
        if (res.status !== 200 || res.body == null) return

        const data = res.body
        const users = Array.isArray(data.users) ? data.users : []
        if (users.length === 0) {
            console.log('[bot] 미접 인원 없음')
            store.setMeta(db, 'last_report', kstDayKey())
            return
        }

        const embeds = users.slice(0, 40).map((user) => {
            const color = exileColor(user.remaining)

            return new EmbedBuilder()
                .setTitle(user.nickname)
                .setColor(color)
                .setThumbnail(`https://mc-heads.net/avatar/${encodeURIComponent(user.nickname)}/128`)
                .addFields(
                    { name: '닉네임 / UUID', value: `${user.nickname}\n${user.uuid}`, inline: false },
                    { name: '마지막 접속', value: kst(user.last_seen_at), inline: true },
                    { name: '미접', value: `${user.days}일`, inline: true },
                    { name: '추방까지', value: user.remaining > 0 ? `${exileDot(user.remaining)} ${user.remaining}일 남음` : '🔴 추방 기준 도달', inline: true },
                    { name: '숙련도', value: user.skill ? `${user.skill.job} Lv.${user.skill.level}` : '수집 준비 중', inline: true }
                )
                .setFooter({ text: `추방 기준 ${data.exileDays || 14}일` })
        })

        const channel = await client.channels.fetch(config.reportChannelId)
        const isForum = channel.type === ChannelType.GuildForum
        const title = `[미접] ${kstDayKey()} · ${users.length}명`

        let target = channel
        if (isForum) {
            target = await channel.threads.create({
                name: title,
                message: { embeds: embeds.slice(0, 10) }
            })
        } else {
            await channel.send({ embeds: embeds.slice(0, 10) })
        }

        for (let i = 10; i < embeds.length; i += 10) {
            await target.send({ embeds: embeds.slice(i, i + 10) })
        }

        store.setMeta(db, 'last_report', kstDayKey())
        console.log(`[bot] 미접 리포트 전송 (${users.length}명)`)
    } catch (err) {
        console.error('[bot] 미접 리포트 실패:', err.message)
    }
}

function kstDayKey() {
    return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function kstHourMinute() {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000)
    return { hour: d.getUTCHours(), minute: d.getUTCMinutes() }
}

function scheduleInactivityReport() {
    setInterval(async () => {
        if (!config.reportChannelId) return
        const { hour, minute } = kstHourMinute()
        const key = kstDayKey()
        if (hour === config.reportHourKst && minute < 10 && store.getMeta(db, 'last_report') !== key) {
            await sendInactivityReport()
        }
    }, 60 * 1000)
}

// -----------------------------------------------------------------------------
// 이벤트
// -----------------------------------------------------------------------------

function extractMcNickname(displayName) {
    const name = String(displayName || '')
    const idx = name.lastIndexOf('-')
    let tail = idx >= 0 ? name.slice(idx + 1) : name
    tail = tail.replace(/[\[\](){}]/g, ' ').trim()
    const token = tail.split(/\s+/).filter(Boolean).pop()
    return token || name
}

async function syncDiscordMembers(readyClient) {
    if (!config.mainDbPath) return
    try {
        const guild = await readyClient.guilds.fetch(config.guildId)
        const members = await guild.members.fetch()
        const { DatabaseSync } = require('node:sqlite')
        const db = new DatabaseSync(config.mainDbPath)
        db.exec('CREATE TABLE IF NOT EXISTS discord_members (discord_id TEXT PRIMARY KEY, username TEXT, display_name TEXT, mc_nickname TEXT, updated_at TEXT NOT NULL)')
        const stmt = db.prepare('INSERT OR REPLACE INTO discord_members (discord_id, username, display_name, mc_nickname, updated_at) VALUES (?, ?, ?, ?, ?)')
        const now = new Date().toISOString()
        let count = 0
        for (const member of members.values()) {
            stmt.run(member.id, member.user.username, member.displayName || member.user.globalName || member.user.username, extractMcNickname(member.displayName || member.user.globalName || member.user.username), now)
            count += 1
        }
        db.close()
        console.log('[bot] 디스코드 멤버 동기화:', count)
    } catch (err) {
        console.error('[bot] 디스코드 멤버 동기화 실패:', err.message)
    }
}

const SECURITY_LABELS = {
    token_invalid: '토큰 위조/만료 의심',
    token_mismatch: '토큰 닉네임 불일치',
    launcher_auth_failed: '런처 인증 실패',
    banned_access: '밴 계정 접근',
    mod_refresh_failed: '토큰 갱신 실패',
    legacy_token: '레거시 토큰',
    http_scan: 'HTTP 스캔/프로빙',
    ssh_bruteforce: 'SSH 브루트포스',
    secure_mods_unavailable: '보안 모드 로드 실패',
    outdated_launcher: '구버전 런처',
    heartbeat_ip_mismatch: '하트비트 IP 불일치',
    multi_account: '다중 계정 의심',
    ban_evasion: '밴 우회 의심',
    brute_force: '반복 인증 실패',
    integrity_failed: '모드 무결성 실패',
    distribution_suspect: '유포 의심',
    refresh_invalid: '토큰 갱신 실패',
    refresh_duplicate: '중복 갱신 요청',
    token_replay: '토큰 재사용 의심',
    session_inactive: '런처 세션 종료'
}

function maskSecurityIp(ip) {
    if (!ip) return '-'
    const parts = String(ip).split('.')
    if (parts.length === 4) return parts.slice(0, 3).join('.') + '.*'
    return String(ip)
}

const SILENT_SECURITY_KINDS = new Set(['session_inactive', 'mod_api_token_invalid'])

async function pollSecurityEvents() {
    try {
        const res = await fetch(config.backendUrl + '/v1/admin/security?notified=0&limit=200', {
            headers: { Authorization: 'Bearer ' + config.adminKey }
        })
        if (!res.ok) return
        const data = await res.json()
        const ids = []
        const groups = new Map()
        for (const ev of data.events || []) {
            if (forumChannel == null) break
            if (SILENT_SECURITY_KINDS.has(ev.kind)) {
                // 세션 수명주기 이벤트는 대시보드에만 남기고 디스코드 스레드는 만들지 않는다.
                ids.push(ev.id)
                continue
            }
            const key = `${ev.kind}|${ev.uuid || ev.nickname || ev.ip || 'unknown'}`
            if (!groups.has(key)) groups.set(key, { first: ev, count: 0, ids: [] })
            const group = groups.get(key)
            group.count += 1
            group.ids.push(ev.id)
        }

        let created = 0
        for (const group of groups.values()) {
            if (forumChannel == null || created >= 10) break
            const ev = group.first
            let detail = {}
            try { detail = JSON.parse(ev.detail_json || '{}') } catch (_) {}
            const label = SECURITY_LABELS[ev.kind] || ev.kind
            const embed = new EmbedBuilder()
                .setTitle('보안 경보 · ' + label)
                .setColor(ev.severity === 'high' ? 0xe5484d : 0xf0a000)
                .addFields(
                    { name: '닉네임', value: ev.nickname || '-', inline: true },
                    { name: 'UUID', value: ev.uuid || '-', inline: true },
                    { name: 'IP', value: maskSecurityIp(ev.ip), inline: true },
                    { name: '유형', value: label, inline: true },
                    { name: '심각도', value: ev.severity || '-', inline: true },
                    { name: '시각', value: new Date(ev.created_at).toISOString(), inline: false },
                    { name: '상세', value: JSON.stringify(detail).slice(0, 900) }
                )
                .setTimestamp(new Date(ev.created_at))
            if (group.count > 1) {
                embed.addFields({ name: '반복', value: `${group.count}건을 1건으로 묶음`, inline: true })
            }
            await forumChannel.threads.create({
                name: ('[보안] ' + label + ' - ' + (ev.nickname || '알 수 없음')).slice(0, 90),
                message: { embeds: [embed] }
            })
            ids.push(...group.ids)
            created += 1
        }
        if (ids.length > 0) {
            await fetch(config.backendUrl + '/v1/admin/security/notified', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + config.adminKey, 'content-type': 'application/json' },
                body: JSON.stringify({ ids })
            })
        }
    } catch (err) {
        console.error('[bot] security poll failed:', err.message)
    }
}

client.once(Events.ClientReady, async (readyClient) => {
    console.log(`[bot] 로그인: ${readyClient.user.tag}`)

    try {
        const channel = await readyClient.channels.fetch(config.forumChannelId)
        if (channel == null || channel.type !== ChannelType.GuildForum) {
            console.error('[bot] FORUM_CHANNEL_ID 가 포럼 채널이 아닙니다.')
            process.exit(1)
        }
        forumChannel = channel
        const modChannel = await readyClient.channels.fetch(config.modApprovalChannelId)
        if (modChannel == null || modChannel.type !== ChannelType.GuildForum) {
            console.error('[bot] MOD_APPROVAL_CHANNEL_ID 가 포럼 채널이 아닙니다.')
            process.exit(1)
        }
        modApprovalChannel = modChannel
        await ensureTags()
        await syncDiscordMembers(readyClient)
        setInterval(() => syncDiscordMembers(readyClient), 30 * 60 * 1000)
        await pollSecurityEvents()
        setInterval(pollSecurityEvents, 60 * 1000)
    } catch (err) {
        console.error('[bot] 포럼 채널 초기화 실패:', err.message)
        process.exit(1)
    }

    readyClient.user.setPresence({
        activities: [{ name: '마을 승인 대기', type: 3 }],
        status: 'online'
    })

    await poll()
    pollTimer = setInterval(poll, config.pollMs)

    await pollPurchasePosts()
    setInterval(pollPurchasePosts, 10000)

    await pollModRequests()
    setInterval(pollModRequests, 10000)

    await pollModDeleteRequests()
    setInterval(pollModDeleteRequests, 10000)

    await pollModRollbackRequests()
    setInterval(pollModRollbackRequests, 10000)

    await syncDashboardDecisions()
    setInterval(syncDashboardDecisions, 15000)

    scheduleInactivityReport()

    // 최초 1회 리포트 전송
    if (config.reportChannelId && store.getMeta(db, 'last_report') === null) {
        await sendInactivityReport()
    }
})

client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isButton()) return
    if (interaction.customId.startsWith('modrollback|')) {
        if (!isAdmin(interaction.member)) {
            await interaction.reply({ content: '처리 권한이 없습니다.', flags: MessageFlags.Ephemeral })
            return
        }
        const [, requestId, action] = interaction.customId.split('|')
        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
        try {
            const result = await applyModRollbackDecision(
                requestId,
                action === 'approved' ? 'approve' : 'reject',
                `${interaction.user.tag} (${interaction.user.id})`,
                null
            )
            await interaction.editReply(result.message)
        } catch (err) {
            console.error('[bot] 모드 롤백 버튼 처리 실패:', err)
            await interaction.editReply('처리 중 오류가 발생했습니다.')
        }
        return
    }
    if (interaction.customId.startsWith('moddel|')) {
        if (!isAdmin(interaction.member)) {
            await interaction.reply({ content: '처리 권한이 없습니다.', flags: MessageFlags.Ephemeral })
            return
        }
        const [, requestId, action] = interaction.customId.split('|')
        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
        try {
            const result = await applyModDeleteDecision(
                requestId,
                action === 'approved' ? 'approve' : 'reject',
                `${interaction.user.tag} (${interaction.user.id})`,
                null
            )
            await interaction.editReply(result.message)
        } catch (err) {
            console.error('[bot] 모드 삭제 버튼 처리 실패:', err)
            await interaction.editReply('처리 중 오류가 발생했습니다.')
        }
        return
    }
    if (interaction.customId.startsWith('moddec|')) {
        if (!isAdmin(interaction.member)) {
            await interaction.reply({ content: '처리 권한이 없습니다.', flags: MessageFlags.Ephemeral })
            return
        }
        const [, submissionId, action] = interaction.customId.split('|')
        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
        try {
            const result = await applyModDecision(
                submissionId,
                action === 'approved' ? 'approve' : 'reject',
                `${interaction.user.tag} (${interaction.user.id})`,
                null
            )
            await interaction.editReply(result.message)
        } catch (err) {
            console.error('[bot] 모드 버튼 처리 실패:', err)
            await interaction.editReply('처리 중 오류가 발생했습니다.')
        }
        return
    }
    if (!interaction.customId.startsWith('dec|')) return

    if (!isAdmin(interaction.member)) {
        await interaction.reply({ content: '처리 권한이 없습니다.', flags: MessageFlags.Ephemeral })
        return
    }

    const [, requestId, decision] = interaction.customId.split('|')
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    try {
        const result = await applyDecision(requestId, decision, `${interaction.user.tag} (${interaction.user.id})`, null)
        await interaction.editReply(result.message)
    } catch (err) {
        console.error('[bot] 버튼 처리 실패:', err)
        await interaction.editReply('처리 중 오류가 발생했습니다.')
    }
})

client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot) return
    if (!message.channel.isThread()) return
    if (message.channel.parentId !== config.forumChannelId && message.channel.parentId !== config.modApprovalChannelId) return
    if (!isAdmin(message.member)) return

    const modRollbackRecord = store.getModRollbackByThread(db, message.channel.id)
    if (modRollbackRecord != null) {
        const rollbackMatch = /^(승인|거절)\s*([\s\S]*)$/.exec(message.content.trim())
        if (rollbackMatch == null) return
        const action = rollbackMatch[1] === '승인' ? 'approve' : 'reject'
        try {
            const result = await applyModRollbackDecision(modRollbackRecord.request_id, action, `${message.author.tag} (${message.author.id})`, rollbackMatch[2].trim() || null)
            await message.reply(result.message)
        } catch (err) {
            console.error('[bot] 모드 롤백 댓글 처리 실패:', err)
            await message.reply('처리 중 오류가 발생했습니다.')
        }
        return
    }

    const modDeleteRecord = store.getModDeleteByThread(db, message.channel.id)
    if (modDeleteRecord != null) {
        const deleteMatch = /^(승인|거절)\s*([\s\S]*)$/.exec(message.content.trim())
        if (deleteMatch == null) return
        const action = deleteMatch[1] === '승인' ? 'approve' : 'reject'
        try {
            const result = await applyModDeleteDecision(modDeleteRecord.request_id, action, `${message.author.tag} (${message.author.id})`, deleteMatch[2].trim() || null)
            await message.reply(result.message)
        } catch (err) {
            console.error('[bot] 모드 삭제 댓글 처리 실패:', err)
            await message.reply('처리 중 오류가 발생했습니다.')
        }
        return
    }

    const modRecord = store.getModByThread(db, message.channel.id)
    if (modRecord != null) {
        const modMatch = /^(승인|거절)\s*([\s\S]*)$/.exec(message.content.trim())
        if (modMatch == null) return
        const action = modMatch[1] === '승인' ? 'approve' : 'reject'
        try {
            const result = await applyModDecision(modRecord.submission_id, action, `${message.author.tag} (${message.author.id})`, modMatch[2].trim() || null)
            await message.reply(result.message)
        } catch (err) {
            console.error('[bot] 모드 댓글 처리 실패:', err)
            await message.reply('처리 중 오류가 발생했습니다.')
        }
        return
    }

    const record = store.getByThread(db, message.channel.id)
    if (record == null) return

    const match = /^(승인|거절|보류)\s*([\s\S]*)$/.exec(message.content.trim())
    if (match == null) return

    const decision = match[1] === '승인' ? 'approved' : match[1] === '거절' ? 'denied' : 'held'
    const note = match[2].trim() || null

    try {
        const result = await applyDecision(record.request_id, decision, `${message.author.tag} (${message.author.id})`, note)
        await message.reply(result.message)
    } catch (err) {
        console.error('[bot] 댓글 처리 실패:', err)
        await message.reply('처리 중 오류가 발생했습니다.')
    }
})

client.on(Events.Error, (err) => {
    console.error('[bot] 클라이언트 오류:', err.message)
})

process.on('SIGINT', () => {
    if (pollTimer) clearInterval(pollTimer)
    client.destroy()
    process.exit(0)
})

client.login(config.token).catch((err) => {
    console.error('[bot] 로그인 실패:', err.message)
    process.exit(1)
})
