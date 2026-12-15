const state = {
    botReady: false,
    botTag: null,
    guilds: [],
    guildMetaCache: {},
    polls: [],
    filter: 'all',
    selectedPollId: null,
    currentDetails: null,
    viewMode: 'empty', // 'empty' | 'detail' | 'form'
    editingDraft: null,
    sortByVotes: true,
    votedSearch: '',
    missingSearch: ''
};

const DEFAULT_AVATAR = 'https://cdn.discordapp.com/embed/avatars/0.png';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showToast(message, isError = false) {
    const container = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = `toast${isError ? ' error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3800);
}

async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || `Error HTTP ${res.status}`);
    }
    return data;
}

function statusBadgeHtml(status) {
    if (status === 'open') return '<span class="badge badge-open">🟢 Abierta</span>';
    if (status === 'draft') return '<span class="badge badge-draft">📝 Borrador</span>';
    return '<span class="badge badge-closed">🔒 Cerrada</span>';
}

async function loadBotStatus() {
    const badge = document.getElementById('botStatusBadge');
    try {
        const data = await apiFetch('/api/hud/status');
        state.botReady = data.ready;
        state.botTag = data.botTag;
        state.guilds = data.guilds || [];

        if (data.ready) {
            badge.className = 'status-badge online';
            badge.textContent = `🟢 ${data.botTag}`;
        } else {
            badge.className = 'status-badge offline';
            badge.textContent = '⏳ Conectando a Discord...';
        }
    } catch (err) {
        badge.className = 'status-badge offline';
        badge.textContent = '🔴 Sin conexión local';
    }
}

async function getGuildMeta(guildId, force = false) {
    if (!guildId) return { channels: [], roles: [] };
    if (!force && state.guildMetaCache[guildId]) return state.guildMetaCache[guildId];
    const meta = await apiFetch(`/api/hud/guilds/${encodeURIComponent(guildId)}/meta`);
    state.guildMetaCache[guildId] = meta;
    return meta;
}

async function loadPollsList() {
    const data = await apiFetch('/api/hud/polls');
    state.polls = data.polls || [];
    renderPollList();
}

function renderPollList() {
    const listEl = document.getElementById('pollList');
    const filtered = state.polls.filter(p => state.filter === 'all' || p.status === state.filter);

    if (filtered.length === 0) {
        listEl.innerHTML = '<div class="empty-small">No hay encuestas en esta vista.</div>';
        return;
    }

    listEl.innerHTML = filtered.map(p => `
        <div class="poll-item ${p.id === state.selectedPollId && state.viewMode === 'detail' ? 'active' : ''}" data-id="${escapeHtml(p.id)}">
            <div class="poll-item-top">
                ${statusBadgeHtml(p.status)}
                <span style="font-size:11px;color:var(--text-muted)">${p.optionsCount} opc.</span>
            </div>
            <div class="poll-item-title">${escapeHtml(p.title)}</div>
            <div class="poll-item-meta">
                <span>#${escapeHtml(p.channelName || 'canal')}</span>
                <span>🗳️ ${p.totalVoters} votante(s)</span>
            </div>
        </div>
    `).join('');

    listEl.querySelectorAll('.poll-item').forEach(item => {
        item.addEventListener('click', () => selectPoll(item.dataset.id));
    });
}

async function selectPoll(pollId, { forceRefresh = false, silent = false } = {}) {
    state.selectedPollId = pollId;
    state.viewMode = 'detail';
    renderPollList();

    try {
        const query = forceRefresh ? '?refresh=1' : '';
        const details = await apiFetch(`/api/hud/polls/${encodeURIComponent(pollId)}${query}`);
        state.currentDetails = details;
        renderPollDetail(silent);
    } catch (err) {
        if (!silent) showToast(err.message, true);
    }
}

function renderPollDetail(preserveInputs = false) {
    const main = document.getElementById('mainPanel');
    const details = state.currentDetails;
    if (!details) return;

    const { poll, stats, optionResults, voted, missing, memberLoadError } = details;

    if (preserveInputs) {
        const vInput = document.getElementById('votedSearchInput');
        const mInput = document.getElementById('missingSearchInput');
        if (vInput) state.votedSearch = vInput.value;
        if (mInput) state.missingSearch = mInput.value;
    }

    const activeElementId = preserveInputs ? document.activeElement?.id : null;
    const selectionStart = preserveInputs ? document.activeElement?.selectionStart : null;

    const sortedOptions = state.sortByVotes
        ? [...optionResults].sort((a, b) => b.count - a.count || a.index - b.index)
        : [...optionResults];

    const topCount = Math.max(0, ...optionResults.map(o => o.count));

    const filteredVoted = voted.filter(v => {
        const q = state.votedSearch.trim().toLowerCase();
        if (!q) return true;
        return v.displayName.toLowerCase().includes(q) || v.username.toLowerCase().includes(q);
    });

    const filteredMissing = missing.filter(m => {
        const q = state.missingSearch.trim().toLowerCase();
        if (!q) return true;
        return m.displayName.toLowerCase().includes(q) || m.username.toLowerCase().includes(q);
    });

    let actionButtons = '';
    if (poll.status === 'draft') {
        actionButtons = `
            <button class="btn" id="editDraftBtn">✏️ Editar borrador</button>
            <button class="btn btn-primary" id="publishPollBtn">🚀 Publicar en Discord</button>
            <button class="btn btn-danger" id="deletePollBtn">🗑️ Eliminar</button>
        `;
    } else if (poll.status === 'open') {
        const switchModeLabel = poll.maxSelections === 1
            ? (poll.uiMode === 'buttons' ? '📋 Cambiar a Menú en Discord' : '🔢 Cambiar a Botones #1,#2 en Discord')
            : '';
        actionButtons = `
            <button class="btn" id="refreshMembersBtn">🔄 Refrescar miembros</button>
            <button class="btn" id="syncDiscordMsgBtn" title="Actualiza el formato del mensaje en Discord sin perder votos">✨ Actualizar mensaje Discord</button>
            ${switchModeLabel ? `<button class="btn" id="switchUiModeBtn">${switchModeLabel}</button>` : ''}
            <button class="btn" id="remindMissingBtn">📣 Recordar en Discord</button>
            <button class="btn" id="exportCsvBtn">📥 Exportar CSV</button>
            <button class="btn btn-primary" id="closePollBtn">🔒 Cerrar votación</button>
            <button class="btn btn-danger" id="deletePollBtn">🗑️ Eliminar</button>
        `;
    } else {
        actionButtons = `
            <button class="btn" id="refreshMembersBtn">🔄 Refrescar miembros</button>
            <button class="btn" id="reopenPollBtn">🔓 Reabrir votación</button>
            <button class="btn btn-discord" id="revealDiscordBtn">📢 Revelar resultados en Discord</button>
            <button class="btn" id="exportCsvBtn">📥 Exportar CSV</button>
            <button class="btn btn-danger" id="deletePollBtn">🗑️ Eliminar</button>
        `;
    }

    main.innerHTML = `
        ${memberLoadError ? `<div class="warning-banner">⚠️ No se pudo cargar la lista completa de miembros del servidor (${escapeHtml(memberLoadError)}). Verifica que <b>Server Members Intent</b> esté activado en el Discord Developer Portal.</div>` : ''}

        <div class="card">
            <div class="card-header">
                <div>
                    ${statusBadgeHtml(poll.status)}
                    <h2 class="poll-header-title">${escapeHtml(poll.title)}</h2>
                    ${poll.description ? `<p class="poll-header-desc">${escapeHtml(poll.description)}</p>` : ''}
                    <div class="meta-pills">
                        <span class="meta-pill">🏠 ${escapeHtml(poll.guildName || poll.guildId)}</span>
                        <span class="meta-pill">#${escapeHtml(poll.channelName || poll.channelId)}</span>
                        <span class="meta-pill">👥 ${poll.roleName ? `@${escapeHtml(poll.roleName)}` : 'Todos con acceso al canal'}</span>
                        <span class="meta-pill">☑️ Máx. ${poll.maxSelections} opción(es)</span>
                        ${poll.revealedAt ? '<span class="meta-pill">📢 Resultados publicados en Discord</span>' : '<span class="meta-pill">🕵️ Resultados ocultos en Discord</span>'}
                    </div>
                </div>
                <div class="action-bar">
                    ${actionButtons}
                </div>
            </div>
        </div>

        <div class="kpi-grid">
            <div class="kpi-card">
                <div class="kpi-label">Personas que ya votaron</div>
                <div class="kpi-value" style="color:var(--green)">${stats.totalVoters}</div>
                <div class="kpi-sub">${stats.totalSelections} selección(es) en total</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-label">Faltan por votar</div>
                <div class="kpi-value" style="color:${stats.missingCount > 0 ? 'var(--gold)' : 'var(--green)'}">${stats.missingCount}</div>
                <div class="kpi-sub">De ${stats.eligibleCount} miembro(s) humano(s) elegible(s)</div>
            </div>
            <div class="kpi-card">
                <div class="kpi-label">Participación del servidor</div>
                <div class="kpi-value">${stats.turnoutPercentage}%</div>
                <div class="progress-track">
                    <div class="progress-fill" style="width:${Math.min(100, stats.turnoutPercentage)}%"></div>
                </div>
            </div>
        </div>

        <div class="card">
            <div class="card-header">
                <div>
                    <h3>Resultados Secretos por Opción</h3>
                    <p class="subtitle">Incluye quién votó por cada nominado (información exclusiva de tu HUD local)</p>
                </div>
                <button class="btn btn-sm" id="toggleSortBtn">
                    ${state.sortByVotes ? '📊 Ordenado por votos' : '🔢 Orden original (#1, #2...)'}
                </button>
            </div>

            <div class="option-result-list">
                ${sortedOptions.map(opt => {
                    const isLeader = topCount > 0 && opt.count === topCount;
                    return `
                        <div class="option-result-card ${isLeader ? 'leader' : ''}">
                            <div class="option-result-top">
                                <div>
                                    <div class="option-title">
                                        ${isLeader ? '👑 ' : ''}<span style="color:var(--gold)">#${opt.index}.</span> ${escapeHtml(opt.text)}
                                    </div>
                                </div>
                                <div class="option-count">${opt.count} voto(s) • ${opt.percentage}%</div>
                            </div>
                            <div class="progress-track">
                                <div class="progress-fill" style="width:${Math.min(100, opt.percentage)}%"></div>
                            </div>
                            ${opt.voters.length > 0 ? `
                                <div class="voter-chips">
                                    ${opt.voters.map(v => `
                                        <span class="voter-chip" title="@${escapeHtml(v.username)}">
                                            <img src="${escapeHtml(v.avatarUrl || DEFAULT_AVATAR)}" alt="" />
                                            ${escapeHtml(v.displayName)}
                                        </span>
                                    `).join('')}
                                </div>
                            ` : ''}
                        </div>
                    `;
                }).join('')}
            </div>
        </div>

        <div class="participation-grid">
            <div class="card">
                <div class="card-header">
                    <h3>✅ Ya votaron (${voted.length})</h3>
                </div>
                <input id="votedSearchInput" class="search-input" placeholder="Buscar entre quienes ya votaron..." value="${escapeHtml(state.votedSearch)}" />
                <div class="member-list">
                    ${filteredVoted.length === 0
                        ? '<div class="empty-small">Nadie en esta lista todavía.</div>'
                        : filteredVoted.map(v => `
                            <div class="member-row">
                                <div class="member-info">
                                    <img class="member-avatar" src="${escapeHtml(v.avatarUrl || DEFAULT_AVATAR)}" alt="" />
                                    <div>
                                        <div class="member-name">${escapeHtml(v.displayName)}</div>
                                        <div class="member-handle">@${escapeHtml(v.username)}</div>
                                    </div>
                                </div>
                                <div class="member-choice-badges">
                                    ${v.choices.map(c => `<span class="choice-pill" title="${escapeHtml(c.text)}">#${escapeHtml(c.index)} ${escapeHtml(c.text)}</span>`).join('')}
                                </div>
                            </div>
                        `).join('')}
                </div>
            </div>

            <div class="card">
                <div class="card-header">
                    <h3>⏳ Faltan por votar (${missing.length})</h3>
                    ${missing.length > 0 ? '<button class="btn btn-sm" id="copyMissingMentionsBtn">📋 Copiar menciones</button>' : ''}
                </div>
                <input id="missingSearchInput" class="search-input" placeholder="Buscar entre quienes faltan..." value="${escapeHtml(state.missingSearch)}" />
                <div class="member-list">
                    ${filteredMissing.length === 0
                        ? '<div class="empty-small">¡Nadie pendiente en este filtro!</div>'
                        : filteredMissing.map(m => `
                            <div class="member-row">
                                <div class="member-info">
                                    <img class="member-avatar" src="${escapeHtml(m.avatarUrl || DEFAULT_AVATAR)}" alt="" />
                                    <div>
                                        <div class="member-name">${escapeHtml(m.displayName)}</div>
                                        <div class="member-handle">@${escapeHtml(m.username)}</div>
                                    </div>
                                </div>
                                <span style="font-size:11px;color:var(--text-muted)">Pendiente</span>
                            </div>
                        `).join('')}
                </div>
            </div>
        </div>
    `;

    bindDetailEvents(poll, missing);

    if (activeElementId) {
        const restored = document.getElementById(activeElementId);
        if (restored) {
            restored.focus();
            if (typeof selectionStart === 'number') {
                restored.setSelectionRange(selectionStart, selectionStart);
            }
        }
    }
}

function bindDetailEvents(poll, missing) {
    document.getElementById('toggleSortBtn')?.addEventListener('click', () => {
        state.sortByVotes = !state.sortByVotes;
        renderPollDetail(true);
    });

    document.getElementById('votedSearchInput')?.addEventListener('input', e => {
        state.votedSearch = e.target.value;
        renderPollDetail(true);
    });

    document.getElementById('missingSearchInput')?.addEventListener('input', e => {
        state.missingSearch = e.target.value;
        renderPollDetail(true);
    });

    document.getElementById('copyMissingMentionsBtn')?.addEventListener('click', async () => {
        const mentions = missing.map(m => `<@${m.userId}>`).join(' ');
        await navigator.clipboard.writeText(mentions);
        showToast(`Copiadas ${missing.length} menciones al portapapeles.`);
    });

    document.getElementById('refreshMembersBtn')?.addEventListener('click', async () => {
        showToast('Actualizando miembros desde Discord...');
        await selectPoll(poll.id, { forceRefresh: true });
    });

    document.getElementById('syncDiscordMsgBtn')?.addEventListener('click', async () => {
        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/sync-message`, {
                method: 'POST',
                body: JSON.stringify({})
            });
            showToast('Mensaje de la encuesta actualizado en Discord.');
            await selectPoll(poll.id);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('switchUiModeBtn')?.addEventListener('click', async () => {
        const nextMode = poll.uiMode === 'buttons' ? 'select' : 'buttons';
        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/sync-message`, {
                method: 'POST',
                body: JSON.stringify({ uiMode: nextMode })
            });
            showToast(nextMode === 'buttons'
                ? 'Cambiado a Botones numerados en Discord (ya no tapa la tarjeta).'
                : 'Cambiado a Menú desplegable de 2 líneas en Discord.');
            await selectPoll(poll.id);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('exportCsvBtn')?.addEventListener('click', () => {
        window.location.href = `/api/hud/polls/${encodeURIComponent(poll.id)}/export.csv`;
    });

    document.getElementById('editDraftBtn')?.addEventListener('click', () => {
        openPollForm(poll);
    });

    document.getElementById('publishPollBtn')?.addEventListener('click', async () => {
        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/publish`, { method: 'POST' });
            showToast('Encuesta publicada en Discord por Benito.');
            await loadPollsList();
            await selectPoll(poll.id);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('closePollBtn')?.addEventListener('click', async () => {
        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/close`, { method: 'POST' });
            showToast('Votación cerrada en Discord (resultados siguen secretos aquí).');
            await loadPollsList();
            await selectPoll(poll.id);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('reopenPollBtn')?.addEventListener('click', async () => {
        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/reopen`, { method: 'POST' });
            showToast('Votación reabierta en Discord.');
            await loadPollsList();
            await selectPoll(poll.id);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('remindMissingBtn')?.addEventListener('click', async () => {
        if (missing.length === 0) {
            showToast('Ya votaron todos los participantes elegibles.');
            return;
        }
        const shouldMention = confirm(
            `Faltan ${missing.length} persona(s) por votar.\n\n¿Quieres que Benito las MENCIONE (@ping) en el canal?\n(Aceptar = con mención | Cancelar = preguntar sin mención)`
        );
        let sendWithoutPing = false;
        if (!shouldMention) {
            sendWithoutPing = confirm('¿Enviar entonces un recordatorio general de Benito SIN mencionar usuarios?');
            if (!sendWithoutPing) return;
        }

        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/remind`, {
                method: 'POST',
                body: JSON.stringify({ mentionUsers: shouldMention })
            });
            showToast('Benito envió el recordatorio al canal.');
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('revealDiscordBtn')?.addEventListener('click', async () => {
        const ok = confirm(
            `⚠️ ATENCIÓN: Esto publicará en el canal #${poll.channelName} el conteo de votos de "${poll.title}" (sin mostrar quién votó por quién).\n\n¿Seguro que quieres revelar los resultados en Discord ahora?`
        );
        if (!ok) return;

        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}/reveal`, { method: 'POST' });
            showToast('Resultados publicados en Discord.');
            await loadPollsList();
            await selectPoll(poll.id);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('deletePollBtn')?.addEventListener('click', async () => {
        if (!confirm(`¿Eliminar la encuesta "${poll.title}" del HUD?`)) return;

        let deleteMsg = false;
        if (poll.messageId) {
            deleteMsg = confirm('¿Quieres borrar también el mensaje de la encuesta en el canal de Discord?');
        }

        try {
            await apiFetch(`/api/hud/polls/${encodeURIComponent(poll.id)}?deleteMessage=${deleteMsg ? '1' : '0'}`, {
                method: 'DELETE'
            });
            showToast('Encuesta eliminada.');
            state.selectedPollId = null;
            state.currentDetails = null;
            state.viewMode = 'empty';
            await loadPollsList();
            renderEmptyMain();
        } catch (err) {
            showToast(err.message, true);
        }
    });
}

function renderEmptyMain() {
    const main = document.getElementById('mainPanel');
    main.innerHTML = `
        <div class="empty-state">
            <div class="empty-icon">🕵️</div>
            <h2>Panel Secreto de Benito</h2>
            <p>Selecciona una encuesta a la izquierda para ver los votos en vivo o crea una nueva categoría para los Benny's Awards.</p>
            <button class="btn btn-primary" id="emptyNewPollBtn">+ Crear encuesta</button>
        </div>
    `;
    document.getElementById('emptyNewPollBtn')?.addEventListener('click', () => openPollForm());
}

async function openPollForm(draftPoll = null) {
    state.viewMode = 'form';
    state.editingDraft = draftPoll;
    renderPollList();

    const main = document.getElementById('mainPanel');
    if (!state.botReady || state.guilds.length === 0) {
        await loadBotStatus();
    }

    const initialGuildId = draftPoll?.guildId || state.guilds[0]?.id || '';
    let meta = { channels: [], roles: [] };
    if (initialGuildId) {
        try {
            meta = await getGuildMeta(initialGuildId, true);
        } catch (err) {
            showToast(err.message, true);
        }
    }

    const initialOptions = draftPoll?.options?.length
        ? draftPoll.options.map(o => ({ text: o.text }))
        : [
            { text: '' },
            { text: '' },
            { text: '' },
            { text: '' }
        ];

    main.innerHTML = `
        <div class="card">
            <div class="card-header">
                <div>
                    <h2>${draftPoll ? '✏️ Editar Borrador de Encuesta' : '✨ Configurar Nueva Encuesta'}</h2>
                    <p class="subtitle">Los miembros votarán con menú desplegable en Discord; los votos solo se verán aquí.</p>
                </div>
                <button class="btn btn-sm" id="cancelFormBtn">Cancelar</button>
            </div>

            <div class="form-grid">
                <div class="field">
                    <label>Servidor de Discord</label>
                    <select id="guildSelect">
                        ${state.guilds.map(g => `<option value="${escapeHtml(g.id)}" ${g.id === initialGuildId ? 'selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}
                    </select>
                </div>
                <div class="field">
                    <label style="display:flex;justify-content:space-between;align-items:center">
                        <span>Canal donde publicará Benito</span>
                        <button type="button" class="btn btn-sm" id="reloadChannelsBtn" style="padding:2px 7px;font-size:11px" title="Recargar canales y roles de Discord">🔄 Recargar</button>
                    </label>
                    <select id="channelSelect"></select>
                </div>
                <div class="field">
                    <label>¿Quiénes deben votar? (para medir faltantes)</label>
                    <select id="roleSelect"></select>
                </div>
                <div class="field">
                    <label>Máximo de votos por persona</label>
                    <input type="number" id="maxSelectionsInput" min="1" max="25" value="${draftPoll?.maxSelections || 1}" />
                </div>
                <div class="field">
                    <label>Estilo de votación en Discord</label>
                    <select id="uiModeSelect">
                        <option value="select" ${(draftPoll?.uiMode || 'select') === 'select' ? 'selected' : ''}>Menú desplegable (2 renglones por frase)</option>
                        <option value="buttons" ${draftPoll?.uiMode === 'buttons' ? 'selected' : ''}>Botones #1, #2... (no tapa frases muy largas)</option>
                    </select>
                </div>
            </div>

            <div class="field">
                <label>Título de la categoría / pregunta</label>
                <input type="text" id="pollTitleInput" maxlength="250" placeholder="Ej: Mejor frase fuera de contexto 2026" value="${escapeHtml(draftPoll?.title || '')}" />
            </div>

            <div class="field">
                <label>Descripción o instrucciones opcionales</label>
                <textarea id="pollDescInput" rows="2" placeholder="Ej: Elijan la frase que más los hizo llorar de risa este año.">${escapeHtml(draftPoll?.description || '')}</textarea>
            </div>

            <div class="card-header" style="margin-top:10px;margin-bottom:8px">
                <label style="font-size:13px;font-weight:700">Opciones / Frases nominadas (2 a 25)</label>
                <div style="display:flex;gap:8px">
                    <button type="button" class="btn btn-sm" id="bulkPasteToggleBtn">📋 Pegar varias frases por línea</button>
                    <button type="button" class="btn btn-sm" id="addOptionRowBtn">+ Agregar opción</button>
                </div>
            </div>

            <div id="bulkPasteBox" class="field" style="display:none;background:var(--bg-root);padding:12px;border-radius:8px;border:1px solid var(--border)">
                <label>Pega una frase anónima por renglón (hasta 25 líneas, sin nombres para evitar favoritismos)</label>
                <textarea id="bulkPasteTextarea" rows="6" placeholder='Ej:\n"Yo sí le entro al cereal con agua"\n"¿Cómo que diciembre tiene 31 días?"'></textarea>
                <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
                    <button type="button" class="btn btn-sm btn-primary" id="applyBulkPasteBtn">Cargar líneas como opciones</button>
                </div>
            </div>

            <div id="optionsBuilder" class="options-builder"></div>

            <div class="form-actions">
                <button type="button" class="btn" id="saveDraftBtn">💾 ${draftPoll ? 'Guardar cambios del borrador' : 'Guardar como borrador'}</button>
                ${!draftPoll ? '<button type="button" class="btn btn-primary" id="createAndPublishBtn">🚀 Crear y publicar ahora en Discord</button>' : ''}
            </div>
        </div>
    `;

    function populateGuildSelectors(guildMeta) {
        const channelSelect = document.getElementById('channelSelect');
        const roleSelect = document.getElementById('roleSelect');

        channelSelect.innerHTML = guildMeta.channels.map(ch => {
            const baseLabel = ch.parentName ? `#${ch.name} (${ch.parentName})` : `#${ch.name}`;
            const label = ch.canSend === false ? `${baseLabel} ⚠️ (sin permiso para Benito)` : baseLabel;
            const sel = ch.id === draftPoll?.channelId ? 'selected' : '';
            return `<option value="${escapeHtml(ch.id)}" ${sel}>${escapeHtml(label)}</option>`;
        }).join('');

        roleSelect.innerHTML = [
            '<option value="">Todos los humanos con acceso al canal</option>',
            ...guildMeta.roles.map(r => {
                const sel = r.id === draftPoll?.roleId ? 'selected' : '';
                return `<option value="${escapeHtml(r.id)}" ${sel}>@${escapeHtml(r.name)}</option>`;
            })
        ].join('');
    }

    populateGuildSelectors(meta);

    document.getElementById('guildSelect').addEventListener('change', async e => {
        try {
            const nextMeta = await getGuildMeta(e.target.value, true);
            populateGuildSelectors(nextMeta);
        } catch (err) {
            showToast(err.message, true);
        }
    });

    document.getElementById('reloadChannelsBtn').addEventListener('click', async () => {
        try {
            const gId = document.getElementById('guildSelect').value;
            const freshMeta = await getGuildMeta(gId, true);
            populateGuildSelectors(freshMeta);
            showToast('Canales y roles actualizados desde Discord.');
        } catch (err) {
            showToast(err.message, true);
        }
    });

    const builder = document.getElementById('optionsBuilder');

    function renderOptionRows(rows) {
        builder.innerHTML = '';
        rows.forEach((opt, idx) => {
            const row = document.createElement('div');
            row.className = 'option-row';
            row.innerHTML = `
                <span class="option-num">#${idx + 1}</span>
                <input type="text" class="opt-text" placeholder="Escribe la frase nominada (sin autor)..." value="${escapeHtml(opt.text)}" />
                <button type="button" class="btn btn-sm btn-danger remove-opt-btn" title="Quitar">✕</button>
            `;
            row.querySelector('.remove-opt-btn').addEventListener('click', () => {
                const current = collectOptionRows();
                if (current.length <= 2) {
                    showToast('Se necesitan mínimo 2 opciones.', true);
                    return;
                }
                current.splice(idx, 1);
                renderOptionRows(current);
            });
            builder.appendChild(row);
        });
    }

    function collectOptionRows() {
        return [...builder.querySelectorAll('.option-row')].map(row => ({
            text: row.querySelector('.opt-text').value
        }));
    }

    renderOptionRows(initialOptions);

    document.getElementById('addOptionRowBtn').addEventListener('click', () => {
        const current = collectOptionRows();
        if (current.length >= 25) {
            showToast('Discord permite máximo 25 opciones en un menú desplegable.', true);
            return;
        }
        current.push({ text: '' });
        renderOptionRows(current);
    });

    document.getElementById('bulkPasteToggleBtn').addEventListener('click', () => {
        const box = document.getElementById('bulkPasteBox');
        box.style.display = box.style.display === 'none' ? 'flex' : 'none';
    });

    document.getElementById('applyBulkPasteBtn').addEventListener('click', () => {
        const raw = document.getElementById('bulkPasteTextarea').value;
        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 25);
        if (lines.length < 2) {
            showToast('Pega al menos 2 líneas con frases.', true);
            return;
        }
        const parsed = lines.map(line => ({ text: line }));
        renderOptionRows(parsed);
        document.getElementById('bulkPasteBox').style.display = 'none';
        showToast(`Se cargaron ${parsed.length} opciones.`);
    });

    document.getElementById('cancelFormBtn').addEventListener('click', () => {
        if (state.selectedPollId) {
            selectPoll(state.selectedPollId);
        } else {
            state.viewMode = 'empty';
            renderEmptyMain();
        }
    });

    async function submitPoll(publishNow) {
        const guildId = document.getElementById('guildSelect').value;
        const channelId = document.getElementById('channelSelect').value;
        const roleId = document.getElementById('roleSelect').value || null;
        const maxSelections = Number(document.getElementById('maxSelectionsInput').value) || 1;
        const uiMode = document.getElementById('uiModeSelect').value;
        const title = document.getElementById('pollTitleInput').value.trim();
        const description = document.getElementById('pollDescInput').value.trim();
        const options = collectOptionRows()
            .map(o => ({ text: o.text.trim() }))
            .filter(o => o.text.length > 0);

        if (!title) {
            showToast('Escribe el título de la encuesta.', true);
            return;
        }
        if (options.length < 2) {
            showToast('Ingresa al menos 2 opciones con texto.', true);
            return;
        }

        try {
            if (draftPoll) {
                const res = await apiFetch(`/api/hud/polls/${encodeURIComponent(draftPoll.id)}`, {
                    method: 'PUT',
                    body: JSON.stringify({ title, description, guildId, channelId, roleId, maxSelections, uiMode, options })
                });
                showToast('Borrador actualizado.');
                await loadPollsList();
                await selectPoll(res.poll.id);
            } else {
                const res = await apiFetch('/api/hud/polls', {
                    method: 'POST',
                    body: JSON.stringify({
                        title,
                        description,
                        guildId,
                        channelId,
                        roleId,
                        maxSelections,
                        uiMode,
                        options,
                        publishNow
                    })
                });
                showToast(publishNow ? '¡Encuesta creada y publicada en Discord!' : 'Encuesta guardada como borrador.');
                await loadPollsList();
                await selectPoll(res.poll.id);
            }
        } catch (err) {
            showToast(err.message, true);
        }
    }

    document.getElementById('saveDraftBtn').addEventListener('click', () => submitPoll(false));
    document.getElementById('createAndPublishBtn')?.addEventListener('click', () => submitPoll(true));
}

// Inicialización y eventos globales
document.getElementById('newPollBtn').addEventListener('click', () => openPollForm());
document.getElementById('emptyNewPollBtn')?.addEventListener('click', () => openPollForm());

document.querySelectorAll('#filterTabs .tab').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('#filterTabs .tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.filter = btn.dataset.filter;
        renderPollList();
    });
});

setInterval(async () => {
    const auto = document.getElementById('autoRefreshToggle')?.checked;
    if (!auto) return;
    await loadBotStatus();
    if (state.viewMode === 'detail' && state.selectedPollId) {
        await loadPollsList();
        await selectPoll(state.selectedPollId, { silent: true });
    }
}, 5000);

(async function init() {
    await loadBotStatus();
    await loadPollsList();
})();
