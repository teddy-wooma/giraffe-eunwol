(function () {
    const state = { me: null, submissions: [], installed: [], deleteRequests: [], rollbackRequests: [], secureUpdateRequests: [], secureRollbackRequests: [], history: null, uploading: false, updateTarget: '', secureTarget: '', secureUploading: false, pendingToggles: {} };
    const $ = (id) => document.getElementById(id);

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatTime(value) {
        if (!value) return '-';
        try { return new Date(value).toLocaleString('ko-KR'); } catch (_) { return value; }
    }

    async function api(path, options) {
        const res = await fetch(path, {
            cache: 'no-store',
            ...options,
            headers: { 'Content-Type': 'application/json', ...(options && options.headers ? options.headers : {}) }
        });
        if (res.status === 401) {
            window.location.href = '/auth/discord';
            throw new Error('unauthorized');
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
        return data;
    }

    function showAccess(message) {
        $('modsContent').style.display = 'none';
        $('accessMessage').style.display = 'block';
        $('accessMessageText').textContent = message;
    }

    function statusLabel(status) {
        return {
            pending: '승인 대기',
            approved: '승인됨',
            rejected: '거절됨',
            failed: '배포 실패'
        }[status] || status;
    }

    function updatePendingSummary() {
        const uploadPending = state.submissions.filter((item) => item.status === 'pending').length;
        const deletePending = state.deleteRequests.filter((item) => item.status === 'pending').length;
        const rollbackPending = state.rollbackRequests.filter((item) => item.status === 'pending').length;
        const secureUpdatePending = state.secureUpdateRequests.filter((item) => item.status === 'pending').length;
        const secureRollbackPending = state.secureRollbackRequests.filter((item) => item.status === 'pending').length;
        const total = uploadPending + deletePending + rollbackPending + secureUpdatePending + secureRollbackPending;
        $('pendingSummary').textContent = total > 0 ? `승인 대기 ${total}개` : '';
    }

    function updateDeploySaveState() {
        const count = Object.keys(state.pendingToggles || {}).length;
        const button = $('saveDeployBtn');
        if (button) {
            button.disabled = count === 0;
            button.textContent = count === 0 ? '배포 상태 저장' : `배포 상태 저장 (${count})`;
        }
    }

    function renderSubmissions(data) {
        state.submissions = data.submissions || [];
        updatePendingSummary();
        const body = $('submissionBody');
        if (state.submissions.length === 0) {
            body.innerHTML = '<tr><td colspan="8" class="empty">승인 요청이 없습니다.</td></tr>';
            return;
        }
        const admin = !!(state.me && state.me.isAdmin);
        body.innerHTML = state.submissions.map((item) => {
            const status = `<span class="state ${escapeHtml(item.status)}">${escapeHtml(statusLabel(item.status))}</span>`;
            const current = item.isUpdate
                ? (item.currentVersion ? `${escapeHtml(item.currentVersion)} (업데이트)` : '기존 모드')
                : '신규 추가';
            const action = item.action === 'update' ? '버전 업데이트' : item.action === 'add' ? '신규 등록' : '-';
            let actions = '';
            if (admin && ['pending', 'failed'].includes(item.status)) {
                actions = `<div class="sub-actions">
                    <button class="action primary" data-approve="${escapeHtml(item.id)}">승인</button>
                    <button class="action danger" data-reject="${escapeHtml(item.id)}">거절</button>
                </div>`;
            } else if (item.status === 'approved' && item.targetUrl) {
                actions = `<a class="back-link" href="${escapeHtml(item.targetUrl)}" target="_blank" rel="noopener">JAR</a>`;
            } else if (item.status === 'rejected') {
                actions = '<span class="muted">거절됨</span>';
            } else if (item.status === 'failed') {
                actions = '<span class="muted">관리자 재승인 필요</span>';
            } else {
                actions = '<span class="muted">대기 중</span>';
            }
            const note = item.note ? `<div class="sub-note">메모: ${escapeHtml(item.note)}</div>` : '';
            const error = item.error ? `<div class="sub-note">오류: ${escapeHtml(item.error)}</div>` : '';
            const modeLabel = item.mode === 'new' ? '신규 모드 추가' : item.mode === 'update' ? '버전 업데이트' : '';
            const mode = modeLabel ? `<div class="sub-note">${escapeHtml(modeLabel)}</div>` : '';
            const jarId = item.jarModId && item.jarModId !== item.modId
                ? `<div class="sub-note">JAR mod id: ${escapeHtml(item.jarModId)}</div>`
                : '';
            const description = item.description ? `<div class="sub-note">${escapeHtml(item.description)}</div>` : '';
            const target = item.targetFilename
                ? `<div class="sub-note">${escapeHtml(action)} · ${escapeHtml(item.targetFilename)}</div>`
                : '';
            return `<tr>
                <td>${escapeHtml(item.filename)}<div class="sub-id">${escapeHtml(item.id)}</div></td>
                <td>${escapeHtml(item.name || item.modId)}<div class="sub-id">${escapeHtml(item.modId)}</div></td>
                <td>${escapeHtml(item.version)}</td>
                <td>${current}</td>
                <td>${escapeHtml(item.submittedBy && item.submittedBy.name ? item.submittedBy.name : '-')}<div class="sub-note">${escapeHtml(formatTime(item.submittedAt))}</div></td>
                <td>${escapeHtml(formatTime(item.submittedAt))}</td>
                <td>${status}${mode}${jarId}${description}${note}${error}${target}</td>
                <td>${actions}</td>
            </tr>`;
        }).join('');

        body.querySelectorAll('[data-approve]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('승인 메모 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/submissions/' + encodeURIComponent(button.dataset.approve) + '/approve', {
                        method: 'POST',
                        body: JSON.stringify({ note })
                    });
                    await loadAll();
                } catch (err) {
                    window.alert('승인 실패: ' + err.message);
                    await loadAll();
                }
            });
        });
        body.querySelectorAll('[data-reject]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('거절 사유 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/submissions/' + encodeURIComponent(button.dataset.reject) + '/reject', {
                        method: 'POST',
                        body: JSON.stringify({ note })
                    });
                    await loadAll();
                } catch (err) {
                    window.alert('거절 실패: ' + err.message);
                }
            });
        });
    }

    async function saveDeployState() {
        const entries = Object.entries(state.pendingToggles || {});
        if (entries.length === 0) return;
        const button = $('saveDeployBtn');
        if (button) button.disabled = true;
        const failed = {};
        for (const [moduleId, enabled] of entries) {
            try {
                await api('/api/mod-deploy/toggle', {
                    method: 'POST',
                    body: JSON.stringify({ moduleId, enabled })
                });
            } catch (err) {
                failed[moduleId] = enabled;
            }
        }
        state.pendingToggles = failed;
        await loadAll();
        updateDeploySaveState();
        if (Object.keys(failed).length > 0) {
            window.alert('일부 배포 상태를 저장하지 못했습니다. 다시 저장해 주세요.');
        }
    }

    function loadAll() {
        return loadSecureRollbackRequests()
            .then(() => loadSecureUpdateRequests())
            .then(() => loadRollbackRequests())
            .then(() => loadDeleteRequests())
            .then(() => loadInstalled())
            .then(() => loadSubmissions());
    }

    function renderInstalled(data) {
        state.installed = data.mods || [];
        const distributionCount = data.distributionCount || 0;
        const secureCount = data.secureCount || 0;
        const disabledCount = data.disabledCount || 0;
        $('installedSummary').textContent = `총 ${data.total || 0}개${secureCount ? ` · 일반 ${distributionCount} · 보안 ${secureCount}` : ''}${disabledCount ? ` · 중지 ${disabledCount}` : ''}`;
        const body = $('installedBody');
        if (state.installed.length === 0) {
            body.innerHTML = '<tr><td colspan="6" class="empty">배포 중인 모드가 없습니다.</td></tr>';
            return;
        }
        const pendingDelete = new Map(
            state.deleteRequests
                .filter((item) => item.status === 'pending')
                .map((item) => [item.moduleId, item])
        );
        body.innerHTML = state.installed.map((item) => {
            const pending = pendingDelete.get(item.moduleId);
            const deleteAction = pending
                ? '<span class="state pending">삭제 요청 대기</span>'
                : `<button class="action danger" data-delete-module="${escapeHtml(item.moduleId)}">삭제 요청</button>`;
            const action = item.secure
                ? `<div class="sub-actions">
                    <button class="action" data-history-module="${escapeHtml(item.modId)}">버전 내역</button>
                    <span class="muted">삭제 불가</span>
                </div>`
                : `<div class="sub-actions">
                    <button class="action" data-history-module="${escapeHtml(item.modId)}">버전 내역</button>
                    ${deleteAction}
                </div>`;
            const source = item.secure ? '보안' : item.source === 'custom' ? '커스텀' : '외부';
            const hasPending = Object.prototype.hasOwnProperty.call(state.pendingToggles, item.moduleId);
            const enabled = hasPending ? state.pendingToggles[item.moduleId] : item.enabled !== false;
            const admin = !!(state.me && state.me.isAdmin);
            return `<tr>
                <td><input type="checkbox" data-toggle-module="${escapeHtml(item.moduleId)}" ${enabled ? 'checked' : ''} ${admin ? '' : 'disabled'} title="배포 상태 변경"></td>
                <td>${escapeHtml(item.name)}<div class="sub-id">${escapeHtml(item.modId)}</div>${enabled ? '' : '<div class="sub-note">비활성화됨 · 게임 실행 시 로드 안 됨</div>'}</td>
                <td>${escapeHtml(item.version || '-')}</td>
                <td>${escapeHtml(source)}</td>
                <td>${escapeHtml(formatTime(item.updatedAt))}</td>
                <td>${action}</td>
            </tr>`;
        }).join('');

        body.querySelectorAll('[data-delete-module]').forEach((button) => {
            button.addEventListener('click', async () => {
                const reason = window.prompt('삭제 요청 사유 (선택)', '');
                if (reason == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/delete-requests', {
                        method: 'POST',
                        body: JSON.stringify({ moduleId: button.dataset.deleteModule, reason })
                    });
                    await loadAll();
                } catch (err) {
                    window.alert('삭제 요청 실패: ' + err.message);
                    await loadAll();
                }
            });
        });
        body.querySelectorAll('[data-history-module]').forEach((button) => {
            button.addEventListener('click', () => {
                loadVersions(button.dataset.historyModule);
            });
        });
        body.querySelectorAll('[data-toggle-module]').forEach((checkbox) => {
            checkbox.addEventListener('change', () => {
                const moduleId = checkbox.dataset.toggleModule;
                const current = state.installed.find((item) => item.moduleId === moduleId);
                const original = current ? current.enabled !== false : true;
                const enabled = checkbox.checked;
                if (enabled === original) delete state.pendingToggles[moduleId];
                else state.pendingToggles[moduleId] = enabled;
                updateDeploySaveState();
            });
        });
        renderUpdateTargets();
        renderSecureTargets();
        updateDeploySaveState();
    }

    async function loadInstalled() {
        try {
            const data = await api('/api/mod-deploy/installed');
            renderInstalled(data);
        } catch (err) {
            $('installedBody').innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    function renderDeleteRequests(data) {
        state.deleteRequests = data.requests || [];
        updatePendingSummary();
        const body = $('deleteBody');
        if (state.deleteRequests.length === 0) {
            body.innerHTML = '<tr><td colspan="7" class="empty">삭제 요청이 없습니다.</td></tr>';
            return;
        }
        const admin = !!(state.me && state.me.isAdmin);
        body.innerHTML = state.deleteRequests.map((item) => {
            let actions = '';
            if (admin && ['pending', 'failed'].includes(item.status)) {
                actions = `<div class="sub-actions">
                    <button class="action primary" data-approve-delete="${escapeHtml(item.id)}">승인</button>
                    <button class="action danger" data-reject-delete="${escapeHtml(item.id)}">거절</button>
                </div>`;
            } else {
                actions = '<span class="muted">-</span>';
            }
            return `<tr>
                <td>${escapeHtml(item.name || item.modId)}<div class="sub-id">${escapeHtml(item.moduleId)}</div></td>
                <td>${escapeHtml(item.version || '-')}</td>
                <td>${escapeHtml(item.requestedBy && item.requestedBy.name ? item.requestedBy.name : '-')}</td>
                <td>${escapeHtml(formatTime(item.requestedAt))}</td>
                <td>${escapeHtml(item.reason || '-')}</td>
                <td><span class="state ${escapeHtml(item.status)}">${escapeHtml(statusLabel(item.status))}</span>${item.error ? `<div class="sub-note">${escapeHtml(item.error)}</div>` : ''}</td>
                <td>${actions}</td>
            </tr>`;
        }).join('');

        body.querySelectorAll('[data-approve-delete]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('승인 메모 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/delete-requests/' + encodeURIComponent(button.dataset.approveDelete) + '/approve', {
                        method: 'POST',
                        body: JSON.stringify({ note })
                    });
                    await loadAll();
                } catch (err) {
                    window.alert('삭제 승인 실패: ' + err.message);
                    await loadAll();
                }
            });
        });
        body.querySelectorAll('[data-reject-delete]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('거절 사유 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/delete-requests/' + encodeURIComponent(button.dataset.rejectDelete) + '/reject', {
                        method: 'POST',
                        body: JSON.stringify({ note })
                    });
                    await loadAll();
                } catch (err) {
                    window.alert('삭제 거절 실패: ' + err.message);
                }
            });
        });
    }

    async function loadDeleteRequests() {
        try {
            const data = await api('/api/mod-deploy/delete-requests');
            $('deleteBody').innerHTML = '';
            renderDeleteRequests(data);
        } catch (err) {
            $('deleteBody').innerHTML = `<tr><td colspan="7" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    async function loadVersions(modId) {
        $('historySection').style.display = 'block';
        $('historyTitle').textContent = `버전 내역 · ${modId}`;
        $('historySummary').textContent = '불러오는 중…';
        $('historyBody').innerHTML = '<tr><td colspan="6" class="empty">불러오는 중…</td></tr>';
        try {
            const data = await api('/api/mod-deploy/versions?modId=' + encodeURIComponent(modId));
            renderVersions(data);
        } catch (err) {
            $('historySummary').textContent = '';
            $('historyBody').innerHTML = `<tr><td colspan="6" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    function renderVersions(data) {
        state.history = data;
        $('historySection').style.display = 'block';
        $('historyTitle').textContent = `버전 내역 · ${data.name || data.modId}`;
        $('historySummary').textContent = `현재 ${data.currentVersion || '-'} · 총 ${(data.versions || []).length}개 버전`;
        const body = $('historyBody');
        if (!data.versions || data.versions.length === 0) {
            body.innerHTML = '<tr><td colspan="6" class="empty">버전 내역이 없습니다.</td></tr>';
            return;
        }
        body.innerHTML = data.versions.map((item) => {
            let action = '';
            if (item.current) action = '<span class="muted">현재 버전</span>';
            else if (!item.available) action = '<span class="muted">파일 없음</span>';
            else if (!item.rollbackable) action = '<span class="muted">이후 버전</span>';
            else action = `<button class="action" data-rollback-mod="${escapeHtml(data.modId)}" data-rollback-version="${escapeHtml(item.version)}" data-rollback-secure="${data.secure ? '1' : ''}">롤백 요청</button>`;
            return `<tr>
                <td>${escapeHtml(item.version)}</td>
                <td>${item.current ? '<span class="state approved">현재</span>' : '이전'}</td>
                <td>${escapeHtml(item.description || item.note || '-')}</td>
                <td>${escapeHtml(formatTime(item.committedAt))}</td>
                <td>${escapeHtml(item.filename || '-')}</td>
                <td>${action}</td>
            </tr>`;
        }).join('');
        body.querySelectorAll('[data-rollback-version]').forEach((button) => {
            button.addEventListener('click', async () => {
                const reason = window.prompt('롤백 요청 사유 (선택)', '');
                if (reason == null) return;
                button.disabled = true;
                try {
                    const secure = button.dataset.rollbackSecure === '1';
                    const modId = button.dataset.rollbackMod;
                    await api(secure ? '/api/mod-deploy/secure-rollback-requests' : '/api/mod-deploy/rollback-requests', {
                        method: 'POST',
                        body: JSON.stringify(secure ? {
                            secureId: modId.replace(/^secure:/, ''),
                            targetVersion: button.dataset.rollbackVersion,
                            reason
                        } : {
                            modId,
                            targetVersion: button.dataset.rollbackVersion,
                            reason
                        })
                    });
                    await loadAll();
                    await loadVersions(modId);
                } catch (err) {
                    window.alert('롤백 요청 실패: ' + err.message);
                }
            });
        });
    }

    function renderSecureUpdateRequests(data) {
        state.secureUpdateRequests = data.requests || [];
        updatePendingSummary();
        const body = $('secureUpdateRequestBody');
        if (state.secureUpdateRequests.length === 0) {
            body.innerHTML = '<tr><td colspan="8" class="empty">보안 모드 업데이트 요청이 없습니다.</td></tr>';
            return;
        }
        const admin = !!(state.me && state.me.isAdmin);
        body.innerHTML = state.secureUpdateRequests.map((item) => {
            let actions = '';
            if (admin && ['pending', 'failed'].includes(item.status)) {
                actions = `<div class="sub-actions">
                    <button class="action primary" data-approve-secure-update="${escapeHtml(item.id)}">승인</button>
                    <button class="action danger" data-reject-secure-update="${escapeHtml(item.id)}">거절</button>
                </div>`;
            } else {
                actions = '<span class="muted">-</span>';
            }
            return `<tr>
                <td>${escapeHtml(item.filename)}<div class="sub-id">${escapeHtml(item.id)}</div></td>
                <td>${escapeHtml(item.name || item.secureId)}<div class="sub-id">${escapeHtml(item.secureId)}</div></td>
                <td>${escapeHtml(item.version || '-')}</td>
                <td>${escapeHtml(item.submittedBy && item.submittedBy.name ? item.submittedBy.name : '-')}</td>
                <td>${escapeHtml(formatTime(item.submittedAt))}</td>
                <td>${escapeHtml(item.description || '-')}</td>
                <td><span class="state ${escapeHtml(item.status)}">${escapeHtml(statusLabel(item.status))}</span>${item.error ? `<div class="sub-note">${escapeHtml(item.error)}</div>` : ''}</td>
                <td>${actions}</td>
            </tr>`;
        }).join('');
        body.querySelectorAll('[data-approve-secure-update]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('승인 메모 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/secure-update-requests/' + encodeURIComponent(button.dataset.approveSecureUpdate) + '/approve', { method: 'POST', body: JSON.stringify({ note }) });
                    await loadAll();
                } catch (err) {
                    window.alert('보안 모드 업데이트 승인 실패: ' + err.message);
                    await loadAll();
                }
            });
        });
        body.querySelectorAll('[data-reject-secure-update]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('거절 사유 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/secure-update-requests/' + encodeURIComponent(button.dataset.rejectSecureUpdate) + '/reject', { method: 'POST', body: JSON.stringify({ note }) });
                    await loadAll();
                } catch (err) {
                    window.alert('보안 모드 업데이트 거절 실패: ' + err.message);
                }
            });
        });
    }

    async function loadSecureUpdateRequests() {
        try {
            const data = await api('/api/mod-deploy/secure-update-requests');
            renderSecureUpdateRequests(data);
        } catch (err) {
            $('secureUpdateRequestBody').innerHTML = `<tr><td colspan="8" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    function renderSecureRollbackRequests(data) {
        state.secureRollbackRequests = data.requests || [];
        updatePendingSummary();
        const body = $('secureRollbackBody');
        if (state.secureRollbackRequests.length === 0) {
            body.innerHTML = '<tr><td colspan="7" class="empty">보안 모드 롤백 요청이 없습니다.</td></tr>';
            return;
        }
        const admin = !!(state.me && state.me.isAdmin);
        body.innerHTML = state.secureRollbackRequests.map((item) => {
            let actions = '';
            if (admin && ['pending', 'failed'].includes(item.status)) {
                actions = `<div class="sub-actions">
                    <button class="action primary" data-approve-secure-rollback="${escapeHtml(item.id)}">승인</button>
                    <button class="action danger" data-reject-secure-rollback="${escapeHtml(item.id)}">거절</button>
                </div>`;
            } else {
                actions = '<span class="muted">-</span>';
            }
            return `<tr>
                <td>${escapeHtml(item.name || item.secureId)}<div class="sub-id">${escapeHtml(item.secureId)}</div></td>
                <td>${escapeHtml(item.fromVersion || '-')} → ${escapeHtml(item.targetVersion || '-')}</td>
                <td>${escapeHtml(item.requestedBy && item.requestedBy.name ? item.requestedBy.name : '-')}</td>
                <td>${escapeHtml(formatTime(item.requestedAt))}</td>
                <td>${escapeHtml(item.reason || '-')}</td>
                <td><span class="state ${escapeHtml(item.status)}">${escapeHtml(statusLabel(item.status))}</span>${item.error ? `<div class="sub-note">${escapeHtml(item.error)}</div>` : ''}</td>
                <td>${actions}</td>
            </tr>`;
        }).join('');
        body.querySelectorAll('[data-approve-secure-rollback]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('승인 메모 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/secure-rollback-requests/' + encodeURIComponent(button.dataset.approveSecureRollback) + '/approve', { method: 'POST', body: JSON.stringify({ note }) });
                    await loadAll();
                    if (state.history && state.history.secureId) await loadVersions('secure:' + state.history.secureId);
                } catch (err) {
                    window.alert('보안 모드 롤백 승인 실패: ' + err.message);
                    await loadAll();
                }
            });
        });
        body.querySelectorAll('[data-reject-secure-rollback]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('거절 사유 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/secure-rollback-requests/' + encodeURIComponent(button.dataset.rejectSecureRollback) + '/reject', { method: 'POST', body: JSON.stringify({ note }) });
                    await loadAll();
                } catch (err) {
                    window.alert('보안 모드 롤백 거절 실패: ' + err.message);
                }
            });
        });
    }

    async function loadSecureRollbackRequests() {
        try {
            const data = await api('/api/mod-deploy/secure-rollback-requests');
            renderSecureRollbackRequests(data);
        } catch (err) {
            $('secureRollbackBody').innerHTML = `<tr><td colspan="7" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    function renderRollbackRequests(data) {
        state.rollbackRequests = data.requests || [];
        updatePendingSummary();
        const body = $('rollbackBody');
        if (state.rollbackRequests.length === 0) {
            body.innerHTML = '<tr><td colspan="7" class="empty">롤백 요청이 없습니다.</td></tr>';
            return;
        }
        const admin = !!(state.me && state.me.isAdmin);
        body.innerHTML = state.rollbackRequests.map((item) => {
            let actions = '';
            if (admin && ['pending', 'failed'].includes(item.status)) {
                actions = `<div class="sub-actions">
                    <button class="action primary" data-approve-rollback="${escapeHtml(item.id)}">승인</button>
                    <button class="action danger" data-reject-rollback="${escapeHtml(item.id)}">거절</button>
                </div>`;
            } else {
                actions = '<span class="muted">-</span>';
            }
            return `<tr>
                <td>${escapeHtml(item.name || item.modId)}<div class="sub-id">${escapeHtml(item.modId)}</div></td>
                <td>${escapeHtml(item.fromVersion || '-')} → ${escapeHtml(item.targetVersion || '-')}</td>
                <td>${escapeHtml(item.requestedBy && item.requestedBy.name ? item.requestedBy.name : '-')}</td>
                <td>${escapeHtml(formatTime(item.requestedAt))}</td>
                <td>${escapeHtml(item.reason || '-')}</td>
                <td><span class="state ${escapeHtml(item.status)}">${escapeHtml(statusLabel(item.status))}</span>${item.error ? `<div class="sub-note">${escapeHtml(item.error)}</div>` : ''}</td>
                <td>${actions}</td>
            </tr>`;
        }).join('');

        body.querySelectorAll('[data-approve-rollback]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('승인 메모 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/rollback-requests/' + encodeURIComponent(button.dataset.approveRollback) + '/approve', {
                        method: 'POST',
                        body: JSON.stringify({ note })
                    });
                    await loadAll();
                    if (state.history && state.history.modId) await loadVersions(state.history.modId);
                } catch (err) {
                    window.alert('롤백 승인 실패: ' + err.message);
                    await loadAll();
                }
            });
        });
        body.querySelectorAll('[data-reject-rollback]').forEach((button) => {
            button.addEventListener('click', async () => {
                const note = window.prompt('거절 사유 (선택)', '');
                if (note == null) return;
                button.disabled = true;
                try {
                    await api('/api/mod-deploy/rollback-requests/' + encodeURIComponent(button.dataset.rejectRollback) + '/reject', {
                        method: 'POST',
                        body: JSON.stringify({ note })
                    });
                    await loadAll();
                } catch (err) {
                    window.alert('롤백 거절 실패: ' + err.message);
                }
            });
        });
    }

    async function loadRollbackRequests() {
        try {
            const data = await api('/api/mod-deploy/rollback-requests');
            renderRollbackRequests(data);
        } catch (err) {
            $('rollbackBody').innerHTML = `<tr><td colspan="7" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    async function loadSubmissions() {
        try {
            const data = await api('/api/mod-deploy/submissions');
            renderSubmissions(data);
            if (data.distributionError) {
                $('uploadStatus').textContent = '배포 인덱스 오류: ' + data.distributionError;
            }
        } catch (err) {
            $('submissionBody').innerHTML = `<tr><td colspan="8" class="empty">${escapeHtml(err.message)}</td></tr>`;
        }
    }

    function readFileBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const text = String(reader.result || '');
                const comma = text.indexOf(',');
                resolve(comma >= 0 ? text.slice(comma + 1) : text);
            };
            reader.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
            reader.readAsDataURL(file);
        });
    }

    function selectedUploadMode() {
        const checked = document.querySelector('input[name="uploadMode"]:checked');
        return checked ? checked.value : '';
    }

    function updateUploadState() {
        const file = $('modFile').files && $('modFile').files[0];
        const mode = selectedUploadMode();
        const description = $('uploadDescription').value.trim();
        const label = $('uploadDescriptionLabel');
        $('updateTargetBox').style.display = mode === 'update' ? 'block' : 'none';
        if (mode === 'new') {
            label.textContent = '신규 모드 추가 · 정확한 기능을 입력해 주세요.';
            $('uploadDescription').placeholder = '신규 모드의 정확한 기능을 작성해 주세요.';
        } else if (mode === 'update') {
            label.textContent = '버전 업데이트 · 수정된 내용을 입력해 주세요.';
            $('uploadDescription').placeholder = '이번 버전에서 수정된 내용을 작성해 주세요.';
        } else {
            label.textContent = '신규 모드 추가 또는 버전 업데이트를 선택해 주세요.';
            $('uploadDescription').placeholder = '신규 모드 추가를 선택한 경우 정확한 기능을 작성해 주세요.';
        }
        $('uploadBtn').disabled = !file || !mode || !description ||
            (mode === 'update' && !state.updateTarget) || state.uploading;
    }

    function renderUpdateTargets() {
        const targets = state.installed.filter((item) => !item.secure && item.enabled !== false);
        const search = String($('updateTargetSearch').value || '').trim().toLowerCase();
        if (!targets.some((item) => item.modId === state.updateTarget)) state.updateTarget = '';
        const filtered = targets.filter((item) => {
            if (!search) return true;
            return `${item.name} ${item.modId} ${item.version || ''}`.toLowerCase().includes(search);
        });
        const list = $('updateTargetList');
        if (filtered.length === 0) {
            list.innerHTML = '<span class="muted">검색 결과가 없습니다.</span>';
        } else {
            list.innerHTML = filtered.map((item) => `<label class="target-option${item.modId === state.updateTarget ? ' selected' : ''}">
                <input type="radio" name="updateTarget" value="${escapeHtml(item.modId)}" ${item.modId === state.updateTarget ? 'checked' : ''}>
                <span><strong>${escapeHtml(item.name)}</strong><span>${escapeHtml(item.version || '-')}</span><small>${escapeHtml(item.modId)}</small></span>
            </label>`).join('');
            list.querySelectorAll('input[name="updateTarget"]').forEach((radio) => {
                radio.addEventListener('change', () => {
                    state.updateTarget = radio.value;
                    renderUpdateTargets();
                    updateUploadState();
                });
            });
        }
        const selected = targets.find((item) => item.modId === state.updateTarget);
        $('updateTargetSelected').textContent = selected
            ? `선택됨: ${selected.name} (${selected.version || '-'}) · ${selected.modId}`
            : '선택한 모드 없음';
        updateUploadState();
    }

    function updateSecureState() {
        const file = $('secureFile').files && $('secureFile').files[0];
        const description = $('secureDescription').value.trim();
        $('secureUploadBtn').disabled = !file || !state.secureTarget || !description || state.secureUploading;
    }

    function renderSecureTargets() {
        const section = $('secureUpdateSection');
        if (!(state.me && (state.me.isAdmin || state.me.isDeveloper))) {
            section.style.display = 'none';
            return;
        }
        section.style.display = 'block';
        $('secureUploadBtn').textContent = state.me.isAdmin ? '보안 모드 업데이트' : '보안 모드 업데이트 요청';
        const secure = state.installed.filter((item) => item.secure);
        if (!secure.some((item) => item.moduleId.replace(/^secure:/, '') === state.secureTarget)) {
            state.secureTarget = '';
        }
        $('secureTarget').innerHTML = '<option value="">보안 모드를 선택하세요</option>' + secure.map((item) => {
            const id = item.moduleId.replace(/^secure:/, '');
            return `<option value="${escapeHtml(id)}">${escapeHtml(item.name)} (${escapeHtml(item.version || '-')}) · ${escapeHtml(item.modId)}</option>`;
        }).join('');
        $('secureTarget').value = state.secureTarget;
        updateSecureState();
    }

    async function uploadSecure() {
        const file = $('secureFile').files && $('secureFile').files[0];
        const secureId = $('secureTarget').value;
        const description = $('secureDescription').value.trim();
        if (!secureId || !file) {
            window.alert('보안 모드와 JAR 파일을 선택해 주세요.');
            return;
        }
        if (!description) {
            window.alert('업데이트 내용을 입력해 주세요.');
            return;
        }
        if (!file.name.toLowerCase().endsWith('.jar')) {
            window.alert('JAR 파일만 업로드할 수 있습니다.');
            return;
        }
        state.secureUploading = true;
        updateSecureState();
        const admin = !!(state.me && state.me.isAdmin);
        $('secureUploadStatus').textContent = admin ? '보안 모드 업데이트 중…' : '보안 모드 업데이트 승인 요청 중…';
        try {
            const contentBase64 = await readFileBase64(file);
            const data = await api(admin ? '/api/mod-deploy/secure-update' : '/api/mod-deploy/secure-update-requests', {
                method: 'POST',
                body: JSON.stringify({ secureId, filename: file.name, contentBase64, description })
            });
            $('secureUploadStatus').textContent = admin
                ? `보안 모드 업데이트 완료: ${data.name || secureId} ${data.version || ''}`
                : `보안 모드 업데이트 요청을 보냈습니다: ${data.request && data.request.name ? data.request.name : secureId}`;
            $('secureFile').value = '';
            $('secureFileName').textContent = '선택한 보안 모드 JAR 없음';
            $('secureDescription').value = '';
            state.secureTarget = '';
            state.secureUploading = false;
            await loadAll();
            renderSecureTargets();
        } catch (err) {
            $('secureUploadStatus').textContent = '보안 모드 업데이트 실패: ' + err.message;
            state.secureUploading = false;
            updateSecureState();
        }
    }

    async function upload() {
        const input = $('modFile');
        const file = input.files && input.files[0];
        if (!file) return;
        const mode = selectedUploadMode();
        const description = $('uploadDescription').value.trim();
        if (!mode) {
            window.alert('신규 모드 추가 또는 버전 업데이트를 선택해 주세요.');
            return;
        }
        if (!description) {
            window.alert(mode === 'new' ? '신규 모드의 정확한 기능을 입력해 주세요.' : '수정된 내용을 입력해 주세요.');
            return;
        }
        if (mode === 'update' && !state.updateTarget) {
            window.alert('업데이트할 기존 모드를 선택해 주세요.');
            return;
        }
        if (!file.name.toLowerCase().endsWith('.jar')) {
            window.alert('JAR 파일만 업로드할 수 있습니다.');
            return;
        }
        if (file.size > 25 * 1024 * 1024) {
            window.alert('파일이 너무 큽니다. 최대 25MB입니다.');
            return;
        }
        const button = $('uploadBtn');
        state.uploading = true;
        updateUploadState();
        $('uploadStatus').textContent = '업로드 중…';
        try {
            const contentBase64 = await readFileBase64(file);
            const data = await api('/api/mod-deploy/submissions', {
                method: 'POST',
                body: JSON.stringify({ filename: file.name, contentBase64, mode, description, targetModId: mode === 'update' ? state.updateTarget : null })
            });
            $('uploadStatus').textContent = '승인 요청을 보냈습니다: ' + (data.submission && data.submission.name ? data.submission.name : file.name);
            input.value = '';
            $('fileName').textContent = '선택한 파일 없음';
            $('uploadDescription').value = '';
            document.querySelectorAll('input[name="uploadMode"]').forEach((radio) => { radio.checked = false; });
            state.updateTarget = '';
            state.uploading = false;
            updateUploadState();
            renderUpdateTargets();
            await loadAll();
        } catch (err) {
            $('uploadStatus').textContent = '업로드 실패: ' + err.message;
            state.uploading = false;
            updateUploadState();
        }
    }

    async function init() {
        try {
            const me = await api('/api/me');
            state.me = me.user;
            $('meName').textContent = me.user.name;
            if (!me.user.isAdmin && !me.user.isDeveloper) {
                showAccess('관리자 또는 개발자 역할이 필요합니다.');
                return;
            }
            if (me.user.isAdmin) {
                $('dashboardLink').style.display = '';
                $('roleNote').textContent = '관리자';
            } else {
                $('roleNote').textContent = '개발자';
            }
            $('modsContent').style.display = 'block';
            $('accessMessage').style.display = 'none';
            await loadAll();
        } catch (err) {
            if (err.message !== 'unauthorized') showAccess('로그인 상태를 확인하지 못했습니다: ' + err.message);
        }
    }

    $('modFile').addEventListener('change', () => {
        const file = $('modFile').files && $('modFile').files[0];
        $('fileName').textContent = file ? `${file.name} (${Math.ceil(file.size / 1024)} KB)` : '선택한 파일 없음';
        updateUploadState();
    });
    $('uploadDescription').addEventListener('input', updateUploadState);
    document.querySelectorAll('input[name="uploadMode"]').forEach((radio) => {
        radio.addEventListener('change', () => {
            if (radio.value === 'new') state.updateTarget = '';
            updateUploadState();
            renderUpdateTargets();
        });
    });
    $('updateTargetSearch').addEventListener('input', renderUpdateTargets);
    $('secureTarget').addEventListener('change', () => {
        state.secureTarget = $('secureTarget').value;
        updateSecureState();
    });
    $('secureFile').addEventListener('change', () => {
        const file = $('secureFile').files && $('secureFile').files[0];
        $('secureFileName').textContent = file ? `${file.name} (${Math.ceil(file.size / 1024)} KB)` : '선택한 보안 모드 JAR 없음';
        updateSecureState();
    });
    $('secureDescription').addEventListener('input', updateSecureState);
    $('secureUploadBtn').addEventListener('click', uploadSecure);
    $('uploadBtn').addEventListener('click', upload);
    $('refreshBtn').addEventListener('click', loadAll);
    $('saveDeployBtn').addEventListener('click', saveDeployState);
    $('historyClose').addEventListener('click', () => {
        $('historySection').style.display = 'none';
    });
    $('logoutBtn').addEventListener('click', async () => {
        await fetch('/auth/logout', { method: 'POST' });
        window.location.href = '/auth/discord';
    });
    init();
})();
