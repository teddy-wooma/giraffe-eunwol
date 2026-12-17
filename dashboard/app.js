'use strict'

const state = { tab: 'online', me: null, gMessages: [], gHasMore: false, gOldestId: null, gLoading: false, purchaseJob: 'all', purchaseData: null, purchaseChanges: {}, marketShops: [], marketTimer: null, marketLoading: false }

function $(id) { return document.getElementById(id) }

function toast(message) {
    const el = $('toast')
    el.textContent = message
    el.classList.remove('hidden')
    clearTimeout(toast._timer)
    toast._timer = setTimeout(() => el.classList.add('hidden'), 2600)
}

async function api(path, options = {}) {
    const res = await fetch(path, {
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        ...options
    })
    if (res.status === 401) {
        window.location.href = '/auth/discord'
        throw new Error('unauthorized')
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`)
    }
    return data
}

function fmtClock(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0))
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const sec = s % 60
    return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':')
}

function fmtTime(iso) {
    if (!iso) return '-'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul',
        month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d)
}

function fmtDuration(seconds) {
    const s = Number(seconds || 0)
    if (s <= 0) return '-'
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    if (h > 0) return `${h}시간 ${m}분`
    return `${m}분`
}

function esc(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

function escAttr(value) {
    return esc(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function exileInfo(lastSeen) {
    if (!lastSeen) return null
    const seen = Date.parse(lastSeen)
    if (Number.isNaN(seen)) return null
    const days = Math.max(0, Math.floor((Date.now() - seen) / 86400000))
    const remaining = Math.max(0, 14 - days)
    const cls = remaining <= 3 ? 'exile-red' : remaining <= 6 ? 'exile-orange' : remaining <= 9 ? 'exile-yellow' : 'exile-white'
    const dot = remaining <= 3 ? '🔴' : remaining <= 6 ? '🟠' : remaining <= 9 ? '🟡' : '⚪'
    return { days, remaining, cls, dot }
}

function exileCell(lastSeen) {
    const info = exileInfo(lastSeen)
    if (info == null) return '<span class="muted">-</span>'
    const label = info.remaining > 0 ? `${info.remaining}일 남음` : '추방 기준 도달'
    return `<span class="${info.cls}">${info.dot} ${label}</span>`
}

const ACTION_LABELS = {
    security_token_invalid: '보안 · 토큰 위조 의심',
    security_token_mismatch: '보안 · 닉네임 불일치',
    security_launcher_auth_failed: '보안 · 런처 인증 실패',
    security_banned_access: '보안 · 밴 계정 접근',
    security_mod_refresh_failed: '보안 · 토큰 갱신 실패',
    security_refresh_invalid: '보안 · 토큰 갱신 실패',
    security_refresh_duplicate: '보안 · 중복 갱신 요청',
    security_token_replay: '보안 · 토큰 재사용 의심',
    security_session_inactive: '보안 · 런처 세션 종료',
    security_legacy_token: '보안 · 레거시 토큰',
    security_http_scan: '보안 · HTTP 스캔/프로빙',
    security_ssh_bruteforce: '보안 · SSH 브루트포스',
    security_secure_mods_unavailable: '보안 · 보안 모드 로드 실패',
    security_outdated_launcher: '보안 · 구버전 런처',
    security_heartbeat_ip_mismatch: '보안 · 하트비트 IP 불일치',
    security_multi_account: '보안 · 다중 계정 의심',
    security_ban_evasion: '보안 · 밴 우회 의심',
    security_integrity_failed: '보안 · 모드 무결성 실패',
    security_distribution_suspect: '보안 · 유포 의심',
    security_brute_force: '보안 · 반복 인증 실패',
    security_ack: '보안 · 확인 처리',
    user_created: '마을원 등록',
    approval_requested: '승인 요청',
    approval_approved: '승인',
    approval_denied: '거절',
    approval_pending: '보류',
    launcher_session_start: '런처 시작',
    launcher_session_end: '런처 종료',
    ban: '밴',
    unban: '밴 해제',
    user_deleted: '마을원 삭제',
    dashboard_visit: '대시보드 방문',
    dashboard_access: '대시보드 접속',
    dashboard_login: '관리자 로그인',
    dashboard_login_attempt: '로그인 시도',
    dashboard_login_denied: '로그인 거부',
    ip_blocked: 'IP 차단',
    blocked_request: '차단 IP 접근',
    unblock_ip: 'IP 차단 해제'
}

function actionLabel(action) {
    return ACTION_LABELS[action] || action
}

function daysSince(iso) {
    if (!iso) return null
    const t = Date.parse(iso)
    if (Number.isNaN(t)) return null
    return Math.max(0, Math.floor((Date.now() - t) / 86400000))
}

function daysChip(iso) {
    const days = daysSince(iso)
    if (days == null) return '<span class="muted">-</span>'
    const cls = days >= 30 ? 'danger' : days >= 14 ? 'warn' : ''
    const label = days === 0 ? '오늘' : `${days}일`
    return `<span class="${cls}">${label}</span>`
}

function statusChip(status) {
    const label = status === 'approved' ? '승인' : status === 'pending' ? '대기' : status === 'banned' ? '밴' : status
    return `<span class="chip ${esc(status)}">${esc(label)}</span>`
}

// ---------------------------------------------------------------------
// 데이터 로드
// ---------------------------------------------------------------------

function avatarUrl(id, hash) {
    if (hash) return `https://cdn.discordapp.com/avatars/${id}/${hash}.png?size=32`
    const index = Number(BigInt(id) >> 22n) % 6
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`
}

function renderAdmins(list) {
    const el = $('adminPresence')
    if (!el) return
    if (!list || list.length === 0) {
        el.innerHTML = ''
        return
    }
    el.innerHTML = list.map((a) => `<img class="presence-avatar" src="${avatarUrl(a.discord_id, a.avatar)}" title="${esc(a.name)}" alt="">`).join('')
        + `<span class="presence-count">관리자 ${list.length}명</span>`
}

async function sendPresence() {
    try {
        const d = await api('/api/presence', { method: 'POST', body: JSON.stringify({}) })
        renderAdmins(d.online)
    } catch (err) {
        console.error('presence 실패', err.message)
    }
}

async function loadMe() {
    const data = await api('/api/me')
    state.me = data.user
    $('meName').textContent = data.user.name
    applyPrivateTabs(!!data.user.privateTabs)
}

function applyPrivateTabs(allowed) {
    for (const tab of ['groups', 'whispers']) {
        const button = document.querySelector(`.tab[data-tab="${tab}"]`)
        if (!button) continue
        button.classList.toggle('hidden', !allowed)
        if (!allowed) button.remove()
    }
    if (!allowed && (state.tab === 'groups' || state.tab === 'whispers')) {
        switchTab('online')
    }
}

async function loadOverview() {
    const d = await api('/api/overview')
    $('cOnline').textContent = d.online
    $('cInGame').textContent = d.inGame
    $('cPending').textContent = d.pending
    $('cBanned').textContent = d.banned
    $('cToday').textContent = d.todayUnique
    $('cTotal').textContent = d.totalUsers

    const badge = $('pendingBadge')
    if (d.pending > 0) {
        badge.textContent = d.pending
        badge.classList.remove('hidden')
    } else {
        badge.classList.add('hidden')
    }

    const modBadge = $('modDeployBadge')
    if (modBadge) {
        if (d.modPending > 0) {
            modBadge.textContent = d.modPending
            modBadge.classList.remove('hidden')
        } else {
            modBadge.classList.add('hidden')
        }
    }
}

async function loadOnline() {
    const d = await api('/api/online')
    const body = $('onlineBody')
    $('onlineUpdated').textContent = `갱신 ${fmtTime(new Date().toISOString())}`

    if (!d.online.length) {
        body.innerHTML = '<tr><td colspan="10" class="empty">현재 접속자가 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.online.map((row) => {
        const hud = row.hud || {}
        const job = hud.job || {}
        const levelText = job.name
            ? `${esc(job.name)} Lv.${job.level != null ? job.level : '-'} (${job.xp != null ? job.xp : 0}/${job.xpMax != null ? job.xpMax : 0})`
            : '-'
        const pair = (s) => s && (s.value != null || s.max != null) ? `${s.value != null ? s.value : '-'}/${s.max != null ? s.max : '-'}` : '-'
        const stats = [
            ['체', hud.health], ['방', hud.armor], ['허', hud.hunger], ['갈', hud.thirst]
        ].map(([label, value]) => pair(value) !== '-' ? `${label} ${pair(value)}` : null).filter(Boolean).join(' · ')
        const manaText = pair(hud.mana)
        const currencyText = Array.isArray(hud.currencies) && hud.currencies.length
            ? hud.currencies.map((c) => `${esc(c.name || c.id || '?')} ${c.amount != null ? c.amount : '-'}`).join(' · ')
            : '-'
        return `
        <tr class="clickable" data-uuid="${esc(row.uuid)}">
            <td>${esc(row.nickname)}</td>
            <td>${esc(row.server_address || '-')}</td>
            <td class="mono">${esc((row.dimension || '-').replace('minecraft:', ''))}</td>
            <td>${fmtDuration(row.play_seconds)}</td>
            <td>${fmtDuration(row.afk_seconds)}</td>
            <td>${levelText}</td>
            <td class="hud-stats">${stats || '-'}</td>
            <td>${manaText}</td>
            <td class="hud-currency">${currencyText}</td>
            <td>${fmtTime(row.joined_at)}</td>
        </tr>`
    }).join('')
}

async function loadPending() {
    const d = await api('/api/pending')
    const body = $('pendingBody')
    if (!d.pending.length) {
        body.innerHTML = '<tr><td colspan="5" class="empty">대기 중인 요청이 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.pending.map((row) => {
        const held = row.status === 'held'
        return `
        <tr>
            <td class="mono">${esc(row.id)} ${held ? '<span class="chip pending">보류</span>' : ''}</td>
            <td>${esc(row.nickname || '-')}</td>
            <td class="mono">${esc(row.uuid)}</td>
            <td>${fmtTime(row.requested_at)}</td>
            <td>
                <button class="action primary" data-action="decide" data-id="${esc(row.id)}" data-decision="approved">승인</button>
                <button class="action danger" data-action="decide" data-id="${esc(row.id)}" data-decision="denied">거절</button>
                ${held ? '' : `<button class="action" data-action="decide" data-id="${esc(row.id)}" data-decision="held">보류</button>`}
            </td>
        </tr>`
    }).join('')
}

async function loadBanned() {
    const d = await api('/api/banned')
    const body = $('bannedBody')
    if (!d.banned.length) {
        body.innerHTML = '<tr><td colspan="4" class="empty">밴된 마을원이 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.banned.map((row) => `
        <tr>
            <td>${esc(row.nickname)}</td>
            <td class="mono">${esc(row.uuid)}</td>
            <td>${esc(row.reason || '-')}</td>
            <td><button class="action" data-action="unban" data-uuid="${esc(row.uuid)}">해제</button></td>
        </tr>`).join('')
}

async function loadUsers(q = '') {
    const d = await api('/api/users?q=' + encodeURIComponent(q))
    const body = $('usersBody')
    if (!d.users.length) {
        body.innerHTML = '<tr><td colspan="9" class="empty">마을원이 없습니다.</td></tr>'
        return
    }

    const byUuid = new Map(d.users.map((u) => [u.uuid, u]))
    const altsByParent = new Map()
    for (const u of d.users) {
        if (!u.parent_uuid) continue
        if (!byUuid.has(u.parent_uuid)) continue
        if (!altsByParent.has(u.parent_uuid)) altsByParent.set(u.parent_uuid, [])
        altsByParent.get(u.parent_uuid).push(u)
    }

    function rowHtml(row, isAlt) {
        const indent = isAlt ? ' alt-row' : ''
        const discordLabel = isAlt ? (row.parent_alt_discord || '') : (row.discord_name || '')
        const tip = '디스코드 별명: ' + (discordLabel || '없음')
        const firstTd = isAlt
            ? '<td class="alt-cell" title="' + esc(tip) + '"><img class="avatar" src="https://mc-heads.net/avatar/' + encodeURIComponent(row.nickname) + '/32" alt="">' + esc(row.nickname) + '</td>'
            : '<td title="' + esc(tip) + '"><img class="avatar" src="https://mc-heads.net/avatar/' + encodeURIComponent(row.nickname) + '/32" alt="">' + esc(row.nickname) + '</td>'
        return `
        <tr class="user-row${indent} clickable" data-uuid="${esc(row.uuid)}" data-nickname="${esc(row.nickname)}"
            data-alt="${esc(row.alt_nickname || '')}" data-alt-uuid="${esc(row.alt_uuid || '')}"
            data-parent-uuid="${esc(row.parent_uuid || '')}">
            ${firstTd}
            <td class="mono uuid-cell" title="${esc(row.uuid)}">${esc(row.uuid)}</td>
            <td>${statusChip(row.status)}</td>
            <td>${daysChip(row.last_seen_at)}</td>
            <td>${exileCell(row.last_seen_at)}</td>
            <td>${fmtDuration(row.total_play)}</td>
            <td>${row.session_count}</td>
            <td>${fmtTime(row.last_seen_at)}</td>
            <td>
                ${row.status === 'banned'
                    ? `<button class="action" data-action="unban" data-uuid="${esc(row.uuid)}">해제</button>`
                    : `<button class="action danger" data-action="ban" data-uuid="${esc(row.uuid)}">밴</button>`}
                ${isAlt ? `<button class="action" data-action="edit-alt-discord" data-parent="${esc(row.parent_uuid)}" data-name="${esc(row.nickname)}" data-discord="${esc(row.parent_alt_discord || '')}">수정</button>` : ''}
                <button class="action danger" data-action="delete" data-uuid="${esc(row.uuid)}" data-name="${esc(row.nickname)}">삭제</button>
            </td>
        </tr>`
    }

    const rendered = new Set()
    const html = []
    for (const row of d.users) {
        if (rendered.has(row.uuid)) continue
        // 부계정은 본계정 아래에서만 렌더링한다.
        if (row.parent_uuid && byUuid.has(row.parent_uuid)) continue
        rendered.add(row.uuid)
        html.push(rowHtml(row, false))
        for (const alt of (altsByParent.get(row.uuid) || [])) {
            if (rendered.has(alt.uuid)) continue
            rendered.add(alt.uuid)
            html.push(rowHtml(alt, true))
        }
    }
    // 필터로 본계정이 빠진 경우 부계정만 최상위로 표시
    for (const row of d.users) {
        if (!rendered.has(row.uuid)) html.push(rowHtml(row, false))
    }
    body.innerHTML = html.join('')

    body.querySelectorAll('.user-row').forEach((el) => {
        el.addEventListener('contextmenu', (ev) => {
            ev.preventDefault()
            if (el.dataset.parentUuid) {
                showAltRowMenu(ev, el.dataset.parentUuid, el.dataset.nickname)
            } else {
                showUserContextMenu(ev, el.dataset.uuid, el.dataset.nickname, el.dataset.alt || '')
            }
        })
    })
}

function closeUserContextMenu() {
    const old = document.getElementById('userCtxMenu')
    if (old) old.remove()
}

function showAltRowMenu(ev, parentUuid, nickname) {
    closeUserContextMenu()
    const menu = document.createElement('div')
    menu.id = 'userCtxMenu'
    menu.className = 'ctx-menu'
    menu.style.left = ev.clientX + 'px'
    menu.style.top = ev.clientY + 'px'

    const title = document.createElement('div')
    title.className = 'ctx-title'
    title.textContent = '부계정 · ' + nickname
    menu.appendChild(title)

    const remove = document.createElement('button')
    remove.className = 'ctx-item danger'
    remove.textContent = '부계정 연결 해제'
    remove.addEventListener('click', async () => {
        closeUserContextMenu()
        if (!confirm(nickname + ' 님의 부계정 연결을 해제할까요?')) return
        try {
            await api('/api/users/' + encodeURIComponent(parentUuid) + '/alt', { method: 'DELETE' })
            await loadUsers($('userSearch').value)
        } catch (err) {
            alert('해제 실패: ' + (err.message || err))
        }
    })
    menu.appendChild(remove)

    menu.addEventListener('click', (e) => e.stopPropagation())
    menu.addEventListener('contextmenu', (e) => e.stopPropagation())
    document.body.appendChild(menu)
    setTimeout(() => {
        document.addEventListener('click', closeUserContextMenu, { once: true })
        document.addEventListener('contextmenu', closeUserContextMenu, { once: true })
    }, 0)
}

function showUserContextMenu(ev, uuid, nickname, alt) {
    closeUserContextMenu()
    const menu = document.createElement('div')
    menu.id = 'userCtxMenu'
    menu.className = 'ctx-menu'
    menu.style.left = ev.clientX + 'px'
    menu.style.top = ev.clientY + 'px'

    const title = document.createElement('div')
    title.className = 'ctx-title'
    title.textContent = nickname
    menu.appendChild(title)

    if (alt) {
        const change = document.createElement('button')
        change.className = 'ctx-item'
        change.textContent = '부계정 변경'
        change.addEventListener('click', () => showAltCandidates(menu, uuid, nickname))
        menu.appendChild(change)

        const remove = document.createElement('button')
        remove.className = 'ctx-item danger'
        remove.textContent = '부계정 연결 해제'
        remove.addEventListener('click', async () => {
            closeUserContextMenu()
            if (!confirm(nickname + ' 님의 부계정 연결을 해제할까요?')) return
            try {
                await api('/api/users/' + encodeURIComponent(uuid) + '/alt', { method: 'DELETE' })
                await loadUsers($('userSearch').value)
            } catch (err) {
                alert('해제 실패: ' + (err.message || err))
            }
        })
        menu.appendChild(remove)
    } else {
        const add = document.createElement('button')
        add.className = 'ctx-item'
        add.textContent = '부계정 등록'
        add.addEventListener('click', () => showAltCandidates(menu, uuid, nickname))
        menu.appendChild(add)
    }

    menu.addEventListener('click', (e) => e.stopPropagation())
    menu.addEventListener('contextmenu', (e) => e.stopPropagation())
    document.body.appendChild(menu)
    setTimeout(() => {
        document.addEventListener('click', closeUserContextMenu, { once: true })
        document.addEventListener('contextmenu', closeUserContextMenu, { once: true })
    }, 0)
}

async function showAltCandidates(menu, uuid, nickname) {
    if (!document.body.contains(menu)) document.body.appendChild(menu)
    menu.innerHTML = ''
    const title = document.createElement('div')
    title.className = 'ctx-title'
    title.textContent = nickname + ' · 부계정 선택'
    menu.appendChild(title)

    const loading = document.createElement('div')
    loading.className = 'ctx-item'
    loading.textContent = '불러오는 중…'
    loading.style.color = '#8a8f98'
    menu.appendChild(loading)

    let data
    try {
        data = await api('/api/users/' + encodeURIComponent(uuid) + '/alt-candidates')
    } catch (err) {
        menu.innerHTML = ''
        const fail = document.createElement('div')
        fail.className = 'ctx-item'
        fail.textContent = '목록을 불러오지 못했습니다.'
        menu.appendChild(fail)
        return
    }

    menu.innerHTML = ''
    const head = document.createElement('div')
    head.className = 'ctx-title'
    head.textContent = nickname + ' · 부계정 선택'
    menu.appendChild(head)

    if (!data.candidates || data.candidates.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'ctx-item'
        empty.textContent = '등록 가능한 마을원이 없습니다.'
        empty.style.color = '#8a8f98'
        menu.appendChild(empty)
        return
    }

    for (const c of data.candidates) {
        const item = document.createElement('button')
        item.className = 'ctx-item'
        item.textContent = c.nickname + (c.status === 'approved' ? '' : ' (' + c.status + ')')
        item.addEventListener('click', async () => {
            closeUserContextMenu()
            try {
                await api('/api/users/' + encodeURIComponent(uuid) + '/alt', {
                    method: 'POST',
                    body: JSON.stringify({ alt_uuid: c.uuid })
                })
                await loadUsers($('userSearch').value)
            } catch (err) {
                alert('등록 실패: ' + (err.message || err))
            }
        })
        menu.appendChild(item)
    }
}

async function loadInactivity() {
    const body = $('inactivityBody')
    if (!body) return
    try {
        const d = await api('/api/inactivity')
        const buckets = Array.isArray(d.buckets) ? d.buckets : []
        if (buckets.length === 0) {
            body.innerHTML = '<p class="muted">데이터가 없습니다.</p>'
            return
        }
        const total = Array.isArray(d.users) ? d.users.length : buckets.reduce((n, b) => Math.max(n, b.count || 0), 0)
        body.innerHTML = `<p class="muted" style="grid-column:1/-1">3일 이상 미접 ${total}명 · ${new Date().toLocaleTimeString('ko-KR')} 기준</p>` +
            buckets.map((b) => `
            <div class="bucket">
                <h3>${b.days}일 이상 미접</h3>
                <div class="count">${b.count}명</div>
                <div class="names">${b.users && b.users.length
            ? b.users.slice(0, 20).map((u) => `<span>${esc(u.nickname)} (${u.days}일)</span>`).join('')
            : '<span>없음</span>'}</div>
            </div>`).join('')
    } catch (err) {
        body.innerHTML = `<p class="muted">미접 데이터를 불러오지 못했습니다: ${esc(err.message)}</p>`
    }
}

function auditFilters() {
    const from = $('auditFromFilter').value
    const to = $('auditToFilter').value
    return {
        actor: $('auditActorFilter').value.trim(),
        action: $('auditActionFilter').value,
        from: from ? new Date(from).toISOString() : '',
        to: to ? new Date(to).toISOString() : '',
        q: $('auditQueryFilter').value.trim()
    }
}

async function loadAuditActions() {
    const sel = $('auditActionFilter')
    if (sel == null) return
    try {
        const d = await api('/api/audit/actions')
        const current = sel.value
        sel.innerHTML = '<option value="">전체 작업</option>' + d.actions.map((a) =>
            `<option value="${esc(a.action)}">${esc(actionLabel(a.action))} (${a.count})</option>`).join('')
        sel.value = current
    } catch (_) { /* ignore */ }
}

let currentReport = null

function parseReportPayload(r) {
    try { return JSON.parse(r.payload_json || '{}') } catch (_) { return {} }
}

function reportSummaryText(r, p) {
    const os = p.os || {}
    const mem = p.memory || {}
    const disk = p.disk || {}
    const java = p.java || {}
    const paths = p.paths || {}
    const logs = p.logs || {}
    const account = p.account || {}
    const lines = []
    lines.push('닉네임      : ' + (r.discord_name || r.nickname || account.displayName || '-'))
    lines.push('UUID        : ' + (r.uuid || account.uuid || '-'))
    lines.push('런처 버전   : ' + (p.launcherVersion || r.launcher_version || '-'))
    lines.push('OS          : ' + [os.platform, os.release, os.arch].filter(Boolean).join(' / '))
    lines.push('CPU         : ' + (os.cpu || '-') + ' (' + (os.cpuCount || '?') + ' cores)')
    lines.push('메모리      : ' + (mem.freeGB != null ? mem.freeGB + 'GB free / ' + mem.totalGB + 'GB' : '-'))
    lines.push('디스크      : ' + (disk.freeGB != null ? disk.freeGB + 'GB free / ' + disk.totalGB + 'GB' : '-'))
    lines.push('Java        : ' + (java.path || '-'))
    lines.push('  ' + String(java.version || '-').split('\n')[0])
    lines.push('게임 경로   : ' + (paths.mainDir || '-'))
    lines.push('보조 경로   : ' + (paths.altDir || '-'))
    lines.push('')
    const sections = [
        ['런처 오류', logs.launcherErrors],
        ['메인 로그 오류', logs.mainErrors],
        ['보조 로그 오류', logs.altErrors],
        ['크래시 리포트', logs.crashReport]
    ]
    for (const [label, value] of sections) {
        if (value == null || String(value).trim() === '') continue
        lines.push('=== ' + label + ' ===')
        lines.push(String(value).trim().slice(0, 4000))
        lines.push('')
    }
    return lines.join('\n')
}

async function openReport(id) {
    const d = await api('/api/reports/' + encodeURIComponent(id))
    const r = d.report
    currentReport = r
    const p = parseReportPayload(r)
    const title = r.discord_name || r.nickname || r.uuid
    $('reportTitle').textContent = '로그 리포트 · ' + title + ' · ' + fmtTime(r.created_at)
    $('reportBody').textContent = reportSummaryText(r, p)
    $('reportModal').classList.add('open')
}

function downloadReport(r) {
    if (r == null) return
    const p = parseReportPayload(r)
    const os = p.os || {}
    const mem = p.memory || {}
    const disk = p.disk || {}
    const java = p.java || {}
    const paths = p.paths || {}
    const logs = p.logs || {}
    const md = [
        '# 은월 로그 리포트 ' + r.id,
        '',
        '- 생성: ' + r.created_at,
        '- 닉네임: ' + ((p.account && p.account.displayName) || r.nickname || '-'),
        '- 디스코드: ' + (r.discord_name || '-'),
        '- UUID: ' + (r.uuid || (p.account && p.account.uuid) || '-'),
        '- 런처: ' + (p.launcherVersion || r.launcher_version || '-'),
        '- OS: ' + [os.platform, os.release, os.arch].filter(Boolean).join(' / '),
        '- CPU: ' + (os.cpu || '-') + ' (' + (os.cpuCount || '?') + ' cores)',
        '- 메모리: ' + (mem.freeGB != null ? mem.freeGB + 'GB free / ' + mem.totalGB + 'GB' : '-'),
        '- 디스크: ' + (disk.freeGB != null ? disk.freeGB + 'GB free / ' + disk.totalGB + 'GB' : '-'),
        '- Java: ' + (java.path || '-'),
        '- 게임 경로: ' + (paths.mainDir || '-'),
        '- 보조 경로: ' + (paths.altDir || '-'),
        '',
        '## 오류 요약',
        '',
        '~~~text',
        String(logs.launcherErrors || '(런처 오류 없음)').trim().slice(0, 4000),
        '~~~',
        '',
        '### 메인 로그 오류',
        '',
        '~~~text',
        String(logs.mainErrors || '(없음)').trim().slice(0, 6000),
        '~~~',
        '',
        '### 보조 로그 오류',
        '',
        '~~~text',
        String(logs.altErrors || '(없음)').trim().slice(0, 4000),
        '~~~',
        '',
        '### 크래시 리포트',
        '',
        '~~~text',
        String(logs.crashReport || '(없음)').trim().slice(0, 6000),
        '~~~',
        '',
        '## 전체 데이터',
        '',
        '~~~json',
        JSON.stringify(p, null, 2),
        '~~~',
        ''
    ].join('\n')

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'eunwol-report-' + r.id + '.md'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

async function loadReports() {
    const d = await api('/api/reports?limit=100')
    const body = $('reportsBody')
    if (!d.reports || d.reports.length === 0) {
        body.innerHTML = '<tr><td colspan="5" class="empty">로그 신고가 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.reports.map((r) => `
        <tr>
            <td>${fmtTime(r.created_at)}</td>
            <td>${esc(r.discord_name || r.nickname || '-')}</td>
            <td>${esc(r.launcher_version || '-')}</td>
            <td>${esc(r.os || '-')}</td>
            <td>
                <button class="action" data-action="report-view" data-id="${esc(r.id)}">보기</button>
                <button class="action" data-action="report-md" data-id="${esc(r.id)}">MD</button>
                <button class="action danger" data-action="report-delete" data-id="${esc(r.id)}">삭제</button>
            </td>
        </tr>`).join('')
}

async function loadNotices() {
    const d = await api('/api/notices')
    const body = $('noticesBody')
    $('noticesUpdated').textContent = `갱신 ${fmtTime(new Date().toISOString())}`
    if (!d.notices || d.notices.length === 0) {
        body.innerHTML = '<tr><td colspan="4" class="empty">공지 기록이 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.notices.map((n) => `
        <tr>
            <td>${fmtTime(n.created_at)}</td>
            <td>${esc(n.scope)}공지</td>
            <td>${esc(n.nickname || n.created_by || '-')}</td>
            <td>${esc(n.message)}</td>
        </tr>`).join('')
}

async function loadGiraffeMods() {
    const body = $('giraffeBody')
    const updateBtn = $('giraffeUpdateBtn')
    const d = await api('/api/giraffe-mods')
    $('giraffeUpdated').textContent = '확인 ' + fmtTime(d.checkedAt)
    if (d.syncing) {
        if (updateBtn) updateBtn.disabled = true
        body.innerHTML = '<tr><td colspan="4" class="empty">업데이트 확인/다운로드 진행 중…</td></tr>'
        return
    }
    if (updateBtn) updateBtn.disabled = false
    if (!d.mods || d.mods.length === 0) {
        body.innerHTML = '<tr><td colspan="4" class="empty">모드 정보가 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.mods.map((m) => `
        <tr>
            <td>${esc(m.name)}</td>
            <td class="mono">${esc(m.currentVersion || '-')}</td>
            <td class="mono">${esc(m.latestVersion || '-')}</td>
            <td>${m.updateAvailable ? '<span class="warn">업데이트 가능</span>' : '<span class="ok">최신</span>'}</td>
        </tr>`).join('')
}

async function runGiraffeUpdate() {
    const button = $('giraffeUpdateBtn')
    if (!button || button.disabled) return
    button.disabled = true
    button.textContent = '업데이트 중…'
    try {
        const d = await api('/api/admin/giraffe-sync', { method: 'POST' })
        if (d.busy) toast('이미 업데이트가 진행 중입니다.')
        else if (Array.isArray(d.changed) && d.changed.length > 0) toast('업데이트 완료: ' + d.changed.join(', '))
        else toast('최신 버전입니다.')
        await loadGiraffeMods()
    } catch (err) {
        toast('업데이트 실패: ' + err.message)
    } finally {
        button.textContent = '업데이트'
        button.disabled = false
    }
}

async function loadAudit() {
    const f = auditFilters()
    const params = new URLSearchParams({ limit: '200' })
    if (f.actor) params.set('actor', f.actor)
    if (f.action) params.set('action', f.action)
    if (f.from) params.set('from', f.from)
    if (f.to) params.set('to', f.to)
    if (f.q) params.set('q', f.q)
    const d = await api('/api/audit?' + params.toString())
    const body = $('auditBody')
    if (!d.audit.length) {
        body.innerHTML = '<tr><td colspan="5" class="empty">로그가 없습니다.</td></tr>'
        return
    }
    body.innerHTML = d.audit.map((row) => `
        <tr>
            <td class="audit-time">${fmtTime(row.created_at)}</td>
            <td class="audit-actor">${esc(row.actor || 'system')}</td>
            <td class="audit-action" title="${esc(row.action)}">${esc(actionLabel(row.action))}</td>
            <td class="mono audit-target">${esc(row.target_uuid || '-')}</td>
            <td class="mono audit-payload-cell"><div class="audit-payload">${esc(row.payload_json || '')}</div></td>
        </tr>`).join('')
}

// ---------------------------------------------------------------------
// 탭 / 액션
// ---------------------------------------------------------------------

let drawerUuid = null
let drawerTimer = null
let liveTimer = null

function closeDrawer() {
    drawerUuid = null
    if (drawerTimer != null) {
        clearInterval(drawerTimer)
        drawerTimer = null
    }
    if (liveTimer != null) {
        clearInterval(liveTimer)
        liveTimer = null
    }
    $('drawer').classList.add('hidden')
}

function startLiveTicker(current) {
    if (liveTimer != null) {
        clearInterval(liveTimer)
        liveTimer = null
    }
    if (!current) return

    const base = Number(current.play_seconds || 0)
    const at = Date.parse(current.updated_at || current.joined_at)

    const tick = () => {
        const playEl = $('dPlay')
        const ageEl = $('dDataAge')
        if (playEl == null) return
        const elapsed = Number.isNaN(at) ? 0 : Math.max(0, Math.floor((Date.now() - at) / 1000))
        playEl.textContent = fmtClock(base + elapsed)
        if (ageEl != null) {
            const time = Number.isNaN(at) ? '-' : new Intl.DateTimeFormat('ko-KR', {
                timeZone: 'Asia/Seoul',
                hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
            }).format(new Date(at))
            ageEl.textContent = `${time} (${elapsed}초 전)`
        }
    }
    tick()
    liveTimer = setInterval(tick, 1000)
}

function fmtDay(value) {
    if (!value) return '-'
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return '-'
    return new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(date).replace(/\.\s*/g, '.').replace(/\.$/, '')
}

function fmtSpan(start, end) {
    const from = Date.parse(start)
    const to = end ? Date.parse(end) : Date.now()
    if (Number.isNaN(from) || Number.isNaN(to) || to < from) return '-'
    const minutes = Math.floor((to - from) / 60000)
    const days = Math.floor(minutes / 1440)
    const hours = Math.floor((minutes % 1440) / 60)
    if (days > 0) return `${days}일 ${hours}시간`
    if (hours > 0) return `${hours}시간 ${minutes % 60}분`
    return `${minutes}분`
}

async function openJobDetail(uuid) {
    const body = $('jobBody')
    body.innerHTML = '<p class="muted">불러오는 중…</p>'
    $('jobModal').classList.add('open')
    try {
        const d = await api(`/api/users/${encodeURIComponent(uuid)}/detail`)
        const history = Array.isArray(d.jobHistory) ? d.jobHistory : []
        const daily = Array.isArray(d.currencyDaily) ? d.currencyDaily : []
        const html = []

        if (history.length) {
            const groups = new Map()
            for (const row of history) {
                if (!groups.has(row.job_name)) groups.set(row.job_name, [])
                groups.get(row.job_name).push(row)
            }
            for (const [job, rows] of groups) {
                rows.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
                html.push(`<section class="job-group"><h4>${esc(job)}</h4>`)
                for (const row of rows) {
                    html.push(`
                        <div class="job-period">
                            <span class="job-level">Lv.${row.job_level}</span>
                            <span class="job-range">${fmtDay(row.started_at)} ~ ${row.ended_at ? fmtDay(row.ended_at) : '현재'}</span>
                            <span class="job-duration">${fmtSpan(row.started_at, row.ended_at)}</span>
                        </div>`)
                }
                html.push('</section>')
            }
        } else {
            html.push('<p class="muted">직업 레벨 기록이 없습니다.</p>')
        }

        if (daily.length) {
            const days = new Map()
            for (const row of daily) {
                if (!days.has(row.day)) days.set(row.day, [])
                days.get(row.day).push(row)
            }
            html.push('<section class="job-group"><h4>일일 재화 득실 (KST 00시 기준)</h4>')
            for (const [day, rows] of days) {
                html.push(`<div class="currency-day"><h5>${esc(day)}</h5>`)
                for (const row of rows) {
                    const gain = Number(row.gained) || 0
                    const spent = Number(row.spent) || 0
                    if (gain === 0 && spent === 0) continue
                    html.push(`
                        <div class="currency-row">
                            <span class="currency-name">${esc(row.currency_name || row.currency_id)}</span>
                            ${gain > 0 ? `<span class="currency-gain">+${gain.toLocaleString()}</span>` : '<span></span>'}
                            ${spent > 0 ? `<span class="currency-loss">-${spent.toLocaleString()}</span>` : '<span></span>'}
                        </div>`)
                }
                html.push('</div>')
            }
            html.push('</section>')
        }

        body.innerHTML = html.join('')
    } catch (err) {
        body.innerHTML = `<p class="muted">불러오기 실패: ${esc(err.message)}</p>`
    }
}

async function loadDetail() {
    if (drawerUuid == null) return
    const d = await api(`/api/users/${encodeURIComponent(drawerUuid)}/detail`)
    const u = d.user
    $('dName').textContent = u.nickname
    $('dMeta').textContent = `${u.uuid} · ${u.status === 'approved' ? '승인' : u.status === 'banned' ? '밴' : '대기'} · 총 플레이 ${fmtDuration(d.totalPlay)}`
    $('dUpdated').textContent = '갱신 ' + new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date())

    const parts = []

    if (d.current) {
        const c = d.current
        const pos = c.last_x != null ? `${c.last_x.toFixed(1)}, ${c.last_y.toFixed(1)}, ${c.last_z.toFixed(1)}` : '-'
        parts.push(`
            <section class="d-section">
                <h3><span class="live-dot"></span>현재 세션 (실시간)</h3>
                <div class="d-grid">
                    <span class="k">서버</span><span>${esc(c.server_address || '-')}</span>
                    <span class="k">차원</span><span class="mono">${esc((c.dimension || '-').replace('minecraft:', ''))}</span>
                    <span class="k">좌표</span><span class="mono">${esc(pos)}</span>
                    <span class="k">플레이</span><span id="dPlay">${fmtClock(c.play_seconds)}</span>
                    <span class="k">AFK</span><span>${fmtDuration(c.afk_seconds)}</span>
                    <span class="k">마지막 수신</span><span id="dDataAge" class="mono">-</span>
                    <span class="k">접속 시작</span><span>${fmtTime(c.joined_at)}</span>
                </div>
            </section>`)
    } else {
        parts.push('<section class="d-section"><h3>현재 세션</h3><p class="muted">현재 게임에 접속해 있지 않습니다.</p></section>')
    }

    if (d.hud && Array.isArray(d.hud.currencies) && d.hud.currencies.length > 0) {
        parts.push(`
            <section class="d-section">
                <h3>현재 재화</h3>
                ${d.hud.currencies.map((c) => `
                    <div class="d-row">
                        <span>${esc(c.name || c.id || '-')}</span>
                        <span class="mono">${Number(c.amount || 0).toLocaleString()}</span>
                    </div>`).join('')}
                ${d.hudAt ? `<p class="muted">HUD 기준 ${fmtTime(d.hudAt)}</p>` : ''}
            </section>`)
    }

    parts.push(`
        <section class="d-section">
            <h3>최근 게임 세션</h3>
            ${d.sessions.length === 0 ? '<p class="muted">기록이 없습니다.</p>' : d.sessions.map((s) => `
                <div class="d-row">
                    <span>${fmtTime(s.joined_at)} → ${s.left_at ? fmtTime(s.left_at) : '접속 중'}</span>
                    <span class="mono">${fmtDuration(s.play_seconds)} · AFK ${fmtDuration(s.afk_seconds)}</span>
                </div>`).join('')}
        </section>`)

    if (Array.isArray(d.jobLevels) && d.jobLevels.length) {
        parts.push(`
            <section class="d-section">
                <h3>직업별 레벨
                    <button class="action" data-action="job-detail" data-uuid="${esc(u.uuid)}">상세보기</button>
                </h3>
                ${d.jobLevels.map((j) => `<div class="d-row"><span>${esc(j.job_name)}</span><span class="mono">Lv.${j.job_level} · ${fmtDay(j.started_at)}부터</span></div>`).join('')}
            </section>`)
    }

    if (d.skills.length > 0 || d.money.length > 0) {
        parts.push(`
            <section class="d-section">
                <h3>활동 데이터</h3>
                ${d.skills.map((s) => `<div class="d-row"><span>숙련도 · ${esc(s.job)} Lv.${s.level ?? '-'}</span><span class="mono">${fmtTime(s.observed_at)}</span></div>`).join('')}
                ${d.money.map((m) => `<div class="d-row"><span>소지금</span><span class="mono">${Number(m.balance).toLocaleString()} · ${fmtTime(m.observed_at)}</span></div>`).join('')}
            </section>`)
    }

    parts.push(`
        <section class="d-section">
            <h3>런처 세션</h3>
            ${d.launcher.length === 0 ? '<p class="muted">기록이 없습니다.</p>' : d.launcher.map((l) => `
                <div class="d-row">
                    <span>${fmtTime(l.started_at)} → ${l.ended_at ? fmtTime(l.ended_at) : '실행 중'}</span>
                    <span class="mono">${esc(l.launcher_version || '-')} · ${esc(l.ip_masked || '-')}</span>
                </div>`).join('')}
        </section>`)

    if (d.bans.length > 0) {
        parts.push(`
            <section class="d-section">
                <h3>밴 이력</h3>
                ${d.bans.map((b) => `<div class="d-row"><span>${esc(b.reason || '-')}</span><span class="mono">${fmtTime(b.created_at)} · ${b.active ? '활성' : '해제'}</span></div>`).join('')}
            </section>`)
    }

    $('dBody').innerHTML = parts.join('')
    startLiveTicker(d.current || null)
}

async function openUser(uuid) {
    drawerUuid = uuid
    $('drawer').classList.remove('hidden')
    $('dBody').innerHTML = '<p class="muted">불러오는 중…</p>'
    try {
        await loadDetail()
    } catch (err) {
        $('dBody').innerHTML = `<p class="muted">불러오기 실패: ${esc(err.message)}</p>`
    }
    if (drawerTimer != null) clearInterval(drawerTimer)
    drawerTimer = setInterval(() => {
        loadDetail().catch(() => {})
    }, 5000)
}

let inactivityTimer = null
function purchaseItemHtml(job, item) {
    const prices = (item.prices || []).filter((price) => job.purchaseOnly !== 'rare' || price.label === '희귀')
    const priceRows = prices.map((price) =>
        `<div class="purchase-price"><span>${esc(price.label || '가격')}</span><strong class="purchase-price-value" contenteditable="true" spellcheck="false" title="클릭해서 수정" data-job="${escAttr(job.id)}" data-item="${escAttr(item.name)}" data-label="${escAttr(price.label)}">${esc(price.value || '-')}</strong></div>`
    ).join('')
    const image = item.image
        ? `<img src="/${esc(item.image)}" alt="" loading="lazy" onerror="this.remove()">`
        : ''
    return `<article class="purchase-item ${item.priority ? 'priority' : ''}">
        <div class="purchase-icon"><span>${esc((item.name || '?').slice(0, 1))}</span>${image}</div>
        <div class="purchase-item-body">
            <div class="purchase-item-title-row">
                <div class="purchase-item-name">${esc(item.name || '-')}</div>
                <label class="purchase-priority" title="우선 취급 품목으로 선택">
                    <input type="checkbox" class="purchase-priority-input" ${item.priority ? 'checked' : ''} data-priority-job="${escAttr(job.id)}" data-priority-item="${escAttr(item.name)}">
                    <span>우선</span>
                </label>
            </div>
            ${item.note ? `<div class="purchase-item-note">${esc(item.note)}</div>` : ''}
            ${state.purchaseJob === 'all' ? `<div class="purchase-job-badge">${esc(job.name)}</div>` : ''}
            <div class="purchase-prices">${priceRows || '<div class="purchase-price"><span>매입가</span><strong>-</strong></div>'}</div>
        </div>
    </article>`
}

function renderPurchase() {
    const grid = $('purchaseGrid')
    if (!grid) return
    const data = state.purchaseData
    if (!data) {
        grid.innerHTML = '<p class="muted">불러오는 중…</p>'
        return
    }
    const jobs = (data.jobs || []).filter((job) => state.purchaseJob === 'all' || job.id === state.purchaseJob)
    grid.innerHTML = jobs.map((job) => `<section class="purchase-group">
        <div class="purchase-group-head"><h3>${esc(job.name)} 상점</h3><span class="muted">${job.purchaseOnly === 'rare' ? '희귀 등급만 매입 · ' : ''}${job.items.length}개 품목</span></div>
        <div class="purchase-grid">${job.items.map((item) => purchaseItemHtml(job, item)).join('')}</div>
    </section>`).join('')
    $('purchaseUpdated').textContent = data.generatedAt ? `업데이트 ${new Date(data.generatedAt).toLocaleString('ko-KR')}` : ''
    bindPurchaseEditors(grid)
}

function bindPurchaseEditors(grid) {
    grid.querySelectorAll('.purchase-price-value').forEach((el) => {
        el.addEventListener('focus', () => {
            el.dataset.old = el.textContent.trim()
            el.classList.add('editing')
        })
        el.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault()
                el.blur()
            } else if (event.key === 'Escape') {
                event.preventDefault()
                el.textContent = el.dataset.old || ''
                el.blur()
            }
        })
        el.addEventListener('blur', () => savePurchasePrice(el))
    })
    grid.querySelectorAll('.purchase-priority-input').forEach((el) => {
        el.addEventListener('change', () => togglePurchasePriority(el))
    })
}

async function togglePurchasePriority(el) {
    const jobId = el.dataset.priorityJob
    const itemName = el.dataset.priorityItem
    const priority = el.checked
    el.disabled = true
    try {
        const result = await api('/api/purchase-prices/priority', {
            method: 'POST',
            body: JSON.stringify({ job: jobId, item: itemName, priority })
        })
        if (!result.ok) throw new Error(result.error || '저장 실패')
        const job = (state.purchaseData.jobs || []).find((entry) => entry.id === jobId)
        const item = job && (job.items || []).find((entry) => entry.name === itemName)
        if (item) item.priority = priority
        el.closest('.purchase-item')?.classList.toggle('priority', priority)
        toast(priority ? '우선 취급 품목으로 선택했습니다.' : '우선 취급에서 해제했습니다.')
    } catch (err) {
        el.checked = !priority
        toast('우선 취급 저장 실패: ' + err.message)
    } finally {
        el.disabled = false
    }
}

function savePurchasePrice(el) {
    el.classList.remove('editing')
    const oldValue = el.dataset.old != null ? el.dataset.old : el.textContent.trim()
    const value = el.textContent.replace(/\s+/g, ' ').trim()
    if (!value) {
        el.textContent = oldValue
        toast('가격을 입력해 주세요.')
        return
    }
    if (value === oldValue) return

    el.dataset.old = value
    el.textContent = value
    const job = (state.purchaseData.jobs || []).find((entry) => entry.id === el.dataset.job)
    const item = job && (job.items || []).find((entry) => entry.name === el.dataset.item)
    const price = item && (item.prices || []).find((entry) => entry.label === el.dataset.label)
    if (price) price.value = value
    const key = [el.dataset.job, el.dataset.item, el.dataset.label].join('\u0000')
    state.purchaseChanges[key] = {
        job: el.dataset.job,
        item: el.dataset.item,
        label: el.dataset.label,
        value
    }
    setPurchaseDirty()
}

function setPurchaseDirty() {
    const button = $('purchaseSaveSend')
    if (!button) return
    const scope = state.purchaseJob || 'all'
    const count = Object.values(state.purchaseChanges || {}).filter((change) => scope === 'all' || change.job === scope).length
    button.disabled = false
    button.textContent = count > 0 ? `저장 및 전송 (${count})` : '저장 및 전송'
    button.title = count > 0 ? `${count}개 가격 변경사항을 저장하고 디스코드로 전송합니다.` : '현재 탭의 가격을 저장하고 디스코드로 전송합니다.'
}

async function publishPurchasePrices() {
    const scope = state.purchaseJob || 'all'
    const jobs = (state.purchaseData && state.purchaseData.jobs ? state.purchaseData.jobs : []).map((job) => job.id)
    const targetJobs = scope === 'all' ? jobs : [scope]
    const changes = Object.values(state.purchaseChanges || {}).filter((change) => scope === 'all' || change.job === scope)
    if (targetJobs.length === 0) {
        toast('전송할 직업이 없습니다.')
        return
    }
    const button = $('purchaseSaveSend')
    if (button) {
        button.disabled = true
        button.textContent = '전송 중…'
    }
    try {
        const result = await api('/api/purchase-prices/publish', {
            method: 'POST',
            body: JSON.stringify({ changes, jobs: targetJobs })
        })
        if (scope === 'all') {
            state.purchaseChanges = {}
        } else {
            for (const [key, change] of Object.entries(state.purchaseChanges || {})) {
                if (change.job === scope) delete state.purchaseChanges[key]
            }
        }
        setPurchaseDirty()
        const queued = Array.isArray(result.queued) ? result.queued : []
        toast(queued.length > 0
            ? `저장 완료 · ${queued.length}개 포럼 전송 대기`
            : '저장 완료')
    } catch (err) {
        toast('저장/전송 실패: ' + err.message)
        setPurchaseDirty()
    }
}

async function loadPurchase() {
    if (state.purchaseData == null) {
        const res = await fetch('/api/purchase-prices', { cache: 'no-store', credentials: 'same-origin' })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        const payload = await res.json()
        state.purchaseData = payload.data
    }
    renderPurchase()
    setPurchaseDirty()
}

function bindPurchaseTabs() {
    document.querySelectorAll('[data-purchase-job]').forEach((button) => {
        button.addEventListener('click', () => {
            state.purchaseJob = button.dataset.purchaseJob || 'all'
            document.querySelectorAll('[data-purchase-job]').forEach((item) => {
                item.classList.toggle('active', item === button)
            })
            renderPurchase()
            setPurchaseDirty()
        })
    })
    const saveButton = $('purchaseSaveSend')
    if (saveButton) saveButton.addEventListener('click', publishPurchasePrices)
}


function marketParams() {
    const params = new URLSearchParams()
    const shop = $('marketShop').value
    const trend = $('marketTrend').value
    const sort = $('marketSort').value
    const q = $('marketQuery').value.trim()
    if (shop) params.set('shop', shop)
    if (trend) params.set('trend', trend)
    if (sort) params.set('sort', sort)
    if (q) params.set('q', q)
    return params
}

function populateMarketShops(shops) {
    const select = $('marketShop')
    if (!select || !Array.isArray(shops) || shops.length === 0) return
    const current = select.value
    select.innerHTML = '<option value="">전체 상점</option>' +
        shops.map((shop) => `<option value="${escAttr(shop.name)}">${esc(shop.name)}</option>`).join('')
    select.value = current
}

function marketTrendText(trend) {
    if (trend === 'up') return '▲ 상승'
    if (trend === 'down') return '▼ 하락'
    return '— 동일'
}

function renderMarket(data) {
    const grid = $('marketGrid')
    if (!grid) return
    const items = Array.isArray(data.items) ? data.items : []
    const nextAt = (data.shops || []).map((shop) => shop.nextChangeAt).filter(Boolean).sort()[0]
    const nextText = nextAt ? new Date(nextAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }) : '-'
    $('marketUpdated').textContent = data.updatedAt ? `기준 ${data.updatedAt}` : ''
    $('marketSummary').textContent = `${items.length}개 상품 · 다음 변동 ${nextText}`

    const params = marketParams()
    const excel = $('marketExcel')
    if (excel) {
        const query = params.toString()
        excel.href = 'https://giraffemc.com/api/prices/xlsx' + (query ? '?' + query : '')
    }

    if (items.length === 0) {
        grid.innerHTML = '<p class="muted">조건에 맞는 상품이 없습니다.</p>'
        return
    }

    grid.innerHTML = items.map((item) => {
        const trend = ['up', 'down', 'same'].includes(item.trend) ? item.trend : 'same'
        const percent = Number(item.changePercent || 0)
        const change = Number(item.change || 0)
        const sign = (value) => value > 0 ? '+' + value : String(value)
        const percentText = (percent > 0 ? '+' : '') + percent.toFixed(2) + '%'
        return `<article class="market-card">
            <div class="market-card-head">
                <div class="market-icon"><img src="${escAttr(item.icon || '')}" alt="" loading="lazy" onerror="this.remove()"></div>
                <div class="market-title">
                    <div class="market-name" title="${escAttr(item.name || '')}">${esc(item.baseName || item.name || '-')}</div>
                    <div class="market-meta">${esc(item.shop || '-')} · ${esc(item.grade || '-')}</div>
                </div>
                <span class="market-trend ${trend}">${marketTrendText(trend)}</span>
            </div>
            <div class="market-price-row">
                <strong>${esc(item.price)} ${esc(item.currency || '')}</strong>
                <span>기준 ${esc(item.basePrice)}</span>
            </div>
            <div class="market-change-row">
                <span class="market-change ${trend}">${sign(change)} (${percentText})</span>
                <span class="muted">기준가 대비</span>
            </div>
        </article>`
    }).join('')
}

async function loadMarket() {
    if (state.marketLoading) return
    state.marketLoading = true
    try {
        const params = marketParams()
        const query = params.toString()
        const res = await fetch('https://giraffemc.com/prices.json' + (query ? '?' + query : ''), { cache: 'no-store' })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        const data = await res.json()
        if (state.marketShops.length === 0 && Array.isArray(data.shops)) {
            state.marketShops = data.shops
            populateMarketShops(data.shops)
        }
        renderMarket(data)
    } catch (err) {
        const grid = $('marketGrid')
        if (grid) grid.innerHTML = '<p class="muted">변동 시세를 불러오지 못했습니다: ' + esc(err.message) + '</p>'
        const summary = $('marketSummary')
        if (summary) summary.textContent = '불러오기 실패'
    } finally {
        state.marketLoading = false
    }
}

function bindMarketFilters() {
    const reload = () => loadMarket().catch(() => {})
    for (const id of ['marketShop', 'marketTrend', 'marketSort']) {
        const el = $(id)
        if (el) el.addEventListener('change', reload)
    }
    const query = $('marketQuery')
    if (query) {
        let timer = null
        query.addEventListener('input', () => {
            clearTimeout(timer)
            timer = setTimeout(reload, 300)
        })
    }
    const refresh = $('marketRefresh')
    if (refresh) refresh.addEventListener('click', reload)
}


function switchTab(tab) {
    state.tab = tab
    document.querySelectorAll('.tab').forEach((el) => {
        el.classList.toggle('active', el.dataset.tab === tab)
    })
    document.querySelectorAll('.panel').forEach((el) => {
        el.classList.toggle('active', el.id === `panel-${tab}`)
    })
    if (tab === 'online') loadOnline().catch(() => {})
    if (tab === 'pending') loadPending().catch(() => {})
    if (tab === 'banned') loadBanned().catch(() => {})
    if (inactivityTimer != null) { clearInterval(inactivityTimer); inactivityTimer = null }
    if (state.marketTimer != null) { clearInterval(state.marketTimer); state.marketTimer = null }
    if (tab === 'inactivity') {
        loadInactivity().catch(() => {})
        inactivityTimer = setInterval(() => {
            if (state.tab === 'inactivity') loadInactivity().catch(() => {})
        }, 60000)
    }
    if (tab === 'market') {
        loadMarket().catch(() => {})
        state.marketTimer = setInterval(() => {
            if (state.tab === 'market') loadMarket().catch(() => {})
        }, 30000)
    }
    if (tab === 'users') loadUsers($('userSearch').value).catch(() => {})
    if (tab === 'purchase') loadPurchase().catch((err) => { const grid = $('purchaseGrid'); if (grid) grid.innerHTML = '<p class="muted">불러오기 실패: ' + esc(err.message) + '</p>' })
    if (tab === 'audit') { loadAuditActions().catch(() => {}); loadAudit().catch(() => {}) }
    if (tab === 'reports') loadReports().catch(() => {})
    if (tab === 'notices') loadNotices().catch(() => {})
    if (tab === 'giraffe') loadGiraffeMods().catch(() => {})
    if (tab === 'whispers') loadWhisperPlayers().catch(() => {})
    if (tab === 'groups') loadGroups().catch(() => {})
}

async function handleAction(button) {
    const action = button.dataset.action
    try {
        if (action === 'job-detail') {
            await openJobDetail(button.dataset.uuid)
            return
        }
        if (action === 'edit-alt-discord') {
        const parent = button.dataset.parent
        if (!parent) return
        const current = button.dataset.discord || ''
        const value = prompt(
            '부계정(' + button.dataset.name + ')의 디스코드 별명을 입력하세요.\n형식: [직업]이름 - [닉네임]',
            current
        )
        if (value == null) return
        const trimmed = value.trim()
        if (!trimmed) return
        try {
            await api('/api/users/' + encodeURIComponent(parent) + '/alt/discord', {
                method: 'POST',
                body: JSON.stringify({ nickname: trimmed })
            })
            await loadUsers($('userSearch').value)
        } catch (err) {
            alert('수정 실패: ' + (err.message || err))
        }
        return
    }

    if (action === 'report-view') {
            await openReport(button.dataset.id)
            return
        }

        if (action === 'report-delete') {
            if (!confirm('이 로그 신고를 삭제할까요?')) return
            await api('/api/reports/' + encodeURIComponent(button.dataset.id), { method: 'DELETE' })
            toast('삭제했습니다.')
            await loadReports()
            return
        }

        if (action === 'decide') {
            const id = button.dataset.id
            const decision = button.dataset.decision
            const label = decision === 'approved' ? '승인' : decision === 'denied' ? '거절' : '보류'
            if (!confirm(`${id} 요청을 ${label}할까요?`)) return
            let note = null
            if (decision !== 'approved') {
                note = prompt('사유를 입력하세요 (선택)') || null
            }
            await api(`/api/requests/${encodeURIComponent(id)}/decision`, {
                method: 'POST',
                body: JSON.stringify({ decision, note })
            })
            toast(`${label} 처리했습니다.`)
            await loadPending()
            await loadOverview()
            return
        }

        if (action === 'ban') {
            const uuid = button.dataset.uuid
            const reason = prompt('밴 사유를 입력하세요', '마을 규칙 위반')
            if (reason == null) return
            await api(`/api/users/${encodeURIComponent(uuid)}/ban`, {
                method: 'POST',
                body: JSON.stringify({ reason })
            })
            toast('밴 처리했습니다.')
            await loadOverview()
            if (state.tab === 'users') await loadUsers($('userSearch').value)
            if (state.tab === 'banned') await loadBanned()
            return
        }

        if (action === 'delete') {
            const uuid = button.dataset.uuid
            const name = button.dataset.name || uuid
            if (!confirm(`${name} 님을 마을원에서 삭제할까요?\n세션·기록이 함께 삭제되며 되돌릴 수 없습니다.`)) return
            await api(`/api/users/${encodeURIComponent(uuid)}`, { method: 'DELETE' })
            toast('마을원을 삭제했습니다.')
            await loadOverview()
            await loadUsers($('userSearch').value)
            return
        }

        if (action === 'unban') {
            const uuid = button.dataset.uuid
            if (!confirm('밴을 해제할까요?')) return
            await api(`/api/users/${encodeURIComponent(uuid)}/unban`, {
                method: 'POST',
                body: JSON.stringify({})
            })
            toast('밴을 해제했습니다.')
            await loadOverview()
            if (state.tab === 'users') await loadUsers($('userSearch').value)
            if (state.tab === 'banned') await loadBanned()
        }
    } catch (err) {
        toast(`실패: ${err.message}`)
    }
}

document.addEventListener('click', (event) => {
    const tab = event.target.closest('.tab')
    if (tab) {
        switchTab(tab.dataset.tab)
        return
    }
    const action = event.target.closest('button.action')
    if (action) {
        handleAction(action)
        return
    }
    const row = event.target.closest('tr.clickable')
    if (row && row.dataset.uuid) {
        openUser(row.dataset.uuid)
    }
})

$('dClose').addEventListener('click', closeDrawer)
$('dRefresh').addEventListener('click', async () => {
    if (drawerUuid == null) return
    try {
        await loadDetail()
        toast('실시간 데이터를 갱신했습니다.')
    } catch (err) {
        toast(`갱신 실패: ${err.message}`)
    }
})
$('onlineRefresh').addEventListener('click', async () => {
    try {
        await loadOnline()
        await loadOverview()
        toast('접속자 목록을 갱신했습니다.')
    } catch (err) {
        toast(`갱신 실패: ${err.message}`)
    }
})
$('drawer').addEventListener('click', (event) => {
    if (event.target.id === 'drawer') closeDrawer()
})
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDrawer()
})

$('logoutBtn').addEventListener('click', async () => {
    await fetch('/auth/logout', { method: 'POST' })
    window.location.href = '/'
})

$('auditRefresh').addEventListener('click', () => loadAudit().catch(() => {}))
    $('auditSearchButton').addEventListener('click', () => loadAudit().catch(() => {}))
    $('auditResetButton').addEventListener('click', () => {
        $('auditActorFilter').value = ''
        $('auditActionFilter').value = ''
        $('auditFromFilter').value = ''
        $('auditToFilter').value = ''
        $('auditQueryFilter').value = ''
        loadAudit().catch(() => {})
    })
    for(const id of ['auditActorFilter', 'auditQueryFilter']) {
        $(id).addEventListener('keydown', (e) => {
            if(e.key === 'Enter') loadAudit().catch(() => {})
        })
    }
$('inactivityRefresh').addEventListener('click', () => loadInactivity().catch(() => {}))
$('gLoadMore').addEventListener('click', () => loadMoreGroupMessages().catch((err) => toast('이전 메시지 불러오기 실패: ' + err.message)))

let searchTimer = null
$('userSearch').addEventListener('input', (event) => {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => loadUsers(event.target.value).catch(() => {}), 250)
})

// ---------------------------------------------------------------------
// 시작
// ---------------------------------------------------------------------

;(async () => {
    try {
        await loadMe()
        await sendPresence()
        setInterval(sendPresence, 15000)
        await loadOverview()
        switchTab('online')
    } catch (err) {
        console.error(err)
    }
})()

setInterval(() => {
    loadOverview().catch(() => {})
    if (state.tab === 'online') loadOnline().catch(() => {})
    if (state.tab === 'pending') loadPending().catch(() => {})
}, 5000)

// ---------------------------------------------------------------- 귓속말
state.wPlayer = ''
state.wPartner = ''

async function loadWhisperPlayers() {
    const data = await api('/api/whispers')
    const players = data.players || []
    const list = $('wList')
    $('wSideHead').textContent = '마을원 (' + players.length + ')'
    if (players.length === 0) {
        list.innerHTML = '<p class="muted pad">아직 기록이 없습니다.</p>'
        return
    }
    list.innerHTML = players.map((p) => `
        <button class="w-item" data-player="${esc(p.nickname)}" data-display="${esc(p.display || p.nickname)}" title="우클릭: 표시 이름 변경">
            <span class="w-name">${esc(p.display || p.nickname)}${p.renamed ? ' ✎' : ''}</span>
            <span class="w-meta">${p.total}건 · ${fmtTime(p.last_at)}</span>
        </button>`).join('')
    list.querySelectorAll('[data-player]').forEach((el) => {
        el.addEventListener('click', () => openWhisperPlayer(el.dataset.player))
        el.addEventListener('contextmenu', (event) => {
            event.preventDefault()
            renameWhisperPlayer(el.dataset.player, el.dataset.display || '')
        })
    })
}

async function renameWhisperPlayer(nickname, current) {
    const input = window.prompt('이 마을원의 표시 이름을 입력하세요.\n(비우고 확인하면 원래 이름으로 돌아갑니다)', current || '')
    if (input == null) return
    const name = input.trim()
    try {
        await api('/api/display-names', { method: 'POST', body: JSON.stringify({ nickname, name }) })
        toast(name ? '표시 이름을 변경했습니다.' : '표시 이름을 초기화했습니다.')
        await loadWhisperPlayers()
    } catch (err) {
        toast('변경 실패: ' + err.message)
    }
}

async function openWhisperPlayer(nick) {
    state.wPlayer = nick
    state.wPartner = ''
    const data = await api('/api/whispers?player=' + encodeURIComponent(nick))
    const partners = data.partners || []
    const list = $('wList')
    state.wDisplay = data.display || nick
    $('wSideHead').innerHTML = `<button class="ghost w-back" id="wBack">← 마을원</button> <strong>${esc(state.wDisplay)}</strong>`
    $('wBack').addEventListener('click', () => {
        state.wPlayer = ''
        state.wPartner = ''
        loadWhisperPlayers().catch(() => {})
    })
    list.innerHTML = partners.map((p) => `
        <button class="w-item ${state.wPartner === p.partner ? 'active' : ''}" data-partner="${esc(p.partner)}">
            <span class="w-name">${esc(p.partner)}</span>
            <span class="w-meta">${p.total}건 · ${fmtTime(p.last_at)}</span>
        </button>`).join('')
    list.querySelectorAll('[data-partner]').forEach((el) => {
        el.addEventListener('click', () => openWhisperPartner(el.dataset.partner))
    })
    $('wChatHead').textContent = (data.display || nick) + ' · 귓속말 대상 선택'
    $('wDelete').classList.add('hidden')
    $('wMessages').innerHTML = ''
    if (partners.length === 1) openWhisperPartner(partners[0].partner)
}

async function openWhisperPartner(partner) {
    state.wPartner = partner
    document.querySelectorAll('#wList .w-item').forEach((el) => {
        el.classList.toggle('active', el.dataset.partner === partner)
    })
    const data = await api('/api/whispers?player=' + encodeURIComponent(state.wPlayer)
        + '&partner=' + encodeURIComponent(partner))
    $('wChatHead').textContent = state.wDisplay || state.wPlayer
    const rows = (data.messages || []).map((m) => `
        <div class="w-row ${m.outgoing ? 'out' : 'in'}">
            <div class="w-bubble">${renderMessage(m.text)}</div>
            <div class="w-time">${fmtTime(m.at)}</div>
        </div>`).join('')
    $('wMessages').innerHTML = rows || '<p class="muted pad">대화가 없습니다.</p>'
    $('wMessages').scrollTop = $('wMessages').scrollHeight
}

function refreshWhispers() {
    if (state.tab !== 'whispers') return
    if (state.wPlayer && state.wPartner) openWhisperPartner(state.wPartner).catch(() => {})
    else if (state.wPlayer) openWhisperPlayer(state.wPlayer).catch(() => {})
    else loadWhisperPlayers().catch(() => {})
}

setInterval(refreshWhispers, 5000)

state.gGroup = ''

async function loadGroups() {
    const data = await api('/api/groups')
    const groups = data.groups || []
    const list = $('gList')
    if (!list) return
    $('gSideHead').textContent = '단톡방 (' + groups.length + ')'
    if (groups.length === 0) {
        list.innerHTML = '<p class="muted pad">아직 단톡방이 없습니다.</p>'
        $('gMessages').innerHTML = ''
        $('gChatHead').textContent = '방을 선택하세요'
        return
    }
    list.innerHTML = groups.map((g) => `
        <button class="w-item ${state.gGroup === g.id ? 'active' : ''}" data-group="${esc(g.id)}" data-deletable="${g.deletable ? '1' : '0'}" data-members="${g.members}" data-name="${esc(g.name)}">
            <span class="w-name">${esc(g.name)}</span>
            <span class="w-meta">방장 ${esc(g.owner)} · ${g.members}명 · ${fmtTime(g.last_at)}</span>
            <span class="w-meta">${esc((g.last_sender === 'system' ? '' : (g.last_sender || '') + ': ') + (g.last_body || ''))}</span>
        </button>`).join('')
    list.querySelectorAll('[data-group]').forEach((el) => {
        el.addEventListener('click', () => openGroup(el.dataset.group))
        el.addEventListener('contextmenu', (ev) => {
            ev.preventDefault()
            showGroupContextMenu(ev, el.dataset.group, el.dataset.name || '', el.dataset.deletable === '1', Number(el.dataset.members || 0))
        })
    })
    const activeExists = groups.some((g) => g.id === state.gGroup)
    if (!activeExists) {
        state.gGroup = groups.length > 0 ? groups[0].id : ''
        if (state.gGroup) await openGroup(state.gGroup, true)
        else {
            state.gMessages = []
            state.gHasMore = false
            state.gOldestId = null
            $('gMessages').innerHTML = ''
            $('gChatHead').textContent = '방을 선택하세요'
            $('gLoadMore').hidden = true
        }
    } else {
        await refreshGroupMessages(state.gGroup)
    }
}

function groupMessageRow(m) {
    if (m.sender === 'system') {
        return `<div class="w-row"><div class="w-bubble muted">${renderMessage(m.body)}</div><div class="w-time">${fmtTime(m.at)}</div></div>`
    }
    return `<div class="w-row"><div class="w-bubble"><strong>${esc(m.sender || '')}</strong><br>${renderMessage(m.body)}</div><div class="w-time">${fmtTime(m.at)}</div></div>`
}

function renderGroupMessages(scrollMode) {
    const box = $('gMessages')
    const wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40
    const oldHeight = box.scrollHeight
    const oldTop = box.scrollTop
    box.innerHTML = state.gMessages.length
        ? state.gMessages.map(groupMessageRow).join('')
        : '<p class="muted pad">메시지가 없습니다.</p>'
    $('gLoadMore').hidden = !state.gHasMore
    if (scrollMode === 'bottom' || (scrollMode === 'auto' && wasAtBottom)) {
        box.scrollTop = box.scrollHeight
    } else if (scrollMode === 'preserve') {
        // 위쪽에 이전 메시지를 붙였을 때 보던 위치를 유지한다.
        box.scrollTop = oldTop + (box.scrollHeight - oldHeight)
    } else {
        box.scrollTop = oldTop
    }
}

function mergeGroupMessages(messages, append) {
    const map = new Map(state.gMessages.map((m) => [m.id, m]))
    for (const m of messages) map.set(m.id, m)
    const merged = [...map.values()].sort((a, b) => a.id - b.id)
    state.gMessages = merged
    state.gOldestId = merged.length ? merged[0].id : null
}

async function loadGroupMessages(id, reset) {
    if (state.gLoading) return
    state.gLoading = true
    try {
        const data = await api('/api/groups/messages?group_id=' + encodeURIComponent(id))
        if (state.gGroup !== id) return
        const group = data.group
        const memberNames = (data.members || []).map((m) => m.nickname).join(', ')
        $('gChatHead').textContent = group
            ? `${group.name} · 방장 ${group.ownerDisplay || group.owner} · 멤버 ${(data.members || []).length}명 (${memberNames})`
            : '단톡방'
        if (reset) {
            state.gMessages = []
            mergeGroupMessages(data.messages || [], false)
            state.gHasMore = data.hasMore === true
        } else {
            mergeGroupMessages(data.messages || [], true)
        }
        renderGroupMessages(reset ? 'bottom' : 'auto')
    } finally {
        state.gLoading = false
    }
}

async function openGroup(id, reset = true) {
    const changed = state.gGroup !== id
    state.gGroup = id
    document.querySelectorAll('#gList .w-item').forEach((el) => {
        el.classList.toggle('active', el.dataset.group === id)
    })
    if (changed || reset) {
        state.gMessages = []
        state.gHasMore = false
        state.gOldestId = null
    }
    await loadGroupMessages(id, true)
}

async function refreshGroupMessages(id) {
    await loadGroupMessages(id, false)
}

async function loadMoreGroupMessages() {
    if (!state.gGroup || !state.gHasMore || state.gLoading) return
    state.gLoading = true
    try {
        const data = await api('/api/groups/messages?group_id=' + encodeURIComponent(state.gGroup)
            + '&before=' + encodeURIComponent(state.gOldestId || ''))
        mergeGroupMessages(data.messages || [], true)
        state.gHasMore = data.hasMore === true
        renderGroupMessages('preserve')
    } finally {
        state.gLoading = false
    }
}

function closeGroupContextMenu() {
    const old = document.getElementById('groupCtxMenu')
    if (old) old.remove()
}

function showGroupContextMenu(ev, groupId, groupName, deletable, members) {
    closeGroupContextMenu()
    const menu = document.createElement('div')
    menu.id = 'groupCtxMenu'
    menu.className = 'ctx-menu'
    menu.style.left = ev.clientX + 'px'
    menu.style.top = ev.clientY + 'px'

    async function deleteGroup(force) {
        closeGroupContextMenu()
        const label = force ? '강제 삭제' : '삭제'
        const extra = force ? '\n참여자가 있는 방도 서버에서 완전히 삭제됩니다.' : ''
        if (!confirm('"' + groupName + '" 단톡방을 ' + label + '할까요?\n메시지와 참여 정보도 함께 삭제됩니다.' + extra)) return
        try {
            const qs = force ? '?force=1' : ''
            await api('/api/groups/' + encodeURIComponent(groupId) + qs, { method: 'DELETE' })
            if (state.gGroup === groupId) state.gGroup = null
            await loadGroups()
        } catch (err) {
            alert('삭제 실패: ' + (err.message || err))
        }
    }

    if (!deletable) {
        const reason = document.createElement('button')
        reason.className = 'ctx-item'
        reason.textContent = '삭제 불가 · 참여자 ' + members + '명'
        reason.disabled = true
        menu.appendChild(reason)

        const forceItem = document.createElement('button')
        forceItem.className = 'ctx-item danger'
        forceItem.textContent = '강제 삭제 (관리자)'
        forceItem.addEventListener('click', () => deleteGroup(true))
        menu.appendChild(forceItem)
    } else {
        const item = document.createElement('button')
        item.className = 'ctx-item danger'
        item.textContent = '단톡방 삭제'
        item.addEventListener('click', () => deleteGroup(false))
        menu.appendChild(item)
    }

    document.body.appendChild(menu)
    setTimeout(() => {
        document.addEventListener('click', closeGroupContextMenu, { once: true })
        document.addEventListener('contextmenu', closeGroupContextMenu, { once: true })
    }, 0)
}

function refreshGroups() {
    if (state.tab !== 'groups') return
    loadGroups().catch(() => {})
}

setInterval(refreshGroups, 5000)


// ---------------------------------------------------------------- 이모티콘
let emoteMap = null

async function loadEmotes() {
    try {
        const res = await fetch('/emotes/manifest.json', { credentials: 'same-origin' })
        if (!res.ok) return
        const data = await res.json()
        emoteMap = data.emotes || {}
    } catch (err) {
        emoteMap = null
    }
}

function renderMessage(text) {
    const raw = String(text == null ? '' : text)
    const imageUrls = raw.match(/https:\/\/eunwol\.duckdns\.org\/images\/[a-f0-9]+\.(?:png|jpe?g|gif|webp)/gi) || []
    if (imageUrls.length > 0 && raw.trim() === imageUrls[0]) {
        const src = imageUrls[0]
        return `<a href="${esc(src)}" target="_blank" rel="noopener noreferrer"><img class="chat-image" src="${esc(src)}" loading="lazy" referrerpolicy="no-referrer" alt="이미지"></a>`
    }
    let out = esc(text)
    for (const src of imageUrls) {
        const tag = `<a href="${esc(src)}" target="_blank" rel="noopener noreferrer"><img class="chat-image" src="${esc(src)}" loading="lazy" referrerpolicy="no-referrer" alt="이미지"></a>`
        out = out.split(esc(src)).join(tag)
    }
    if (!emoteMap) return out
    const tokens = Object.keys(emoteMap).sort((a, b) => b.length - a.length)
    for (const token of tokens) {
        if (!out.includes(token)) continue
        const info = emoteMap[token]
        out = out.split(token).join(`<img class="emote" src="${esc(info.src)}" alt="${esc(info.name)}" title="${esc(info.name)}">`)
    }
    return out
}

loadEmotes()

// ---------------------------------------------------------------- 좌우 크기 조절
function initWhisperSplitter() {
    const split = $('wSplit')
    const side = document.querySelector('#panel-whispers .w-side')
    const layout = document.querySelector('#panel-whispers .w-layout')
    if (!split || !side || !layout) return
    const saved = localStorage.getItem('eunwolWhisperSideWidth')
    if (saved) side.style.flexBasis = side.style.width = saved + 'px'
    let dragging = false

    const onMove = (event) => {
        if (!dragging) return
        const rect = layout.getBoundingClientRect()
        const min = 160
        const max = Math.max(min + 40, rect.width - 220)
        const width = Math.max(min, Math.min(max, event.clientX - rect.left))
        side.style.flexBasis = side.style.width = width + 'px'
    }
    const onUp = () => {
        if (!dragging) return
        dragging = false
        split.classList.remove('dragging')
        localStorage.setItem('eunwolWhisperSideWidth', String(Math.round(side.getBoundingClientRect().width)))
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
    }
    split.addEventListener('mousedown', (event) => {
        event.preventDefault()
        dragging = true
        split.classList.add('dragging')
        document.addEventListener('mousemove', onMove)
        document.addEventListener('mouseup', onUp)
    })
}

initWhisperSplitter()

async function requestWhisperDelete() {
    if (!state.wPlayer || !state.wPartner) return
    if (!confirm(`${state.wPartner} 와(과)의 대화를\n대상 유저의 모드에서 삭제할까요?\n(VM 기록은 그대로 보존됩니다)`)) return
    try {
        await api('/api/whispers/delete', {
            method: 'POST',
            body: JSON.stringify({ nickname: state.wPlayer, partner: state.wPartner })
        })
        toast('삭제 명령을 등록했습니다. 대상 유저가 접속하면 적용됩니다.')
    } catch (err) {
        toast('삭제 요청 실패: ' + err.message)
    }
}

// ---------------------------------------------------------------- 삭제(휴지통/우클릭)
async function deleteWhisperTarget(partner) {
    if (!state.wPlayer || !partner) return
    if (!confirm(partner + ' 와(과)의 귓속말을 모두 삭제할까요?\n(대시보드 기록 + 모드 대화도 삭제됩니다)')) return
    try {
        const res = await api('/api/whispers/target', {
            method: 'DELETE',
            body: JSON.stringify({ nickname: state.wPlayer, partner })
        })
        toast((res.deleted || 0) + '건 삭제했습니다.')
        if (state.wPartner === partner) {
            state.wPartner = ''
            $('wChatHead').textContent = '귓속말 대상 선택'
            $('wMessages').innerHTML = ''
            $('wDelete').classList.add('hidden')
        }
        openWhisperPlayer(state.wPlayer).catch(() => {})
    } catch (err) {
        toast('삭제 실패: ' + err.message)
    }
}

function decoratePartnerList() {
    document.querySelectorAll('#wList .w-item').forEach((item) => {
        if (item.querySelector('.w-trash')) return
        const partner = item.dataset.partner
        if (!partner) return
        const trash = document.createElement('span')
        trash.className = 'w-trash'
        trash.textContent = '🗑'
        trash.title = '이 대상과의 모든 귓속말 삭제'
        trash.addEventListener('click', (event) => {
            event.stopPropagation()
            deleteWhisperTarget(partner)
        })
        item.appendChild(trash)
    })
}

// 좌측 목록이 다시 그려질 때마다 휴지통을 붙인다
const wListEl = $('wList')
if (wListEl && window.MutationObserver) {
    new MutationObserver(() => decoratePartnerList()).observe(wListEl, { childList: true })
    decoratePartnerList()
}

// 우측 대화: 기존 구현을 덮어써서 메시지 id를 기억하고 우클릭 메뉴를 붙인다
async function openWhisperPartner(partner) {
    state.wPartner = partner
    document.querySelectorAll('#wList .w-item').forEach((el) => {
        el.classList.toggle('active', el.dataset.partner === partner)
    })
    const data = await api('/api/whispers?player=' + encodeURIComponent(state.wPlayer)
        + '&partner=' + encodeURIComponent(partner))
    state.wMessages = data.messages || []
    const head = (state.wDisplay || state.wPlayer) + ' ↔ ' + partner
    $('wChatHead').textContent = head
    const delBtn = $('wDelete')
    delBtn.classList.remove('hidden')
    delBtn.onclick = () => deleteWhisperTarget(partner)
    const rows = (state.wMessages || []).map((m) => `
        <div class="w-row ${m.outgoing ? 'out' : 'in'}" data-msg-id="${m.id}">
            <div class="w-bubble">${renderMessage(m.text)}</div>
            <div class="w-time">${fmtTime(m.at)}</div>
            <span class="w-msg-del" data-msg-del="${m.id}" title="이 메시지 삭제">🗑</span>
        </div>`).join('')
    $('wMessages').innerHTML = rows || '<p class="muted pad">대화가 없습니다.</p>'
    $('wMessages').scrollTop = $('wMessages').scrollHeight
    decoratePartnerList()
}


async function deleteWhisperMessage(id) {
    if (!id) return
    if (!confirm('이 메시지를 삭제할까요?\n(대시보드 기록에서 삭제됩니다)')) return
    try {
        await api('/api/whispers/message', { method: 'DELETE', body: JSON.stringify({ id }) })
        const row = document.querySelector('[data-msg-id="' + id + '"]')
        if (row) row.remove()
        state.wMessages = (state.wMessages || []).filter((m) => m.id !== id)
        toast('메시지를 삭제했습니다.')
    } catch (err) {
        toast('삭제 실패: ' + err.message)
    }
}

let menuMsgId = null

function setupMessageMenu() {
    const list = $('wMessages')
    const menu = $('wMenu')
    if (!list || !menu) return
    list.addEventListener('contextmenu', (event) => {
        const row = event.target.closest('.w-row')
        if (!row) return
        const id = Number(row.dataset.msgId)
        if (!id) return
        event.preventDefault()
        menuMsgId = id
        menu.classList.remove('hidden')
        menu.style.left = Math.min(window.innerWidth - 170, event.clientX) + 'px'
        menu.style.top = Math.min(window.innerHeight - 60, event.clientY) + 'px'
    })
    document.addEventListener('click', (event) => {
        if (event.target.closest('#wMenu')) return
        menu.classList.add('hidden')
    })
    list.addEventListener('click', async (event) => {
        const btn = event.target.closest('[data-msg-del]')
        if (!btn) return
        event.stopPropagation()
        await deleteWhisperMessage(Number(btn.dataset.msgDel))
    })
    $('wMenuEdit').addEventListener('click', async () => {
        if (!menuMsgId) return
        const id = menuMsgId
        menu.classList.add('hidden')
        const msg = (state.wMessages || []).find((m) => m.id === id)
        const current = msg ? msg.text : ''
        const next = prompt('수정할 내용을 입력하세요', current)
        if (next == null) return
        const text = next.trim()
        if (!text || text === current) return
        try {
            await api('/api/whispers/message/edit', { method: 'POST', body: JSON.stringify({ id: Number(id), text }) })
            if (msg) msg.text = text
            const row = document.querySelector('[data-msg-id="' + id + '"] .w-bubble')
            if (row) row.innerHTML = renderMessage(text)
            toast('수정했습니다. 대상 유저 모드에도 반영됩니다.')
        } catch (err) {
            toast('수정 실패: ' + err.message)
        }
        menuMsgId = null
    })
    $('wMenuDelete').addEventListener('click', async () => {
        if (!menuMsgId) return
        const id = menuMsgId
        menuMsgId = null
        menu.classList.add('hidden')
        try {
            await api('/api/whispers/message', { method: 'DELETE', body: JSON.stringify({ id: Number(id) }) })
            const row = document.querySelector('[data-msg-id="' + id + '"]')
            if (row) row.remove()
            state.wMessages = (state.wMessages || []).filter((m) => m.id !== id)
            toast('메시지를 삭제했습니다.')
        } catch (err) {
            toast('삭제 실패: ' + err.message)
        }
    })
}

bindPurchaseTabs()
bindMarketFilters()
setupMessageMenu()


const jobCloseBtn = document.getElementById('jobClose')
if (jobCloseBtn) jobCloseBtn.addEventListener('click', () => document.getElementById('jobModal').classList.remove('open'))
const reportCloseBtn = document.getElementById('reportClose')
if (reportCloseBtn) reportCloseBtn.addEventListener('click', () => document.getElementById('reportModal').classList.remove('open'))
const reportDownloadBtn = document.getElementById('reportDownload')
if (reportDownloadBtn) reportDownloadBtn.addEventListener('click', () => downloadReport(currentReport))

const giraffeSyncBtn = document.getElementById('giraffeSyncBtn')
if (giraffeSyncBtn) {
    giraffeSyncBtn.addEventListener('click', async () => {
        const label = giraffeSyncBtn.textContent
        giraffeSyncBtn.disabled = true
        giraffeSyncBtn.textContent = '확인 중…'
        try {
            const d = await api('/api/admin/giraffe-sync', { method: 'POST' })
            if (d.busy) toast('이미 업데이트 확인이 진행 중입니다.')
            else if (Array.isArray(d.changed) && d.changed.length > 0) toast('기린 모드 업데이트 완료: ' + d.changed.join(', '))
            else toast('최신 버전입니다. 업데이트 없음')
        } catch (err) {
            toast('업데이트 확인 실패: ' + err.message)
        } finally {
            giraffeSyncBtn.disabled = false
            giraffeSyncBtn.textContent = label
        }
    })
}

const noticesRefreshBtn = document.getElementById('noticesRefresh')
if (noticesRefreshBtn) noticesRefreshBtn.addEventListener('click', () => loadNotices().catch(() => {}))

const giraffeRefreshBtn = document.getElementById('giraffeRefresh')
if (giraffeRefreshBtn) giraffeRefreshBtn.addEventListener('click', () => loadGiraffeMods().catch(() => {}))
const giraffeUpdateBtn = document.getElementById('giraffeUpdateBtn')
if (giraffeUpdateBtn) giraffeUpdateBtn.addEventListener('click', () => runGiraffeUpdate())
